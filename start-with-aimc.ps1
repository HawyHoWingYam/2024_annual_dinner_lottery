[CmdletBinding()]
param(
    [int]$LotteryPort = 18888,
    [int]$Live2dPort = 5173,
    [string]$Live2dDir = "",
    [switch]$RebuildFrontend,
    [switch]$Offline,
    [switch]$CheckOnly,
    [switch]$NoVoice,
    [ValidateSet('auto', 'cpu')][string]$Inference,
    [string]$VoicePython,
    [string]$VoiceEngine,
    [string]$Profiles,
    [string]$MeanvcModels,
    [string]$MeanvcAnchors,
    [string]$MeanvcSteps,
    [string]$MirrorDir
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
if ($PSBoundParameters.ContainsKey('MirrorDir')) { $forward['MirrorDir'] = $MirrorDir }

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

# taskkill needs WMI access on some Windows hosts. If that is denied, use
# one read-only process snapshot and stop only children of this live probe.
function Stop-ProbeDescendants([System.Diagnostics.Process]$Parent, $Children, [datetime]$SnapshotTime) {
    foreach ($childId in $Children[$Parent.Id]) {
        if ($Parent.HasExited) { return }
        try {
            $child = [System.Diagnostics.Process]::GetProcessById($childId)
            try {
                # Exclude reused IDs and processes created after the snapshot.
                if ($child.StartTime -lt $Parent.StartTime -or $child.StartTime -gt $SnapshotTime) { continue }
                Stop-ProbeDescendants $child $Children $SnapshotTime
                if (-not $child.HasExited) { $child.Kill() }
            } finally {
                $child.Dispose()
            }
        } catch {
            # A child can exit while we are walking the snapshot.
        }
    }
}

function Test-VoiceRuntime([string]$Python) {
    $probe = New-Object System.Diagnostics.Process
    try {
        if (-not (Test-Path -LiteralPath $Python -PathType Leaf)) { return $false }
        $probe.StartInfo.FileName = $Python
        $probe.StartInfo.Arguments = '-B -c "import numpy, onnxruntime, soundfile, websockets"'
        if ($VoiceEngine -eq 'rvc-cuda') {
            $probe.StartInfo.Arguments = '-B -c "import numpy, soundfile, websockets"'
        }
        $probe.StartInfo.UseShellExecute = $false
        $probe.StartInfo.CreateNoWindow = $true
        $probe.StartInfo.RedirectStandardOutput = $true
        $probe.StartInfo.RedirectStandardError = $true
        if (-not $probe.Start()) { return $false }
        $probe.BeginOutputReadLine()
        $probe.BeginErrorReadLine()
        if (-not $probe.WaitForExit(15000)) {
            # Windows PowerShell 5.1 lacks Process.Kill(entireProcessTree).
            $treeStopped = $false
            try {
                & "$env:SystemRoot\System32\taskkill.exe" /T /F /PID $probe.Id 2>$null | Out-Null
                $treeStopped = $LASTEXITCODE -eq 0
            } catch {
                $treeStopped = $false
            }
            if (-not $treeStopped -and -not $probe.HasExited) {
                try {
                    $snapshotTime = [datetime]::Now
                    $category = New-Object System.Diagnostics.PerformanceCounterCategory 'Process'
                    $snapshot = $category.ReadCategory()
                    $children = @{}
                    $idCounter = $snapshot['ID Process']
                    $parentCounter = $snapshot['Creating Process ID']
                    if ($null -ne $idCounter -and $null -ne $parentCounter) {
                        foreach ($name in $idCounter.Keys) {
                            $parentSample = $parentCounter[$name]
                            $idSample = $idCounter[$name]
                            if ($null -eq $parentSample -or $null -eq $idSample) { continue }
                            $parentId = [int]$parentSample.RawValue
                            $children[$parentId] += @([int]$idSample.RawValue)
                        }
                    }
                    Stop-ProbeDescendants $probe $children $snapshotTime
                } finally {
                    if (-not $probe.HasExited) { $probe.Kill() }
                }
            }
            return $false
        }
        return $probe.ExitCode -eq 0
    } catch {
        return $false
    } finally {
        $probe.Dispose()
    }
}

if ($PSBoundParameters.ContainsKey('VoicePython')) {
    if ([string]::IsNullOrWhiteSpace($VoicePython)) { throw "Empty path: VoicePython" }
    $resolvedVoicePython = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($VoicePython)
} else {
    $resolvedVoicePython = Join-Path $LotteryRoot "artifacts\mc-onnx\Scripts\python.exe"
}
if ($NoVoice -or -not (Test-VoiceRuntime $resolvedVoicePython)) {
    if (-not $NoVoice) {
        Write-Host "[start-with-aimc] 本機變聲環境不存在、套件載入失敗或逾時 ($resolvedVoicePython)，將以 -NoVoice 模式委派啟動。" -ForegroundColor Yellow
    }
    $forward['NoVoice'] = $true
} else {
    if ($PSBoundParameters.ContainsKey('VoicePython')) {
        $forward['VoicePython'] = $resolvedVoicePython
    }
    foreach ($key in @('VoiceEngine', 'Profiles', 'MeanvcModels', 'MeanvcAnchors', 'MeanvcSteps')) {
        if ($PSBoundParameters.ContainsKey($key)) { $forward[$key] = $PSBoundParameters[$key] }
    }
}

& $Launcher @forward
exit $LASTEXITCODE
