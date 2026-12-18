[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$CheckVoicePacks,
    [ValidateSet('both', 'json', 'markdown')][string]$Format = 'both',
    [ValidateSet('auto', 'cpu')][string]$Inference = 'auto',
    [string]$DistDir = '',
    [string]$DataDir = '',
    [string]$CacheDir = '',
    [string]$MirrorDir = '',
    [string]$InteractionDataDir = '',
    [switch]$IncludeXiaomi,
    [switch]$XiaomiWithMic,
    [string]$XiaomiSerial = '',
    [switch]$NoStudio,
    [switch]$NoVoice,
    [string]$VoiceEngine = '',
    [string]$VoicePython = '',
    [string]$Profiles = '',
    [string]$StudioDir = '',
    [ValidateRange(0, 100000)][double]$MinFreeDiskGb = 2
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$RepoRoot = if ($env:SHOW_PREFLIGHT_REPO_ROOT) {
    [IO.Path]::GetFullPath($env:SHOW_PREFLIGHT_REPO_ROOT)
} else { Split-Path -Parent $PSScriptRoot }
if (!$DistDir.Trim()) { $DistDir = Join-Path $RepoRoot 'product\dist' }
if (!$DataDir.Trim()) { $DataDir = Join-Path $RepoRoot 'server\data' }
if (!$CacheDir.Trim()) { $CacheDir = Join-Path $RepoRoot 'server\cache' }
if (!$InteractionDataDir.Trim()) { $InteractionDataDir = $env:INTERACTION_DATA_DIR }
if ([string]::IsNullOrWhiteSpace($InteractionDataDir)) {
    $InteractionDataDir = Join-Path $env:LOCALAPPDATA 'HanaMusubiInteractionData'
}

function Find-Application($Name, $Override) {
    if ($Override) {
        if ($Override -ne '__NONE__' -and [IO.File]::Exists($Override)) { return $Override }
        return
    }
    (Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
$node = Find-Application 'node' $env:SHOW_PREFLIGHT_NODE
$smi = Find-Application 'nvidia-smi' $env:SHOW_PREFLIGHT_NVIDIA_SMI
$psExe = Join-Path $PSHOME 'powershell.exe'
$psFlags = @('-NoProfile', '-NonInteractive', '-File')

function ConvertTo-Win32Argument([string]$Value) {
    # Double runs of backslashes before embedded quotes and the closing quote.
    '"' + (($Value -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
}

function Invoke-Probe($Exe, [string[]]$Arguments, $TimeoutMs, [switch]$GpuQuery) {
    $process = [Diagnostics.Process]::new()
    try {
        $info = $process.StartInfo
        $info.FileName = $Exe
        $info.Arguments = ($Arguments | ForEach-Object { ConvertTo-Win32Argument $_ }) -join ' '
        if ($GpuQuery -and $Exe -match '\.(cmd|bat)$') {
            # Only fixed GPU flags reach cmd. Expand the quoted path once.
            if ($Exe -match '["\r\n]') { throw 'Invalid GPU command path' }
            $info.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
            $info.EnvironmentVariables['PREFLIGHT_GPU_CMD'] = $Exe
            $info.Arguments = '/d /v:off /s /c ""%PREFLIGHT_GPU_CMD%" ' + ($Arguments -join ' ') + '"'
        }
        $info.UseShellExecute = $false
        $info.EnvironmentVariables['PYTHONDONTWRITEBYTECODE'] = '1'
        $info.EnvironmentVariables.Remove('NODE_COMPILE_CACHE')
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = [Text.Encoding]::UTF8
        $info.StandardErrorEncoding = [Text.Encoding]::UTF8
        $null = $process.Start()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit($TimeoutMs)) {
            $process.Kill()
            throw "Probe timed out after $TimeoutMs ms"
        }
        if (![Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout, $stderr), 3000)) {
            throw 'Probe output timed out'
        }
        return @{ code = $process.ExitCode; output = $stdout.Result; stderr = $stderr.Result }
    } finally { $process.Dispose() }
}

function ConvertFrom-JsonOutput([string]$OutputText) {
    $raw = $OutputText.Trim()
    try { $value = ConvertFrom-Json -InputObject $raw }
    catch {
        $raw = $raw -split '\r?\n' | Where-Object { $_ -match '^\s*\{.*\}\s*$' } | Select-Object -Last 1
        if (!$raw) { throw 'Invalid JSON output' }
        $value = ConvertFrom-Json -InputObject $raw
    }
    if (!$raw.TrimStart().StartsWith('{') -or $null -eq $value) { throw 'Expected a JSON object' }
    return $value
}

function Invoke-Status($Path, $Flags, $TimeoutMs, [switch]$PowerShell) {
    if (![IO.File]::Exists($Path)) { throw "Missing script: $Path" }
    if ($PowerShell) {
        $result = Invoke-Probe $psExe ($psFlags + $Path + $Flags) $TimeoutMs
    } else {
        if (!$node) { throw 'Node executable missing' }
        $result = Invoke-Probe $node (@($Path) + $Flags) $TimeoutMs
    }
    try { $json = ConvertFrom-JsonOutput $result.output }
    catch { throw "Invalid JSON output (exit $($result.code))" }
    if ($result.code -ne 0) { throw "Exit $($result.code): $($json.reason) $($json.issues -join ', ')" }
    return $json
}

# Each probe fills its own record. Continue after errors to report all blockers.
function Invoke-Check($Summary, [scriptblock]$Probe) {
    $check = [ordered]@{
        status = 'PASS'; ok = $true; summary = $Summary
        warnings = @(); errors = @(); details = $null
    }
    try { & $Probe $check }
    catch { $check.errors += $_.Exception.Message }
    if ($check.errors.Count) {
        $check.ok = $false
        $check.status = 'FAIL'
        $check.summary = $check.errors[0]
    } elseif ($check.warnings.Count) {
        $check.status = 'WARN'
        $check.summary = $check.warnings[0]
    }
    return $check
}

$checks = [ordered]@{}
$launcherFlags = @('-Offline', '-CheckOnly', '-Inference', $Inference, '-DistDir', $DistDir)
if ($env:SHOW_PREFLIGHT_REPO_ROOT -or $PSBoundParameters.ContainsKey('DataDir') -or $PSBoundParameters.ContainsKey('CacheDir')) {
    $launcherFlags += @('-DataDir', $DataDir, '-CacheDir', $CacheDir)
}
foreach ($key in 'MirrorDir','VoiceEngine','VoicePython','Profiles','StudioDir') {
    if ($PSBoundParameters.ContainsKey($key)) { $launcherFlags += @("-$key", $PSBoundParameters[$key]) }
}
if ($NoStudio) { $launcherFlags += '-NoStudio' }
if ($NoVoice) { $launcherFlags += '-NoVoice' }

$checks.launcher = Invoke-Check 'Offline launcher check passed' {
    param($c)
    $j = Invoke-Status (Join-Path $RepoRoot 'start-show.ps1') $launcherFlags 150000 -PowerShell
    $c.details = $j
    if ($j.event -ne 'check') { throw "Expected launcher check event. $($j.reason)" }
    $data = $j.eventData
    if ($data.auditMatches -eq $false) { $c.warnings += 'Audit mismatch' }
    if ($data.auditPending -eq $true) { $c.warnings += 'Audit pending' }
    if ($data.backupMatches -eq $false) { $c.warnings += 'Backup mismatch' }
    if ($data.missingAwardVideoCount -gt 0) { $c.warnings += "Missing award videos: $($data.missingAwardVideoCount)" }
    if ($data.packs.rolesCoverage.allReady -eq $false) { $c.warnings += 'Roles coverage incomplete' }
    if ($data.packs.edgeCoverage.allReady -eq $false) { $c.warnings += 'Edge coverage incomplete' }
    if ($j.voice.cudaProbeOk -eq $false) { $c.warnings += 'CUDA voice probe failed' }
    if ($j.disk.lowSpace -eq $true) { $c.warnings += 'Launcher reports low disk space' }
}

$dirs = @('--data', $DataDir, '--cache', $CacheDir)
$checks.backup = Invoke-Check 'Backup status OK' {
    param($c)
    $j = Invoke-Status (Join-Path $RepoRoot 'server\scripts\eventBackup.cjs') (@('status') + $dirs) 30000
    $c.details = $j
    if (!$j.initial -and !$j.recoveryReady) {
        $c.warnings += "Backup recovery not ready (mirror: $($j.mirror), audit: $($j.audit))"
    }
}
$checks.recovery = Invoke-Check 'Lottery state consistent' {
    param($c)
    $j = Invoke-Status (Join-Path $RepoRoot 'server\scripts\recover-lottery.js') (@('--status') + $dirs) 30000
    $c.details = $j
    $bad = @('invalid','dataset-mismatch')
    if ($j.primary -in $bad -or ($j.primary -eq 'missing' -and ($j.backup -ne 'missing' -or $j.audit -ne 'missing'))) {
        $c.errors += "Primary state $($j.primary) (backup: $($j.backup), audit: $($j.audit))"
    }
    if ($j.cacheLocked) { $c.warnings += 'Cache locked' }
    if ($j.backup -in $bad) { $c.warnings += "Recovery backup $($j.backup)" }
    if ($j.audit -eq 'mismatch') { $c.warnings += 'Audit mismatch' }
}

$checks.voicePacks = Invoke-Check 'Voice packs ready' {
    param($c)
    $audioCacheDir = Join-Path $DataDir 'audio_cache'
    $packsDir = Join-Path $audioCacheDir 'packs'
    $packsDirExists = [IO.Directory]::Exists($packsDir)
    $voicePackScript = Join-Path $RepoRoot 'server\scripts\voice_pack.js'
    try {
        $statusJson = Invoke-Status $voicePackScript @('status', '--cache', $audioCacheDir) 30000
    } catch {
        # Keep localized CLI errors and paths out of operator messages.
        if (![IO.File]::Exists($voicePackScript)) { throw 'Missing script: voice_pack.js' }
        if (!$node) { throw 'Node executable missing' }
        throw 'Voice pack status failed (check voice_pack.js status and JSON output)'
    }
    $details = [ordered]@{
        audioCacheDir = $audioCacheDir
        packsDirExists = $packsDirExists
        deepVerify = [bool]$CheckVoicePacks
        status = $statusJson
        primary = [ordered]@{
            activeVersion = $statusJson.activeVersion
            previousVersion = $statusJson.previousVersion
            rolesCount = @($statusJson.roles).Count
            hasError = [bool]$statusJson.rolesError
            verified = $null; verify = $null
        }
        edge = [ordered]@{
            activeVersion = $statusJson.edgeVersion
            previousVersion = $statusJson.previousEdgeVersion
            rolesCount = @($statusJson.edgeRoles).Count
            hasError = [bool]$statusJson.edgeError
            verified = $null; verify = $null
        }
    }
    $c.details = $details
    if ($details.primary.hasError) {
        $c.errors += 'Primary roles voice pack index error (verify or rollback active pack)'
    }
    if ($details.edge.hasError) {
        $c.errors += 'Plan 3A edge voice pack index error (verify or rollback --edge pack)'
    }
    if (!$packsDirExists) {
        $c.warnings += 'Missing voice packs directory (audio_cache/packs); Plan 3A Shift+7 edge fallback unavailable'
    } elseif (!$details.edge.hasError -and [string]::IsNullOrWhiteSpace([string]$statusJson.edgeVersion)) {
        $c.warnings += 'Missing active Plan 3A --edge voice pack; Shift+7 audio fallback unavailable'
    }
    if (!$details.primary.hasError -and [string]::IsNullOrWhiteSpace([string]$statusJson.activeVersion)) {
        $c.warnings += 'No active primary roles voice pack installed'
    }

    $c.summary = "Voice packs ready (primary: $($statusJson.activeVersion), edge: $($statusJson.edgeVersion))"
    if ($CheckVoicePacks) {
        foreach ($channel in 'primary','edge') {
            $pack = $details[$channel]
            if ($pack.hasError -or [string]::IsNullOrWhiteSpace([string]$pack.activeVersion)) { continue }
            $flags = @('verify', '--cache', $audioCacheDir, '--data', $DataDir)
            $label = 'Primary'
            if ($channel -eq 'edge') {
                $flags += '--edge'
                $label = 'Plan 3A edge'
            }
            try {
                $pack.verify = Invoke-Status $voicePackScript $flags 60000
                $pack.verified = $true
            } catch {
                $pack.verified = $false
                $c.errors += "$label voice pack verification failed (check manifest and audio SHA-256)"
            }
        }
        if ($details.primary.verified -and $details.edge.verified) { $c.summary += ' (verified)' }
    }
}

function Find-Clip($Folder, $Basename) {
    foreach ($ext in '.wav','.mp3') {
        $file = [IO.FileInfo]::new([IO.Path]::Combine($Folder, $Basename + $ext))
        if ($file.Exists -and !($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $file.Length -gt 0) {
            return $true
        }
    }
    return $false
}

$checks.interaction = Invoke-Check 'All 13 interaction clips present' {
    param($c)
    $dir = [IO.Path]::GetFullPath($InteractionDataDir).TrimEnd('\') + '\'
    $root = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\') + '\'
    $audio = Join-Path $dir 'audio'
    $bundled = Join-Path $RepoRoot 'interaction\audio'
    $flags = [ordered]@{
        path = $dir; exists = [IO.Directory]::Exists($dir); hasConfig = $false
        hasRoster = $false; hasQuiz = $false; hasSecrets = $false; hasAudioDir = $false
    }
    $d = [ordered]@{
        dataDir = $flags; manifestCount = 0; expectedClips = 13; presentCount = 0
        missingClips = @(); presentClips = [ordered]@{ dataDir = 0; bundled = 0 }
    }
    $c.details = $d
    if ($dir.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Interaction data directory must be outside the repository'
    }
    $folder = [IO.DirectoryInfo]::new($dir)
    if ($folder.Attributes -ne -1 -and ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Interaction data directory is a reparse point'
    }
    if ([IO.File]::Exists($dir.TrimEnd('\'))) { throw 'Interaction data path is not a directory' }
    if ($flags.exists) {
        foreach ($name in 'Config','Roster','Quiz','Secrets') {
            $flags["has$name"] = [IO.File]::Exists((Join-Path $dir "$name.json"))
        }
        $flags.hasAudioDir = [IO.Directory]::Exists($audio)
    } else { $c.warnings += 'Interaction data directory missing' }

    $path = Join-Path $bundled 'manifest.json'
    if (![IO.File]::Exists($path)) { throw 'Missing audio manifest.json' }
    $raw = [IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false, $true))
    if (!$raw.TrimStart().StartsWith('[')) { throw 'Audio manifest must be an array' }
    $manifest = ConvertFrom-Json -InputObject $raw
    if ($manifest -isnot [array]) { throw 'Audio manifest must be an array' }
    $d.manifestCount = $manifest.Count
    if ($manifest.Count -ne 13) { $c.errors += "Expected 13 audio clips, found $($manifest.Count)" }
    foreach ($clip in $manifest) {
        if ($clip.basename -isnot [string] -or $clip.basename -cnotmatch '^[a-z0-9_]+\z') {
            $c.errors += 'Invalid clip basename'
        } elseif (Find-Clip $audio $clip.basename) {
            $d.presentClips.dataDir++
            $d.presentCount++
            continue
        } elseif (Find-Clip $bundled $clip.basename) {
            $d.presentClips.bundled++
            $d.presentCount++
            continue
        }
        $d.missingClips += $clip.id
    }
    if ($d.missingClips.Count) { $c.warnings += "Missing interaction clips: $($d.missingClips -join ', ')" }
}

$checks.xiaomi = Invoke-Check 'Xiaomi bridge ready' {
    param($c)
    if (!$IncludeXiaomi) {
        $c.status = 'SKIP'
        $c.summary = 'Skipped (pass -IncludeXiaomi to check Xiaomi bridge)'
        $c.details = [ordered]@{ enabled = $false }
        return
    }
    $flags = @('-CheckOnly')
    if ($XiaomiWithMic) { $flags += '-WithMic' }
    if ($XiaomiSerial) { $flags += @('-Serial', $XiaomiSerial) }
    $j = Invoke-Status (Join-Path $RepoRoot 'scripts\start-xiaomi-bridge.ps1') $flags 45000 -PowerShell
    $c.details = $j
    if ($true -ne $j.ready -or $j.ready -isnot [bool]) { $c.errors += "Bridge not ready. $($j.issues -join ', ')" }
    if ($j.audio.sampleRateMismatch) { $c.warnings += 'Audio sample rate mismatch' }
    if ($j.warnings.Count) { $c.warnings += $j.warnings }
}

$checks.system = Invoke-Check 'GPU and disk OK' {
    param($c)
    $gpu = [ordered]@{ available = $false; gpus = @() }
    $disk = [ordered]@{ drive = $null; freeGb = $null; totalGb = $null; minFreeGb = $MinFreeDiskGb; ok = $false }
    $c.details = [ordered]@{ gpu = $gpu; disk = $disk }
    if ($smi) {
        try {
            $query = @('--query-gpu=name,driver_version,memory.total,memory.free','--format=csv,noheader,nounits')
            $result = Invoke-Probe $smi $query 15000 -GpuQuery
            if ($result.code -eq 0) {
                foreach ($row in ($result.output.Trim() -split '\r?\n' | ConvertFrom-Csv -Header name,driver,total,free)) {
                    if (!$row.name -or !$row.driver -or !$row.total -or !$row.free) { throw 'Incomplete GPU row' }
                    $gpu.gpus += [ordered]@{
                        name = $row.name.Trim(); driverVersion = $row.driver.Trim()
                        memoryTotalMb = [int]$row.total; memoryFreeMb = [int]$row.free
                    }
                }
                $gpu.available = $gpu.gpus.Count -gt 0
            }
        } catch { $gpu.gpus = @() }
    }
    if (!$gpu.available) { $c.warnings += 'nvidia-smi unavailable or failed; verify GPU driver if using CUDA voice' }
    try { $disk.drive = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($CacheDir)) }
    catch { $disk.drive = [IO.Path]::GetPathRoot($RepoRoot) }
    if ($env:SHOW_PREFLIGHT_FREE_GB) {
        $disk.freeGb = [double]$env:SHOW_PREFLIGHT_FREE_GB
    } else {
        $drive = [IO.DriveInfo]::new($disk.drive)
        $disk.freeGb = $drive.AvailableFreeSpace / 1GB
        $disk.totalGb = $drive.TotalSize / 1GB
    }
    $disk.ok = $disk.freeGb -ge $MinFreeDiskGb
    if (!$disk.ok) { $c.errors += "Low disk space: $($disk.freeGb) GB free, need $MinFreeDiskGb GB" }
}

$counts = [ordered]@{ pass = 0; warn = 0; fail = 0; skip = 0 }
$blockers = @()
$warnings = @()
$rows = @()
foreach ($name in $checks.Keys) {
    $item = $checks[$name]
    $counts[$item.status.ToLowerInvariant()]++
    foreach ($message in $item.errors) { $blockers += "$name - $message" }
    foreach ($message in $item.warnings) { $warnings += "$name - $message" }
    $summary = $item.summary -replace '[|\r\n]', ' '
    $rows += "| $name | $($item.status) | $summary |"
}
$verdict = if ($counts.fail) { 'NO-GO' } elseif ($counts.warn) { 'GO-WITH-WARNINGS' } else { 'GO' }
$timestamp = [DateTime]::UtcNow.ToString('o')
$hostName = [Uri]::EscapeDataString([string]$env:COMPUTERNAME)
$lines = @(
    "# Show-Day Preflight: $verdict"
    ''
    "Timestamp: $timestamp | ReadOnly: true | Inference: $Inference | IncludeXiaomi: $([bool]$IncludeXiaomi) | CheckVoicePacks: $([bool]$CheckVoicePacks) | Host: $hostName"
    ''
    '| Check | Status | Summary |'
    '| --- | --- | --- |'
) + $rows
if ($blockers.Count) {
    $lines += '', '## Blockers'
    foreach ($message in $blockers) { $lines += "- $message" }
}
if ($warnings.Count) {
    $lines += '', '## Warnings'
    foreach ($message in $warnings) { $lines += "- $message" }
}
$markdown = ($lines -join [Environment]::NewLine) -replace '[^\x00-\x7f]', '?'
$report = [ordered]@{
    event = 'show-day-preflight'; readOnly = $true; verdict = $verdict; ready = !$counts.fail
    timestamp = $timestamp; powershellVersion = $PSVersionTable.PSVersion.ToString()
    config = [ordered]@{
        repoRoot = $RepoRoot; distDir = $DistDir; dataDir = $DataDir; cacheDir = $CacheDir
        interactionDataDir = $InteractionDataDir; inference = $Inference
        includeXiaomi = [bool]$IncludeXiaomi; minFreeDiskGb = $MinFreeDiskGb
        checkVoicePacks = [bool]$CheckVoicePacks
    }
    counts = $counts; blockers = $blockers; warnings = $warnings; checks = $checks
}
if ($Format -ne 'json') { $markdown }
if ($Format -eq 'json') { $report.markdown = $markdown }
if ($Format -eq 'both') { ''; '```json' }
if ($Format -ne 'markdown') { ConvertTo-Json -InputObject $report -Depth 10 }
if ($Format -eq 'both') { '```' }
exit ([int](!$report.ready))
