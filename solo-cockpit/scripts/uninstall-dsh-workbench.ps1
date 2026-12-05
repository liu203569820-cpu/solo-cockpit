<#
.SYNOPSIS
  一键干净卸载 @solo-cockpit/dsh-workbench（恢复 DeepSeek Harness 原状，不影响 MCP 与其他插件）
#>
$ErrorActionPreference = 'Stop'

$profileDir = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$pkgPath = Join-Path $profileDir 'package.json'
$targetDir = Join-Path $profileDir 'node_modules\@solo-cockpit\dsh-workbench'

if (Test-Path $pkgPath) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  Copy-Item -Path $pkgPath -Destination "$pkgPath.bak-before-uninstall-cockpit-$stamp" -Force
  node -e "
const fs = require('node:fs');
const pkgPath = process.argv[1];
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
if (pkg.dependencies) delete pkg.dependencies['@solo-cockpit/dsh-workbench'];
if (pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) {
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== '@solo-cockpit/dsh-workbench');
}
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 4) + '\n', 'utf8');
" $pkgPath
}

if (Test-Path $targetDir) {
  Remove-Item -Path $targetDir -Recurse -Force
}

Write-Host "已干净卸载 @solo-cockpit/dsh-workbench；重启 DeepSeek Harness Desktop 即可生效。"
