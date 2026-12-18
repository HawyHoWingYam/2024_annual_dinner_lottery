[CmdletBinding()]
param(
    [string]$Serial = '',
    [ValidateSet('front', 'back')][string]$CameraFacing = 'front',
    [ValidatePattern('^[1-9]\d{2,3}x[1-9]\d{2,3}$')][string]$Resolution = '1280x720',
    [ValidateRange(1, 240)][int]$Fps = 30,
    [switch]$WithMic,
    [ValidateNotNullOrEmpty()][string]$AudioDevice = 'CABLE Input (VB-Audio Virtual Cable)',
    [switch]$NoObsLaunch,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
if ($Serial -and $Serial -notmatch '^[A-Za-z0-9._:-]+\z') { throw 'Invalid ADB serial.' }
if ([string]::IsNullOrWhiteSpace($AudioDevice)) { throw 'AudioDevice cannot be blank.' }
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
    # Never inherit a caller's SDL routing preference in a non-mic child.
    $info.EnvironmentVariables.Remove('SDL_AUDIODEVICE')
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

function ConvertTo-AudioDevice($Name, $Status, $Kind) {
    if (![string]::IsNullOrWhiteSpace($Name)) {
        [ordered]@{ name = [string]$Name; status = [string]$Status; kind = [string]$Kind }
    }
}

function Get-AudioDevices {
    if ($env:XIAOMI_BRIDGE_AUDIO_JSON) {
        foreach ($item in (ConvertFrom-Json -InputObject $env:XIAOMI_BRIDGE_AUDIO_JSON)) {
            $kind = $item.kind
            if (!$kind) { $kind = 'endpoint' }
            ConvertTo-AudioDevice $item.name $item.status $kind
        }
        return
    }
    try {
        Get-PnpDevice -Class AudioEndpoint -ErrorAction SilentlyContinue -WarningAction SilentlyContinue |
            ForEach-Object { ConvertTo-AudioDevice $_.FriendlyName $_.Status 'endpoint' }
    } catch {}
    try {
        Get-CimInstance -ClassName Win32_SoundDevice -ErrorAction SilentlyContinue |
            ForEach-Object { ConvertTo-AudioDevice $_.Name $_.Status 'driver' }
    } catch {}
}

function Get-VbCableFormats {
    if ($env:XIAOMI_BRIDGE_AUDIO_FORMATS_JSON) {
        return ConvertFrom-Json -InputObject $env:XIAOMI_BRIDGE_AUDIO_FORMATS_JSON
    }
    if ($env:XIAOMI_BRIDGE_AUDIO_JSON) { return $null }

    $root = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio'
    $formats = @{}
    foreach ($flow in 'Render', 'Capture') {
        $key = 'cableInput'
        $expected = 'CABLE Input'
        if ($flow -eq 'Capture') { $key = 'cableOutput'; $expected = 'CABLE Output' }
        foreach ($endpoint in (Get-ChildItem -LiteralPath "$root\$flow" -ErrorAction SilentlyContinue)) {
            try {
                $props = Get-ItemProperty -LiteralPath ($endpoint.PSPath + '\Properties')
                $name = $props.'{a45c254e-df1c-4efd-8020-67d146a850e0},2'
                $adapter = $props.'{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
                if ($name -ne $expected -or $adapter -ne 'VB-Audio Virtual Cable') { continue }
                $fmt = $props.'{f19f064d-082c-4e27-bc73-6882a1bb8e4c},0'
                if ($fmt -isnot [byte[]] -or $fmt.Length -lt 24) { continue }
                $active = $endpoint.GetValue('DeviceState') -eq 1
                # The binary property has an 8-byte header before WAVEFORMATEX.
                $formats[$key] = [ordered]@{
                    name = $name; active = $active
                    channels = [BitConverter]::ToUInt16($fmt, 10)
                    sampleRateHz = [BitConverter]::ToUInt32($fmt, 12)
                    bitsPerSample = [BitConverter]::ToUInt16($fmt, 22)
                }
                if ($active) { break }
            } catch { continue }
        }
    }
    return $formats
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
$scrcpyMajor = 0
$sdlMajor = 0
if ($scrcpy) {
    $probe = Invoke-Probe $scrcpy @('--version') $childEnv
    if ($probe.ok) {
        if ($probe.text -match 'scrcpy\s+(\d+)(?:\.\d+)*') {
            $version = $Matches[0]
            $scrcpyMajor = [int]$Matches[1]
        }
        if ($probe.text -match 'SDL:\s*([0-9.]+)') {
            $sdlVersion = $Matches[1]
            $sdlMajor = [int]($sdlVersion.Split('.')[0])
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

$audioDevices = @(Get-AudioDevices)
$active = @($audioDevices | Where-Object { $_.status -eq 'OK' })
$cable = [bool]($active | Where-Object { $_.name -match 'VB-Audio Virtual Cable|CABLE (Input|Output)' })
$target = $active.name -contains $AudioDevice
if ($WithMic) {
    if (!$target) { $issues += "Audio device unavailable: $AudioDevice" }
    if (!$cable -and $AudioDevice -match 'VB-Audio|CABLE') { $issues += 'Install VB-Audio Virtual Cable.' }
}
if (!$NoObsLaunch) {
    if (!$obs) { $issues += 'Install OBS Studio (obs64.exe).' }
    if (!$dll) { $issues += 'Install the OBS Virtual Camera module.' }
}

$hints = @('Set Windows Sound playback CABLE Input and recording CABLE Output to 48000 Hz to match scrcpy Opus 48 kHz and browser WebAudio / voiceInput.js.')
$warnings = @('Acoustic feedback / howling risk with phone mic: use closed-back headphones and mute desk speakers/PA. For show day use a close-talking wired headset mic instead.')
$mixer = "Windows Settings -> System -> Sound -> Volume mixer -> Apps -> scrcpy.exe -> $AudioDevice"
$routing = 'windows-volume-mixer'
$supported = $false
if ($sdlMajor -ge 3 -or $scrcpyMajor -ge 3) {
    $build = $version
    if (!$build) { $build = 'scrcpy' }
    $warnings += "$build (SDL3.dll) ignores SDL_AUDIODEVICE (silent no-op) and opens the Windows default playback device unless routed per-app."
} elseif ($sdlMajor -eq 2) {
    $supported = $true
    $routing = 'sdl-audiodevice'
}
$hints += 'SDL_AUDIODEVICE is set only for the mic child as a legacy SDL2 fallback.'
$hints += "For phone mic audio, set this persistent per-app route once without changing the global PA default output: $mixer"

$formats = Get-VbCableFormats
$inRate = $formats.cableInput.sampleRateHz
$outRate = $formats.cableOutput.sampleRateHz
$mismatch = $null
if (($inRate -and $inRate -ne 48000) -or ($outRate -and $outRate -ne 48000)) {
    $mismatch = $true
    $detected = @()
    if ($inRate) { $detected += "CABLE Input=$inRate Hz" }
    if ($outRate) { $detected += "CABLE Output=$outRate Hz" }
    $warnings += "VB-Cable sample rate mismatch: $($detected -join ', '). Set both CABLE Input (Playback) and CABLE Output (Recording) under Properties -> Advanced to 48000 Hz, 24-bit to avoid 48 -> 44.1 -> 16 kHz double resampling."
} elseif ($inRate -and $outRate) {
    $mismatch = $false
}
$steps = @(
    '1. In OBS, add Window Capture and select Xiaomi-13U-Cam.'
    "2. Set the canvas to $Resolution and use Transform -> Fit to Screen."
    '3. Click Start Virtual Camera.'
    '4. Select OBS Virtual Camera in Live2D Studio / Admin Console.'
)
if ($WithMic) {
    if ($AudioDevice -eq 'CABLE Input (VB-Audio Virtual Cable)') {
        $steps += '5. Select CABLE Output (VB-Audio Virtual Cable) as the microphone.'
    } else { $steps += '5. Select the recording endpoint paired with your custom audio device.' }
}

$serialArg = $selected.serial
if (!$serialArg) { $serialArg = $Serial }
$selector = @()
if ($serialArg) { $selector = @('-s', $serialArg) }
$plan = [ordered]@{
    camera = @{ path = $scrcpy; args = $selector + @('--video-source=camera',
        "--camera-facing=$CameraFacing", "--camera-size=$Resolution", "--camera-fps=$Fps",
        '--no-audio', '--window-title=Xiaomi-13U-Cam'); env = $childEnv }
    mic = $null
    obs = $null
}
if ($WithMic) {
    $plan.mic = @{ path = $scrcpy; args = $selector + @('--no-video', '--audio-source=mic',
        '--audio-buffer=20', '--audio-output-buffer=5'); env = @{ ADB = $adb; SDL_AUDIODEVICE = $AudioDevice } }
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
            resolution = $Resolution; fps = $Fps; withMic = [bool]$WithMic
            audioDevice = $AudioDevice; noObsLaunch = [bool]$NoObsLaunch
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
        audio = @{
            vbCableInstalled = $cable; targetDeviceFound = $target; devices = $audioDevices
            routingMethod = $routing; sdlAudioDeviceSupported = $supported; volumeMixerInstruction = $mixer
            recommendedSampleRateHz = 48000; sampleRateMismatch = $mismatch
            cableInputFormat = $formats.cableInput; cableOutputFormat = $formats.cableOutput
        }
        plannedCommands = $plan; obsInstructions = $steps; hints = $hints; warnings = $warnings; issues = $issues
    } | ConvertTo-Json -Depth 8
    if ($ready) { exit 0 }
    exit 1
}
if (!$ready) {
    [Console]::Error.WriteLine("Bridge preflight failed: " + ($issues -join ' '))
    exit 1
}

if ($WithMic) { $warnings }
foreach ($role in $plan.Keys) {
    $command = $plan[$role]
    if (!$command) { continue }
    if ($role -eq 'obs' -and !$env:XIAOMI_BRIDGE_OBS_PATH) {
        $existing = Get-Process -Name obs64 -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($existing) { "OBS already running (PID $($existing.Id))"; continue }
    }
    if ($role -eq 'obs' -and $command.path -notmatch '\.(cmd|bat)$') {
        # ShellExecute has no child environment override in Windows PowerShell 5.1.
        $inherited = $env:SDL_AUDIODEVICE
        try {
            $env:SDL_AUDIODEVICE = $null
            $process = Start-Process -FilePath $command.path -WorkingDirectory $command.workingDirectory -PassThru
        } finally {
            $env:SDL_AUDIODEVICE = $inherited
        }
    } else {
        $process = Start-BridgeProcess $command.path $command.args $command.env -Directory $command.workingDirectory
    }
    "Started $role (PID $($process.Id))"
    $process.Dispose()
}
$steps
$hints
exit 0
