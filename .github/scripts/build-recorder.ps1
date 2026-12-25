# Shared by PR and release builds. Only CI can restore the compressed archive.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$archive = Join-Path $env:RUNNER_TEMP 'mingw.7z'
$url = 'https://github.com/niXman/mingw-builds-binaries/releases/download/16.2.0-rt_v14-rev1/x86_64-16.2.0-release-posix-seh-ucrt-rt_v14-rev1.7z'
$sha256 = '26788998d615856a915e1eeacb0854fce87bc608fa9a0c16f96bcbfdcf3415c0'
if (!(Test-Path -LiteralPath $archive)) {
    curl.exe --fail --silent --show-error --location --retry 3 --output $archive $url
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha256) {
    throw 'MinGW archive checksum mismatch'
}
7z x $archive "-o$env:RUNNER_TEMP" -y -bso0 -bsp0
$bin = Join-Path $env:RUNNER_TEMP 'mingw64\bin'
$env:Path = "$bin;$env:Path"
if ((Get-Command g++).Source -ne (Join-Path $bin 'g++.exe') -or (g++ -dumpfullversion) -ne '16.2.0') {
    throw 'Expected the pinned MinGW GCC 16.2.0'
}
# Subsequent encoder tests must use this compiler too.
Add-Content -LiteralPath $env:GITHUB_PATH -Value $bin

pwsh -NoProfile -File setup-obs.ps1
if ((git -C third_party/obs-studio-src rev-parse HEAD) -ne '0b2c85845e20f41c612cfe2583e380bd436b6b3c') {
    throw 'Unexpected OBS 31.0.0 header revision'
}
npm run backend:build
if (!(Test-Path -LiteralPath 'bin\ffmpeg.exe')) { throw 'Missing pinned FFmpeg' }
