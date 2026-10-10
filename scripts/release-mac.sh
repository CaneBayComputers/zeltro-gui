#!/bin/bash
# One macOS build for scripts/release.sh, run on the Mac:
#   release-mac.sh <arm64|x64> <version> <source.tar.gz>
# Leaves Zeltro-<version>-mac-<arch>.zip and Zeltro-mac-<arch>.zip in
# ~/.zeltro-build/work-<arch>/release/.
#
# x64 runs under Rosetta with an x64 Node (~/.zeltro-build/node-x64), so npm
# installs x64 native modules and Electron compiles x64 V8 bytecode, which only
# loads on the architecture that compiled it.
set -euo pipefail
ARCH="$1"; VERSION="$2"; SRC="$3"
B="$HOME/.zeltro-build"
W="$B/work-$ARCH"

if [ "$ARCH" = x64 ] && [ "$(uname -m)" != x86_64 ]; then
  exec arch -x86_64 /bin/bash "$0" "$@"
fi
export PATH="$B/node-$ARCH/bin:/usr/bin:/bin:/usr/sbin:/sbin"

rm -rf "$W" && mkdir -p "$W" && tar -xzf "$SRC" -C "$W"
cd "$W"
node -p 'process.version + " " + process.arch'
npm ci --no-audit --no-fund
npm version --no-git-tag-version --allow-same-version "$VERSION" >/dev/null
npm run build-ts
npm run protect
# Unsigned for Apple (mac.identity: null); scripts/after-pack.js signs it ad hoc,
# which Apple Silicon needs to run it at all.
npx electron-builder --mac zip "--$ARCH" --publish never

app=$(ls -d release/mac*/Zeltro.app)
codesign --verify --deep --strict "$app"
want=$([ "$ARCH" = x64 ] && echo x86_64 || echo arm64)
lipo -archs "$app/Contents/MacOS/Zeltro" | grep -qw "$want" || { echo "not a $want build"; exit 1; }
# Only obfuscated JS and bytecode ship, not Zeltro's TypeScript source.
npx --yes @electron/asar list "$app/Contents/Resources/app.asar" > asar.txt
if grep -E '^/src/.*\.ts$' asar.txt; then echo "TypeScript source shipped"; exit 1; fi
grep -q 'dist/main.jsc' asar.txt

cp "release/Zeltro-$VERSION-mac-$ARCH.zip" "release/Zeltro-mac-$ARCH.zip"
ls -la release/*.zip
