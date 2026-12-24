param(
  [switch]$ValidateOnly,
  [switch]$SkipInstall,
  [switch]$SkipBuild,
  [switch]$SkipTests,
  [switch]$StartService
)
$ErrorActionPreference = 'Stop'
$KitRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ProjectRoot = Join-Path $KitRoot 'solo-cockpit'
$NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$NodeVersion = (& $NodeExe --version).Trim()
if ([int](($NodeVersion -replace '^v', '').Split('.')[0]) -lt 24) { throw 'Node.js >=24 is required.' }
& $NodeExe (Join-Path $PSScriptRoot 'verify-package.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Package hash verification failed.' }
& $NodeExe (Join-Path $PSScriptRoot 'doctor.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Core prerequisites missing.' }
if ($ValidateOnly) { Write-Host 'Validation only. No installation, client configuration, service, or model call.'; exit 0 }
$PnpmCmd = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
if (-not $PnpmCmd) { $PnpmCmd = Get-Command pnpm -ErrorAction Stop }
$PnpmExe = $PnpmCmd.Source
Push-Location $ProjectRoot
try {
  if (-not $SkipInstall) {
    & $PnpmExe install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw 'Locked dependency installation failed. Do not replace the lockfile just to pass.' }
  }
  if (-not $SkipBuild) {
    & $PnpmExe build
    if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
  }
  if (-not $SkipTests) {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'Git for Windows is missing. Install it for the full regression suite, or use -SkipTests and record NOT_RUN.' }
    foreach ($Project in @('@cockpit/hub', '@cockpit/node-runner', '@cockpit/web')) {
      & $PnpmExe --filter $Project test
      if ($LASTEXITCODE -ne 0) { throw "Regression failed: $Project" }
    }
    & $NodeExe --test 'packages/dsh-workbench/test/*.test.js' 'packages/dsh-workbench/test/*.test.mjs'
    if ($LASTEXITCODE -ne 0) { throw 'DSH plugin regression failed.' }
  } else { Write-Warning 'Tests skipped. This installation is NOT accepted/verified yet.' }
} finally { Pop-Location }
if ($StartService) {
  $Launcher = Join-Path $PSScriptRoot 'start-core.mjs'
  Start-Process -FilePath $NodeExe -ArgumentList @("`"$Launcher`"") -WorkingDirectory $KitRoot -WindowStyle Hidden
  Write-Host 'Core startup requested. Verify health and Runner registration before claiming success.'
}
Write-Host 'Core files prepared. Client login, MCP/Sidecar configuration, and real desktop acceptance are separate steps; see README.md.'
