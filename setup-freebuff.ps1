#Requires -Version 5.1
<#
.SYNOPSIS
  Install Freebuff on Windows and sign in with your own account.

.DESCRIPTION
  Installs Git and Node.js LTS when they are missing, installs the Freebuff
  command line app from npm, and starts the Freebuff sign-in.
  Run the script again later to update Freebuff.

  The script does not store your password, sign-in link, or token. Freebuff
  keeps the sign-in on this computer, not in this repository.

.PARAMETER SkipLogin
  Install or update Freebuff but do not start the sign-in.

.PARAMETER DryRun
  Print the steps without installing anything.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-freebuff.ps1

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-freebuff.ps1 -SkipLogin
#>
[CmdletBinding()]
param(
  [switch]$SkipLogin,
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

function Update-SessionPath {
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = (@($machinePath, $userPath) | Where-Object { $_ }) -join ';'
}

function Add-UserPath {
  param([string]$Folder)

  if (-not $Folder -or -not (Test-Path $Folder)) { return }

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $userParts = @($userPath -split ';' | Where-Object { $_ })

  if ($userParts -notcontains $Folder) {
    if ($DryRun) {
      Write-Info "Would add $Folder to PATH for this user."
    }
    else {
      [Environment]::SetEnvironmentVariable('Path', (@($userParts) + $Folder) -join ';', 'User')
      Write-Info "Added $Folder to your user PATH."
    }
  }

  if (-not $DryRun -and (($env:Path -split ';') -notcontains $Folder)) {
    $env:Path = "$env:Path;$Folder"
  }
}

function Get-NodeInfo {
  $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCommand) { return $null }

  $rawVersion = (& node -v 2>$null)
  if (-not $rawVersion) { return $null }

  $text = "$rawVersion".Trim()
  if ($text -notmatch 'v(\d+)') { return $null }

  [pscustomobject]@{
    Version = $text
    Major   = [int]$Matches[1]
  }
}

function Invoke-Step {
  param(
    [string]$Command,
    [string[]]$Arguments
  )

  $line = "$Command $($Arguments -join ' ')"
  if ($DryRun) {
    Write-Info "Would run: $line"
    return
  }

  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "The command failed (exit code $LASTEXITCODE): $line"
  }
}

function Install-WingetPackage {
  param(
    [string]$Id,
    [string]$Name
  )

  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) {
    throw "$Name is missing. Install it from its own website, then run this script again. The Windows package manager (winget) is not available to install it."
  }

  Write-Info "Installing $Name with winget. Windows may ask for permission."
  Invoke-Step -Command 'winget' -Arguments @(
    'install', '--id', $Id, '--exact', '--silent',
    '--accept-package-agreements', '--accept-source-agreements'
  )
  Update-SessionPath
}

try {
  Write-Host ''
  Write-Host 'Freebuff setup for Windows' -ForegroundColor White
  Write-Info 'This installs Freebuff and signs you in. It does not store your login in the repository.'
  if ($DryRun) {
    Write-Info 'Dry run: nothing will be installed or changed.'
  }

  Write-Step 'Check Git'
  if (Get-Command git -ErrorAction SilentlyContinue) {
    Write-Ok 'Git is installed.'
  }
  else {
    Install-WingetPackage -Id 'Git.Git' -Name 'Git'
    if (-not $DryRun -and -not (Get-Command git -ErrorAction SilentlyContinue)) {
      throw 'Git was installed but is not ready in this window. Close this window, open a new PowerShell window, and run the script again.'
    }
  }

  Write-Step 'Check Node.js'
  $nodeInfo = Get-NodeInfo
  if ($nodeInfo -and $nodeInfo.Major -ge 20) {
    Write-Ok "Node.js $($nodeInfo.Version) is installed."
  }
  else {
    if ($nodeInfo) {
      Write-Info "Node.js $($nodeInfo.Version) is too old. This project needs Node.js 20 or newer."
    }
    else {
      Write-Info 'Node.js is missing or broken. This project needs Node.js 20 or newer.'
    }
    Install-WingetPackage -Id 'OpenJS.NodeJS.LTS' -Name 'Node.js LTS'
    if (-not $DryRun) {
      $nodeInfo = Get-NodeInfo
      if (-not $nodeInfo -or $nodeInfo.Major -lt 20) {
        throw 'Node.js 20 or newer is not active in this window. Close this window, open a new PowerShell window, and run the script again.'
      }
      Write-Ok "Node.js $($nodeInfo.Version) is installed."
    }
  }

  Write-Step 'Install Freebuff'
  if (-not $DryRun -and -not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw 'npm is missing. Install Node.js LTS from https://nodejs.org, then run this script again.'
  }
  Invoke-Step -Command 'npm' -Arguments @('install', '--global', 'freebuff@latest')

  $npmPrefix = ''
  if (Get-Command npm -ErrorAction SilentlyContinue) {
    $prefixOutput = (& npm prefix --global 2>$null)
    if ($LASTEXITCODE -eq 0) {
      $npmPrefix = "$prefixOutput".Trim()
    }
  }
  if ($npmPrefix) {
    Add-UserPath -Folder $npmPrefix
  }
  elseif ($DryRun) {
    Write-Info 'Would add the npm global folder to PATH for this user.'
  }

  Write-Step 'Check Freebuff'
  if ($DryRun) {
    Write-Info 'Would run: freebuff --version'
    $freebuffExe = 'freebuff'
  }
  else {
    $freebuff = Get-Command freebuff -ErrorAction SilentlyContinue
    if (-not $freebuff) {
      Update-SessionPath
      $freebuff = Get-Command freebuff -ErrorAction SilentlyContinue
    }
    if (-not $freebuff -and $npmPrefix) {
      $candidate = Join-Path $npmPrefix 'freebuff.cmd'
      if (Test-Path $candidate) {
        $freebuff = Get-Item $candidate
      }
    }
    if (-not $freebuff) {
      throw 'Freebuff was installed, but the freebuff command is not on PATH. Close this window, open a new PowerShell window, and run: freebuff login'
    }

    $freebuffExe = $freebuff.Source
    if (-not $freebuffExe) {
      $freebuffExe = $freebuff.FullName
    }

    & $freebuffExe --version
    if ($LASTEXITCODE -ne 0) {
      throw 'Freebuff is installed but did not start. Run: freebuff doctor'
    }
    Write-Ok 'Freebuff is installed.'
  }

  Write-Step 'Sign in'
  if ($SkipLogin) {
    Write-Info 'Sign-in skipped. Run "freebuff login" when you want to sign in.'
  }
  else {
    Write-Info 'Freebuff opens the sign-in in your browser, or prints a link to open.'
    Write-Info 'Sign in with your own Freebuff account.'
    Write-Info 'The sign-in is saved by Freebuff on this computer, not in this repository.'
    Invoke-Step -Command $freebuffExe -Arguments @('login')
    Write-Ok 'You are signed in.'
  }

  Write-Host ''
  Write-Host 'Setup is complete.' -ForegroundColor Green
  Write-Info 'Start Freebuff in a project folder with: freebuff'
  Write-Info 'Freebuff Desktop uses the same account. Download it from https://freebuff.com'
}
catch {
  Write-Host ''
  Write-Host "Setup stopped: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
