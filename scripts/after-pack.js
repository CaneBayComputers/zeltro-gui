// electron-builder afterPack hook: ad-hoc signs the macOS app bundle.
//
// The Mac app is not signed with an Apple Developer ID (yet), so electron-builder
// skips signing (mac.identity: null). But Apple Silicon will not run code with
// no signature at all, and renaming Electron.app to Zeltro.app and adding our
// files breaks the signature Electron shipped with. An ad-hoc signature (`-`)
// needs no Apple account and makes the bundle valid again. Gatekeeper still
// calls it unidentified, which only matters for a quarantined download; the
// Homebrew cask and the installer clear that flag.
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const bundle = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundle], { stdio: 'inherit' });
};
