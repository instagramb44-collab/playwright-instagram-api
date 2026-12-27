param([string]$Uri)
$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir
Write-Host "Starting ReelData Local Helper..."
& node (Join-Path $scriptDir "connect.js")
if ($LASTEXITCODE -ne 0) {
  Write-Host "The helper exited with an error. Review the message above."
}
