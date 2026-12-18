[CmdletBinding()]
param(
    [int]$LotteryPort = 18888,
    [int]$Live2dPort = 5173,
    [string]$Live2dDir = "",
    [switch]$RebuildFrontend,
    [switch]$Offline,
    [switch]$CheckOnly,
    [switch]$NoOpen,
    [ValidateSet('auto', 'cpu')][string]$Inference,
    [string]$MirrorDir,
    [switch]$Rehearsal,
    [switch]$NoStudio,
    [switch]$NoBuild,
    [string]$DistDir,
    [string]$DataDir,
    [string]$CacheDir
)

$ErrorActionPreference = "Stop"
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
    # Ignore when invoked without an attached console handle.
}

$LotteryRoot = $PSScriptRoot
$Launcher = Join-Path $LotteryRoot "start-show.ps1"
if ([string]::IsNullOrWhiteSpace($Live2dDir)) {
    $Live2dRoot = Join-Path (Split-Path -Parent $LotteryRoot) "langcore-live2d-studio"
} else {
    $Live2dRoot = $Live2dDir
}

$forward = @{
    LotteryPort = $LotteryPort
}
if ($RebuildFrontend) { $forward['Rebuild'] = $true }
if ($Offline) { $forward['Offline'] = $true }
if ($CheckOnly) { $forward['CheckOnly'] = $true }
if ($PSBoundParameters.ContainsKey('Inference')) { $forward['Inference'] = $Inference }
if ($Rehearsal) { $forward['Rehearsal'] = $true }
if ($NoBuild) { $forward['NoBuild'] = $true }
if ($NoOpen) { $forward['NoOpen'] = $true }
foreach ($key in @('MirrorDir', 'DistDir', 'DataDir', 'CacheDir')) {
    if ($PSBoundParameters.ContainsKey($key)) { $forward[$key] = $PSBoundParameters[$key] }
}

if ($NoStudio) {
    $forward['NoStudio'] = $true
} else {
    $studioReady = (Test-Path -LiteralPath $Live2dRoot -PathType Container) -and
        (Test-Path -LiteralPath (Join-Path $Live2dRoot "package.json") -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $Live2dRoot "config\vite.config.ts") -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $Live2dRoot "node_modules\vite\package.json") -PathType Leaf)

    if ($studioReady) {
        $forward['StudioPort'] = $Live2dPort
        $forward['StudioDir'] = $Live2dRoot
    } else {
        Write-Host "[start-with-aimc] 未找到可用相鄰 langcore-live2d-studio 目錄 ($Live2dRoot)，將以 -NoStudio 備援模式委派啟動。" -ForegroundColor DarkYellow
        $forward['NoStudio'] = $true
    }
}

& $Launcher @forward
exit $LASTEXITCODE
