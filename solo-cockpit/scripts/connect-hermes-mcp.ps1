<#
.SYNOPSIS
  零侵入将 solo-cockpit 接入本机 Hermes（通过官方 mcp_servers 配置节，不修改任何 Hermes 源码或发布校验文件）
.DESCRIPTION
  1. 自动备份 %USERPROFILE%\AppData\Local\hermes\config.yaml；
  2. 在 mcp_servers: 下追加 solo_cockpit 服务条目；
  3. 重启 Hermes 后，即可在 Hermes / 微信 / 钉钉里直接一句话指挥多台电脑上的 Codex / Claude / OpenCode，
     并调用 start_ai_dialogue 让任意两个 AI 自动相互对话！
#>
$ErrorActionPreference = "Stop"
$cfgPath = "$env:LOCALAPPDATA\hermes\config.yaml"
if (-not (Test-Path $cfgPath)) {
  Write-Error "未找到 Hermes 配置文件: $cfgPath"
  exit 1
}

$raw = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8
if ($raw -match "(?m)^\s{2}solo_cockpit:") {
  Write-Host "Hermes config.yaml 中已经配置了 solo_cockpit，无需重复写入。" -ForegroundColor Yellow
  exit 0
}

$bakPath = "$cfgPath.bak-before-cockpit-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item -LiteralPath $cfgPath -Destination $bakPath
Write-Host "已自动备份原配置到: $bakPath" -ForegroundColor Green

$nodeExe = (Get-Command node).Source
$bridgeJs = (Resolve-Path "$PSScriptRoot\..\apps\hub\dist\mcp-bridge.js").Path

$snippet = @"
mcp_servers:
  solo_cockpit:
    command: $nodeExe
    args:
      - $bridgeJs
    env:
      COCKPIT_HUB_URL: http://127.0.0.1:3721
    timeout: 60
    connect_timeout: 15
    sampling:
      enabled: false
    elicitation:
      enabled: false
"@

if ($raw -match "(?m)^mcp_servers:\s*$") {
  $updated = [regex]::Replace($raw, "(?m)^mcp_servers:\s*$", $snippet, 1)
} else {
  $updated = $raw.TrimEnd() + "`r`n`r`n" + $snippet + "`r`n"
}

[IO.File]::WriteAllText($cfgPath, $updated, [Text.Encoding]::UTF8)
Write-Host "接入成功！请重启你的 Hermes，然后对它说：" -ForegroundColor Cyan
Write-Host '  "查看在线电脑有哪些 AI，然后让 Codex 和 Claude 围绕 xxx 互相讨论 3 轮"' -ForegroundColor White
