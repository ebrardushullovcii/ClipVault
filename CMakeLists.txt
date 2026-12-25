cmake_minimum_required(VERSION 3.20)
project(ClipVault VERSION 0.1.0 LANGUAGES CXX RC)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

# Leave RC, linking and explicitly configured C++ launchers alone. Recheck
# PATH on configure so uninstalling ccache does not break an existing build.
if(MINGW AND NOT DEFINED CMAKE_CXX_COMPILER_LAUNCHER)
    unset(CLIPVAULT_CCACHE CACHE)
    find_program(CLIPVAULT_CCACHE ccache)
    if(CLIPVAULT_CCACHE)
        set(CMAKE_CXX_COMPILER_LAUNCHER "${CLIPVAULT_CCACHE}")
    endif()
endif()

# Output to bin/
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY ${CMAKE_SOURCE_DIR}/bin)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY_DEBUG ${CMAKE_SOURCE_DIR}/bin)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY_RELEASE ${CMAKE_SOURCE_DIR}/bin)

# OBS paths
set(OBS_SRC_DIR ${CMAKE_SOURCE_DIR}/third_party/obs-studio-src)
set(OBS_BIN_DIR ${CMAKE_SOURCE_DIR}/bin)

# Source files
set(SOURCES
    src/main.cpp
    src/logger.cpp
    src/config.cpp
    src/tray.cpp
    src/hotkey.cpp
    src/paths.cpp
    src/away.cpp
    src/crash_recovery.cpp
    src/obs_core.cpp
    src/obs_tuning.cpp
    src/capture.cpp
    src/capture_control.cpp
    src/capture_windows.cpp
    src/clip_thumbnail.cpp
    src/window_capture.cpp
    src/encoder.cpp
    src/encoder_select.cpp
    src/replay.cpp
    src/audio_devices.cpp
    src/wasapi_loopback.cpp
    src/game_catalog.cpp
    src/app_audio.cpp
    src/game_detector.cpp
    src/clipvault.rc
)

# Create executable as Windows GUI app (no console window)
add_executable(ClipVault WIN32 ${SOURCES})

# Include directories
target_include_directories(ClipVault PRIVATE
    ${CMAKE_SOURCE_DIR}/src
    ${OBS_SRC_DIR}/libobs
    ${OBS_SRC_DIR}/libobs/media-io
    ${OBS_SRC_DIR}/libobs/util
    ${OBS_SRC_DIR}/libobs/graphics
    ${OBS_SRC_DIR}/libobs/callback
)

# OBS linking - we'll use runtime loading instead of compile-time linking
# This avoids DLL loading issues at startup
# target_link_libraries(ClipVault PRIVATE ${OBS_BIN_DIR}/obs.dll)

# Windows libraries
target_link_libraries(ClipVault PRIVATE
    shlwapi
    shell32
    user32
    dwmapi
    d3d11
    dxgi
    psapi
    runtimeobject
    winmm
    ole32
    uuid
    version
    wtsapi32
)

# Static linking to avoid C++ runtime mismatch
set(CMAKE_EXE_LINKER_FLAGS "-static-libgcc -static-libstdc++")

# Windows defines
target_compile_definitions(ClipVault PRIVATE
    _WIN32_WINNT=0x0A00
    WIN32_LEAN_AND_MEAN
    NOMINMAX
    _CRT_SECURE_NO_WARNINGS
)

# Copy config files to bin
add_custom_command(TARGET ClipVault POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E make_directory ${CMAKE_SOURCE_DIR}/bin/config
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
        ${CMAKE_SOURCE_DIR}/config/settings.json
        ${CMAKE_SOURCE_DIR}/bin/config/settings.json
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
        ${CMAKE_SOURCE_DIR}/config/games_database.json
        ${CMAKE_SOURCE_DIR}/bin/config/games_database.json
    COMMENT "Copying config files"
)

# Copy OBS DLLs if they exist (from OBS build output)
if(EXISTS ${CMAKE_SOURCE_DIR}/third_party/obs-studio-src/build/rundir/release/64bit)
    add_custom_command(TARGET ClipVault POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_directory
            ${CMAKE_SOURCE_DIR}/third_party/obs-studio-src/build/rundir/release/64bit
            ${CMAKE_SOURCE_DIR}/bin
        COMMENT "Copying OBS DLLs from build"
    )
endif()

# Copy obs-nvenc.dll from pre-built OBS download (required for NVENC hardware encoding)
if(EXISTS ${CMAKE_SOURCE_DIR}/third_party/obs-download/obs-plugins/64bit/obs-nvenc.dll)
    add_custom_command(TARGET ClipVault POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different
            ${CMAKE_SOURCE_DIR}/third_party/obs-download/obs-plugins/64bit/obs-nvenc.dll
            ${CMAKE_SOURCE_DIR}/bin/obs-plugins/64bit/obs-nvenc.dll
        COMMENT "Copying obs-nvenc.dll for NVENC hardware encoding support"
    )
endif()
