<#
.SYNOPSIS
  安全安装 @solo-cockpit/dsh-workbench 到本机 DeepSeek Harness Desktop (~/.dsh/profiles/desktop)
.DESCRIPTION
  - 自动备份原 package.json（带时间戳），保留其他已配置的插件；
  - 将轻量极薄插件包复制到 desktop/node_modules/@solo-cockpit/dsh-workbench 并挂载到 dsh.profile.bundles；
  - 随时可用 uninstall-dsh-workbench.ps1 一键干净卸载。
#>
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$pluginSrc = Join-Path $repoRoot 'packages\dsh-workbench'
$profileDir = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$pkgPath = Join-Path $profileDir 'package.json'
$targetDir = Join-Path $profileDir 'node_modules\@solo-cockpit\dsh-workbench'

if (-not (Test-Path $pkgPath)) {
  throw "未找到 DeepSeek Harness 桌面配置: $pkgPath"
}
if (-not (Test-Path (Join-Path $pluginSrc 'package.json'))) {
  throw "未找到插件源码目录: $pluginSrc"
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupPath = "$pkgPath.bak-before-cockpit-workbench-$stamp"
Copy-Item -Path $pkgPath -Destination $backupPath -Force
Write-Host "[1/3] 已备份原 package.json -> $backupPath"

# 复制极薄插件包到 node_modules（纯内置依赖，不干扰现有 im-connect 与 pnpm 树）
New-Item -ItemType Directory -Force -Path (Split-Path $targetDir -Parent) | Out-Null
if (Test-Path $targetDir) {
  Remove-Item -Path $targetDir -Recurse -Force
}
Copy-Item -Path $pluginSrc -Destination $targetDir -Recurse -Force
# 写入任意目录/任意盘符定位文件 cockpit-root.json（新电脑放到任意路径均能精准找到前端产物与 Hub 脚本）
$pinJson = (@{ cockpitRoot = $repoRoot } | ConvertTo-Json -Depth 4)
[IO.File]::WriteAllText((Join-Path $targetDir 'cockpit-root.json'), $pinJson + "`n", [Text.UTF8Encoding]::new($false))
Write-Host "[2/3] 已部署插件文件并写入路径定位 -> $targetDir"

# 幂等写入 package.json（UTF-8 无 BOM）
$pluginFileUrl = 'file:' + ($pluginSrc -replace '\\', '/')
node -e "
const fs = require('node:fs');
const pkgPath = process.argv[1];
const depVal = process.argv[2];
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.dependencies = pkg.dependencies || {};
pkg.dependencies['@solo-cockpit/dsh-workbench'] = depVal;
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
if (!pkg.dsh.profile.bundles.includes('@solo-cockpit/dsh-workbench')) {
  pkg.dsh.profile.bundles.push('@solo-cockpit/dsh-workbench');
}
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 4) + '\n', 'utf8');
" $pkgPath $pluginFileUrl

Write-Host "[3/3] 已将 @solo-cockpit/dsh-workbench 挂载至 dsh.profile.bundles"
Write-Host ""
Write-Host "安装完成！请完全退出并重新打开 DeepSeek Harness Desktop，左侧栏将出现「联调工作台」入口。"
