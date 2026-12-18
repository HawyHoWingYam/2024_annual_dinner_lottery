# A08 diagnostic probes only. No mirroring, recording or routing changes.
[CmdletBinding()]
param(
    [string]$Serial = '',
    [ValidatePattern('^[1-9]\d{2,3}x[1-9]\d{2,3}$')][string]$Resolution = '1280x720',
    [ValidateRange(1,240)][int]$Fps = 30,
    [ValidateRange(25,60)][double]$MaxTempC = 42.0,
    [ValidateRange(0,100)][int]$MinBatteryPct = 20,
    [ValidateRange(0,7200)][int]$SoakSeconds = 0,
    [ValidateRange(1,300)][int]$SampleIntervalSeconds = 15,
    [ValidateNotNullOrEmpty()][string]$AudioDevice = 'CABLE Input (VB-Audio Virtual Cable)',
    [ValidateSet('json','markdown','both')][string]$OutputFormat = 'json',
    [string]$JsonOut = '',
    [string]$MarkdownOut = '',
    [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
if ($CheckOnly -and ($JsonOut -or $MarkdownOut -or $SoakSeconds -gt 0)) {
    throw '-CheckOnly forbids file outputs and soak sampling.'
}
if ($Serial -and $Serial -notmatch '^[A-Za-z0-9._:-]+\z') { throw 'Invalid serial.' }
if ([string]::IsNullOrWhiteSpace($AudioDevice)) { throw 'Blank audio device.' }
foreach ($key in 'JsonOut','MarkdownOut') {
    if ($PSBoundParameters.ContainsKey($key) -and [string]::IsNullOrWhiteSpace($PSBoundParameters[$key])) {
        throw "Blank path for $key."
    }
}
$warnTempC = [Math]::Min(38.0, $MaxTempC - 2.0)
$checks = New-Object 'System.Collections.Generic.List[object]'
function Add-Check($Id, $Label, $Status, $Summary, $Remediation) {
    if ($Status -eq 'PASS') { $Remediation = '' }
    $checks.Add([ordered]@{ id=$Id; label=$Label; status=$Status; summary=$Summary; remediation=$Remediation })
}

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
function Start-ProbeProcess($File, [string[]]$Tokens, $Environment) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.FileName = $File
    foreach ($token in $Tokens) {
        if ($token -notmatch '^[A-Za-z0-9._:=-]+\z') { throw 'Invalid tool argument.' }
    }
    $info.Arguments = $Tokens -join ' '
    if ($File -match '\.(cmd|bat)$') {
        if ($File -match '["\r\n]') { throw 'Invalid tool path.' }
        $info.FileName = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
        $info.EnvironmentVariables['BRIDGE_BATCH'] = $File
        $info.Arguments = '/d /v:off /s /c ""%BRIDGE_BATCH%" ' + $info.Arguments + '"'
    }
    $info.EnvironmentVariables.Remove('SDL_AUDIODEVICE')
    foreach ($key in $Environment.Keys) { $info.EnvironmentVariables[$key] = $Environment[$key] }
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    return [System.Diagnostics.Process]::Start($info)
}

function Invoke-Probe($File, $Tokens, $Environment = @{}) {
    $proc = $null
    try {
        $proc = Start-ProbeProcess $File $Tokens $Environment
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
if ($env:XIAOMI_BRIDGE_OBS_VCAM_REGISTERED) {
    $registered = $env:XIAOMI_BRIDGE_OBS_VCAM_REGISTERED -eq 'true'
} else {
    $root = 'Registry::HKEY_CLASSES_ROOT\CLSID'
    $clsid = '{A3FCE0F5-3493-419F-958A-ABA1250EC20B}'
    $category = '{860BB310-5D01-11d0-BD3B-00A0C911CE86}'
    $registered = (Test-Path "$root\$clsid" -ErrorAction SilentlyContinue) -and
        (Test-Path "$root\$category\Instance\$clsid" -ErrorAction SilentlyContinue)
}
$childEnv = @{}
$listing = $null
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
}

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
}

if ($listing.ok) { $devices = @(Read-Devices $listing.stdout) }
$selection = 'none'
$selected = $null
if ($Serial) {
    $selected = $devices | Where-Object serial -ceq $Serial | Select-Object -First 1
    $selection = 'not-found'
    if ($selected) { $selection = 'explicit' }
} elseif ($devices.Count -eq 1) {
    $selected = $devices[0]
    $selection = 'auto-selected'
} elseif ($devices.Count -gt 1) { $selection = 'ambiguous' }
$id = $selected.serial
$authorized = [bool]$selected.authorized
function Read-Shell([string[]]$Tokens) {
    $result = Invoke-Probe $adb (@('-s',$id,'shell') + $Tokens)
    if ($result.ok) { return $result.stdout.Trim() }
}
$device = [ordered]@{
    selectionStatus=$selection; devices=$devices; serial=$id; state=$selected.state
    authorized=$authorized; model=$selected.model
}
$status = 'FAIL'
if ($authorized) {
    $status = 'PASS'
    $device.manufacturer = Read-Shell @('getprop','ro.product.manufacturer')
    $model = Read-Shell @('getprop','ro.product.model')
    if ($model) { $device.model = $model }
    $device.androidVersion = Read-Shell @('getprop','ro.build.version.release')
    $device.usbConfig = Read-Shell @('getprop','sys.usb.config')
}
$connection = "$selection $id $($selected.state)".Trim()
if (!$adb) { $connection = 'adb.exe not found' }
elseif (!$listing.ok) { $connection = 'adb devices failed: ' + ($listing.text -replace '\s+', ' ') }
elseif (!$devices.Count) { $connection = 'No ADB devices listed' }
Add-Check adb_connection 'ADB connection' $status $connection 'Install adb, connect and authorize one phone or select it with -Serial.'

function Read-Fields($Text) {
    $fields = @{}
    foreach ($line in ($Text -split '\r?\n')) {
        if ($line -match '^\s*([\w ]+?)\s*[:=]\s*(.+?)\s*$') {
            $key = $Matches[1]
            $value = $Matches[2]
            if ($value -in 'true','false') { $value = $value -eq 'true' }
            elseif ($value -match '^-?\d+$') { $value = $value -as [int] }
            $fields[$key] = $value
        }
    }
    return $fields
}
function Read-Battery {
    $b = Read-Fields (Read-Shell @('dumpsys','battery'))
    $states = @{2='Charging';3='Discharging';4='Not charging';5='Full'}
    $health = @{2='Good';3='Overheat';4='Dead';5='Over voltage';6='Failure';7='Cold'}
    $pct = $temp = $null
    if ($b.level -is [int] -and $b.scale -is [int] -and $b.scale -gt 0) {
        $pct = [Math]::Round(($b.level * 100.0) / $b.scale, 1)
    }
    if ($b.temperature -is [int]) { $temp = [Math]::Round($b.temperature / 10.0, 1) }
    return [ordered]@{
        acPowered=$b.'AC powered'; usbPowered=$b.'USB powered'; wirelessPowered=$b.'Wireless powered'
        maxChargingCurrentUa=$b.'Max charging current'; maxChargingVoltageUv=$b.'Max charging voltage'
        status=$b.status; statusLabel=$states[[int]($b.status -as [int])]
        health=$b.health; healthLabel=$health[[int]($b.health -as [int])]
        level=$b.level; scale=$b.scale; levelPct=$pct; voltageMv=$b.voltage
        temperatureC=$temp; technology=$b.technology
        readable=($null -ne $temp -and $null -ne $pct -and $b.health -is [int])
    }
}
function Read-Usb {
    $u = Read-Fields (Read-Shell @('dumpsys','usb'))
    $wired = $id -notmatch '^\S+:\d+\z|_adb-tls-connect|^emulator-'
    return [ordered]@{
        isUsbTransport=$wired; connected=$u.connected; configured=$u.configured
        kernelState=$u.kernel_state; hostConnected=$u.host_connected
        stable=($wired -and $u.connected -is [bool] -and $u.connected -and $u.configured -is [bool] -and $u.configured)
    }
}
$battery = $usb = $null
$usbStatus = $batteryStatus = 'FAIL'
$usbDetail = $batteryDetail = 'Authorized device unavailable'
if ($authorized) {
    $battery = Read-Battery
    $usb = Read-Usb
    $usbDetail = "USB transport=$($usb.isUsbTransport), connected=$($usb.connected), configured=$($usb.configured), USB powered=$($battery.usbPowered), AC powered=$($battery.acPowered)"
    if ($usb.stable) {
        $usbStatus = 'PASS'
        if (!$battery.usbPowered -and !$battery.acPowered) {
            $usbStatus = 'WARN'
            $usbDetail += ' (may drain during soak)'
        }
    }
    $batteryDetail = "$($battery.temperatureC) C, $($battery.levelPct)%, $($battery.healthLabel) $($battery.statusLabel)"
    if (!$battery.readable) { $batteryDetail = 'Unreadable battery telemetry' }
    elseif ($battery.temperatureC -le $MaxTempC -and $battery.health -notin 3,4,5,6 -and $battery.levelPct -ge $MinBatteryPct) {
        $batteryStatus = 'PASS'
        if ($battery.temperatureC -gt $warnTempC -or $battery.health -eq 7) { $batteryStatus = 'WARN' }
    }
}
Add-Check usb_link 'USB link and power' $usbStatus $usbDetail 'Use a powered USB data port and cable with wired ADB.'
Add-Check battery_thermal 'Battery and temperature' $batteryStatus $batteryDetail 'Check battery health, charge level and temperature before use.'

function Read-Cameras($Text) {
    $cam = $null
    foreach ($line in ($Text -split '\r?\n')) {
        if ($line -match '--camera-id=') {
            $cam = $null
            $high = $false
            if ($line -match '--camera-id=(\S+)\s+\((\w+),\s*(\d+x\d+),\s*fps=\{([^}]*)\}') {
                $cam = [ordered]@{
                    id=$Matches[1]; facing=$Matches[2]; maxSize=$Matches[3]
                    fps=@([regex]::Matches($Matches[4],'\d+') | ForEach-Object { [int]$_.Value })
                    sizes=@(); highSpeedSizes=@()
                }
                $cam
            }
        } elseif ($line -match 'High speed capture') { $high = $true }
        elseif ($cam -and $line -match '^\s*(?:INFO:\s*)?-\s*(\d+x\d+)(.*)$') {
            if ($high -or $Matches[2].Trim()) { $cam.highSpeedSizes += $Matches[1] }
            else { $cam.sizes += $Matches[1] }
        }
    }
}
$entries = @()
if ($authorized -and $scrcpy) {
    $scan = Invoke-Probe $scrcpy @('-s',$id,'--list-cameras','--list-camera-sizes') $childEnv
    if ($scan.ok) { $entries = @(Read-Cameras $scan.text) }
}
$cameras = [ordered]@{ entries=$entries }
$missing = @()
foreach ($face in 'front','back') {
    $ids = @($entries | Where-Object {
        $_.facing -eq $face -and $_.sizes -contains $Resolution -and $_.fps -contains $Fps
    } | ForEach-Object { $_.id })
    $cameras[$face+'CameraIds'] = $ids
    $cameras[$face+'Supported'] = $ids.Count -gt 0
    if (!$ids.Count) { $missing += $face }
}
$target = "$Resolution@$($Fps)fps"
$status = 'PASS'
$detail = "$target front and back"
if ($missing.Count) { $status = 'FAIL'; $detail = "$target unavailable for $($missing -join ', ')" }
Add-Check camera_720p30_front_back 'Standard camera modes' $status $detail 'Check scrcpy installation, authorization and standard sizes and frame rates for both lenses.'


$endpoints = @(Get-AudioDevices)
$formats = Get-VbCableFormats
$ok = @($endpoints | Where-Object { $_.status -eq 'OK' })
$cable = @($ok | Where-Object { $_.name -like '*VB-Audio Virtual Cable*' }).Count -gt 0
$found = @($ok | Where-Object { $_.name -eq $AudioDevice -and $_.kind -ne 'driver' }).Count -gt 0
$legacy = $sdlMajor -eq 2 -and $scrcpyMajor -lt 3
$route = 'windows-volume-mixer'
if ($legacy) { $route = 'sdl-audiodevice' }
$mixer = "Windows Settings -> System -> Sound -> Volume mixer -> Apps -> scrcpy.exe -> $AudioDevice"
$render = $formats.cableInput.sampleRateHz
$capture = $formats.cableOutput.sampleRateHz
$mismatch = ($null -ne $render -and $render -ne 48000) -or ($null -ne $capture -and $capture -ne 48000)
$audio = [ordered]@{
    devices=$endpoints; vbCableInstalled=$cable; targetDeviceFound=$found
    routingMethod=$route; sdlAudioDeviceSupported=$legacy; volumeMixerInstruction=$mixer
    cableInputFormat=$formats.cableInput; cableOutputFormat=$formats.cableOutput; sampleRateMismatch=$mismatch
}
$status = 'PASS'
$detail = "CABLE Input=$render Hz, CABLE Output=$capture Hz"
if (!$cable -or !$found) {
    $status = 'FAIL'
    $detail = "Cannot confirm $AudioDevice is OK. $detail"
}
elseif ($mismatch) { $status = 'FAIL' }
elseif (!$render -or !$capture) { $status = 'WARN'; $detail = 'Unreadable format(s), verify manually' }
Add-Check vb_cable_48khz 'VB-Cable alignment' $status $detail "Enable VB-Cable and set BOTH CABLE Input and CABLE Output to 48000 Hz, 24-bit. Route via $mixer."

$status = 'FAIL'
if ($obs -and $dll -and $registered) { $status = 'PASS' }
Add-Check obs_virtualcam 'OBS Virtual Camera' $status "OBS=$([bool]$obs), DLL=$([bool]$dll), registered=$registered" 'Repair OBS installation and run virtualcam-install.bat if unregistered.'
$tools = [ordered]@{
    adb=@{ found=[bool]$adb; path=$adb }
    scrcpy=@{ found=[bool]$scrcpy; path=$scrcpy; version=$version; sdlVersion=$sdlVersion }
    obs=@{ found=[bool]$obs; path=$obs; virtualCamDllFound=[bool]$dll; virtualCamDllPath=$dll; virtualCamRegistered=$registered }
}

$soak = [ordered]@{ enabled=$false; status='SKIPPED'; samples=@() }
if ($SoakSeconds -gt 0 -and $authorized) {
    $count = [Math]::Max(2, [int][Math]::Floor($SoakSeconds / $SampleIntervalSeconds) + 1)
    $sleepMs = $env:XIAOMI_BRIDGE_SOAK_SLEEP_MS -as [int]
    if ($sleepMs -le 0) { $sleepMs = $SampleIntervalSeconds * 1000 }
    $online = $true
    $b = $battery
    $u = $usb
    $disconnects = $drops = $unreadable = 0
    $samples = @(for ($i=0; $i -lt $count; $i++) {
        if ($i) {
            Start-Sleep -Milliseconds $sleepMs
            $listing = Invoke-Probe $adb @('devices','-l')
            $online = $listing.ok -and @(Read-Devices $listing.stdout | Where-Object {
                $_.serial -ceq $id -and $_.authorized
            }).Count -gt 0
            $b = $u = $null
            if ($online) {
                $b = Read-Battery
                $u = Read-Usb
            }
        }
        if (!$online) { $disconnects++ }
        elseif (!$u.stable) { $drops++ }
        if (!$b.readable) { $unreadable++ }
        [pscustomobject]@{
            timestampUtc=[DateTime]::UtcNow.ToString('o'); adbConnected=$online
            usbConnected=$u.connected; usbConfigured=$u.configured; usbPowered=$b.usbPowered
            temperatureC=$b.temperatureC; batteryPct=$b.levelPct
        }
    })
    $temps = $samples | Where-Object { $null -ne $_.temperatureC } | Measure-Object temperatureC -Minimum -Maximum
    $levels = $samples | Where-Object { $null -ne $_.batteryPct } | Measure-Object batteryPct -Minimum
    $first = $samples[0]
    $last = $samples[-1]
    $passed = !$disconnects -and !$drops -and !$unreadable -and $temps.Maximum -le $MaxTempC -and $levels.Minimum -ge $MinBatteryPct
    $status = 'FAIL'
    if ($passed) { $status = 'PASS' }
    $soak = [ordered]@{
        enabled=$true; status=$status; passed=$passed; samples=$samples; sampleCount=$samples.Count
        disconnectCount=$disconnects; usbDropCount=$drops; unreadableCount=$unreadable
        minTempC=$temps.Minimum; maxTempC=$temps.Maximum; minBatteryPct=$levels.Minimum
        startBatteryPct=$first.batteryPct; endBatteryPct=$last.batteryPct
        tempDeltaC=$null; batteryDeltaPct=$null
    }
    if ($null -ne $first.temperatureC -and $null -ne $last.temperatureC) {
        $soak.tempDeltaC = [Math]::Round($last.temperatureC - $first.temperatureC,1)
    }
    if ($null -ne $first.batteryPct -and $null -ne $last.batteryPct) {
        $soak.batteryDeltaPct = [Math]::Round($last.batteryPct - $first.batteryPct,1)
    }
    Add-Check soak_stability 'Soak stability' $status "$count samples, $disconnects disconnects, $drops USB drops, peak $($temps.Maximum) C, minimum $($levels.Minimum)%" 'Inspect sample gaps, USB stability, cooling and power, then repeat soak.'
}

$issues = @($checks | Where-Object { $_.status -eq 'FAIL' } | ForEach-Object { $_.summary })
$warnings = @($checks | Where-Object { $_.status -eq 'WARN' } | ForEach-Object { $_.summary })
$qualified = !$issues.Count
$verdict = 'NOT_QUALIFIED'
if ($qualified) { $verdict = 'QUALIFIED' }
$mode = 'Single shot'
if ($CheckOnly) { $mode = 'CheckOnly' }
elseif ($SoakSeconds) { $mode = "Soak ($SoakSeconds s): $($soak.status)" }
$timestamp = [DateTime]::UtcNow.ToString('o')
$lines = @(
    '## A08 Xiaomi 13 Ultra Qualification & Soak Report (Issue #7 / #8)'
    ''
    "- Verdict: $verdict"
    "- Mode: $mode"
    "- TimestampUtc: $timestamp"
    "- Device: $id $($device.manufacturer) $($device.model)"
    "- Target: $target"
    "- MaxTempC: $MaxTempC"
    "- MinBatteryPct: $MinBatteryPct"
    ''
    '### Checklist'
    foreach ($c in $checks) {
        if ($c.status -eq 'PASS') { "- [x] **$($c.id)**: $($c.summary)" }
        else { "- [ ] **$($c.id)** ($($c.status)): $($c.summary)" }
    }
    ''
    '| Check | Status | Details |'
    '| --- | --- | --- |'
    foreach ($c in $checks) { "| $($c.label) | $($c.status) | $($c.summary.Replace('|','\|')) |" }
    ''
    if ($soak.enabled) {
        '### Soak telemetry'
        "- Temperature: $($soak.minTempC) to $($soak.maxTempC) C (delta $($soak.tempDeltaC) C)"
        "- Battery: $($soak.startBatteryPct)% to $($soak.endBatteryPct)% (delta $($soak.batteryDeltaPct) points)"
        "- Disconnects: $disconnects, USB drops: $drops, missing battery readings: $unreadable"
        ''
    }
    '### Operator guardrails'
    '- scrcpy 5.0.1 (SDL3.dll) treats SDL_AUDIODEVICE as a no-op. Use Windows Volume Mixer.'
    "- $mixer"
    '- Align both VB-Cable endpoints to 48000 Hz, 24-bit.'
    '- **Desk rehearsal only**. Formal show day requires a close-talking wired headset mic.'
    if ($issues.Count -or $warnings.Count) {
        ''
        '### Action items'
        foreach ($c in $checks) { if ($c.remediation) { "- $($c.id): $($c.remediation)" } }
    }
)
$markdown = ($lines -join [Environment]::NewLine) -replace '[^\x00-\x7F]', '?'
$report = [ordered]@{
    event='a08-qualification'; qualified=$qualified; verdict=$verdict; readOnly=[bool]$CheckOnly
    timestampUtc=$timestamp; platform='win32'; powershellVersion=$PSVersionTable.PSVersion.ToString()
    config=@{ serial=$Serial; resolution=$Resolution; fps=$Fps; maxTempC=$MaxTempC; warnTempC=$warnTempC
        minBatteryPct=$MinBatteryPct; soakSeconds=$SoakSeconds; sampleIntervalSeconds=$SampleIntervalSeconds; audioDevice=$AudioDevice }
    device=$device; usb=$usb; battery=$battery; tools=$tools; cameras=$cameras; audio=$audio; soak=$soak
    checks=$checks.ToArray(); warnings=$warnings; issues=$issues; markdownReport=$markdown
}
$json = ConvertTo-Json -InputObject $report -Depth 10
function Write-Report($Path, $Content) {
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($full))
    [IO.File]::WriteAllText($full,$Content,(New-Object System.Text.UTF8Encoding($false)))
}
if (!$CheckOnly) {
    if ($JsonOut) { Write-Report $JsonOut $json }
    if ($MarkdownOut) { Write-Report $MarkdownOut $markdown }
}
switch ($OutputFormat) {
    json { $json }
    markdown { $markdown }
    both { $markdown; ''; '---'; ''; '```json'; $json; '```' }
}
if ($qualified) { exit 0 }
exit 1
