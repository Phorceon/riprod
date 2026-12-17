# Riprod Windows One-Line Installer
# Usage: irm https://raw.githubusercontent.com/Phorceon/riprod/main/install.ps1 | iex
$ErrorActionPreference = "Stop"

$Repo = "Phorceon/riprod"
$Branch = "main"
$InstallDir = if ($env:RIPROD_HOME) { $env:RIPROD_HOME } else { Join-Path $env:USERPROFILE ".riprod" }
$BinDir = Join-Path $InstallDir "bin"
$ZipUrl = "https://github.com/$Repo/archive/refs/heads/$Branch.zip"

Write-Host ""
Write-Host "=========================================" -ForegroundColor Cyan
Write-Host "  Installing Riprod (Windows)" -ForegroundColor Cyan
Write-Host "=========================================" -ForegroundColor Cyan

function Get-NodeMajor {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { return 0 }
  try {
    $v = (& node -v).Trim().TrimStart("v")
    return [int]($v.Split(".")[0])
  } catch { return 0 }
}

if ((Get-NodeMajor) -lt 22) {
  Write-Host "[1/4] Node.js 22+ not found. Attempting install via winget..." -ForegroundColor Yellow
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    $env:PATH = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
  }
  if ((Get-NodeMajor) -lt 22) {
    Write-Host "Please install Node.js 22+ from https://nodejs.org/ and re-run this command." -ForegroundColor Red
    exit 1
  }
}
Write-Host "[1/4] Node.js $(& node -v) detected." -ForegroundColor Green

Write-Host "[2/4] Downloading Riprod from GitHub..." -ForegroundColor Cyan
$TmpZip = Join-Path $env:TEMP ("riprod-" + [guid]::NewGuid().ToString("N") + ".zip")
$TmpExtract = Join-Path $env:TEMP ("riprod-ext-" + [guid]::NewGuid().ToString("N"))
$SavedEnv = $null
$ExistingEnv = Join-Path $InstallDir "thunder\.env"
if (Test-Path $ExistingEnv) {
  $SavedEnv = Get-Content -Path $ExistingEnv -Raw
}

try {
  Invoke-WebRequest -Uri $ZipUrl -OutFile $TmpZip -UseBasicParsing
  Expand-Archive -Path $TmpZip -DestinationPath $TmpExtract -Force
  $ExtractedRoot = Get-ChildItem -Path $TmpExtract -Directory | Select-Object -First 1
  if (Test-Path $InstallDir) {
    Remove-Item -Path $InstallDir -Recurse -Force
  }
  Move-Item -Path $ExtractedRoot.FullName -Destination $InstallDir
  if ($null -ne $SavedEnv) {
    Set-Content -Path $ExistingEnv -Value $SavedEnv -NoNewline
  }
} finally {
  Remove-Item -Path $TmpZip -Force -ErrorAction SilentlyContinue
  Remove-Item -Path $TmpExtract -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "[3/4] Building Thunder & Normal native Windows helpers..." -ForegroundColor Cyan
Push-Location (Join-Path $InstallDir "thunder")
try {
  & npm install --no-audit --no-fund | Out-Null
  & npm run build
} finally { Pop-Location }

Push-Location (Join-Path $InstallDir "normal")
try {
  & npm install --no-audit --no-fund | Out-Null
  & npm run build
} finally { Pop-Location }

Write-Host "[4/4] Installing 'riprod' command..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$LauncherPath = Join-Path $BinDir "riprod.cmd"
$LauncherBody = "@echo off`r`nnode `"%~dp0\..\bin\riprod.mjs`" %*`r`n"
Set-Content -Path $LauncherPath -Value $LauncherBody -Encoding ASCII

$UserPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
if (-not $UserPath) { $UserPath = "" }
if ($UserPath.Split(";") -notcontains $BinDir) {
  $NewPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [System.Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
  $env:PATH = "$BinDir;$env:PATH"
}

$SkillSrc = Join-Path $InstallDir "skills\riprod\SKILL.md"
if (Test-Path $SkillSrc) {
  foreach ($sdir in @((Join-Path $env:USERPROFILE ".agents\skills\riprod"), (Join-Path $env:USERPROFILE ".claude\skills\riprod"))) {
    New-Item -ItemType Directory -Force -Path $sdir | Out-Null
    Copy-Item -Path $SkillSrc -Destination (Join-Path $sdir "SKILL.md") -Force
  }
}

Write-Host ""
Write-Host "Riprod installed to $InstallDir! (Agent skill installed to ~/.agents/skills/riprod)" -ForegroundColor Green
Write-Host "Commands: riprod setup | riprod doctor | riprod run ""..."" | riprod mcp | riprod acp | riprod normal mcp" -ForegroundColor Gray

if ($env:RIPROD_SKIP_SETUP -ne "1") {
  & node (Join-Path $InstallDir "bin\riprod.mjs") setup
}
