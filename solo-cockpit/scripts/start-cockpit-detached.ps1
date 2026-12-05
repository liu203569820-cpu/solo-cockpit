# 独立启动/优雅重启 solo-cockpit 指挥中心（彻底脱离任何 AI 对话后台任务生命周期，永不随聊天重启掉线）
param(
  [switch]$NoOpen,
  [switch]$Restart
)
$ErrorActionPreference = "Stop"
$env:NO_PROXY = "127.0.0.1,localhost"
$Root = Split-Path -Parent $PSScriptRoot

# 若指定 -Restart，先通过本地管理接口优雅停掉旧版 Hub + Node Runner（绝不影响 DSH 主界面窗口）
$listening = Get-NetTCPConnection -LocalPort 3721 -State Listen -ErrorAction SilentlyContinue
if ($listening -and $Restart) {
  Write-Host "[solo-cockpit] 正在优雅重启旧版后台指挥中心与节点服务..." -ForegroundColor Yellow
  $credPath = Join-Path $Root ".cockpit-data\hub\bootstrap\local-credentials.json"
  if (Test-Path $credPath) {
    try {
      $creds = Get-Content $credPath -Raw | ConvertFrom-Json
      if ($creds.desktopBridgeToken) {
        Invoke-RestMethod -Uri "http://127.0.0.1:3721/api/admin/shutdown" -Method Post -Headers @{ "x-cockpit-desktop-bridge" = $creds.desktopBridgeToken } -Body "{}" -ContentType "application/json" -Proxy $null -TimeoutSec 3 | Out-Null
      }
    } catch {}
  }
  for ($w = 0; $w -lt 20; $w++) {
    Start-Sleep -Milliseconds 250
    if (-not (Get-NetTCPConnection -LocalPort 3721 -State Listen -ErrorAction SilentlyContinue)) { break }
  }
  $listening = Get-NetTCPConnection -LocalPort 3721 -State Listen -ErrorAction SilentlyContinue
}

# 若 3721 端口已在运行，不重复拉起，按需直接打开浏览器
if ($listening) {
  Write-Host "[solo-cockpit] 指挥中心已在运行中 (http://127.0.0.1:3721)" -ForegroundColor Green
  if (-not $NoOpen) { Start-Process "http://127.0.0.1:3721" }
  exit 0
}

$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$scriptPath = Join-Path $Root "scripts\start-local.mjs"
Start-Process -FilePath $nodeExe -ArgumentList "`"$scriptPath`" --no-open" -WorkingDirectory $Root -WindowStyle Hidden
Write-Host "[solo-cockpit] 已在独立后台启动指挥中心，等待就绪..." -ForegroundColor Cyan

for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 300
  try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:3721/api/health" -Proxy $null -TimeoutSec 2
    if ($res.ok) {
      Write-Host "[solo-cockpit] 就绪！指挥中心地址：http://127.0.0.1:3721" -ForegroundColor Green
      if (-not $NoOpen) { Start-Process "http://127.0.0.1:3721" }
      exit 0
    }
  } catch {}
}
Write-Host "[solo-cockpit] 启动超时，请手动运行 node scripts/start-local.mjs 查看日志" -ForegroundColor Yellow
