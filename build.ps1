<#
.SYNOPSIS
    Build script for ClipVault

.PARAMETER Clean
    Remove build directory before building

.PARAMETER Run
    Run the application after building

.PARAMETER Debug
    Build with debug configuration

.PARAMETER Setup
    First-time setup (clone OBS, build libobs)

.NOTES
    Set CLIPVAULT_BUILD_JOBS to override the default of four parallel jobs.

.EXAMPLE
    .\build.ps1
    .\build.ps1 -Clean
    .\build.ps1 -Run
    .\build.ps1 -Setup
#>

param(
    [switch]$Clean,
    [switch]$Run,
    [switch]$Debug,
    [switch]$Setup
)

$ErrorActionPreference = "Stop"
$ProjectRoot = $PSScriptRoot
$Jobs = 4
if ($env:CLIPVAULT_BUILD_JOBS) {
    if ($env:CLIPVAULT_BUILD_JOBS -notmatch '^[1-9][0-9]*$') {
        throw "CLIPVAULT_BUILD_JOBS must be a positive integer"
    }
    $Jobs = [int]$env:CLIPVAULT_BUILD_JOBS
}

Write-Host "=== ClipVault Build ===" -ForegroundColor Cyan

# Check only the output this checkout would replace, before setup or cleanup.
function Assert-BackendUnlocked {
    param([string]$Root)
    # Windows PowerShell can inherit only PowerShell 7's module directories.
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1" -Scope Local -NoClobber -ErrorAction Stop
    }
    $backend = Join-Path $Root 'bin\ClipVault.exe'
    $escaped = $backend.Replace('\', '\\').Replace("'", "\'")
    $locks = Get-CimInstance Win32_Process -Filter "ExecutablePath='$escaped'" -ErrorAction Stop |
        Where-Object { $_.ExecutablePath -ieq $backend }
    if ($locks) {
        $ids = ($locks | ForEach-Object { $_.ProcessId }) -join ', '
        throw "Build blocked: $backend is running (PID $ids). Close only this checkout's backend before rebuilding."
    }
}

Assert-BackendUnlocked $ProjectRoot

# Check for required tools
function Check-Tool {
    param([string]$Name, [string]$Command)

    if (!(Get-Command $Command -ErrorAction SilentlyContinue)) {
        Write-Host "ERROR: $Name not found. Install with: scoop install $Name" -ForegroundColor Red
        exit 1
    }
}

function Resolve-MingwToolchain {
    $gxx = Get-Command g++ -ErrorAction SilentlyContinue
    $gcc = Get-Command gcc -ErrorAction SilentlyContinue
    if ($gxx -and $gcc) {
        return @{
            Gxx = $gxx.Source
            Gcc = $gcc.Source
            BinDir = Split-Path $gxx.Source
        }
    }

    $candidateRoots = @(
        (Join-Path $env:USERPROFILE "scoop\apps\mingw\current\bin"),
        "C:\mingw64\bin",
        "C:\msys64\mingw64\bin"
    ) | Where-Object { $_ -and (Test-Path $_) }

    foreach ($binDir in $candidateRoots) {
        $resolvedGxx = Join-Path $binDir "g++.exe"
        $resolvedGcc = Join-Path $binDir "gcc.exe"
        if ((Test-Path $resolvedGxx) -and (Test-Path $resolvedGcc)) {
            return @{
                Gxx = $resolvedGxx
                Gcc = $resolvedGcc
                BinDir = $binDir
            }
        }
    }

    return $null
}

Check-Tool "CMake" "cmake"
$MinGW = Resolve-MingwToolchain
if (-not $MinGW) {
    Write-Host "ERROR: MinGW not found. Install with: scoop install mingw" -ForegroundColor Red
    exit 1
}

# Setup - clone OBS and build libobs
if ($Setup) {
    Write-Host "`n[Setup] This will clone OBS Studio and build libobs..." -ForegroundColor Yellow

    # Create third_party directory
    $ThirdParty = Join-Path $ProjectRoot "third_party"
    if (!(Test-Path $ThirdParty)) {
        New-Item -ItemType Directory -Path $ThirdParty | Out-Null
    }

    # Clone OBS if not present
    $ObsDir = Join-Path $ThirdParty "obs-studio-src"
    if (!(Test-Path $ObsDir)) {
        Write-Host "Cloning OBS Studio (this may take a while)..."
        git clone --depth 1 --branch 31.0.0 https://github.com/obsproject/obs-studio.git $ObsDir
        if ($LASTEXITCODE -ne 0) {
            Write-Host "ERROR: Failed to clone OBS Studio" -ForegroundColor Red
            exit 1
        }
    } else {
        Write-Host "OBS Studio already cloned"
    }

    Write-Host "`n[Setup] OBS cloned. Building libobs will be added in Phase 1.2" -ForegroundColor Green
    Write-Host "For now, the basic build system is ready.`n"
}

# Clean
if ($Clean) {
    Write-Host "`n[Clean] Removing build directory..."
    $BuildDir = Join-Path $ProjectRoot "build"
    if (Test-Path $BuildDir) {
        Remove-Item -Recurse -Force $BuildDir
    }

    $BinExe = Join-Path $ProjectRoot "bin\ClipVault.exe"
    if (Test-Path $BinExe) {
        Remove-Item -Force $BinExe
    }
}

# Create build directory
$BuildDir = Join-Path $ProjectRoot "build"
if (!(Test-Path $BuildDir)) {
    New-Item -ItemType Directory -Path $BuildDir | Out-Null
}

# Configure
$BuildType = if ($Debug) { "Debug" } else { "Release" }

$BuildProcess = [System.Diagnostics.Process]::GetCurrentProcess()
$OriginalPriority = $BuildProcess.PriorityClass
$OriginalCacheDir = $env:CCACHE_DIR
$OriginalBaseDir = $env:CCACHE_BASEDIR
Push-Location $BuildDir
try {
    $BuildProcess.PriorityClass = 'BelowNormal'
    # Explicitly specify MinGW compilers to avoid Clang being picked up
    $env:Path = "$($MinGW.BinDir);$env:Path"
    $env:CC = $MinGW.Gcc
    $env:CXX = $MinGW.Gxx
    $Ccache = Get-Command ccache -CommandType Application -ErrorAction SilentlyContinue
    if ($Ccache) {
        if (!$env:CCACHE_DIR -and (Test-Path 'E:\dev-caches' -PathType Container)) {
            $env:CCACHE_DIR = 'E:\dev-caches\ccache'
        }
        if (!$env:CCACHE_BASEDIR) { $env:CCACHE_BASEDIR = $ProjectRoot }
    }

    # Make tracks CMake dependencies, but not our arguments or the optional OBS inputs.
    $ConfigureArgs = @(
        "..", "-G", "MinGW Makefiles", "-DCMAKE_BUILD_TYPE=$BuildType",
        "-DCMAKE_C_COMPILER=$env:CC", "-DCMAKE_CXX_COMPILER=$env:CXX"
    )
    $ConfigureKey = @(
        $ConfigureArgs
        $Ccache.Source
        (Get-FileHash ..\CMakeLists.txt).Hash
        (Test-Path ..\third_party\obs-studio-src\build\rundir\release\64bit)
        (Test-Path ..\third_party\obs-download\obs-plugins\64bit\obs-nvenc.dll)
    ) -join '|'
    $Stamp = ".configure-stamp"
    if (!(Test-Path Makefile) -or !(Test-Path CMakeCache.txt) -or !(Test-Path $Stamp) -or
        (Get-Content $Stamp -Raw) -ne "$ConfigureKey|$((Get-FileHash CMakeCache.txt).Hash)") {
        Write-Host "`n[Configure] Running CMake..."
        cmake @ConfigureArgs
        if ($LASTEXITCODE -ne 0) {
            Write-Host "ERROR: CMake configuration failed" -ForegroundColor Red
            exit 1
        }
        Set-Content $Stamp "$ConfigureKey|$((Get-FileHash CMakeCache.txt).Hash)" -NoNewline
    } else {
        Write-Host "`n[Configure] Reusing $BuildType Makefile"
    }

    # Build
    Write-Host "`n[Build] Compiling ($Jobs jobs, $($BuildProcess.PriorityClass))..."
    cmake --build . --parallel $Jobs
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERROR: Build failed" -ForegroundColor Red
        exit 1
    }
} finally {
    $env:CCACHE_DIR = $OriginalCacheDir
    $env:CCACHE_BASEDIR = $OriginalBaseDir
    $BuildProcess.PriorityClass = $OriginalPriority
    Pop-Location
}

Write-Host "`n[Success] Build complete!" -ForegroundColor Green
Write-Host "Output: bin\ClipVault.exe"

# Copy MinGW runtime DLLs (required for the backend to run on other PCs)
Write-Host "`n[Copy] Copying MinGW runtime DLLs..."
$MinGWPath = $MinGW.BinDir
$MinGWDLLs = @("libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll")
$DestDir = Join-Path $ProjectRoot "bin"

foreach ($dll in $MinGWDLLs) {
    $Src = Join-Path $MinGWPath $dll
    if (Test-Path $Src) {
        Copy-Item $Src $DestDir -Force
        Write-Host "  Copied: $dll" -ForegroundColor Gray
    } else {
        Write-Host "  WARNING: $dll not found in MinGW directory" -ForegroundColor Yellow
    }
}

# Copy tray icon asset used by the backend
Write-Host "`n[Copy] Copying tray icon asset..."
$IconAssets = @(
    @{ Source = Join-Path $ProjectRoot "64x64.png"; Destination = Join-Path $DestDir "64x64.png" },
    @{ Source = Join-Path $ProjectRoot "64x64-2.png"; Destination = Join-Path $DestDir "64x64-2.png" },
    @{ Source = Join-Path $ProjectRoot "ui/public/icons/tray.ico"; Destination = Join-Path $DestDir "tray.ico" }
)

foreach ($asset in $IconAssets) {
    if (Test-Path $asset.Source) {
        Copy-Item $asset.Source $asset.Destination -Force
        Write-Host "  Copied: $(Split-Path $asset.Destination -Leaf)" -ForegroundColor Gray
    } else {
        Write-Host "  WARNING: $(Split-Path $asset.Source -Leaf) not found" -ForegroundColor Yellow
    }
}

# Stamp the backend executable with the app icon for Explorer/Task Manager.
$BackendExe = Join-Path $ProjectRoot "bin\ClipVault.exe"
$AppIcon = Join-Path $ProjectRoot "ui\public\icons\icon.ico"
$IconStamp = Join-Path $BuildDir ".icon-stamp"
function Get-IconStamp {
    return "$((Get-FileHash $BackendExe).Hash)|$((Get-FileHash $AppIcon).Hash)"
}
$Node = Get-Command node -ErrorAction SilentlyContinue
if ((Test-Path $BackendExe) -and (Test-Path $AppIcon) -and (Test-Path $IconStamp) -and
    (Get-Content $IconStamp -Raw) -eq (Get-IconStamp)) {
    Write-Host "`n[Resource] Backend icon already set"
} elseif ($Node -and (Test-Path $BackendExe) -and (Test-Path $AppIcon)) {
    Push-Location $ProjectRoot
    try {
        & $Node.Source -e "const path = require('path'); const rcedit = require('rcedit'); const exePath = path.resolve(process.argv[1]); const iconPath = path.resolve(process.argv[2]); rcedit(exePath, { icon: iconPath }).catch(err => { console.error(err); process.exit(1); });" "$BackendExe" "$AppIcon"
    } finally {
        Pop-Location
    }
    if ($LASTEXITCODE -eq 0) {
        Set-Content $IconStamp (Get-IconStamp) -NoNewline
        Write-Host "  Updated: ClipVault.exe icon" -ForegroundColor Gray
    } else {
        Write-Host "  WARNING: Failed to update ClipVault.exe icon via rcedit" -ForegroundColor Yellow
    }
} else {
    Write-Host "  WARNING: Skipping icon update because node, icon.ico, or ClipVault.exe is missing" -ForegroundColor Yellow
}

# Copy clip saved sound (notification)
Write-Host "`n[Copy] Copying clip saved sound..."
$ClipSoundSrc = Join-Path $ProjectRoot "ui/resources/bin/clip_saved.wav"
$ClipSoundDest = Join-Path $DestDir "clip_saved.wav"
if (Test-Path $ClipSoundSrc) {
    Copy-Item $ClipSoundSrc $ClipSoundDest -Force
    Write-Host "  Copied: clip_saved.wav" -ForegroundColor Gray
} else {
    Write-Host "  WARNING: clip_saved.wav not found in ui/resources/bin" -ForegroundColor Yellow
}

# Third-party runtime files: OBS plugins and helpers, the pinned FFmpeg tools
# and the Visual C++ runtime. The same list (ui/build/runtimeManifest.cjs)
# fills this folder and the packaged app.
Write-Host "`n[Runtime] Syncing runtime files into bin/..."
if (!$Node) {
    Write-Host "ERROR: node not found; it fetches the pinned FFmpeg build" -ForegroundColor Red
    exit 1
}
& $Node.Source (Join-Path $ProjectRoot "ui/build/stageRuntime.cjs") --dev
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: Could not prepare the runtime files in bin/" -ForegroundColor Red
    exit 1
}

# Run
if ($Run) {
    Write-Host "`n[Run] Starting ClipVault..."
    $Exe = Join-Path $ProjectRoot "bin\ClipVault.exe"
    if (Test-Path $Exe) {
        & $Exe
    } else {
        Write-Host "ERROR: Executable not found" -ForegroundColor Red
        exit 1
    }
}
