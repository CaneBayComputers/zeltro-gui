#!/usr/bin/env bash
# Builds the Zeltro GUI package repositories and uploads them to S3, where
# https://packages.zeltro.build serves them (an nginx 302 on the EC2 box):
#
#   apt/   deb https://packages.zeltro.build/apt stable main
#   rpm/   baseurl=https://packages.zeltro.build/rpm
#   arch/  Server = https://packages.zeltro.build/arch/$arch
#
# Each holds the one current release: every repo is rebuilt from the packages
# given here and uploaded with --delete. Everything is signed with the Zeltro
# Packages key (fingerprint below), whose public half is packaging/repo/zeltro.asc
# and https://packages.zeltro.build/zeltro.asc.
#
# Usage:  publish.sh <dir with the versioned .deb, .rpm and .pkg.tar.zst>
# Needs:  docker, gpg, apt-ftparchive, aws (credentials for the bucket), and the
#         private key in $PACKAGES_GPG_KEY_FILE (armored). DRY_RUN=1 builds into
#         ./repo-out without uploading.
set -euo pipefail

FP=1DEA3164BE9F0679D99133150970B41FFA5E9F7B
BUCKET="${ZELTRO_PACKAGES_BUCKET:-zeltro-packages}"
SRC="$(cd "${1:?package directory}" && pwd)"
KEY_FILE="${PACKAGES_GPG_KEY_FILE:?armored private key file}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

one() {  # exactly one file matching a glob, or stop
  local matches=("$SRC"/$1)
  [ "${#matches[@]}" -eq 1 ] && [ -f "${matches[0]}" ] || { echo "expected one $1 in $SRC" >&2; exit 1; }
  echo "${matches[0]}"
}
# The versioned files; the fixed-name copies (zeltro-gui_amd64.deb …) are skipped.
DEB=$(one 'zeltro-gui_[0-9]*_amd64.deb')
RPM=$(one 'zeltro-gui-[0-9]*.x86_64.rpm')
PAC=$(one 'zeltro-gui-[0-9]*-x86_64.pkg.tar.zst')

OUT="${DRY_RUN:+$PWD/repo-out}"
OUT="${OUT:-$(mktemp -d)}"
rm -rf "$OUT"; mkdir -p "$OUT"
export GNUPGHOME; GNUPGHOME=$(mktemp -d); chmod 700 "$GNUPGHOME"
trap 'gpgconf --kill gpg-agent 2>/dev/null || true; rm -rf "$GNUPGHOME"' EXIT
gpg --batch --quiet --import "$KEY_FILE"
SIGN=(gpg --batch --yes --pinentry-mode loopback --passphrase '' -u "$FP")

# --- apt -----------------------------------------------------------------------
mkdir -p "$OUT/apt/pool/main/z/zeltro-gui" "$OUT/apt/dists/stable/main/binary-amd64"
cp "$DEB" "$OUT/apt/pool/main/z/zeltro-gui/"
( cd "$OUT/apt"
  apt-ftparchive packages pool > dists/stable/main/binary-amd64/Packages
  gzip -9kn dists/stable/main/binary-amd64/Packages
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin=Zeltro \
    -o APT::FTPArchive::Release::Label=Zeltro \
    -o APT::FTPArchive::Release::Suite=stable \
    -o APT::FTPArchive::Release::Codename=stable \
    -o APT::FTPArchive::Release::Architectures=amd64 \
    -o APT::FTPArchive::Release::Components=main \
    release dists/stable > dists/stable/Release.tmp
  mv dists/stable/Release.tmp dists/stable/Release
  "${SIGN[@]}" --clearsign -o dists/stable/InRelease dists/stable/Release
  "${SIGN[@]}" --armor --detach-sign -o dists/stable/Release.gpg dists/stable/Release )

# --- rpm: sign the package, build repodata, sign repomd.xml -------------------------
mkdir -p "$OUT/rpm"
cp "$RPM" "$OUT/rpm/"
docker run --rm -v "$OUT/rpm:/repo" -v "$KEY_FILE:/key.asc:ro" -v "$HERE/zeltro.asc:/pub.asc:ro" fedora:latest bash -euc "
  dnf -q -y install rpm-sign createrepo_c gnupg2 >/dev/null
  gpg --batch --quiet --import /key.asc
  rpmsign --define '_gpg_name $FP' --addsign /repo/*.rpm >/dev/null
  # Verified as a client would, against the public key: stop if it is not signed.
  rpm --import /pub.asc
  rpm -K /repo/*.rpm | tee /dev/stderr | grep -q 'digests signatures OK'
  # gzip metadata: RHEL 8/9 dnf cannot read the zstd that newer createrepo defaults to.
  createrepo_c -q --general-compress-type=gz /repo
  chown -R $(id -u):$(id -g) /repo"
"${SIGN[@]}" --armor --detach-sign -o "$OUT/rpm/repodata/repomd.xml.asc" "$OUT/rpm/repodata/repomd.xml"
cat > "$OUT/rpm/zeltro.repo" <<'REPO'
[zeltro]
name=Zeltro
baseurl=https://packages.zeltro.build/rpm
enabled=1
gpgcheck=1
repo_gpgcheck=1
metadata_expire=6h
gpgkey=https://packages.zeltro.build/zeltro.asc
REPO

# --- pacman: sign the package, then repo-add (which records the signature) ------------
mkdir -p "$OUT/arch/x86_64"
cp "$PAC" "$OUT/arch/x86_64/"
"${SIGN[@]}" --detach-sign -o "$OUT/arch/x86_64/$(basename "$PAC").sig" "$OUT/arch/x86_64/$(basename "$PAC")"
docker run --rm -v "$OUT/arch/x86_64:/repo" archlinux:latest bash -euc "
  cd /repo && repo-add -q zeltro.db.tar.gz *.pkg.tar.zst
  chown -R $(id -u):$(id -g) /repo"
( cd "$OUT/arch/x86_64"
  # S3 has no symlinks: pacman fetches zeltro.db, so the links become copies.
  for f in zeltro.db zeltro.files; do rm -f "$f"; cp "$f.tar.gz" "$f"; done
  for f in zeltro.db zeltro.db.tar.gz zeltro.files zeltro.files.tar.gz; do
    "${SIGN[@]}" --detach-sign -o "$f.sig" "$f"
  done )

cp "$HERE/zeltro.asc" "$OUT/zeltro.asc"
echo "built in $OUT:"; (cd "$OUT" && find . -type f | sort)

[ -n "${DRY_RUN:-}" ] && { echo "DRY_RUN: not uploading"; exit 0; }

# Metadata last, so a client never sees an index naming a package not yet there.
for repo in apt rpm arch; do
  aws s3 sync "$OUT/$repo" "s3://$BUCKET/$repo" --delete --only-show-errors \
    --exclude '*' --include '*.deb' --include '*.rpm' --include '*.pkg.tar.zst' --include '*.pkg.tar.zst.sig'
  aws s3 sync "$OUT/$repo" "s3://$BUCKET/$repo" --delete --only-show-errors --cache-control 'no-cache'
done
aws s3 cp "$OUT/zeltro.asc" "s3://$BUCKET/zeltro.asc" --content-type text/plain --only-show-errors
echo "published to s3://$BUCKET"
