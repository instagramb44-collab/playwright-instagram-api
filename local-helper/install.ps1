$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$launchScript = Join-Path $scriptDir "launch.ps1"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js 20 or newer is required. Install Node.js, then run this installer again."
}
$nodeVersion = (node -p "process.versions.node").Trim()
$major = [int]($nodeVersion.Split('.')[0])
if ($major -lt 20) { throw "Node.js 20 or newer is required. Found $nodeVersion." }

$command = '"' + $env:SystemRoot + '\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "' + $launchScript + '" "%1"'
$key = "HKCU:\Software\Classes\reeldata-helper"
New-Item -Path $key -Force | Out-Null
Set-Item -Path $key -Value "URL:ReelData Local Helper"
New-ItemProperty -Path $key -Name "URL Protocol" -Value "" -PropertyType String -Force | Out-Null
New-Item -Path "$key\shell\open\command" -Force | Out-Null
Set-Item -Path "$key\shell\open\command" -Value $command
Write-Host "ReelData Local Helper protocol installed for this Windows user."
Write-Host "You can now click Start Official Instagram Connection in ReelData."
