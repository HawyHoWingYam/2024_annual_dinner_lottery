[CmdletBinding()]
param(
    [switch]$Rehearsal,
    [switch]$DemoVoices,
    [switch]$DemoWhole,
    [switch]$DemoExtra,
    [switch]$DemoAuto,
    [switch]$DemoBackup,
    [switch]$DemoVideo,
    [switch]$EnableDevices,
    [switch]$Offline,
    [switch]$CheckOnly,
    [switch]$NoStudio,
    [switch]$NoOpen,
    [Alias('RebuildFrontend')][switch]$Rebuild,
    [switch]$NoBuild,
    [Alias('Port')][int]$LotteryPort = 18888,
    [Alias('Live2dPort')][int]$StudioPort = 5173,
    [Alias('Live2dDir')][string]$StudioDir,
    [string]$DataDir,
    [string]$CacheDir,
    [string]$MirrorDir,
    [string]$RehearsalDir,
    [string]$DistDir,
    [ValidateSet('auto', 'cpu')][string]$Inference
)

$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'server\scripts\startShow.cjs'
$node = (Get-Command -Name node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$cli = @('--lottery-port', "$LotteryPort", '--studio-port', "$StudioPort")
if ($Rehearsal) { $cli += '--rehearsal' }
if ($DemoVoices) { $cli += '--demo-voices' }
if ($DemoWhole) { $cli += '--demo-whole' }
if ($DemoExtra) { $cli += '--demo-extra' }
if ($DemoAuto) { $cli += '--demo-auto' }
if ($DemoBackup) { $cli += '--demo-backup' }
if ($DemoVideo) { $cli += '--demo-video' }
if ($EnableDevices) { $cli += '--enable-devices' }
if ($Offline) { $cli += '--offline' }
if ($CheckOnly) { $cli += '--check-only' }
if ($NoStudio) { $cli += '--no-studio' }
if ($NoOpen) { $cli += '--no-open' }
if ($Rebuild) { $cli += '--rebuild' }
if ($NoBuild) { $cli += '--no-build' }
if ($PSBoundParameters.ContainsKey('Inference')) {
    $cli += @('--inference', $Inference)
}
$paths = @{
    StudioDir = '--studio-dir'
    DataDir = '--data-dir'
    CacheDir = '--cache-dir'
    MirrorDir = '--mirror-dir'
    RehearsalDir = '--rehearsal-dir'
    DistDir = '--dist-dir'
}
foreach ($key in $paths.Keys) {
    if ($PSBoundParameters.ContainsKey($key)) {
        $value = $PSBoundParameters[$key]
        if ([string]::IsNullOrWhiteSpace($value)) { throw "Empty path: $key" }
        if ($value.Contains('"')) { throw "Invalid path (embedded quote): $key" }
        if ($value.Trim() -match '^[\\/]{2}|^[A-Za-z][A-Za-z0-9+.-]*://') { throw "Use local paths only: $key" }
        $resolved = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($value)
        if ($resolved -match '^[\\/]{2}') { throw "Use local paths only: $key" }
        if ($resolved.Contains('"')) { throw "Invalid path (embedded quote): $key" }
        # A final backslash can escape the closing native argument quote in PS 5.1.
        $trimmed = $resolved.TrimEnd('\', '/')
        if ($trimmed -match '^[A-Za-z]:$') { $resolved = $trimmed + '\' }
        elseif ($trimmed.Length -gt 0) { $resolved = $trimmed }
        $cli += @($paths[$key], $resolved)
    }
}
& $node $launcher @cli
exit $LASTEXITCODE
