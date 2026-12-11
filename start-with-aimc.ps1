param(
  [int]$LotteryPort = 18888,
  [int]$Live2dPort = 5173,
  [switch]$RebuildFrontend
)

$ErrorActionPreference = "Stop"
$LotteryRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$Live2dRoot = Join-Path (Split-Path -Parent $LotteryRoot) "langcore-live2d-studio"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host " 百農社／華御結 年會抽獎舞台 + 3D 飯糰 AI MC 雙系統啟動器" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

$distIndex = Join-Path $LotteryRoot "product\dist\index.html"
if ($RebuildFrontend -or -not (Test-Path $distIndex)) {
  Write-Host "[1/3] 正在打包最新抽獎舞台與控台前端 (Webpack Production)..." -ForegroundColor Yellow
  Push-Location $LotteryRoot
  npm --prefix product run build
  Pop-Location
}

$live2dProc = $null
if (Test-Path $Live2dRoot) {
  Write-Host "[2/3] 正在啟動相鄰 Live2D 引擎 ($Live2dRoot -> http://127.0.0.1:$Live2dPort)..." -ForegroundColor Green
  $live2dProc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c npm run dev -- --port $Live2dPort" -WorkingDirectory $Live2dRoot -PassThru
} else {
  Write-Host "[2/3] 未找到相鄰 langcore-live2d-studio 目錄，將以本地語音備援模式啟動。" -ForegroundColor DarkYellow
}

Write-Host "[3/3] 正在啟動抽獎與頒獎控台伺服器 (http://127.0.0.1:$LotteryPort)..." -ForegroundColor Green
Write-Host "  -> 投影主舞台 : http://127.0.0.1:$LotteryPort/" -ForegroundColor White
Write-Host "  -> 導播控台頁 : http://127.0.0.1:$LotteryPort/admin.html" -ForegroundColor White
Write-Host "  (按 Ctrl+C 可同時關閉兩個服務)" -ForegroundColor Gray

try {
  Push-Location (Join-Path $LotteryRoot "product\dist")
  $env:LIVE2D_STUDIO_URL = "http://127.0.0.1:$Live2dPort"
  node "..\..\server\index.js" $LotteryPort "n"
} finally {
  Pop-Location
  if ($live2dProc -and -not $live2dProc.HasExited) {
    Write-Host "正在關閉相鄰 Live2D 引擎服務..." -ForegroundColor Yellow
    Stop-Process -Id $live2dProc.Id -Force -ErrorAction SilentlyContinue
  }
}
