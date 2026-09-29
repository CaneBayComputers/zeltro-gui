#!/usr/bin/env bash
# Repackages electron-builder's .pacman as a proper Arch .pkg.tar.zst.
#
#   scripts/repack-pacman.sh <in.pacman> <out.pkg.tar.zst>     (needs sudo)
#
# electron-builder (fpm) writes XZ, where current Arch expects zstd, and three
# more things need correcting on the way through:
#   - Ownership. Extracting as a normal user and re-tarring made every file
#     owned by the CI user (uid 1001): on a machine where 1001 is a real user,
#     that user would own the app. Extracted and repacked as root, which keeps
#     the original root:root.
#   - chrome-sandbox is setuid root in the package itself, so it is right after
#     an upgrade too. fpm only writes post_install, and pacman runs
#     post_upgrade on an upgrade, which left the helper 0755.
#   - post_upgrade runs post_install, so the rest of that script (the command
#     link, the desktop database) is redone on upgrade as well.
# .MTREE describes every file, so it is regenerated afterwards, as makepkg does.
set -euo pipefail
src=$(readlink -f "$1"); out=$(readlink -m "$2")
work=$(mktemp -d); chmod 755 "$work"
trap 'sudo rm -rf "$work"' EXIT

sudo bsdtar -xpf "$src" -C "$work"
sudo chown -R root:root "$work"
sudo chmod 4755 "$work/opt/Zeltro/chrome-sandbox"
if ! sudo grep -q '^post_upgrade()' "$work/.INSTALL"; then
  printf '\npost_upgrade() {\n    post_install "$@"\n}\n' | sudo tee -a "$work/.INSTALL" >/dev/null
fi

cd "$work"
payload=$(ls -A | grep -vxE '\.(PKGINFO|INSTALL|MTREE|BUILDINFO)')
sudo rm -f .MTREE
sudo env LANG=C bsdtar -czf .MTREE --format=mtree \
  --options='!all,use-set,type,uid,gid,mode,time,size,md5,sha256,link' .PKGINFO .INSTALL $payload
sudo env LANG=C bsdtar -cf - --format=gnutar .MTREE .PKGINFO .INSTALL $payload | zstd -q -19 -T0 -o "$out" -f
sudo chown "$(id -u):$(id -g)" "$out"

# Check what was written, not what was meant.
owners=$(bsdtar -tvf "$out" | awk '{print $3":"$4}' | sort -u)
[ "$owners" = "root:root" ] || { echo "files not all root-owned: $owners" >&2; exit 1; }
bsdtar -tvf "$out" opt/Zeltro/chrome-sandbox | grep -q '^-rwsr-xr-x' || { echo "chrome-sandbox is not setuid" >&2; exit 1; }
bsdtar -xOf "$out" .INSTALL | grep -q '^post_upgrade()' || { echo "no post_upgrade" >&2; exit 1; }
echo "repacked: $out (root-owned, setuid sandbox, post_upgrade)"
