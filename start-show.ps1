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
    [switch]$NoVoice,
    [Alias('RebuildFrontend')][switch]$Rebuild,
    [switch]$NoBuild,
    [Alias('Port')][int]$LotteryPort = 18888,
    [Alias('Live2dPort')][int]$StudioPort = 5173,
    [int]$VoicePort = 19982,
    [Alias('Live2dDir')][string]$StudioDir,
    [string]$VoicePython,
    [Alias('Profile', 'VoiceProfiles')][string]$Profiles,
    [string]$DataDir,
    [string]$CacheDir,
    [string]$MirrorDir,
    [string]$RehearsalDir,
    [string]$DistDir,
    [ValidateSet('auto', 'cpu')][string]$Inference,
    [string]$MeanvcModels,
    [string]$MeanvcAnchors,
    [string]$MeanvcSteps,
    [string]$VoiceEngine
)

$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'server\scripts\startShow.cjs'
$node = (Get-Command -Name node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$cli = @('--lottery-port', "$LotteryPort", '--studio-port', "$StudioPort", '--voice-port', "$VoicePort")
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
if ($NoVoice) { $cli += '--no-voice' }
if ($Rebuild) { $cli += '--rebuild' }
if ($NoBuild) { $cli += '--no-build' }
if ($PSBoundParameters.ContainsKey('Inference')) {
    $cli += @('--inference', $Inference)
}
if ($PSBoundParameters.ContainsKey('VoiceEngine')) {
    if ([string]::IsNullOrWhiteSpace($VoiceEngine)) { throw "Empty VoiceEngine" }
    if ($VoiceEngine.Contains('"')) { throw "Invalid VoiceEngine (embedded quote)" }
    $cli += @('--voice-engine', $VoiceEngine)
}
if ($PSBoundParameters.ContainsKey('MeanvcSteps')) {
    if ([string]::IsNullOrWhiteSpace($MeanvcSteps)) { throw "Empty MeanvcSteps" }
    if ($MeanvcSteps.Contains('"')) { throw "Invalid MeanvcSteps (embedded quote)" }
    $cli += @('--meanvc-steps', $MeanvcSteps)
}
$paths = @{
    MeanvcModels = '--meanvc-models'
    MeanvcAnchors = '--meanvc-anchors'
    StudioDir = '--studio-dir'
    VoicePython = '--voice-python'
    Profiles = '--profiles'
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
