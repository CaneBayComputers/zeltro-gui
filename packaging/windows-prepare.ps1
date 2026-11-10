# Run by the Windows installer (packaging/installer.nsh), already elevated, on a
# fresh install: does the admin-only part of setting up WSL2, so the app itself
# never has to ask for administrator permission. The app does the rest (Ubuntu
# and Zeltro in it) as the person, unelevated.
#
#   windows-prepare.ps1 -Out <path of the JSON it writes>
#
# Every step checks before it acts. Nothing here fails the install: whatever
# didn't work is written down, and the app does it later (asking for admin then).
# The JSON is read by readWindowsPrepare() in src/main.ts:
#   at              when this ran (ms since epoch); a Windows boot after it means
#                   the restart it may have asked for has happened
#   virtualization  on | off | hypervisor | unknown (raw facts; the app judges)
#   features        already | enabled | failed  (WSL + Virtual Machine Platform)
#   restart         true when turning them on needs a Windows restart
#   wslUpdate       current | updated | failed   (the WSL runtime, `wsl --update`)
#   error           an error code only (HRESULT or Wsl/...), never other text
# Exit code 3010 (the Windows convention) when a restart is needed, else 0.
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$r = [ordered]@{
    version = 1
    at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    virtualization = 'unknown'
    features = 'failed'
    restart = $false
    wslUpdate = 'failed'
    error = ''
}
function Code($e) { '0x{0:X8}' -f $e.Exception.HResult }

# 1. Virtualization, as reported. Off is fixed in the firmware, which no
# installer can do; the app shows how (and can restart into the settings).
try {
    $cs = Get-CimInstance Win32_ComputerSystem
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
    $r.virtualization = if ($cs.HypervisorPresent) { 'hypervisor' }
        elseif ($cpu.VirtualizationFirmwareEnabled) { 'on' } else { 'off' }
} catch { }

# 2. The two Windows features WSL2 needs.
try {
    $names = 'Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform'
    $off = @($names | Where-Object { (Get-WindowsOptionalFeature -Online -FeatureName $_ -ErrorAction Stop).State -ne 'Enabled' })
    if ($off.Count -eq 0) {
        $r.features = 'already'
    } else {
        foreach ($n in $off) {
            $f = Enable-WindowsOptionalFeature -Online -FeatureName $n -All -NoRestart -WarningAction SilentlyContinue -ErrorAction Stop
            if ($f.RestartNeeded) { $r.restart = $true }
        }
        $r.features = 'enabled'
    }
} catch { $r.error = Code $_ }

# 3. The WSL runtime. The copy Windows ships is old (no --version); --update
# installs the current one, and works before the restart. Straight from
# Microsoft's servers if the Store route fails (blocked or disabled in places).
$env:WSL_UTF8 = '1'
function Wsl([string[]]$a) {
    try { $o = (& wsl.exe @a 2>&1 | Out-String) -replace "`0", ''; return @{ code = $LASTEXITCODE; out = $o } }
    catch { return @{ code = 1; out = '' } }
}
if ((Wsl @('--version')).code -eq 0) {
    $r.wslUpdate = 'current'
} else {
    $u = Wsl @('--update')
    if ($u.code -ne 0) { $u = Wsl @('--update', '--web-download') }
    if ($u.code -eq 0 -and (Wsl @('--version')).code -eq 0) {
        $r.wslUpdate = 'updated'
    } elseif (-not $r.error) {
        $m = [regex]::Match($u.out, 'Wsl/[A-Za-z0-9_/]+|0x[0-9A-Fa-f]{8}')
        $r.error = if ($m.Success) { $m.Value } else { "exit_$($u.code)" }
    }
}

try { $r | ConvertTo-Json -Compress | Out-File -Encoding ascii -FilePath $Out } catch { }
if ($r.restart) { exit 3010 }
exit 0
