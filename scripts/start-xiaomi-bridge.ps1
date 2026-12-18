[CmdletBinding()]
param(
    [string]$Serial = '',
    [ValidateSet('front', 'back')][string]$CameraFacing = 'front',
    [ValidatePattern('^[1-9]\d{2,3}x[1-9]\d{2,3}$')][string]$Resolution = '1280x720',
    [ValidateRange(1, 240)][int]$Fps = 30,
    [switch]$NoObsLaunch,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
if ($Serial -and $Serial -notmatch '^[A-Za-z0-9._:-]+\z') { throw 'Invalid ADB serial.' }
$CameraFacing = $CameraFacing.ToLowerInvariant()
$Resolution = $Resolution.ToLowerInvariant()

function Find-FilePath([string]$Candidate) {
    if ($Candidate -and [IO.File]::Exists($Candidate)) {
        return [IO.Path]::GetFullPath($Candidate)
    }
}

function Find-ApplicationPath($Override, $Name, $Candidates) {
    if ($Override) { return Find-FilePath $Override }
    $app = Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($app) { return $app.Source }
    foreach ($candidate in $Candidates) {
        $file = Find-FilePath $candidate
        if ($file) { return $file }
    }
}

function Find-VirtualCam($ObsExe) {
    if ($env:XIAOMI_BRIDGE_OBS_VCAM_DLL) { return Find-FilePath $env:XIAOMI_BRIDGE_OBS_VCAM_DLL }
    $roots = @()
    if ($ObsExe) {
        $dir = [IO.Directory]::GetParent($ObsExe)
        if ($dir -and $dir.Parent -and $dir.Parent.Parent -and $dir.Parent.Parent.Parent) {
            $roots += $dir.Parent.Parent.FullName
        }
    }
    $roots += 'C:\Program Files\obs-studio'
    foreach ($root in ($roots | Select-Object -Unique)) {
        if (!(Test-Path -LiteralPath $root -PathType Container)) { continue }
        foreach ($layout in 'core\win-dshow\data', 'data\obs-plugins\win-dshow') {
            $dll = Find-FilePath (Join-Path $root "$layout\obs-virtualcam-module64.dll")
            if ($dll) { return $dll }
        }
        $dll = Get-ChildItem -LiteralPath $root -Filter obs-virtualcam-module64.dll -File -Recurse -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($dll) { return $dll.FullName }
    }
}

# Tool arguments are single, shell-safe tokens. Device names travel only in the environment.
function Start-BridgeProcess($File, [string[]]$Tokens, $Environment, [switch]$Capture, $Directory) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.FileName = $File
    foreach ($token in $Tokens) {
        if ($token -notmatch '^[A-Za-z0-9._:=-]+\z') { throw 'Invalid tool argument.' }
    }
    $info.Arguments = $Tokens -join ' '
    if ($File -match '\.(cmd|bat)$') {
        if ($File -match '["\r\n]') { throw 'Invalid batch tool path.' }
        $info.FileName = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
        $info.EnvironmentVariables['BRIDGE_BATCH'] = $File
        $info.Arguments = '/d /v:off /s /c ""%BRIDGE_BATCH%" ' + $info.Arguments + '"'
    }
    if ($Directory) { $info.WorkingDirectory = $Directory }
    foreach ($key in $Environment.Keys) { $info.EnvironmentVariables[$key] = $Environment[$key] }
    if ($Capture) {
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = [Text.Encoding]::UTF8
        $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    }
    return [System.Diagnostics.Process]::Start($info)
}

function Invoke-Probe($File, $Tokens, $Environment = @{}) {
    $proc = $null
    try {
        $proc = Start-BridgeProcess $File $Tokens $Environment -Capture
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit(20000)) {
            $proc.Kill()
            throw 'Probe timed out.'
        }
        if (!$stdout.Wait(2000) -or !$stderr.Wait(2000)) { throw 'Probe pipes timed out.' }
        return @{ ok = ($proc.ExitCode -eq 0); stdout = $stdout.Result
            text = ($stdout.Result + "`n" + $stderr.Result).Trim() }
    } catch {
        return @{ ok = $false; text = $_.Exception.Message }
    } finally {
        if ($proc) { $proc.Dispose() }
    }
}

function Read-Devices($OutputText) {
    $started = $false
    foreach ($line in ($OutputText -split '\r?\n')) {
        if ($line -match '^List of devices attached') { $started = $true; continue }
        if (!$started -or $line -notmatch '^([A-Za-z0-9._:-]+)\s+(\S+)') { continue }
        $id = $Matches[1]
        $state = $Matches[2]
        $fields = @{}
        foreach ($part in ($line -split '\s+')) {
            if ($part -match '^(\w+):(.+)$') { $fields[$Matches[1]] = $Matches[2] }
        }
        [ordered]@{
            serial = $id; state = $state; authorized = ($state -eq 'device')
            product = $fields.product; model = $fields.model; device = $fields.device
            transportId = $fields.transport_id
        }
    }
}

function Read-Cameras($OutputText) {
    foreach ($line in ($OutputText -split '\r?\n')) {
        if ($line -match '--camera-id=(\S+)\s+\((\w+),\s*(\d+x\d+)') {
            $id, $side, $size = $Matches[1], $Matches[2], $Matches[3]
            $rates = @()
            if ($line -match 'fps=\{([\d, ]+)\}') {
                $rates = [int[]]($Matches[1] -split ',\s*')
            }
            [ordered]@{ id = $id; facing = $side; maxSize = $size; fps = $rates }
        }
    }
}

$winget = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet'
$scrcpy = Find-ApplicationPath $env:XIAOMI_BRIDGE_SCRCPY_PATH 'scrcpy.exe' @(
    Join-Path $winget 'Links\scrcpy.exe'
)
if (!$scrcpy -and !$env:XIAOMI_BRIDGE_SCRCPY_PATH) {
    $scrcpy = Get-ChildItem -LiteralPath (Join-Path $winget 'Packages') -Directory -Filter 'Genymobile.scrcpy*' -ErrorAction SilentlyContinue |
        Get-ChildItem -Filter scrcpy.exe -File -Recurse -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
$adb = Find-ApplicationPath $env:XIAOMI_BRIDGE_ADB_PATH 'adb.exe' @(
    Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe'
    if ($scrcpy) { Join-Path (Split-Path -Parent $scrcpy) 'adb.exe' }
)
$obs = Find-ApplicationPath $env:XIAOMI_BRIDGE_OBS_PATH 'obs64.exe' @(
    "$env:ProgramFiles\obs-studio\bin\64bit\obs64.exe"
    'C:\Program Files\obs-studio\bin\64bit\obs64.exe'
    "${env:ProgramFiles(x86)}\obs-studio\bin\64bit\obs64.exe"
)
$dll = Find-VirtualCam $obs
$registered = Test-Path 'Registry::HKEY_CLASSES_ROOT\CLSID\{A3FCE0F5-3493-419F-958A-ABA1250EC20B}' -ErrorAction SilentlyContinue
$issues = @()
$childEnv = @{}
$devices = @()
if ($adb) {
    $childEnv.ADB = $adb
    # Start the daemon via ShellExecute so it cannot hold the caller's pipes open.
    if ($adb -notmatch '\.(cmd|bat)$' -and !(Get-Process -Name 'adb' -ErrorAction SilentlyContinue)) {
        $starter = $null
        try {
            $starter = Start-Process -FilePath $adb -ArgumentList 'start-server' -WindowStyle Hidden -PassThru
            if (!$starter.WaitForExit(15000)) { $starter.Kill() }
        } catch {
            # The devices probe below reports any remaining failure.
        } finally {
            if ($starter) { $starter.Dispose() }
        }
    }
    $listing = Invoke-Probe $adb @('devices', '-l')
    if ($listing.ok) { $devices = @(Read-Devices $listing.stdout) }
    else { $issues += "adb devices failed: $($listing.text)" }
} else { $issues += 'Install Android platform-tools (adb.exe).' }

$version = $null
$sdlVersion = $null
if ($scrcpy) {
    $probe = Invoke-Probe $scrcpy @('--version') $childEnv
    if ($probe.ok) {
        if ($probe.text -match 'scrcpy\s+(\d+)(?:\.\d+)*') {
            $version = $Matches[0]
        }
        if ($probe.text -match 'SDL:\s*([0-9.]+)') {
            $sdlVersion = $Matches[1]
        }
    }
} else { $issues += 'Install scrcpy.exe.' }

$selected = $null
if ($Serial) {
    $selected = $devices | Where-Object { $_.serial -ceq $Serial } | Select-Object -First 1
    if ($selected) { $selection = 'explicit' } else { $selection = 'not-found' }
} elseif ($devices.Count -eq 1) {
    $selected = $devices[0]
    $selection = 'auto-selected'
} elseif ($devices.Count) {
    $selection = 'ambiguous'
    $issues += 'Multiple ADB devices. Specify -Serial.'
} else { $selection = 'none' }
if (!$selected -and $selection -ne 'ambiguous') { $issues += "Connect the requested ADB device ($selection)." }
if ($selected -and !$selected.authorized) { $issues += 'Unlock phone and authorize USB debugging.' }

$cameras = @()
$checked = [bool]($scrcpy -and $selected.authorized)
$available = $false
if ($checked) {
    $scan = Invoke-Probe $scrcpy @('-s', $selected.serial, '--list-cameras') $childEnv
    if ($scan.ok) {
        $cameras = @(Read-Cameras $scan.text)
        $available = $cameras.facing -contains $CameraFacing
        if (!$available) { $issues += "No $CameraFacing camera reported." }
    } else { $issues += "Camera enumeration failed: $($scan.text)" }
}

if (!$NoObsLaunch) {
    if (!$obs) { $issues += 'Install OBS Studio (obs64.exe).' }
    if (!$dll) { $issues += 'Install the OBS Virtual Camera module.' }
}

$steps = @(
    '1. In OBS, add Window Capture and select Xiaomi-13U-Cam.'
    "2. Set the canvas to $Resolution and use Transform -> Fit to Screen."
    '3. Click Start Virtual Camera.'
    '4. Select OBS Virtual Camera in Live2D Studio / Admin Console.'
)

$serialArg = $selected.serial
if (!$serialArg) { $serialArg = $Serial }
$selector = @()
if ($serialArg) { $selector = @('-s', $serialArg) }
$plan = [ordered]@{
    camera = @{ path = $scrcpy; args = $selector + @('--video-source=camera',
        "--camera-facing=$CameraFacing", "--camera-size=$Resolution", "--camera-fps=$Fps",
        '--no-audio', '--window-title=Xiaomi-13U-Cam'); env = $childEnv }
    obs = $null
}
if (!$NoObsLaunch) {
    $plan.obs = @{ path = $obs; args = @(); env = @{}; workingDirectory = $(if ($obs) { Split-Path -Parent $obs }) }
}
$ready = $issues.Count -eq 0
if ($CheckOnly) {
    [ordered]@{
        event = 'check'; ready = $ready; readOnly = $true; platform = 'win32'
        powershellVersion = $PSVersionTable.PSVersion.ToString()
        config = @{
            serial = $Serial; serialSelected = $selected.serial; cameraFacing = $CameraFacing
            resolution = $Resolution; fps = $Fps
            noObsLaunch = [bool]$NoObsLaunch
        }
        tools = @{
            adb = @{ found = [bool]$adb; path = $adb }
            scrcpy = @{ found = [bool]$scrcpy; path = $scrcpy; version = $version; sdlVersion = $sdlVersion }
            obs = @{ found = [bool]$obs; path = $obs; virtualCamDllFound = [bool]$dll
                virtualCamDllPath = $dll; virtualCamRegistered = $registered }
        }
        adb = @{ found = [bool]$adb; commandOk = [bool]$listing.ok; devices = $devices
            selectedDevice = $selected; selectionStatus = $selection }
        cameras = @{ checked = $checked; commandOk = [bool]$scan.ok; facingAvailable = $available; entries = $cameras }
        plannedCommands = $plan; obsInstructions = $steps; issues = $issues
    } | ConvertTo-Json -Depth 8
    if ($ready) { exit 0 }
    exit 1
}
if (!$ready) {
    [Console]::Error.WriteLine("Bridge preflight failed: " + ($issues -join ' '))
    exit 1
}

foreach ($role in $plan.Keys) {
    $command = $plan[$role]
    if (!$command) { continue }
    if ($role -eq 'obs' -and !$env:XIAOMI_BRIDGE_OBS_PATH) {
        $existing = Get-Process -Name obs64 -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($existing) { "OBS already running (PID $($existing.Id))"; continue }
    }
    if ($role -eq 'obs' -and $command.path -notmatch '\.(cmd|bat)$') {
        $process = Start-Process -FilePath $command.path -WorkingDirectory $command.workingDirectory -PassThru
    } else {
        $process = Start-BridgeProcess $command.path $command.args $command.env -Directory $command.workingDirectory
    }
    "Started $role (PID $($process.Id))"
    $process.Dispose()
}
$steps
exit 0
