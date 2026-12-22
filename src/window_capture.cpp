#include "window_capture.h"
#include "config.h"
#include "logger.h"
#include "obs_core.h"

#include <obs.h>
#include <obs-source.h>
#include <graphics/graphics.h>

// MinGW's headers declare this specialization twice.
#define ____FIReference_1_boolean_INTERFACE_DEFINED__
#include <d3d11_4.h>
#include <dwmapi.h>
#include <dxgi.h>
#include <roapi.h>
#include <winstring.h>
#include <windows.foundation.metadata.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cwchar>
#include <string>
#include <utility>
#include <vector>

namespace clipvault {

// Interfaces newer than MinGW's headers. Not in the anonymous namespace: there
// GCC knows that nothing implements them and compiles calls to them into a crash.

struct IDxgiAccess : IUnknown {
    virtual HRESULT STDMETHODCALLTYPE GetInterface(REFIID iid, void** object) = 0;
};
const IID kIidDxgiAccess = {0xA9B3D012, 0x3DF2, 0x4EE3, {0xB8, 0xD1, 0x86, 0x95, 0xF4, 0x57, 0xD3, 0xC1}};

// GraphicsCaptureSession.MinUpdateInterval, Windows 11 24H2.
struct ISessionInterval : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE get_MinUpdateInterval(INT64* ticks) = 0;
    virtual HRESULT STDMETHODCALLTYPE put_MinUpdateInterval(INT64 ticks) = 0;
};
const IID kIidSessionInterval = {0x67C0EA62, 0x1F85, 0x5061, {0x92, 0x5A, 0x23, 0x9B, 0xE0, 0xAC, 0x09, 0xCB}};
const IID kIidItemInterop = {0x3628E81B, 0x3CAC, 0x4C60, {0xB7, 0xF4, 0x23, 0xCE, 0x0E, 0x0C, 0x33, 0x56}};

// GraphicsCaptureAccess.RequestAccessAsync, Windows 11.
struct ICaptureAccess : IInspectable {
    virtual HRESULT STDMETHODCALLTYPE RequestAccessAsync(int kind, IInspectable** operation) = 0;
};
const IID kIidCaptureAccess = {0x743ED370, 0x06EC, 0x5040, {0xA5, 0x8A, 0x90, 0x1F, 0x0F, 0x75, 0x70, 0x95}};
constexpr int kBorderlessAccess = 0;

namespace {

using namespace ABI::Windows::Graphics::Capture;
using namespace ABI::Windows::Graphics::DirectX;
using namespace ABI::Windows::Graphics::DirectX::Direct3D11;
using ABI::Windows::Foundation::IClosable;
using ABI::Windows::Graphics::SizeInt32;

constexpr float kRetrySeconds = 1.0f;
constexpr float kCursorCheckSeconds = 0.2f;
constexpr float kFreshFrameSeconds = 0.3f;

// ---- Small helpers

template <class T> void release(T*& object)
{
    if (object) object->Release();
    object = nullptr;
}

template <class T> void close(T*& object)
{
    if (!object) return;
    IClosable* closable = nullptr;
    if (SUCCEEDED(object->QueryInterface(__uuidof(IClosable), reinterpret_cast<void**>(&closable)))) {
        closable->Close();
        closable->Release();
    }
    release(object);
}

template <class T> T* activation_factory(const wchar_t* name, const IID& iid)
{
    HSTRING text = nullptr;
    T* factory = nullptr;
    if (FAILED(WindowsCreateString(name, static_cast<UINT32>(wcslen(name)), &text))) return nullptr;
    RoGetActivationFactory(text, iid, reinterpret_cast<void**>(&factory));
    WindowsDeleteString(text);
    return factory;
}

std::string hex(HRESULT result)
{
    char text[16];
    std::snprintf(text, sizeof(text), "0x%08lX", static_cast<unsigned long>(result));
    return text;
}

// ---- libobs graphics, loaded like everything else from obs.dll

#define OBS_GRAPHICS(X) \
    X(obs_enter_graphics) X(obs_leave_graphics) X(obs_source_showing) X(obs_get_base_effect) \
    X(obs_get_video_sdr_white_level) X(obs_data_get_int) X(obs_data_get_bool) \
    X(gs_get_device_obj) X(gs_texture_wrap_obj) X(gs_texture_destroy) X(gs_is_monitor_hdr) \
    X(gs_register_loss_callbacks) X(gs_unregister_loss_callbacks) X(gs_get_color_space) \
    X(gs_framebuffer_srgb_enabled) X(gs_enable_framebuffer_srgb) X(gs_enable_blending) \
    X(gs_effect_get_param_by_name) X(gs_effect_set_float) X(gs_effect_set_texture) \
    X(gs_effect_loop) X(gs_draw_sprite_subregion)

struct ObsGraphics {
#define DECLARE(name) decltype(&::name) name = nullptr;
    OBS_GRAPHICS(DECLARE)
#undef DECLARE
} obs;

bool load_obs_graphics(HMODULE module)
{
    bool complete = true;
#define LOAD(name) \
    obs.name = reinterpret_cast<decltype(obs.name)>(reinterpret_cast<void*>(GetProcAddress(module, #name))); \
    complete = complete && obs.name;
    OBS_GRAPHICS(LOAD)
#undef LOAD
    return complete;
}

// ---- The source

struct WindowCapture {
    obs_source_t* source = nullptr;
    HWND window = nullptr;
    bool cursor = true;

    // Read from any thread; 0 until there is a picture.
    std::atomic<uint32_t> width{0};
    std::atomic<uint32_t> height{0};

    // Graphics thread only.
    IGraphicsCaptureItem* item = nullptr;
    IDirect3DDevice* device = nullptr;
    IDirect3D11CaptureFramePool* pool = nullptr;
    IGraphicsCaptureSession* session = nullptr;
    IDirect3D11CaptureFrame* frame = nullptr; // Being shown, so its buffer is not reused
    gs_texture_t* picture = nullptr;          // That frame's texture, owned by `buffers`
    std::vector<std::pair<ID3D11Texture2D*, gs_texture_t*>> buffers;
    SizeInt32 pool_size{};
    int buffer_count = 3;
    bool hdr = false;
    uint32_t crop_x = 0;
    uint32_t crop_y = 0;
    bool was_showing = false;
    bool cursor_visible = true;
    float retry_in = 0.0f;
    float cursor_check_in = 0.0f;
    float fresh_frame_in = 0.0f;
};

void forget_picture(WindowCapture& capture)
{
    capture.width = 0;
    capture.height = 0;
    capture.picture = nullptr;
    release(capture.frame);
    for (auto& buffer : capture.buffers) {
        obs.gs_texture_destroy(buffer.second);
        buffer.first->Release();
    }
    capture.buffers.clear();
}

void end_session(WindowCapture& capture)
{
    close(capture.pool);
    close(capture.session);
    release(capture.device);
    release(capture.item);
}

void stop_session(WindowCapture& capture)
{
    forget_picture(capture);
    end_session(capture);
}

double refresh_rate(HWND window)
{
    MONITORINFOEXW monitor{};
    monitor.cbSize = sizeof(monitor);
    DEVMODEW mode{};
    mode.dmSize = sizeof(mode);
    if (!GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor) ||
        !EnumDisplaySettingsW(monitor.szDevice, ENUM_CURRENT_SETTINGS, &mode) || mode.dmDisplayFrequency < 24) return 60.0;
    return mode.dmDisplayFrequency;
}

// Ask for every refresh. Beyond twice the usual recording rate more frames add
// nothing, so very fast displays deliver every second or third one.
void request_frame_rate(WindowCapture& capture)
{
    const double refresh = refresh_rate(capture.window);
    const double every = std::max(1.0, std::floor(refresh / 120.0));
    const double delivered = refresh / every;
    // Room for what arrives between two recorded frames, plus the one on screen.
    capture.buffer_count = std::clamp(static_cast<int>(delivered / ConfigManager::instance().video().fps) + 2, 3, 5);

    ISessionInterval* interval = nullptr;
    if (FAILED(capture.session->QueryInterface(kIidSessionInterval, reinterpret_cast<void**>(&interval)))) return;
    // Half a refresh short of the target, so it never waits for one more.
    const HRESULT result = interval->put_MinUpdateInterval(static_cast<INT64>((every - 0.5) / refresh * 10000000.0));
    if (FAILED(result)) LOG_WARNING("Window capture stays at Windows' default frame rate: " + hex(result));
    interval->Release();
}

HRESULT create_pool(WindowCapture& capture)
{
    static auto* pools = activation_factory<IDirect3D11CaptureFramePoolStatics2>(
        L"Windows.Graphics.Capture.Direct3D11CaptureFramePool", __uuidof(IDirect3D11CaptureFramePoolStatics2));
    if (!pools) return E_NOINTERFACE;
    capture.hdr = obs.gs_is_monitor_hdr(MonitorFromWindow(capture.window, MONITOR_DEFAULTTONEAREST));
    const auto format = capture.hdr ? DirectXPixelFormat_R16G16B16A16Float : DirectXPixelFormat_B8G8R8A8UIntNormalized;
    return pools->CreateFreeThreaded(capture.device, format, capture.buffer_count, capture.pool_size, &capture.pool);
}

HRESULT start_session(WindowCapture& capture)
{
    static auto* items = activation_factory<IGraphicsCaptureItemInterop>(
        L"Windows.Graphics.Capture.GraphicsCaptureItem", kIidItemInterop);
    if (!items) return E_NOINTERFACE;
    HRESULT result = items->CreateForWindow(capture.window, __uuidof(IGraphicsCaptureItem),
        reinterpret_cast<void**>(&capture.item));
    if (FAILED(result)) return result;
    result = capture.item->get_Size(&capture.pool_size);
    if (FAILED(result)) return result;
    if (capture.pool_size.Width <= 0 || capture.pool_size.Height <= 0) return E_PENDING;

    // Buffers live on OBS's own device, which is what makes drawing them free.
    using CreateDevice = HRESULT(WINAPI*)(IDXGIDevice*, IInspectable**);
    static const auto create_device = reinterpret_cast<CreateDevice>(reinterpret_cast<void*>(
        GetProcAddress(GetModuleHandleW(L"d3d11.dll"), "CreateDirect3D11DeviceFromDXGIDevice")));
    IDXGIDevice* dxgi = nullptr;
    IInspectable* wrapper = nullptr;
    auto* d3d = static_cast<ID3D11Device*>(obs.gs_get_device_obj());
    if (!create_device || !d3d) return E_NOINTERFACE;
    // Windows works on the device from threads of its own while capturing.
    ID3D11Multithread* threads = nullptr;
    if (SUCCEEDED(d3d->QueryInterface(__uuidof(ID3D11Multithread), reinterpret_cast<void**>(&threads)))) {
        threads->SetMultithreadProtected(TRUE);
        threads->Release();
    }
    result = d3d->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgi));
    if (SUCCEEDED(result)) result = create_device(dxgi, &wrapper);
    if (SUCCEEDED(result)) result = wrapper->QueryInterface(__uuidof(IDirect3DDevice), reinterpret_cast<void**>(&capture.device));
    release(wrapper);
    release(dxgi);
    if (FAILED(result)) return result;

    capture.buffer_count = 4;
    result = create_pool(capture);
    if (SUCCEEDED(result)) result = capture.pool->CreateCaptureSession(capture.item, &capture.session);
    if (FAILED(result)) return result;
    request_frame_rate(capture);

    IGraphicsCaptureSession2* cursor = nullptr;
    if (SUCCEEDED(capture.session->QueryInterface(__uuidof(IGraphicsCaptureSession2), reinterpret_cast<void**>(&cursor)))) {
        cursor->put_IsCursorCaptureEnabled(capture.cursor);
        cursor->Release();
    }
    capture.cursor_visible = capture.cursor;
    IGraphicsCaptureSession3* border = nullptr;
    if (SUCCEEDED(capture.session->QueryInterface(__uuidof(IGraphicsCaptureSession3), reinterpret_cast<void**>(&border)))) {
        border->put_IsBorderRequired(false);
        border->Release();
    }
    return capture.session->StartCapture();
}

// Leaves out the title bar and borders of a windowed game.
void update_crop(WindowCapture& capture, uint32_t texture_width, uint32_t texture_height)
{
    RECT client{};
    RECT frame{};
    POINT corner{};
    uint32_t left = 0;
    uint32_t top = 0;
    uint32_t width = texture_width;
    uint32_t height = texture_height;
    if (!IsIconic(capture.window) && GetClientRect(capture.window, &client) && client.right > 0 && client.bottom > 0 &&
        SUCCEEDED(DwmGetWindowAttribute(capture.window, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame))) &&
        ClientToScreen(capture.window, &corner)) {
        left = static_cast<uint32_t>(std::max(0L, corner.x - frame.left));
        top = static_cast<uint32_t>(std::max(0L, corner.y - frame.top));
        if (left >= texture_width || top >= texture_height) return; // Mid-resize; keep the last crop.
        width = std::min<uint32_t>(texture_width - left, client.right);
        height = std::min<uint32_t>(texture_height - top, client.bottom);
    }
    capture.crop_x = left;
    capture.crop_y = top;
    capture.width = width;
    capture.height = height;
}

gs_texture_t* wrap_buffer(WindowCapture& capture, ID3D11Texture2D* texture)
{
    for (const auto& buffer : capture.buffers) {
        if (buffer.first == texture) return buffer.second;
    }
    gs_texture_t* wrapped = obs.gs_texture_wrap_obj(texture);
    if (!wrapped) return nullptr;
    texture->AddRef();
    capture.buffers.emplace_back(texture, wrapped);
    return wrapped;
}

// Makes `next` the picture. Takes ownership of it.
void show_frame(WindowCapture& capture, IDirect3D11CaptureFrame* next)
{
    SizeInt32 content{};
    IDirect3DSurface* surface = nullptr;
    IDxgiAccess* access = nullptr;
    ID3D11Texture2D* texture = nullptr;
    if (SUCCEEDED(next->get_ContentSize(&content)) && SUCCEEDED(next->get_Surface(&surface)) &&
        SUCCEEDED(surface->QueryInterface(kIidDxgiAccess, reinterpret_cast<void**>(&access))) &&
        SUCCEEDED(access->GetInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&texture)))) {
        if (gs_texture_t* picture = wrap_buffer(capture, texture)) {
            D3D11_TEXTURE2D_DESC description{};
            texture->GetDesc(&description);
            std::swap(capture.frame, next); // Releasing the old one returns its buffer.
            capture.picture = picture;
            update_crop(capture, description.Width, description.Height);
        }
    }
    release(texture);
    release(access);
    release(surface);
    release(next);

    const bool resized = content.Width != capture.pool_size.Width || content.Height != capture.pool_size.Height;
    const bool hdr = obs.gs_is_monitor_hdr(MonitorFromWindow(capture.window, MONITOR_DEFAULTTONEAREST));
    if ((resized && content.Width > 0 && content.Height > 0) || hdr != capture.hdr) {
        capture.pool_size = content;
        capture.hdr = hdr;
        // The old buffers stay valid until their frames are released.
        const auto format = hdr ? DirectXPixelFormat_R16G16B16A16Float : DirectXPixelFormat_B8G8R8A8UIntNormalized;
        capture.pool->Recreate(capture.device, format, capture.buffer_count, content);
        gs_texture_t* shown = capture.picture;
        auto& buffers = capture.buffers;
        buffers.erase(std::remove_if(buffers.begin(), buffers.end(), [shown](const auto& buffer) {
            if (buffer.second == shown) return false;
            obs.gs_texture_destroy(buffer.second);
            buffer.first->Release();
            return true;
        }), buffers.end());
    }
}

IDirect3D11CaptureFrame* newest_frame(WindowCapture& capture)
{
    IDirect3D11CaptureFrame* newest = nullptr;
    IDirect3D11CaptureFrame* next = nullptr;
    while (SUCCEEDED(capture.pool->TryGetNextFrame(&next)) && next) {
        release(newest);
        newest = std::exchange(next, nullptr);
    }
    return newest;
}

// Like OBS: the cursor belongs in the picture only while the game has focus.
void update_cursor(WindowCapture& capture)
{
    DWORD focused = 0;
    DWORD captured = 0;
    GetWindowThreadProcessId(GetForegroundWindow(), &focused);
    GetWindowThreadProcessId(capture.window, &captured);
    const bool visible = capture.cursor && focused == captured;
    if (visible == capture.cursor_visible) return;
    IGraphicsCaptureSession2* cursor = nullptr;
    if (SUCCEEDED(capture.session->QueryInterface(__uuidof(IGraphicsCaptureSession2), reinterpret_cast<void**>(&cursor)))) {
        if (SUCCEEDED(cursor->put_IsCursorCaptureEnabled(visible))) capture.cursor_visible = visible;
        cursor->Release();
    }
}

void video_tick(void* data, float seconds)
{
    auto& capture = *static_cast<WindowCapture*>(data);
    const bool showing = obs.obs_source_showing(capture.source);
    if (!showing) {
        // Unread buffers fill up and Windows stops copying into them, so an
        // idle session costs nothing and is ready when the game comes back.
        if (capture.was_showing) {
            capture.width = 0;
            capture.height = 0;
        }
        capture.was_showing = false;
        return;
    }

    obs.obs_enter_graphics();
    if (!IsWindow(capture.window)) {
        // Closed. Its last picture stays up until something else takes over.
        end_session(capture);
    } else if (!capture.session) {
        capture.retry_in -= seconds;
        if (capture.retry_in <= 0.0f && IsWindowVisible(capture.window) && !IsIconic(capture.window)) {
            const HRESULT result = start_session(capture);
            if (FAILED(result)) {
                LOG_WARNING("Could not capture the window yet: " + hex(result));
                stop_session(capture);
                capture.retry_in = kRetrySeconds;
            }
        }
    } else {
        IDirect3D11CaptureFrame* next = newest_frame(capture);
        if (!capture.was_showing) {
            // What piled up while hidden is old. Prefer a current frame, but a
            // window that shows something still may not send one.
            capture.fresh_frame_in = kFreshFrameSeconds;
            if (capture.picture) release(next);
        }
        if (next) {
            show_frame(capture, next);
        } else if (capture.picture && !capture.width && (capture.fresh_frame_in -= seconds) <= 0.0f) {
            D3D11_TEXTURE2D_DESC description{};
            for (const auto& buffer : capture.buffers) {
                if (buffer.second == capture.picture) buffer.first->GetDesc(&description);
            }
            update_crop(capture, description.Width, description.Height);
        }
        capture.cursor_check_in -= seconds;
        if (capture.cursor_check_in <= 0.0f) {
            capture.cursor_check_in = kCursorCheckSeconds;
            update_cursor(capture);
        }
    }
    capture.was_showing = true;
    obs.obs_leave_graphics();
}

void video_render(void* data, gs_effect_t*)
{
    auto& capture = *static_cast<WindowCapture*>(data);
    const uint32_t width = capture.width;
    const uint32_t height = capture.height;
    if (!capture.picture || !width || !height) return;

    // Ordinary pixels go into an ordinary recording exactly as they are. Unlike
    // OBS's own textures these buffers cannot convert to linear light by
    // themselves, so anything else needs the matching shader.
    const char* technique = "Draw";
    float multiplier = 1.0f;
    bool linear = true;
    const gs_color_space space = obs.gs_get_color_space();
    if (capture.hdr) {
        technique = space == GS_CS_709_EXTENDED ? "DrawMultiply" : "DrawMultiplyTonemap";
        multiplier = 80.0f / obs.obs_get_video_sdr_white_level();
    } else if (space == GS_CS_709_SCRGB) {
        technique = "DrawSrgbDecompressMultiply";
        multiplier = obs.obs_get_video_sdr_white_level() / 80.0f;
    } else if (space != GS_CS_SRGB) {
        technique = "DrawSrgbDecompress";
    } else {
        linear = false;
    }

    const bool previous_srgb = obs.gs_framebuffer_srgb_enabled();
    obs.gs_enable_framebuffer_srgb(linear);
    obs.gs_enable_blending(false); // Games leave anything in the alpha channel.
    gs_effect_t* effect = obs.obs_get_base_effect(OBS_EFFECT_OPAQUE);
    obs.gs_effect_set_float(obs.gs_effect_get_param_by_name(effect, "multiplier"), multiplier);
    obs.gs_effect_set_texture(obs.gs_effect_get_param_by_name(effect, "image"), capture.picture);
    while (obs.gs_effect_loop(effect, technique)) {
        obs.gs_draw_sprite_subregion(capture.picture, 0, capture.crop_x, capture.crop_y, width, height);
    }
    obs.gs_enable_blending(true);
    obs.gs_enable_framebuffer_srgb(previous_srgb);
}

gs_color_space video_get_color_space(void* data, size_t count, const gs_color_space* preferred)
{
    const gs_color_space own = static_cast<WindowCapture*>(data)->hdr ? GS_CS_709_EXTENDED : GS_CS_SRGB;
    gs_color_space space = own;
    for (size_t i = 0; i < count; ++i) {
        space = preferred[i];
        if (space == own) break;
    }
    return space;
}

// The graphics driver was reset. OBS makes a new device; the next tick starts over on it.
void device_lost(void* data)
{
    stop_session(*static_cast<WindowCapture*>(data));
}

void device_rebuilt(void*, void* data)
{
    static_cast<WindowCapture*>(data)->retry_in = 0.0f;
}

void* create(obs_data_t* settings, obs_source_t* source)
{
    auto* capture = new WindowCapture();
    capture->source = source;
    capture->window = reinterpret_cast<HWND>(static_cast<uintptr_t>(obs.obs_data_get_int(settings, "window")));
    capture->cursor = obs.obs_data_get_bool(settings, "cursor");
    gs_device_loss callbacks{};
    callbacks.device_loss_release = device_lost;
    callbacks.device_loss_rebuild = device_rebuilt;
    callbacks.data = capture;
    obs.obs_enter_graphics();
    obs.gs_register_loss_callbacks(&callbacks);
    obs.obs_leave_graphics();
    return capture;
}

void destroy(void* data)
{
    auto* capture = static_cast<WindowCapture*>(data);
    obs.obs_enter_graphics();
    obs.gs_unregister_loss_callbacks(capture);
    stop_session(*capture);
    obs.obs_leave_graphics();
    delete capture;
}

// Windows 11 may leave out its yellow border, but only for programs that ask.
void request_borderless_capture()
{
    auto* access = activation_factory<ICaptureAccess>(L"Windows.Graphics.Capture.GraphicsCaptureAccess", kIidCaptureAccess);
    if (!access) return;
    IInspectable* operation = nullptr;
    IAsyncInfo* info = nullptr;
    if (SUCCEEDED(access->RequestAccessAsync(kBorderlessAccess, &operation)) && operation &&
        SUCCEEDED(operation->QueryInterface(__uuidof(IAsyncInfo), reinterpret_cast<void**>(&info)))) {
        AsyncStatus status = AsyncStatus::Started;
        for (int i = 0; i < 100 && SUCCEEDED(info->get_Status(&status)) && status == AsyncStatus::Started; ++i) Sleep(5);
        info->Release();
    }
    release(operation);
    access->Release();
}

} // namespace

bool window_capture_shows_border()
{
    static const bool shows = [] {
        auto* metadata = activation_factory<ABI::Windows::Foundation::Metadata::IApiInformationStatics>(
            L"Windows.Foundation.Metadata.ApiInformation",
            __uuidof(ABI::Windows::Foundation::Metadata::IApiInformationStatics));
        if (!metadata) return true;
        HSTRING type = nullptr;
        HSTRING property = nullptr;
        constexpr wchar_t kType[] = L"Windows.Graphics.Capture.GraphicsCaptureSession";
        constexpr wchar_t kProperty[] = L"IsBorderRequired";
        WindowsCreateString(kType, static_cast<UINT32>(wcslen(kType)), &type);
        WindowsCreateString(kProperty, static_cast<UINT32>(wcslen(kProperty)), &property);
        boolean present = false;
        metadata->IsPropertyPresent(type, property, &present);
        WindowsDeleteString(type);
        WindowsDeleteString(property);
        metadata->Release();
        return !present;
    }();
    return shows;
}

void register_window_capture(HMODULE module)
{
    if (!load_obs_graphics(module)) {
        LOG_ERROR("This OBS version lacks functions window capture needs");
        return;
    }
    request_borderless_capture();

    obs_source_info info{};
    info.id = kWindowCaptureId;
    info.type = OBS_SOURCE_TYPE_INPUT;
    info.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_CUSTOM_DRAW | OBS_SOURCE_SRGB | OBS_SOURCE_DO_NOT_DUPLICATE;
    info.get_name = [](void*) { return "ClipVault Window Capture"; };
    info.create = create;
    info.destroy = destroy;
    info.get_width = [](void* data) -> uint32_t { return static_cast<WindowCapture*>(data)->width; };
    info.get_height = [](void* data) -> uint32_t { return static_cast<WindowCapture*>(data)->height; };
    info.video_tick = video_tick;
    info.video_render = video_render;
    info.video_get_color_space = video_get_color_space;
    obs_api::register_source_s(&info, sizeof(info));
}

} // namespace clipvault
