#!/usr/bin/env bash
# Build and publish a Zeltro release on our own machines, with no CI service.
#
#   scripts/release.sh v1.0.0-beta.18            build everything, then publish
#   scripts/release.sh v1.0.0-beta.18 --build    build only (files land in release-out/<tag>/)
#   scripts/release.sh v1.0.0-beta.18 --publish  publish what an earlier --build made
#
# Run it on the Linux machine that holds the publishing credentials. It builds:
#   - Linux (deb, rpm, Arch pkg.tar.zst) right here;
#   - macOS arm64 and x64 on a Mac over ssh (x64 under Rosetta, with an x64
#     Node, so the V8 bytecode and native modules are x64);
#   - Windows (NSIS installer) on a Windows PC over ssh (OpenSSH, PowerShell).
# Each builder gets the tag's source as a `git archive`, so none needs access to
# this repository. Then it publishes, as the old CI workflow did:
#   - a release in CaneBayComputers/zeltro-releases with every file and
#     SHA256SUMS, marked latest, older releases deleted (only the newest stays
#     downloadable);
#   - the apt/dnf/pacman repositories at packages.zeltro.ai (packaging/repo/publish.sh);
#   - the Homebrew cask in CaneBayComputers/homebrew-zeltro.
#
# ZR_SKIP_MAC=1 leaves macOS out (Mac not available): Linux and Windows are
# built and published, the Homebrew cask is left alone, and older releases are
# kept, since the cask still downloads the previous version's Mac zips from its
# own release. The next full release brings the Mac up to date and removes them.
#
# Machines and keys come from ~/.config/zeltro-release.env (not in the repo):
#   ZR_MAC=<ssh target of the Mac>            e.g. user@mac-host
#   ZR_WIN=<ssh target of the Windows PC>     e.g. user@192.0.2.10
#   ZR_GPG_KEY=<armored packages signing key file>
#   ZR_NTFY_URL=<ntfy topic URL>, ZR_NTFY_AUTH=<user:password>   (optional)
#     a push notification when the builds finish, whether they worked or not
# The Mac needs Node 20 in ~/.zeltro-build/node-arm64 and node-x64, and Rosetta;
# the Windows PC Node 20 in C:\zeltro-build\node20 and the VC++ 2015+ x64
# redistributable (its DLLs ship beside onnxruntime). The per-machine steps are
# scripts/release-mac.sh and scripts/release-windows.ps1, copied over each time. `gh` here must be able to
# write zeltro-releases and homebrew-zeltro, and `aws` the packages bucket.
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
SKIP_MAC="${ZR_SKIP_MAC:-}"
[ -n "$SKIP_MAC" ] || : "${ZR_MAC:?set ZR_MAC in $CONF}"
: "${ZR_WIN:?set ZR_WIN in $CONF}" "${ZR_GPG_KEY:?set ZR_GPG_KEY in $CONF}"
RELEASES_REPO=CaneBayComputers/zeltro-releases
TAP_REPO=CaneBayComputers/homebrew-zeltro
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30)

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
  # Closed source: obfuscate, and compile the main process to V8 bytecode.
  npm run protect
  # The packages' homepage. Older tags don't name one in package.json, and
  # electron-builder would otherwise look for a git remote, which an archive lacks.
  npx electron-builder --linux deb rpm pacman --publish never -c.extraMetadata.homepage=https://zeltro.ai
  # electron-builder emits an XZ .pacman; Arch wants zstd, root ownership, a
  # setuid chrome-sandbox and a post_upgrade. Needs sudo.
  local src; src=$(ls release/*.pacman)
  scripts/repack-pacman.sh "$src" "release/$(basename "$src" .pacman)-x86_64.pkg.tar.zst"
  # Fixed names too, for zeltro.ai's releases/latest/download/ links.
  cp release/*.deb release/zeltro-gui_amd64.deb
  cp release/*.x86_64.rpm release/zeltro-gui.x86_64.rpm
  cp release/*-x86_64.pkg.tar.zst release/zeltro-gui-x86_64.pkg.tar.zst
  mkdir -p "$OUT/linux"
  cp release/*.deb release/*.rpm release/*.pkg.tar.zst "$OUT/linux/"
}

build_mac() {
  "${SSH[@]}" "$ZR_MAC" 'mkdir -p ~/.zeltro-build'
  scp -q -o BatchMode=yes "$OUT/src.tar.gz" "$ROOT/scripts/release-mac.sh" "$ZR_MAC:.zeltro-build/"
  # One after the other: an 8 GB Mac does not want two Electron builds at once.
  local arch
  for arch in arm64 x64; do
    "${SSH[@]}" "$ZR_MAC" "bash ~/.zeltro-build/release-mac.sh $arch $VERSION ~/.zeltro-build/src.tar.gz"
    mkdir -p "$OUT/mac"
    scp -q -o BatchMode=yes "$ZR_MAC:.zeltro-build/work-$arch/release/Zeltro-$VERSION-mac-$arch.zip" \
      "$ZR_MAC:.zeltro-build/work-$arch/release/Zeltro-mac-$arch.zip" "$OUT/mac/"
  done
}

build_windows() {
  scp -q -o BatchMode=yes "$OUT/src.tar.gz" "$ROOT/scripts/release-windows.ps1" "$ZR_WIN:C:/zeltro-build/"
  "${SSH[@]}" "$ZR_WIN" "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\zeltro-build\\release-windows.ps1 -Version $VERSION"
  mkdir -p "$OUT/windows"
  scp -q -o BatchMode=yes "$ZR_WIN:C:/zeltro-build/out/Zeltro-Setup-$VERSION.exe" \
    "$ZR_WIN:C:/zeltro-build/out/Zeltro-Setup-$VERSION.exe.blockmap" \
    "$ZR_WIN:C:/zeltro-build/out/latest.yml" "$OUT/windows/"
  # A fixed-name copy for zeltro.ai's download button. Installed copies keep
  # updating from the versioned file, the one latest.yml names.
  cp "$OUT/windows/Zeltro-Setup-$VERSION.exe" "$OUT/windows/Zeltro-Setup.exe"
}

build_all() {
  git -C "$ROOT" fetch -q origin --tags
  git -C "$ROOT" rev-parse -q --verify "refs/tags/$TAG" >/dev/null || die "tag $TAG not found"
  [ -n "$SKIP_MAC" ] || "${SSH[@]}" "$ZR_MAC" true || die "can't reach the Mac ($ZR_MAC)"
  "${SSH[@]}" "$ZR_WIN" "exit" || die "can't reach the Windows PC ($ZR_WIN)"
  rm -rf "$OUT" && mkdir -p "$OUT/logs"
  git -C "$ROOT" archive --format=tar.gz -o "$OUT/src.tar.gz" "$TAG"

  local started=$SECONDS
  step "Building $TAG: Linux here, macOS and Windows over ssh (logs in $OUT/logs)"
  ( build_linux ) > "$OUT/logs/linux.log" 2>&1 & local lin=$!
  local mac=
  [ -n "$SKIP_MAC" ] || { ( build_mac ) > "$OUT/logs/mac.log" 2>&1 & mac=$!; }
  ( build_windows ) > "$OUT/logs/windows.log" 2>&1 & local win=$!
  local failed=()
  wait $lin || failed+=(linux)
  [ -z "$mac" ] || wait $mac || failed+=(mac)
  wait $win || failed+=(windows)
  if [ ${#failed[@]} -gt 0 ]; then
    for f in "${failed[@]}"; do echo "--- $f failed; end of its log:"; tail -25 "$OUT/logs/$f.log"; done
    notify "Zeltro $TAG build failed" "Failed: ${failed[*]}. Logs in $OUT/logs." high
    die "build failed: ${failed[*]}"
  fi

  # Everything the release has to carry, or nothing is published.
  local f mac_files=("mac/Zeltro-$VERSION-mac-arm64.zip" "mac/Zeltro-$VERSION-mac-x64.zip" mac/Zeltro-mac-arm64.zip mac/Zeltro-mac-x64.zip)
  [ -z "$SKIP_MAC" ] || mac_files=()
  for f in "linux/zeltro-gui_${VERSION}_amd64.deb" linux/zeltro-gui_amd64.deb \
           "linux/zeltro-gui-${VERSION}.x86_64.rpm" linux/zeltro-gui.x86_64.rpm \
           "linux/zeltro-gui-${VERSION}-x86_64.pkg.tar.zst" linux/zeltro-gui-x86_64.pkg.tar.zst \
           "${mac_files[@]}" \
           "windows/Zeltro-Setup-$VERSION.exe" "windows/Zeltro-Setup-$VERSION.exe.blockmap" windows/latest.yml windows/Zeltro-Setup.exe; do
    [ -s "$OUT/$f" ] || { notify "Zeltro $TAG build failed" "Missing $f" high; die "missing $f"; }
  done
  # Files copied off Windows arrive with odd modes.
  local dirs=(linux windows); [ -n "$SKIP_MAC" ] || dirs+=(mac)
  local d; for d in "${dirs[@]}"; do chmod 644 "$OUT/$d"/*; done
  ( cd "$OUT" && find "${dirs[@]}" -type f -exec sha256sum {} + | sed 's|  [a-z]*/|  |' | sort -k2 > SHA256SUMS.txt )
  step "Built:"; cat "$OUT/SHA256SUMS.txt"
  local built="Linux, Windows"; [ -n "$SKIP_MAC" ] || built="Linux, macOS, Windows"
  notify "Zeltro $TAG built" "$built in $(( (SECONDS - started) / 60 )) min. $([ "$MODE" = all ] && echo 'Publishing now.' || echo 'Run --publish to release it.')"
}

# --- Publish -------------------------------------------------------------------------

publish_all() {
  [ -s "$OUT/SHA256SUMS.txt" ] || die "nothing built for $TAG in $OUT (run with --build first)"
  local files=("$OUT"/linux/* "$OUT"/windows/* "$OUT/SHA256SUMS.txt")
  [ -n "$SKIP_MAC" ] || files+=("$OUT"/mac/*)

  # The source repo is private; people and installed copies download from the
  # public binaries-only repo.
  step "GitHub release $TAG in $RELEASES_REPO"
  if gh release view "$TAG" -R "$RELEASES_REPO" >/dev/null 2>&1; then
    gh release upload "$TAG" -R "$RELEASES_REPO" --clobber "${files[@]}"
    gh release edit "$TAG" -R "$RELEASES_REPO" --latest
  else
    gh release create "$TAG" -R "$RELEASES_REPO" --title "$TAG" --notes "" --latest "${files[@]}"
  fi

  # Only the newest release stays downloadable (Shawn, 2026-09-29). Windows
  # updates from the newest latest.yml, Linux from the package repos, macOS from
  # the Homebrew cask; nothing needs the old ones.
  if [ -n "$SKIP_MAC" ]; then
    echo "macOS skipped: older releases kept (the cask downloads from them)"
  else
    step "Removing older releases"
    gh release list -R "$RELEASES_REPO" --limit 200 --json tagName --jq '.[].tagName' \
      | { grep -vxF "$TAG" || true; } | while read -r old; do
          echo "deleting $old"
          gh release delete "$old" -R "$RELEASES_REPO" --cleanup-tag --yes
        done
  fi

  step "Package repositories (packages.zeltro.ai)"
  local pkgs; pkgs=$(mktemp -d)
  cp "$OUT"/linux/* "$pkgs/"
  AWS_DEFAULT_REGION=us-east-1 PACKAGES_GPG_KEY_FILE="$ZR_GPG_KEY" "$ROOT/packaging/repo/publish.sh" "$pkgs"
  rm -rf "$pkgs"
  curl -fsSL https://packages.zeltro.ai/apt/dists/stable/main/binary-amd64/Packages \
    | grep -qx "Version: ${VERSION//-/\~}" || die "the apt index does not list $VERSION"
  echo "apt serves $VERSION"

  if [ -n "$SKIP_MAC" ]; then step "Released $TAG (macOS skipped; the cask stays on the previous version)"; return; fi
  step "Homebrew cask ($TAP_REPO)"
  local tap; tap=$(mktemp -d)
  local arm intel
  arm=$(sha256sum "$OUT/mac/Zeltro-$VERSION-mac-arm64.zip" | cut -d' ' -f1)
  intel=$(sha256sum "$OUT/mac/Zeltro-$VERSION-mac-x64.zip" | cut -d' ' -f1)
  gh repo clone "$TAP_REPO" "$tap" -- -q
  sed -i -E "s/^  version \".*\"/  version \"${VERSION}\"/; s/(arm:   \")[0-9a-f]{64}/\1${arm}/; s/(intel: \")[0-9a-f]{64}/\1${intel}/" "$tap/Casks/zeltro.rb"
  grep -E 'version|arm:|intel:' "$tap/Casks/zeltro.rb"
  git -C "$tap" -c user.name='Zeltro release' -c user.email='canebaycomputers@gmail.com' commit -qam "zeltro ${VERSION}"
  git -C "$tap" push -q
  rm -rf "$tap"

  step "Released $TAG"
}

case "$MODE" in
  all) build_all; publish_all ;;
  --build) build_all ;;
  --publish) publish_all ;;
esac
