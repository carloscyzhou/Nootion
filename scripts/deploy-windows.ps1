<#
Puts one commit on the Windows computer Nootion runs on as a service, and goes back to the one before if it doesn't answer.

It is run from another checkout of the repository than the one the service runs in: everything is installed and built
here first, while Nootion goes on, and the service only stops for the switch.

  ./scripts/deploy-windows.ps1 -Commit <sha> [-Root D:\nootion] [-Service Nootion] [-HealthUrl http://127.0.0.1:3000/api/health]

What isn't given is taken from NOOTION_ROOT, NOOTION_SERVICE and NOOTION_HEALTH_URL. For Windows PowerShell 5.1 and later.
The database isn't put back: its migrations only go forward.
#>
param(
  [string]$Commit,
  [string]$Root = $env:NOOTION_ROOT,
  [string]$Service = $env:NOOTION_SERVICE,
  [string]$HealthUrl = $env:NOOTION_HEALTH_URL,
  [int]$HealthTries = 30
)
$ErrorActionPreference = 'Stop'
if (-not $Root) { $Root = 'D:\nootion' }
if (-not $Service) { $Service = 'Nootion' }
$Source = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Dists = 'apps\web\dist', 'apps\server\dist'

function Say([string]$Text) { Write-Host "[$(Get-Date -Format 'HH:mm:ss')] $Text" }

# A command that fails ends the deployment: PowerShell doesn't do so by itself.
function Invoke-In([string]$Dir, [string]$Program, [string[]]$Arguments) {
  Push-Location $Dir
  try {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program $($Arguments -join ' ') ended with $LASTEXITCODE" }
  } finally { Pop-Location }
}

# The folder may belong to another account than the one this runs as.
$Safe = 'safe.directory=' + ($Root -replace '\\', '/')
function Invoke-LiveGit([string[]]$Arguments) { Invoke-In $Root 'git' (@('-c', $Safe) + $Arguments) }

function Get-HealthUrl {
  if ($HealthUrl) { return $HealthUrl }
  # Where nssm keeps the environment of the service.
  $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$Service\Parameters"
  $set = (Get-ItemProperty -Path $key -Name AppEnvironmentExtra -ErrorAction SilentlyContinue).AppEnvironmentExtra
  $port = @($set | Where-Object { $_ -match '^PORT=\d+$' } | ForEach-Object { $_.Substring(5) })[0]
  if (-not $port) { $port = 3000 }
  return "http://127.0.0.1:$port/api/health"
}

function Stop-Nootion {
  Stop-Service -Name $Service -Force
  (Get-Service -Name $Service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60))
}

function Test-Health([string]$Url) {
  for ($try = 1; $try -le $HealthTries; $try++) {
    try {
      $answer = Invoke-RestMethod -Uri $Url -TimeoutSec 5
      if ($answer.ok -eq $true) { Say "Healthy: version $($answer.version), try $try"; return $true }
    } catch { Say "Not there yet ($try/$HealthTries): $($_.Exception.Message)" }
    Start-Sleep -Seconds 3
  }
  return $false
}

function Copy-Dists([string]$From, [string]$To) {
  foreach ($dist in $Dists) {
    $target = Join-Path $To $dist
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
    Copy-Item (Join-Path $From $dist) $target -Recurse
  }
}

# --- Before anything is touched ---
Get-Service -Name $Service | Out-Null
$Root = (Resolve-Path $Root).Path
if ($Root.TrimEnd('\') -eq $Source.TrimEnd('\')) { throw "Run this from another checkout than $Root, where the service runs." }
$Url = Get-HealthUrl
$Target = Invoke-In $Source 'git' @('rev-parse', 'HEAD')
if ($Commit -and $Commit -ne $Target) { throw "This checkout is at $Target, not at $Commit." }
$Previous = Invoke-LiveGit @('rev-parse', 'HEAD')
$changed = Invoke-LiveGit @('status', '--porcelain', '--untracked-files=no')
if ($changed) { throw "There are changes in $Root that aren't committed; nothing was touched:`n$($changed -join "`n")" }
foreach ($dist in $Dists) { if (-not (Test-Path (Join-Path $Root $dist))) { throw "$Root has no $dist to go back to: build it there once by hand." } }
Invoke-LiveGit @('fetch', '--quiet', 'origin', 'develop')
# Never back, and never over commits made there.
Invoke-LiveGit @('merge-base', '--is-ancestor', $Previous, $Target)
Say "$Service in ${Root}: $Previous -> $Target, checked at $Url"

# Check image thumbnail tool availability (magick or ffmpeg; never Windows' built-in convert.exe).
if (-not (Get-Command magick -ErrorAction SilentlyContinue) -and -not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  Write-Warning "Neither 'magick' (ImageMagick) nor 'ffmpeg' was found on PATH. Image attachment thumbnails will return 503 until installed. Install with: winget install ImageMagick.ImageMagick (or winget install Gyan.FFmpeg) and restart the $Service service."
}

Say 'Installing and building, while Nootion goes on'
Invoke-In $Source 'pnpm.cmd' @('install', '--frozen-lockfile')
Invoke-In $Source 'pnpm.cmd' @('build')

$Backup = Join-Path ([IO.Path]::GetTempPath()) "nootion-$($Previous.Substring(0, 12))"
Copy-Dists $Root $Backup

# --- The switch ---
try {
  Say "Stopping $Service"
  Stop-Nootion
  Invoke-LiveGit @('merge', '--ff-only', $Target)
  # Native modules can't be replaced while the service has them open.
  Invoke-In $Root 'pnpm.cmd' @('install', '--frozen-lockfile', '--prefer-offline')
  Copy-Dists $Source $Root
  Say "Starting $Service"
  Start-Service -Name $Service
  if (-not (Test-Health $Url)) { throw "Nootion doesn't answer at $Url." }
  Say "Done: $Target is running"
} catch {
  Say "FAILED: $($_.Exception.Message)"
  Say "Going back to $Previous"
  Stop-Nootion
  Invoke-LiveGit @('reset', '--hard', $Previous)
  Copy-Dists $Backup $Root
  Invoke-In $Root 'pnpm.cmd' @('install', '--frozen-lockfile', '--prefer-offline')
  Start-Service -Name $Service
  if (Test-Health $Url) { Say "$Previous is running again" } else { Say "ATTENTION: $Previous doesn't answer either, look at the service on that computer." }
  Say "The build of $Previous is also kept in $Backup"
  exit 1
}
Remove-Item $Backup -Recurse -Force -ErrorAction SilentlyContinue
