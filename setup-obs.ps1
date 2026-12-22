<#
.SYNOPSIS
    Download and setup OBS dependencies for ClipVault

.DESCRIPTION
    Downloads the official OBS Studio release, checks its SHA-256, and copies
    the files ClipVault ships (ui/build/runtimeManifest.cjs) into bin/:
    - libobs and the plugins the recorder loads
    - the pinned FFmpeg tools and the Visual C++ runtime

.EXAMPLE
    .\setup-obs.ps1
#>

$ErrorActionPreference = "Stop"
$ProjectRoot = $PSScriptRoot

# OBS version to use. The checksum is of the official release zip; update both together.
$OBS_VERSION = "31.0.0"
$OBS_SHA256 = "0ea3f71bd4d8a611ef763d2591aaf12b61e6f563284a3a14ddff485621fe4c41"
$OBS_URL = "https://github.com/obsproject/obs-studio/releases/download/$OBS_VERSION/OBS-Studio-$OBS_VERSION-Windows.zip"

Write-Host "=== ClipVault OBS Setup ===" -ForegroundColor Cyan
Write-Host "OBS Version: $OBS_VERSION"

# Create directories
$ThirdParty = Join-Path $ProjectRoot "third_party"
$ObsDownload = Join-Path $ThirdParty "obs-download"

if (!(Test-Path $ThirdParty)) {
    New-Item -ItemType Directory -Path $ThirdParty | Out-Null
}

# Download and extract OBS
$ZipPath = Join-Path $ThirdParty "obs-studio.zip"
if (!(Test-Path $ObsDownload)) {
    if (!(Test-Path $ZipPath)) {
        Write-Host "`n[1/3] Downloading OBS Studio..."
        Write-Host "URL: $OBS_URL"

        try {
            Invoke-WebRequest -Uri $OBS_URL -OutFile $ZipPath -UseBasicParsing
            Write-Host "Download complete!" -ForegroundColor Green
        } catch {
            Write-Host "ERROR: Failed to download OBS" -ForegroundColor Red
            Write-Host $_.Exception.Message
            exit 1
        }
    } else {
        Write-Host "`n[1/3] OBS already downloaded"
    }

    $ActualSha256 = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualSha256 -ne $OBS_SHA256) {
        Write-Host "ERROR: $ZipPath does not match the pinned OBS $OBS_VERSION checksum" -ForegroundColor Red
        Write-Host "  expected $OBS_SHA256"
        Write-Host "  received $ActualSha256"
        Write-Host "Delete the file and run this script again."
        exit 1
    }

    Write-Host "`n[2/3] Extracting OBS..."
    Expand-Archive -Path $ZipPath -DestinationPath $ObsDownload -Force
    Write-Host "Extraction complete!" -ForegroundColor Green
} else {
    Write-Host "`n[1/3] OBS already downloaded"
    Write-Host "[2/3] OBS already extracted"
}

# Copy the shipped files into bin/. The list lives in one place so the folder
# developers run from holds the same third-party files as the packaged app.
Write-Host "`n[3/3] Copying runtime files to bin/..."
$Node = Get-Command node -ErrorAction SilentlyContinue
if (!$Node) {
    Write-Host "ERROR: node not found. Install Node.js, then run this script again." -ForegroundColor Red
    exit 1
}
& $Node.Source (Join-Path $ProjectRoot "ui/build/stageRuntime.cjs") --dev
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: Could not prepare the runtime files in bin/" -ForegroundColor Red
    exit 1
}

# Clone OBS source for headers
$ObsSourceDir = Join-Path $ThirdParty "obs-studio-src"
if (!(Test-Path $ObsSourceDir)) {
    Write-Host "`n[Bonus] Cloning OBS source for headers..."
    git clone --depth 1 --branch $OBS_VERSION https://github.com/obsproject/obs-studio.git $ObsSourceDir 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Write-Host "  Cloned OBS source for headers" -ForegroundColor Green
    } else {
        Write-Host "  Warning: Could not clone OBS source (headers may need manual setup)" -ForegroundColor Yellow
    }
}

Write-Host "`n=== Setup Complete ===" -ForegroundColor Green
Write-Host ""
Write-Host "Next step: Run .\build.ps1 to build ClipVault"
