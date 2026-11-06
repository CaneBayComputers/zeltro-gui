// electron-builder "win.sign" hook: signs the Windows app and installer with
// Azure Artifact Signing (formerly Trusted Signing).
//
// electron-builder 24 has no Azure option of its own (win.azureSignOptions came
// in 25), so this does what that option does: Microsoft's TrustedSigning
// PowerShell module, which fetches signtool and the Azure signing client and
// signs one file at a time. It needs Windows, which is where the release builds
// run (scripts/release-windows.ps1 on the Windows PC).
//
// Signing is on only when everything it needs is there, and is skipped with one
// line in the build log otherwise, so builds stay unsigned until then:
//   - the account details, in packaging/windows-signing.json (not secret), or
//     ZELTRO_SIGN_ENDPOINT, ZELTRO_SIGN_ACCOUNT, ZELTRO_SIGN_PROFILE and
//     ZELTRO_SIGN_PUBLISHER in the environment;
//   - the service principal, AZURE_TENANT_ID, AZURE_CLIENT_ID and
//     AZURE_CLIENT_SECRET in the environment (release-windows.ps1 loads them
//     from C:\zeltro-build\signing.env on the build PC; never in this repo).
//
// `node scripts/azure-sign.js --prepare-package` (run by release-windows.ps1 in
// its copy of the source) writes win.publisherName into package.json when
// signing is on. electron-updater then checks that every later update is signed
// by the same publisher. It must stay unset while builds are unsigned, or the
// app would refuse its own updates.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.join(__dirname, '..', 'packaging', 'windows-signing.json');
const TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';

function signingConfig() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { /* none yet */ }
  const env = process.env;
  return {
    endpoint: env.ZELTRO_SIGN_ENDPOINT || file.endpoint || '',
    account: env.ZELTRO_SIGN_ACCOUNT || file.codeSigningAccountName || '',
    profile: env.ZELTRO_SIGN_PROFILE || file.certificateProfileName || '',
    publisher: env.ZELTRO_SIGN_PUBLISHER || file.publisherName || ''
  };
}

/** Why this build won't be signed, or '' when it will. */
function whyNotSigning(cfg = signingConfig(), env = process.env, platform = process.platform) {
  const missing = [];
  if (!cfg.endpoint) missing.push('endpoint');
  if (!cfg.account) missing.push('codeSigningAccountName');
  if (!cfg.profile) missing.push('certificateProfileName');
  if (!cfg.publisher) missing.push('publisherName');
  for (const v of ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET']) if (!env[v]) missing.push(v);
  if (missing.length) return `missing ${missing.join(', ')}`;
  if (platform !== 'win32') return 'Azure signing runs on Windows only';
  return '';
}

// PowerShell single quotes: a quote is doubled, nothing else is special.
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

let skipLogged = false;

async function sign(task) {
  const why = whyNotSigning();
  if (why) {
    if (!skipLogged) { console.log(`  • not code signing: ${why}`); skipLogged = true; }
    return;
  }
  // Called once per hash; Artifact Signing does SHA-256 only (and win.signingHashAlgorithms says so).
  if (task.hash && task.hash !== 'sha256') return;
  const cfg = signingConfig();
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'if (-not (Get-Module -ListAvailable -Name TrustedSigning)) {',
    '  Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope CurrentUser | Out-Null',
    '  Install-Module -Name TrustedSigning -MinimumVersion 0.5.0 -Force -Repository PSGallery -Scope CurrentUser',
    '}',
    `Invoke-TrustedSigning -Endpoint ${psq(cfg.endpoint)} -CodeSigningAccountName ${psq(cfg.account)}`
      + ` -CertificateProfileName ${psq(cfg.profile)} -Files ${psq(task.path)} -FileDigest SHA256`
      + ` -TimestampRfc3161 ${psq(TIMESTAMP_URL)} -TimestampDigest SHA256`
  ].join('\n');
  console.log(`  • signing with Azure Artifact Signing  file=${path.basename(task.path)}`);
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`Azure signing failed for ${task.path} (exit ${r.status})`);
}

module.exports = sign;
module.exports.default = sign;
module.exports.whyNotSigning = whyNotSigning;
module.exports.signingConfig = signingConfig;

if (require.main === module && process.argv[2] === '--prepare-package') {
  const why = whyNotSigning();
  if (why) {
    console.log(`not code signing: ${why}`);
  } else {
    const pkgPath = path.join(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.build.win.publisherName = signingConfig().publisher;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    console.log(`code signing on: publisher ${pkg.build.win.publisherName}`);
  }
}
