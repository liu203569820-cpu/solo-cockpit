<#
.SYNOPSIS
  安全启用并配置 DeepSeek Harness Desktop (`%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`) 中的 mcp-solo_cockpit
.DESCRIPTION
  1. 自动备份 cordis.patch.yml（保留其他 MCP 与客户端集成）；
  2. 将现有的 disabled 占位条目 `mcp-solo_cockpit` 更新为完整的 stdio MCP 配置（failOnStartupError: false，永不拖慢或卡死 Harness 启动）；
  3. 配合 mcp-bridge.js 的自动静默拉起能力，在 DeepSeek Harness 里直接说话即可跨电脑派单和开启双 AI 自动互聊！
#>
$ErrorActionPreference = "Stop"
$profileDir = "$env:USERPROFILE\.dsh\profiles\desktop"
$patchPath = Join-Path $profileDir "cordis.patch.yml"
if (-not (Test-Path $profileDir)) {
  Write-Error "未找到 DeepSeek Harness 桌面配置目录: $profileDir"
  exit 1
}
if (-not (Test-Path $patchPath)) {
  [IO.File]::WriteAllText($patchPath, "# DeepSeek Harness desktop patch layer`r`n", [Text.UTF8Encoding]::new($false))
  Write-Host "未发现 cordis.patch.yml，已自动初始化: $patchPath" -ForegroundColor Cyan
} else {
  $bakPath = "$patchPath.bak-before-cockpit-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item -LiteralPath $patchPath -Destination $bakPath
  Write-Host "已自动备份原配置: $bakPath" -ForegroundColor Green
}

$nodeExe = (Get-Command node).Source
$projectRoot = (Resolve-Path "$PSScriptRoot\..").Path
$bridgeJs = (Resolve-Path "$PSScriptRoot\..\apps\hub\dist\mcp-bridge.js").Path

$newEntryObj = [ordered]@{
  id = "mcp-solo_cockpit"
  name = "@deepseek-ai/dsh-mcp-client"
  disabled = $false
  config = [ordered]@{
    serverName = "solo_cockpit"
    transport = "stdio"
    command = $nodeExe
    args = @($bridgeJs)
    cwd = $projectRoot
    env = [ordered]@{
      COCKPIT_HUB_URL = "http://127.0.0.1:3721"
    }
    toolCallTimeoutMs = 60000
    failOnStartupError = $false
    reconnect = [ordered]@{
      enabled = $false
    }
  }
}
$newEntryJson = ($newEntryObj | ConvertTo-Json -Depth 10 -Compress)

$lines = Get-Content -LiteralPath $patchPath -Encoding UTF8
$replaced = $false
$outLines = New-Object System.Collections.Generic.List[string]

foreach ($line in $lines) {
  if (-not $replaced -and $line -match '"id":"mcp-solo_cockpit"') {
    # 精准替换该行 JSON 数组中的 mcp-solo_cockpit 对象，其余所有条目原样保留
    $trimmed = $line.Trim()
    if ($trimmed.StartsWith("- {")) {
      $jsonPart = $trimmed.Substring(2)
      $parsed = $jsonPart | ConvertFrom-Json
      $newInsert = @()
      foreach ($item in $parsed.insert) {
        if ($item.id -eq "mcp-solo_cockpit") {
          $newInsert += ($newEntryJson | ConvertFrom-Json)
        } else {
          $newInsert += $item
        }
      }
      $rebuilt = @{ insert = $newInsert } | ConvertTo-Json -Depth 16 -Compress
      $outLines.Add("- $rebuilt")
      $replaced = $true
      continue
    }
  }
  $outLines.Add($line)
}

if (-not $replaced) {
  $outLines.Add("")
  $outLines.Add("# solo-cockpit multi-agent orchestrator MCP")
  $outLines.Add("- {`"insert`":[$newEntryJson]}")
}

[IO.File]::WriteAllText($patchPath, ($outLines -join "`r`n") + "`r`n", [Text.Encoding]::UTF8)
Write-Host "已成功启用 DeepSeek Harness 的 mcp-solo_cockpit！" -ForegroundColor Cyan
Write-Host "重启 DeepSeek Harness Desktop 即可使用。" -ForegroundColor White
