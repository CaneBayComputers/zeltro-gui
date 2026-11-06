# The Windows build for scripts/release.sh, run on the Windows PC:
#   release-windows.ps1 -Version <version>
# Builds from C:\zeltro-build\src.tar.gz with the Node 20 in C:\zeltro-build\node20
# and leaves the installer, its blockmap and latest.yml in C:\zeltro-build\out.
param([Parameter(Mandatory = $true)][string]$Version)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = 'C:\zeltro-build'
$work = "$root\work"
$out = "$root\out"
foreach ($d in $work, $out) { if (Test-Path $d) { Remove-Item -Recurse -Force $d } }
New-Item -ItemType Directory $work, $out | Out-Null

tar -xzf "$root\src.tar.gz" -C $work
if ($LASTEXITCODE -ne 0) { throw 'extracting the source failed' }
$env:Path = "$root\node20;" + $env:Path
Set-Location $work

# Through cmd, so an argument like -c.npmRebuild=false reaches npx in one piece
# (PowerShell splits it at the dot).
function Run([string]$Command) {
    cmd /c $Command
    if ($LASTEXITCODE -ne 0) { throw "failed ($LASTEXITCODE): $Command" }
}
Run 'node -p "process.version + \" \" + process.arch"'
Run 'npm ci --no-audit --no-fund'
Run "npm version --no-git-tag-version --allow-same-version $Version"

# Code signing (scripts/azure-sign.js): the Azure service principal lives on
# this PC only, as KEY=VALUE lines in signing.env. Without it the build is
# unsigned, and says so in its log.
$signingEnv = "$root\signing.env"
if (Test-Path $signingEnv) {
    foreach ($line in Get-Content $signingEnv) {
        if ($line -match '^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$') { Set-Item "env:$($Matches[1])" $Matches[2] }
    }
}
Run 'node scripts/azure-sign.js --prepare-package'
Run 'npm run build-ts'
Run 'npm run protect'

# onnxruntime (dictation) needs the Visual C++ runtime, which a clean Windows
# machine does not have. Ship the DLLs it imports beside it (app-local), from the
# VC++ 2015+ x64 redistributable installed here.
$dest = 'node_modules\onnxruntime-node\bin\napi-v6\win32\x64'
foreach ($dll in 'msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll') {
    Copy-Item "C:\Windows\System32\$dll" $dest
}

# npmRebuild is off: every native module here ships Windows prebuilds, and a
# from-source rebuild of node-pty would need Visual Studio.
Run 'npx electron-builder --win nsis --x64 --publish never -c.npmRebuild=false'

Copy-Item "release\Zeltro-Setup-$Version.exe", "release\Zeltro-Setup-$Version.exe.blockmap", 'release\latest.yml' $out
Get-ChildItem $out | ForEach-Object { "$($_.Name)  $($_.Length)" }
