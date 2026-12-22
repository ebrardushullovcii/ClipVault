#include "obs_tuning.h"
#include "logger.h"
#include "paths.h"
#include "wasapi_loopback.h"

#include <d3d11.h>

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <map>
#include <mutex>
#include <string>
#include <utility>

#ifndef CREATE_WAITABLE_TIMER_HIGH_RESOLUTION
#define CREATE_WAITABLE_TIMER_HIGH_RESOLUTION 0x00000002
#endif

namespace clipvault {
namespace {

// Same layout as PROCESS_POWER_THROTTLING_STATE; older MinGW headers lack it.
struct PowerThrottlingState {
    ULONG version = 1;
    ULONG control_mask = 0;
    ULONG state_mask = 0;
};
constexpr ULONG kThrottleExecutionSpeed = 0x1;
constexpr ULONG kIgnoreTimerResolution = 0x4;
constexpr int kProcessPowerThrottling = 4;

HANDLE create_frame_timer()
{
    // Windows 10 1803+. Anything older keeps libobs' own pacing.
    return CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
        TIMER_MODIFY_STATE | SYNCHRONIZE);
}

// Drop-in for os_sleepto_ns(): wait until target_ns on the QPC clock and return
// whether there was anything to wait for.
bool sleep_until(uint64_t target_ns)
{
    uint64_t now = qpc_now_ns();
    if (now >= target_ns) return false;

    thread_local HANDLE timer = create_frame_timer();
    do {
        const uint64_t remaining_100ns = (target_ns - now) / 100;
        LARGE_INTEGER due;
        due.QuadPart = -static_cast<LONGLONG>(remaining_100ns > 0 ? remaining_100ns : 1);
        // Every frame of every clip depends on this returning, so never rely on
        // the timer alone.
        const DWORD limit_ms = static_cast<DWORD>(remaining_100ns / 10000) + 20;
        const bool set = timer && SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE);
        if (!set) Sleep(1);
        if (!set || WaitForSingleObject(timer, limit_ms) != WAIT_OBJECT_0) {
            // The old handle is left alone: it may not be ours any more.
            static int replaced = 0;
            if (replaced < 10) {
                ++replaced;
                LOG_WARNING(std::string("Frame pacing: the timer ") + (set ? "did not fire in time" : "could not be set") + "; replacing it");
                timer = create_frame_timer();
            }
        }
        now = qpc_now_ns();
    } while (now < target_ns);
    return true;
}

// Point an exported function of a DLL in this process at our replacement.
bool redirect_export(HMODULE module, const char* name, void* replacement)
{
    auto* target = reinterpret_cast<uint8_t*>(GetProcAddress(module, name));
    if (!target) return false;

    // movabs rax, replacement; jmp rax
    uint8_t jump[12] = {0x48, 0xB8, 0, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xE0};
    std::memcpy(jump + 2, &replacement, sizeof(replacement));

    // Only overwrite a real function body that is long enough to hold the jump.
    DWORD64 image_base = 0;
    const auto* function = RtlLookupFunctionEntry(reinterpret_cast<DWORD64>(target), &image_base, nullptr);
    if (!function || image_base + function->BeginAddress != reinterpret_cast<DWORD64>(target) ||
        function->EndAddress - function->BeginAddress < sizeof(jump)) return false;

    DWORD previous = 0;
    if (!VirtualProtect(target, sizeof(jump), PAGE_EXECUTE_READWRITE, &previous)) return false;
    std::memcpy(target, jump, sizeof(jump));
    VirtualProtect(target, sizeof(jump), previous, &previous);
    FlushInstructionCache(GetCurrentProcess(), target, sizeof(jump));
    return true;
}

// Address slot through which `module` calls `function` from `dll`.
void** find_import(HMODULE module, const char* dll, const char* function)
{
    auto* base = reinterpret_cast<uint8_t*>(module);
    const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(base);
    const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS*>(base + dos->e_lfanew);
    const auto& directory = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
    if (!directory.VirtualAddress) return nullptr;

    for (const auto* import = reinterpret_cast<const IMAGE_IMPORT_DESCRIPTOR*>(base + directory.VirtualAddress);
         import->Name; ++import) {
        if (_stricmp(reinterpret_cast<const char*>(base + import->Name), dll) != 0 || !import->OriginalFirstThunk) continue;
        const auto* names = reinterpret_cast<const IMAGE_THUNK_DATA*>(base + import->OriginalFirstThunk);
        auto* slots = reinterpret_cast<IMAGE_THUNK_DATA*>(base + import->FirstThunk);
        for (; names->u1.AddressOfData; ++names, ++slots) {
            if (IMAGE_SNAP_BY_ORDINAL(names->u1.Ordinal)) continue;
            const auto* entry = reinterpret_cast<const IMAGE_IMPORT_BY_NAME*>(base + names->u1.AddressOfData);
            if (std::strcmp(reinterpret_cast<const char*>(entry->Name), function) == 0) {
                return reinterpret_cast<void**>(&slots->u1.Function);
            }
        }
    }
    return nullptr;
}

using AvcodecOpen2 = int (*)(void* context, const void* codec, void** options);
using AvOptSet = int (*)(void* object, const char* name, const char* value, int search_flags);
AvcodecOpen2 g_avcodec_open2 = nullptr;
AvOptSet g_av_opt_set = nullptr;

int open_codec(void* context, const void* codec, void** options)
{
    // Only FFmpeg's AAC encoder has this option; the call does nothing for others.
    constexpr int kSearchChildren = 1;
    g_av_opt_set(context, "aac_coder", "fast", kSearchChildren);
    return g_avcodec_open2(context, codec, options);
}

HRESULT WINAPI create_device(IDXGIAdapter* adapter, D3D_DRIVER_TYPE type, HMODULE software, UINT flags,
    const D3D_FEATURE_LEVEL* levels, UINT level_count, UINT sdk, ID3D11Device** device,
    D3D_FEATURE_LEVEL* level, ID3D11DeviceContext** context)
{
    const HRESULT result = D3D11CreateDevice(adapter, type, software,
        flags | D3D11_CREATE_DEVICE_PREVENT_INTERNAL_THREADING_OPTIMIZATIONS,
        levels, level_count, sdk, device, level, context);
    return SUCCEEDED(result) ? result
        : D3D11CreateDevice(adapter, type, software, flags, levels, level_count, sdk, device, level, context);
}

// The NVENC plugin looks the function up by name instead of importing it.
FARPROC WINAPI find_function(HMODULE module, LPCSTR name)
{
    if (reinterpret_cast<uintptr_t>(name) > 0xFFFF && std::strcmp(name, "D3D11CreateDevice") == 0) {
        return reinterpret_cast<FARPROC>(reinterpret_cast<void*>(&create_device));
    }
    return GetProcAddress(module, name);
}

// The start of nvEncodeAPI.h's NV_ENCODE_API_FUNCTION_LIST.
struct NvencFunctions {
    uint32_t version;
    uint32_t reserved;
    void* others[27];
    int (*destroy_encoder)(void* encoder);
    void* more[2];
    int (*register_texture)(void* encoder, void* parameters);
    int (*unregister_texture)(void* encoder, void* texture);
};
static_assert(offsetof(NvencFunctions, destroy_encoder) == 0xE0 && offsetof(NvencFunctions, unregister_texture) == 0x100);

struct NvencEncoder {
    int textures = 0;
    bool ending = false;
};

using FindSymbol = void* (*)(void* library, const char* name);
using CreateNvencInstance = int (*)(NvencFunctions* functions);
FindSymbol g_find_symbol = nullptr;
CreateNvencInstance g_create_nvenc_instance = nullptr;
NvencFunctions g_nvenc{};
std::mutex g_nvenc_mutex;
std::map<void*, NvencEncoder> g_nvenc_encoders;

int register_nvenc_texture(void* encoder, void* parameters)
{
    const int result = g_nvenc.register_texture(encoder, parameters);
    std::lock_guard<std::mutex> lock(g_nvenc_mutex);
    if (result == 0) ++g_nvenc_encoders[encoder].textures;
    return result;
}

int unregister_nvenc_texture(void* encoder, void* texture)
{
    const int result = g_nvenc.unregister_texture(encoder, texture);
    bool finished = false;
    {
        std::lock_guard<std::mutex> lock(g_nvenc_mutex);
        const auto found = g_nvenc_encoders.find(encoder);
        if (found != g_nvenc_encoders.end() && --found->second.textures <= 0) {
            finished = found->second.ending;
            g_nvenc_encoders.erase(found);
        }
    }
    if (finished) g_nvenc.destroy_encoder(encoder);
    return result;
}

int destroy_nvenc_encoder(void* encoder)
{
    {
        std::lock_guard<std::mutex> lock(g_nvenc_mutex);
        const auto found = g_nvenc_encoders.find(encoder);
        if (found != g_nvenc_encoders.end()) {
            found->second.ending = true; // Its last texture takes it along.
            return 0;
        }
    }
    return g_nvenc.destroy_encoder(encoder);
}

int create_nvenc_instance(NvencFunctions* functions)
{
    const int result = g_create_nvenc_instance(functions);
    if (result != 0) return result;
    g_nvenc.destroy_encoder = std::exchange(functions->destroy_encoder, &destroy_nvenc_encoder);
    g_nvenc.register_texture = std::exchange(functions->register_texture, &register_nvenc_texture);
    g_nvenc.unregister_texture = std::exchange(functions->unregister_texture, &unregister_nvenc_texture);
    return result;
}

void* find_nvenc_symbol(void* library, const char* name)
{
    void* symbol = g_find_symbol(library, name);
    if (!symbol || std::strcmp(name, "NvEncodeAPICreateInstance") != 0) return symbol;
    g_create_nvenc_instance = reinterpret_cast<CreateNvencInstance>(symbol);
    return reinterpret_cast<void*>(&create_nvenc_instance);
}

// Loading a plugin early gives OBS this same copy later.
HMODULE load_nvenc_plugin(const std::string& exe_dir)
{
    return LoadLibraryExW(paths::to_wide(exe_dir + "\\obs-plugins\\64bit\\obs-nvenc.dll").c_str(),
        nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
}

bool replace_import(HMODULE module, const char* dll, const char* function, void* replacement)
{
    void** slot = module ? find_import(module, dll, function) : nullptr;
    DWORD previous = 0;
    if (!slot || !VirtualProtect(slot, sizeof(*slot), PAGE_READWRITE, &previous)) return false;
    *slot = replacement;
    VirtualProtect(slot, sizeof(*slot), previous, &previous);
    return true;
}

} // namespace

void use_single_threaded_drivers(const std::string& exe_dir)
{
    const HMODULE graphics = LoadLibraryExW(paths::to_wide(exe_dir + "\\libobs-d3d11.dll").c_str(),
        nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
    const bool renderer = replace_import(graphics, "d3d11.dll", "D3D11CreateDevice", reinterpret_cast<void*>(&create_device));
    const bool encoder = replace_import(load_nvenc_plugin(exe_dir), "KERNEL32.dll", "GetProcAddress",
        reinterpret_cast<void*>(&find_function));
    LOG_INFO(std::string("Driver worker threads: ") + (renderer ? "off for rendering" : "default for rendering") +
        (encoder ? ", off for NVENC" : ""));
}

void fix_nvenc_teardown(const std::string& exe_dir)
{
    const HMODULE plugin = load_nvenc_plugin(exe_dir);
    if (!plugin) return; // Built without it.
    void** slot = find_import(plugin, "obs.dll", "os_dlsym");
    if (slot) g_find_symbol = reinterpret_cast<FindSymbol>(*slot);
    if (!slot || !replace_import(plugin, "obs.dll", "os_dlsym", reinterpret_cast<void*>(&find_nvenc_symbol))) {
        LOG_WARNING("NVENC: could not correct the order in which OBS frees an encoder");
    }
}

void keep_recorder_timing_precise()
{
    // Windows 11 may move a process without a visible window to efficiency
    // cores and coarse timers, which shows up as uneven or dropped frames.
    PowerThrottlingState state;
    state.control_mask = kThrottleExecutionSpeed | kIgnoreTimerResolution;
    if (!SetProcessInformation(GetCurrentProcess(),
            static_cast<PROCESS_INFORMATION_CLASS>(kProcessPowerThrottling), &state, sizeof(state))) {
        // Windows 10 only knows the execution speed flag.
        state.control_mask = kThrottleExecutionSpeed;
        SetProcessInformation(GetCurrentProcess(),
            static_cast<PROCESS_INFORMATION_CLASS>(kProcessPowerThrottling), &state, sizeof(state));
    }
}

void use_timer_for_frame_pacing(HMODULE obs)
{
    // libobs sleeps to within 1-2 ms of the next frame and then spins until it
    // is due. At 60 fps that burns most of what the graphics thread uses.
    const HANDLE probe = create_frame_timer();
    if (!probe) {
        LOG_INFO("Frame pacing: libobs default (no high-resolution timer on this Windows version)");
        return;
    }
    CloseHandle(probe);
    if (redirect_export(obs, "os_sleepto_ns", reinterpret_cast<void*>(&sleep_until))) {
        LOG_INFO("Frame pacing: high-resolution timer");
    } else {
        LOG_WARNING("Frame pacing: libobs default (could not install the timer)");
    }
}

void use_fast_aac_encoder()
{
    // FFmpeg recommends the fast search above 64 kbps per channel pair: same
    // bitrate and equal or better quality there for well under half the CPU.
    const HMODULE plugin = GetModuleHandleW(L"obs-ffmpeg.dll");
    const HMODULE avutil = GetModuleHandleW(L"avutil-59.dll");
    void** slot = plugin ? find_import(plugin, "avcodec-61.dll", "avcodec_open2") : nullptr;
    g_av_opt_set = avutil ? reinterpret_cast<AvOptSet>(GetProcAddress(avutil, "av_opt_set")) : nullptr;
    if (slot) g_avcodec_open2 = reinterpret_cast<AvcodecOpen2>(*slot);
    if (slot && g_av_opt_set &&
        replace_import(plugin, "avcodec-61.dll", "avcodec_open2", reinterpret_cast<void*>(&open_codec))) {
        LOG_INFO("AAC encoder: fast search");
    } else {
        LOG_WARNING("AAC encoder: FFmpeg default search (could not select the fast one)");
    }
}

} // namespace clipvault
