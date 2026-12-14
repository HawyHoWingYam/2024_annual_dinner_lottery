param(
  [int]$LotteryPort = 18888,
  [int]$Live2dPort = 5173,
  [string]$Live2dDir = "",
  [switch]$RebuildFrontend
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$LotteryRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($Live2dDir)) {
  $Live2dRoot = Join-Path (Split-Path -Parent $LotteryRoot) "langcore-live2d-studio"
} else {
  $Live2dRoot = $Live2dDir
}

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " 百農社／華御結 年會抽獎舞台 + 3D 飯糰 AI MC 雙系統啟動器" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

$distIndex = Join-Path $LotteryRoot "product\dist\index.html"
if ($RebuildFrontend -or -not (Test-Path $distIndex)) {
  Write-Host "[1/3] 正在打包最新抽獎舞台與控台前端 (Webpack Production)..." -ForegroundColor Yellow
  Push-Location $LotteryRoot
  try {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & npm --prefix product run build
    $buildExit = $LASTEXITCODE
    $ErrorActionPreference = $prevPref
    if ($buildExit -ne 0) {
      throw "Webpack 前端打包失敗 (exit code $buildExit)"
    }
  } finally {
    Pop-Location
  }
}

$live2dProc = $null
if (Test-Path $Live2dRoot) {
  Write-Host "[2/3] 正在啟動相鄰 Live2D 引擎 ($Live2dRoot -> http://127.0.0.1:$Live2dPort)..." -ForegroundColor Green
  $live2dProc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c npm run dev -- --host 127.0.0.1 --port $Live2dPort" -WorkingDirectory $Live2dRoot -PassThru

  # 等待 Live2D Agent Bridge 就緒（最多 12 秒），避免瀏覽器剛打開時短暫離線
  $ready = $false
  for ($i = 0; $i -lt 24; $i++) {
    if ($live2dProc.HasExited) { break }
    try {
      $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$Live2dPort/api/agent/status" -TimeoutSec 1 -ErrorAction Stop
      $ready = $true
      break
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if ($ready) {
    Write-Host "      -> Live2D 引擎與 Agent Bridge 已就緒！" -ForegroundColor Green
  } else {
    Write-Host "      -> Live2D 引擎仍在背景啟動中（稍後主舞台將自動偵測上線）。" -ForegroundColor DarkYellow
  }
} else {
  Write-Host "[2/3] 未找到相鄰 langcore-live2d-studio 目錄 ($Live2dRoot)，將以本地語音備援模式啟動。" -ForegroundColor DarkYellow
}

Write-Host "[3/3] 正在啟動抽獎與頒獎控台伺服器 (http://127.0.0.1:$LotteryPort)..." -ForegroundColor Green
Write-Host "  -> 投影主舞台 : http://127.0.0.1:$LotteryPort/" -ForegroundColor White
Write-Host "  -> 導播控台頁 : http://127.0.0.1:$LotteryPort/admin.html" -ForegroundColor White
Write-Host "  -> Live2D 副屏: http://127.0.0.1:$Live2dPort/?mode=pet&character=onigiri_mc&stage=1" -ForegroundColor DarkCyan
Write-Host "  (按 Ctrl+C 可同時關閉兩個服務)" -ForegroundColor Gray

Push-Location (Join-Path $LotteryRoot "product\dist")
try {
  $env:LIVE2D_STUDIO_URL = "http://127.0.0.1:$Live2dPort"
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & node "..\..\server\index.js" $LotteryPort "n"
  $ErrorActionPreference = $prevPref
} finally {
  Pop-Location
  if ($live2dProc -and -not $live2dProc.HasExited) {
    Write-Host "正在關閉相鄰 Live2D 引擎服務..." -ForegroundColor Yellow
    & taskkill /PID $live2dProc.Id /T /F 2>$null | Out-Null
  }
}