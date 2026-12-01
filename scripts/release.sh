#!/usr/bin/env bash
# Build and publish a Zeltro release. Linux only (Dec 2026), on this machine,
# with no CI service.
#
#   scripts/release.sh v1.0.0-beta.36            build, then publish
#   scripts/release.sh v1.0.0-beta.36 --build    build only (files land in release-out/<tag>/)
#   scripts/release.sh v1.0.0-beta.36 --publish  publish what an earlier --build made
#
# It builds the deb, rpm and Arch packages from the tag's source (a `git
# archive`, so nothing uncommitted gets in), then publishes:
#   - a release in CaneBayComputers/zeltro-releases with every file,
#     SHA256SUMS.txt and latest.yml, marked latest, older releases deleted
#     (only the newest stays downloadable). Installed copies read latest.yml
#     to see that there is a newer version, so it must always be there;
#   - the apt/dnf/pacman repositories at packages.zeltro.ai (packaging/repo/publish.sh).
#
# Settings come from ~/.config/zeltro-release.env (not in the repo):
#   ZR_GPG_KEY=<armored packages signing key file>
#   ZR_NTFY_URL=<ntfy topic URL>, ZR_NTFY_AUTH=<user:password>   (optional)
#     a push notification when the build finishes, whether it worked or not
# `gh` here must be able to write zeltro-releases, and `aws` the packages bucket.
set -euo pipefail

TAG="${1:-}"
MODE="${2:-all}"
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "usage: $0 vX.Y.Z[-pre] [--build|--publish]" >&2; exit 2; }
case "$MODE" in all|--build|--publish) ;; *) echo "unknown option: $MODE" >&2; exit 2 ;; esac
VERSION="${TAG#v}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/release-out/$TAG"
CONF="${ZR_CONFIG:-$HOME/.config/zeltro-release.env}"
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"
: "${ZR_GPG_KEY:?set ZR_GPG_KEY in $CONF}"
RELEASES_REPO=CaneBayComputers/zeltro-releases

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }
notify() {  # notify <title> <message> [priority]
  [ -n "${ZR_NTFY_URL:-}" ] || return 0
  local auth=(); [ -z "${ZR_NTFY_AUTH:-}" ] || auth=(-u "$ZR_NTFY_AUTH")
  curl -fsS -m 15 "${auth[@]}" -H "Title: $1" -H "Priority: ${3:-default}" -d "$2" "$ZR_NTFY_URL" >/dev/null \
    || echo "(the notification didn't go through)" >&2
}

# --- Build -------------------------------------------------------------------------

build_linux() {
  local work; work=$(mktemp -d)
  trap 'rm -rf "$work"' RETURN
  tar -xzf "$OUT/src.tar.gz" -C "$work"
  cd "$work"
  npm ci --no-audit --no-fund
  npm version --no-git-tag-version --allow-same-version "$VERSION" >/dev/null
  npm run build-ts
  npx electron-builder --linux deb rpm pacman --publish never -c.extraMetadata.homepage=https://zeltro.ai
  # electron-builder emits an XZ .pacman; Arch wants zstd, root ownership, a
  # setuid chrome-sandbox and a post_upgrade. Needs sudo.
  local src; src=$(ls release/*.pacman)
  scripts/repack-pacman.sh "$src" "release/$(basename "$src" .pacman)-x86_64.pkg.tar.zst"
  # Fixed names too, for zeltro.ai's releases/latest/download/ links and the
  # app's own updater.
  cp release/*.deb release/zeltro-gui_amd64.deb
  cp release/*.x86_64.rpm release/zeltro-gui.x86_64.rpm
  cp release/*-x86_64.pkg.tar.zst release/zeltro-gui-x86_64.pkg.tar.zst
  mkdir -p "$OUT/linux"
  cp release/*.deb release/*.rpm release/*.pkg.tar.zst "$OUT/linux/"
}

build_all() {
  git -C "$ROOT" fetch -q origin --tags
  git -C "$ROOT" rev-parse -q --verify "refs/tags/$TAG" >/dev/null || die "tag $TAG not found"
  rm -rf "$OUT" && mkdir -p "$OUT/logs"
  git -C "$ROOT" archive --format=tar.gz -o "$OUT/src.tar.gz" "$TAG"

  local started=$SECONDS
  step "Building $TAG for Linux (log in $OUT/logs/linux.log)"
  if ! ( build_linux ) > "$OUT/logs/linux.log" 2>&1; then
    tail -25 "$OUT/logs/linux.log"
    notify "Zeltro $TAG build failed" "Log in $OUT/logs/linux.log." high
    die "build failed"
  fi

  local f
  for f in "linux/zeltro-gui_${VERSION}_amd64.deb" linux/zeltro-gui_amd64.deb \
           "linux/zeltro-gui-${VERSION}.x86_64.rpm" linux/zeltro-gui.x86_64.rpm \
           "linux/zeltro-gui-${VERSION}-x86_64.pkg.tar.zst" linux/zeltro-gui-x86_64.pkg.tar.zst; do
    [ -s "$OUT/$f" ] || { notify "Zeltro $TAG build failed" "Missing $f" high; die "missing $f"; }
  done
  chmod 644 "$OUT"/linux/*
  # What installed copies read to find the newest version (main.ts
  # latestReleasedVersion). Only the version line is read.
  printf 'version: %s\nreleaseDate: %s\n' "$VERSION" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$OUT/latest.yml"
  ( cd "$OUT" && sha256sum linux/* latest.yml | sed 's|  linux/|  |' | sort -k2 > SHA256SUMS.txt )
  step "Built:"; cat "$OUT/SHA256SUMS.txt"
  notify "Zeltro $TAG built" "Linux in $(( (SECONDS - started) / 60 )) min. $([ "$MODE" = all ] && echo 'Publishing now.' || echo 'Run --publish to release it.')"
}

# --- Publish -------------------------------------------------------------------------

publish_all() {
  [ -s "$OUT/SHA256SUMS.txt" ] || die "nothing built for $TAG in $OUT (run with --build first)"
  local files=("$OUT"/linux/* "$OUT/latest.yml" "$OUT/SHA256SUMS.txt")

  step "GitHub release $TAG in $RELEASES_REPO"
  if gh release view "$TAG" -R "$RELEASES_REPO" >/dev/null 2>&1; then
    gh release upload "$TAG" -R "$RELEASES_REPO" --clobber "${files[@]}"
    gh release edit "$TAG" -R "$RELEASES_REPO" --latest
  else
    gh release create "$TAG" -R "$RELEASES_REPO" --title "$TAG" --notes "" --latest "${files[@]}"
  fi

  # Only the newest release stays downloadable (Shawn, 2026-09-29). Installed
  # copies update from the newest latest.yml and the package repos.
  step "Removing older releases"
  gh release list -R "$RELEASES_REPO" --limit 200 --json tagName --jq '.[].tagName' \
    | { grep -vxF "$TAG" || true; } | while read -r old; do
        echo "deleting $old"
        gh release delete "$old" -R "$RELEASES_REPO" --cleanup-tag --yes
      done

  step "Package repositories (packages.zeltro.ai)"
  local pkgs; pkgs=$(mktemp -d)
  cp "$OUT"/linux/* "$pkgs/"
  AWS_DEFAULT_REGION=us-east-1 PACKAGES_GPG_KEY_FILE="$ZR_GPG_KEY" "$ROOT/packaging/repo/publish.sh" "$pkgs"
  rm -rf "$pkgs"
  curl -fsSL https://packages.zeltro.ai/apt/dists/stable/main/binary-amd64/Packages \
    | grep -qx "Version: ${VERSION//-/\~}" || die "the apt index does not list $VERSION"
  echo "apt serves $VERSION"

  step "Released $TAG"
}

case "$MODE" in
  all) build_all; publish_all ;;
  --build) build_all ;;
  --publish) publish_all ;;
esac
