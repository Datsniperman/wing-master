#Requires -Version 5.1
<#
.SYNOPSIS
  Install Freebuff Desktop on Windows and open it for sign-in.

.DESCRIPTION
  Downloads the official Freebuff Desktop installer, installs it for the
  current user, and opens the app. If Freebuff is already installed, the
  script opens it instead of downloading again.

  The first launch asks you to sign in. The script does not store your
  password, sign-in link, or token in this repository.

.PARAMETER SkipLaunch
  Install Freebuff but do not open it.

.PARAMETER DryRun
  Print the steps without downloading or installing anything.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-freebuff.ps1

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-freebuff.ps1 -SkipLaunch
#>
[CmdletBinding()]
param(
  [switch]$SkipLaunch,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Write-Step {
  param([string]$Text)
  Write-Host ''
  Write-Host "== $Text" -ForegroundColor Cyan
}

function Write-Info {
  param([string]$Text)
  Write-Host "   $Text"
}

function Write-Ok {
  param([string]$Text)
  Write-Host "   $Text" -ForegroundColor Green
}

function Get-InstallerUrl {
  $arch = $env:PROCESSOR_ARCHITECTURE
  if ($arch -eq 'x86' -and $env:PROCESSOR_ARCHITEW6432) {
    $arch = $env:PROCESSOR_ARCHITEW6432
  }

  if ($arch -eq 'ARM64') {
    return 'https://freebuff.com/api/desktop/download/windows-arm64'
  }
  if ($arch -eq 'AMD64') {
    return 'https://freebuff.com/api/desktop/download/windows'
  }

  throw "This script needs 64-bit Windows. Current architecture: $arch"
}

function Find-Freebuff {
  $paths = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\@codebufffreebuff-desktop\Freebuff.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Freebuff\Freebuff.exe'),
    (Join-Path $env:ProgramFiles 'Freebuff\Freebuff.exe')
  )

  foreach ($path in $paths) {
    if (Test-Path $path) { return $path }
  }

  $uninstallRoots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  $entries = @()
  foreach ($root in $uninstallRoots) {
    $entries += Get-ItemProperty $root -ErrorAction SilentlyContinue
  }

  $entry = $entries | Where-Object { $_.DisplayName -like 'Freebuff*' } | Select-Object -First 1
  if ($entry -and $entry.DisplayIcon) {
    $icon = "$($entry.DisplayIcon)" -replace ',\d+$', ''
    $icon = $icon.Trim('"')
    if (Test-Path $icon) { return $icon }
  }

  return $null
}

function Save-Installer {
  param(
    [string]$Url,
    [string]$Path
  )

  $curl = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\curl.exe' } else { $null }
  if ($curl -and (Test-Path $curl)) {
    & $curl --location --fail --retry 2 --output $Path $Url
    if ($LASTEXITCODE -ne 0) {
      Remove-Item $Path -Force -ErrorAction SilentlyContinue
      throw 'The download failed. Check the internet connection and run the script again.'
    }
    return
  }

  $oldProgress = $ProgressPreference
  $ProgressPreference = 'Continue'
  try {
    Invoke-WebRequest -Uri $Url -OutFile $Path -UseBasicParsing
  }
  finally {
    $ProgressPreference = $oldProgress
  }
}

try {
  Write-Host ''
  Write-Host 'Freebuff Desktop setup for Windows' -ForegroundColor White
  Write-Info 'This installs the Freebuff app and opens it for your sign-in.'
  Write-Info 'It does not store your login in the repository.'
  if ($DryRun) {
    Write-Info 'Dry run: nothing will be downloaded or installed.'
  }

  Write-Step 'Find Freebuff'
  $freebuff = Find-Freebuff

  if ($freebuff) {
    Write-Ok "Freebuff is already installed: $freebuff"
  }
  else {
    $url = Get-InstallerUrl

    Write-Step 'Download Freebuff'
    Write-Info 'The download is about 313 MB. It can take a few minutes.'
    Write-Info "Source: $url"

    $downloadDir = Join-Path $env:TEMP 'freebuff-setup'
    $installer = Join-Path $downloadDir 'Freebuff-Setup.exe'

    if ($DryRun) {
      Write-Info "Would save the installer to: $installer"
    }
    else {
      New-Item -ItemType Directory -Force -Path $downloadDir | Out-Null
      Remove-Item $installer -Force -ErrorAction SilentlyContinue

      Save-Installer -Url $url -Path $installer

      if (-not (Test-Path $installer)) {
        throw 'The download did not finish. Check the internet connection and run the script again.'
      }

      $stream = [System.IO.File]::OpenRead($installer)
      try {
        $isWindowsProgram = ($stream.ReadByte() -eq 0x4D -and $stream.ReadByte() -eq 0x5A)
      }
      finally {
        $stream.Dispose()
      }
      if (-not $isWindowsProgram) {
        throw "The download is not a Windows installer. Delete $installer and run the script again."
      }

      $sizeMb = [math]::Round((Get-Item $installer).Length / 1MB)
      Write-Ok "Downloaded $sizeMb MB."
    }

    Write-Step 'Install Freebuff'
    if ($DryRun) {
      Write-Info "Would run: $installer /currentuser /S"
    }
    else {
      Write-Info 'Windows may ask for permission. The app installs for this user.'
      $process = Start-Process -FilePath $installer -ArgumentList '/currentuser /S' -Wait -PassThru
      if ($process.ExitCode -ne 0) {
        throw "The installer stopped with code $($process.ExitCode). It is kept at $installer. Run it by hand if Windows blocked the silent install."
      }

      $freebuff = Find-Freebuff
      if (-not $freebuff) {
        for ($i = 0; $i -lt 30 -and -not $freebuff; $i++) {
          Start-Sleep -Seconds 2
          $freebuff = Find-Freebuff
        }
      }
      if (-not $freebuff) {
        throw "Freebuff was installed, but Freebuff.exe was not found. The installer is kept at $installer."
      }

      Write-Ok "Freebuff is installed: $freebuff"
      Remove-Item $installer -Force -ErrorAction SilentlyContinue
    }
  }

  Write-Step 'Open Freebuff'
  if ($SkipLaunch) {
    Write-Info 'Skipped. Open Freebuff from the Start menu when you are ready.'
  }
  elseif ($DryRun) {
    if ($freebuff) {
      Write-Info "Would open: $freebuff"
    }
    else {
      Write-Info 'Would open Freebuff after the install.'
    }
  }
  else {
    Start-Process -FilePath $freebuff
    Start-Sleep -Seconds 3
    if (Get-Process -Name 'Freebuff' -ErrorAction SilentlyContinue) {
      Write-Ok 'Freebuff is open.'
      Write-Info 'Sign in with your own Freebuff account on the first screen.'
      Write-Info 'Freebuff keeps the session on this PC, not in this repository.'
    }
    else {
      Write-Info 'Freebuff was started, but it is not running now. Open it from the Start menu and check for an error.'
    }
  }

  Write-Host ''
  Write-Host 'Setup is complete.' -ForegroundColor Green
}
catch {
  Write-Host ''
  Write-Host "Setup stopped: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
