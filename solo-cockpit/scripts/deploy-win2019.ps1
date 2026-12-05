<#
.SYNOPSIS
  Windows Server 2019 (4核 8GB) 无人值守部署与 Tailscale Serve 辅助脚本
.NOTES
  依据 02-跨电脑协同架构与Win2019云电脑部署方案.md 编写：
  1. 不依赖 WSL2 / Docker / C++ 编译工具链，锁定原生 x64 Node.js 24 LTS + 内置 node:sqlite；
  2. 云机默认重型 CLI 槽位 COCKPIT_MAX_HEAVY_SLOTS=0、API 槽位=1，重任务路由给家里主力 Win11；
  3. 仅监听 127.0.0.1:3721，通过 Tailscale Serve 在 tailnet 内提供 HTTPS/WSS，公网业务端口零暴露；
  4. 开启 Tailscale 无人值守模式 (tailscale up --unattended)，断开 RDP 或重启后持续在线。
#>
param(
  [string]$DataRoot = "C:\cockpit",
  [string]$PublicTailnetHost = ""
)

$ErrorActionPreference = "Stop"

Write-Host "=== 1. 检查原生 Node.js 与内置 node:sqlite ===" -ForegroundColor Cyan
$nodeVer = node -v
Write-Host "Node 版本: $nodeVer"
node -e "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(':memory:'); console.log('node:sqlite 可用')"

Write-Host "=== 2. 创建短英文数据根目录 $DataRoot ===" -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path "$DataRoot\hub", "$DataRoot\runner", "$DataRoot\logs" | Out-Null

Write-Host "=== 3. 配置 Tailscale 无人值守与本机回环反代（若已安装） ===" -ForegroundColor Cyan
if (Get-Command tailscale -ErrorAction SilentlyContinue) {
  Write-Host "提示：请以管理员权限执行以下两条命令完成私网持久化（确认 Funnel 保持关闭）：" -ForegroundColor Yellow
  Write-Host "  tailscale up --unattended"
  Write-Host "  tailscale serve --bg http://127.0.0.1:3721"
  Write-Host "  tailscale serve status"
} else {
  Write-Host "尚未检测到 tailscale，请先安装 Tailscale Windows 客户端。" -ForegroundColor Yellow
}

Write-Host "=== 4. 生成 WinSW 服务配置模板 ($DataRoot\cockpit-hub-service.xml) ===" -ForegroundColor Cyan
$appDir = (Resolve-Path "$PSScriptRoot\..").Path
$nodeExe = (Get-Command node).Source
$publicHostEnv = if ($PublicTailnetHost) {
  "<env name=`"COCKPIT_PUBLIC_HOSTS`" value=`"$PublicTailnetHost`" />`n  <env name=`"COCKPIT_PUBLIC_ORIGINS`" value=`"https://$PublicTailnetHost`" />`n  <env name=`"COCKPIT_SECURE_COOKIE`" value=`"1`" />"
} else { "" }

$xml = @"
<service>
  <id>solo-cockpit-hub</id>
  <name>Solo Cockpit Hub</name>
  <description>单兵跨机多 Agent 联调总控中心 (SQLite WAL)</description>
  <executable>$nodeExe</executable>
  <arguments>"$appDir\apps\hub\dist\index.js"</arguments>
  <workingdirectory>$appDir</workingdirectory>
  <env name="COCKPIT_HOST" value="127.0.0.1" />
  <env name="COCKPIT_PORT" value="3721" />
  <env name="COCKPIT_DATA_DIR" value="$DataRoot\hub" />
  $publicHostEnv
  <logpath>$DataRoot\logs</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>5</keepFiles>
  </log>
  <onfailure action="restart" delay="10 sec" />
</service>
"@
[IO.File]::WriteAllText("$DataRoot\cockpit-hub-service.xml", $xml, [Text.Encoding]::UTF8)
Write-Host "已生成服务配置: $DataRoot\cockpit-hub-service.xml" -ForegroundColor Green
Write-Host "下载 WinSW.exe 后运行: winsw install $DataRoot\cockpit-hub-service.xml && winsw start $DataRoot\cockpit-hub-service.xml"
