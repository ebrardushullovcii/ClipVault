#include "obs_core.h"
#include "logger.h"
#include "config.h"
#include "crash_recovery.h"
#include "obs_tuning.h"
#include "paths.h"
#include "window_capture.h"

#include <obs.h>

#include <windows.h>
#include <dxgi.h>
#include <cstdlib>

using obs_startup_t = bool(*)(const char *locale, const char *module_config_path, void *store);
using obs_shutdown_t = void(*)(void);
using obs_add_data_path_t = void(*)(const char *path);
using obs_add_module_path_t = void(*)(const char *bin, const char *data);
using obs_reset_video_t = int(*)(struct obs_video_info *ovi);
using obs_reset_audio_t = bool(*)(const struct obs_audio_info *oai);
using obs_load_all_modules_t = void(*)(void);
using obs_post_load_modules_t = void(*)(void);
using obs_enter_graphics_t = void(*)(void);
using obs_leave_graphics_t = void(*)(void);
using gs_get_device_obj_t = void*(*)(void);

using obs_data_create_t = obs_data_t*(*)(void);
using obs_data_release_t = void(*)(obs_data_t *data);
using obs_data_set_int_t = void(*)(obs_data_t *data, const char *name, long long val);
using obs_data_set_bool_t = void(*)(obs_data_t *data, const char *name, bool val);
using obs_data_set_string_t = void(*)(obs_data_t *data, const char *name, const char *val);
using obs_data_get_string_t = const char*(*)(obs_data_t *data, const char *name);
using obs_register_source_s_t = void(*)(const struct obs_source_info *info, size_t size);
using obs_source_output_audio_t = void(*)(obs_source_t *source, const struct obs_source_audio *audio);
using os_gettime_ns_t = uint64_t(*)(void);
using obs_source_create_t = obs_source_t*(*)(const char *id, const char *name, obs_data_t *settings, obs_data_t *hotkey_data);
using obs_source_release_t = void(*)(obs_source_t *source);
using obs_source_set_audio_mixers_t = void(*)(obs_source_t *source, uint32_t mixers);
using obs_set_output_source_t = void(*)(uint32_t channel, obs_source_t *source);
using obs_source_active_t = bool(*)(obs_source_t *source);
using obs_source_get_width_t = uint32_t(*)(obs_source_t *source);
using obs_source_get_height_t = uint32_t(*)(obs_source_t *source);
using obs_source_activate_t = void(*)(obs_source_t *source);
using obs_source_deactivate_t = void(*)(obs_source_t *source);

using obs_render_main_texture_t = void(*)(void);

using obs_enum_encoder_types_t = bool(*)(size_t idx, const char **id);
using obs_video_encoder_create_t = obs_encoder_t*(*)(const char *id, const char *name, obs_data_t *settings, obs_data_t *hotkey_data);
using obs_audio_encoder_create_t = obs_encoder_t*(*)(const char *id, const char *name, obs_data_t *settings, size_t mixer_idx, obs_data_t *hotkey_data);
using obs_encoder_release_t = void(*)(obs_encoder_t *encoder);
using obs_encoder_set_video_t = void(*)(obs_encoder_t *encoder, video_t *video);
using obs_encoder_set_audio_t = void(*)(obs_encoder_t *encoder, audio_t *audio);
using obs_get_video_t = video_t*(*)(void);
using obs_get_audio_t = audio_t*(*)(void);
using obs_get_active_fps_t = double(*)(void);
using obs_get_average_frame_time_ns_t = uint64_t(*)(void);
using obs_get_total_frames_t = uint32_t(*)(void);
using obs_get_lagged_frames_t = uint32_t(*)(void);
using video_output_get_total_frames_t = uint32_t(*)(const video_t *video);
using video_output_get_skipped_frames_t = uint32_t(*)(const video_t *video);
using obs_encoder_get_encoded_frames_t = uint32_t(*)(const obs_encoder_t *encoder);

using obs_output_create_t = obs_output_t*(*)(const char *id, const char *name, obs_data_t *settings, obs_data_t *hotkey_data);
using obs_output_release_t = void(*)(obs_output_t *output);
using obs_output_set_video_encoder_t = void(*)(obs_output_t *output, obs_encoder_t *encoder);
using obs_output_set_audio_encoder_t = void(*)(obs_output_t *output, obs_encoder_t *encoder, size_t idx);
using obs_output_start_t = bool(*)(obs_output_t *output);
using obs_output_stop_t = void(*)(obs_output_t *output);
using obs_output_active_t = bool(*)(obs_output_t *output);
using obs_output_get_total_frames_t = int(*)(const obs_output_t *output);
using obs_output_get_frames_dropped_t = int(*)(const obs_output_t *output);
using obs_output_get_signal_handler_t = signal_handler_t*(*)(obs_output_t *output);
using signal_handler_connect_t = void(*)(signal_handler_t *handler, const char *signal, void (*callback)(void*, calldata_t*), void *data);
using obs_output_get_last_error_t = const char*(*)(obs_output_t *output);
using obs_output_can_begin_data_capture_t = bool(*)(obs_output_t *output, uint32_t flags);
using obs_output_set_mixers_t = void(*)(obs_output_t *output, uint32_t mixers);

using obs_output_get_flags_t = uint32_t(*)(obs_output_t *output);
using obs_encoder_get_id_t = const char*(*)(const obs_encoder_t *encoder);
using obs_encoder_active_t = bool(*)(const obs_encoder_t *encoder);
using obs_output_get_id_t = const char*(*)(const obs_output_t *output);
using obs_output_get_name_t = const char*(*)(const obs_output_t *output);
using obs_output_get_video_encoder_t = obs_encoder_t*(*)(const obs_output_t *output);
using obs_output_get_audio_encoder_t = obs_encoder_t*(*)(const obs_output_t *output, size_t idx);
using obs_data_get_json_t = const char*(*)(obs_data_t *data);

using obs_output_get_proc_handler_t = proc_handler_t*(*)(obs_output_t *output);
using proc_handler_call_t = bool(*)(proc_handler_t *handler, const char *name, calldata_t *data);

using obs_scene_create_t = obs_scene_t*(*)(const char *name);
using obs_scene_release_t = void(*)(obs_scene_t *scene);
using obs_scene_get_source_t = obs_source_t*(*)(const obs_scene_t *scene);
using obs_scene_add_t = obs_sceneitem_t*(*)(obs_scene_t *scene, obs_source_t *source);

namespace clipvault {

// OBS function pointers
static HMODULE g_obs_module = nullptr;
static obs_startup_t g_obs_startup = nullptr;
static obs_shutdown_t g_obs_shutdown = nullptr;
static obs_add_data_path_t g_obs_add_data_path = nullptr;
static obs_add_module_path_t g_obs_add_module_path = nullptr;
static obs_reset_video_t g_obs_reset_video = nullptr;
static obs_reset_audio_t g_obs_reset_audio = nullptr;
static obs_load_all_modules_t g_obs_load_all_modules = nullptr;
static obs_post_load_modules_t g_obs_post_load_modules = nullptr;
static obs_enter_graphics_t g_obs_enter_graphics = nullptr;
static obs_leave_graphics_t g_obs_leave_graphics = nullptr;
static gs_get_device_obj_t g_gs_get_device_obj = nullptr;

// Source/data function pointers
static obs_data_create_t g_obs_data_create = nullptr;
static obs_data_release_t g_obs_data_release = nullptr;
static obs_data_set_int_t g_obs_data_set_int = nullptr;
static obs_data_set_bool_t g_obs_data_set_bool = nullptr;
static obs_data_set_string_t g_obs_data_set_string = nullptr;
static obs_data_get_string_t g_obs_data_get_string = nullptr;
static obs_register_source_s_t g_obs_register_source_s = nullptr;
static obs_source_output_audio_t g_obs_source_output_audio = nullptr;
static os_gettime_ns_t g_os_gettime_ns = nullptr;
static obs_source_create_t g_obs_source_create = nullptr;
static obs_source_release_t g_obs_source_release = nullptr;
static obs_source_set_audio_mixers_t g_obs_source_set_audio_mixers = nullptr;
static obs_set_output_source_t g_obs_set_output_source = nullptr;
static obs_source_active_t g_obs_source_active = nullptr;
static obs_source_get_width_t g_obs_source_get_width = nullptr;
static obs_source_get_height_t g_obs_source_get_height = nullptr;
static obs_source_activate_t g_obs_source_activate = nullptr;
static obs_source_deactivate_t g_obs_source_deactivate = nullptr;

// Video render function pointer (CRITICAL for frame production)
static obs_render_main_texture_t g_obs_render_main_texture = nullptr;

// Encoder function pointers
static obs_enum_encoder_types_t g_obs_enum_encoder_types = nullptr;
static obs_video_encoder_create_t g_obs_video_encoder_create = nullptr;
static obs_audio_encoder_create_t g_obs_audio_encoder_create = nullptr;
static obs_encoder_release_t g_obs_encoder_release = nullptr;
static obs_encoder_set_video_t g_obs_encoder_set_video = nullptr;
static obs_encoder_set_audio_t g_obs_encoder_set_audio = nullptr;
static obs_get_video_t g_obs_get_video = nullptr;
static obs_get_audio_t g_obs_get_audio = nullptr;
static obs_get_active_fps_t g_obs_get_active_fps = nullptr;
static obs_get_average_frame_time_ns_t g_obs_get_average_frame_time_ns = nullptr;
static obs_get_total_frames_t g_obs_get_total_frames = nullptr;
static obs_get_lagged_frames_t g_obs_get_lagged_frames = nullptr;
static video_output_get_total_frames_t g_video_output_get_total_frames = nullptr;
static video_output_get_skipped_frames_t g_video_output_get_skipped_frames = nullptr;
static obs_encoder_get_encoded_frames_t g_obs_encoder_get_encoded_frames = nullptr;

// Output function pointers
static obs_output_create_t g_obs_output_create = nullptr;
static obs_output_release_t g_obs_output_release = nullptr;
static obs_output_set_video_encoder_t g_obs_output_set_video_encoder = nullptr;
static obs_output_set_audio_encoder_t g_obs_output_set_audio_encoder = nullptr;
static obs_output_start_t g_obs_output_start = nullptr;
static obs_output_stop_t g_obs_output_stop = nullptr;
static obs_output_active_t g_obs_output_active = nullptr;
static decltype(&obs_output_pause) g_obs_output_pause = nullptr;
static decltype(&obs_output_force_stop) g_obs_output_force_stop = nullptr;
static obs_output_get_total_frames_t g_obs_output_get_total_frames = nullptr;
static obs_output_get_frames_dropped_t g_obs_output_get_frames_dropped = nullptr;
static obs_output_get_signal_handler_t g_obs_output_get_signal_handler = nullptr;
static signal_handler_connect_t g_signal_handler_connect = nullptr;
static obs_output_get_last_error_t g_obs_output_get_last_error = nullptr;
static obs_output_can_begin_data_capture_t g_obs_output_can_begin_data_capture = nullptr;
static obs_output_set_mixers_t g_obs_output_set_mixers = nullptr;

// Debug function pointers
static obs_output_get_flags_t g_obs_output_get_flags = nullptr;
static obs_encoder_get_id_t g_obs_encoder_get_id = nullptr;
static obs_encoder_active_t g_obs_encoder_active = nullptr;
static obs_output_get_id_t g_obs_output_get_id = nullptr;
static obs_output_get_name_t g_obs_output_get_name = nullptr;
static obs_output_get_video_encoder_t g_obs_output_get_video_encoder = nullptr;
static obs_output_get_audio_encoder_t g_obs_output_get_audio_encoder = nullptr;
static obs_data_get_json_t g_obs_data_get_json = nullptr;

// Procedure handler function pointers
static obs_output_get_proc_handler_t g_obs_output_get_proc_handler = nullptr;
static proc_handler_call_t g_proc_handler_call = nullptr;
static decltype(&calldata_get_string) g_calldata_get_string = nullptr;
static decltype(&bfree) g_bfree = nullptr;
static decltype(&obs_output_update) g_obs_output_update = nullptr;

// Scene function pointers
static obs_scene_create_t g_obs_scene_create = nullptr;
static obs_scene_release_t g_obs_scene_release = nullptr;
static obs_scene_get_source_t g_obs_scene_get_source = nullptr;
static obs_scene_add_t g_obs_scene_add = nullptr;
static decltype(&obs_sceneitem_set_bounds_type) g_obs_sceneitem_set_bounds_type = nullptr;
static decltype(&obs_sceneitem_set_bounds) g_obs_sceneitem_set_bounds = nullptr;
static decltype(&obs_sceneitem_set_alignment) g_obs_sceneitem_set_alignment = nullptr;
static decltype(&obs_sceneitem_set_pos) g_obs_sceneitem_set_pos = nullptr;
static decltype(&obs_sceneitem_set_visible) g_obs_sceneitem_set_visible = nullptr;
static decltype(&obs_sceneitem_set_scale_filter) g_obs_sceneitem_set_scale_filter = nullptr;
static decltype(&obs_sceneitem_remove) g_obs_sceneitem_remove = nullptr;

OBSCore& OBSCore::instance()
{
    static OBSCore instance;
    return instance;
}

OBSCore::~OBSCore()
{
    shutdown();
}

// OBS knows the GPU, driver, displays and why something failed. Without this in
// our log a problem on someone else's PC is guesswork.
static void log_obs_message(int level, const char* format, va_list arguments, void*)
{
    if (level > LOG_INFO) return;
    char text[4096];
    std::vsnprintf(text, sizeof(text), format, arguments);
    const std::string message = std::string("[OBS] ") + text;
    if (level <= LOG_ERROR) LOG_ERROR(message);
    else if (level <= LOG_WARNING) LOG_WARNING(message);
    else LOG_INFO(message);
}

static bool load_obs_functions()
{
    if (!g_obs_module) {
        LOG_ERROR("OBS module not loaded");
        return false;
    }

    // Core functions
    g_obs_startup = (obs_startup_t)GetProcAddress(g_obs_module, "obs_startup");
    g_obs_shutdown = (obs_shutdown_t)GetProcAddress(g_obs_module, "obs_shutdown");
    g_obs_add_data_path = (obs_add_data_path_t)GetProcAddress(g_obs_module, "obs_add_data_path");
    g_obs_add_module_path = (obs_add_module_path_t)GetProcAddress(g_obs_module, "obs_add_module_path");
    g_obs_reset_video = (obs_reset_video_t)GetProcAddress(g_obs_module, "obs_reset_video");
    g_obs_reset_audio = (obs_reset_audio_t)GetProcAddress(g_obs_module, "obs_reset_audio");
    g_obs_load_all_modules = (obs_load_all_modules_t)GetProcAddress(g_obs_module, "obs_load_all_modules");
    g_obs_post_load_modules = (obs_post_load_modules_t)GetProcAddress(g_obs_module, "obs_post_load_modules");
    g_obs_enter_graphics = (obs_enter_graphics_t)GetProcAddress(g_obs_module, "obs_enter_graphics");
    g_obs_leave_graphics = (obs_leave_graphics_t)GetProcAddress(g_obs_module, "obs_leave_graphics");
    g_gs_get_device_obj = (gs_get_device_obj_t)GetProcAddress(g_obs_module, "gs_get_device_obj");

    // Source/data functions
    g_obs_data_create = (obs_data_create_t)GetProcAddress(g_obs_module, "obs_data_create");
    g_obs_data_release = (obs_data_release_t)GetProcAddress(g_obs_module, "obs_data_release");
    g_obs_data_set_int = (obs_data_set_int_t)GetProcAddress(g_obs_module, "obs_data_set_int");
    g_obs_data_set_bool = (obs_data_set_bool_t)GetProcAddress(g_obs_module, "obs_data_set_bool");
    g_obs_data_set_string = (obs_data_set_string_t)GetProcAddress(g_obs_module, "obs_data_set_string");
    g_obs_data_get_string = (obs_data_get_string_t)GetProcAddress(g_obs_module, "obs_data_get_string");
    g_obs_register_source_s = (obs_register_source_s_t)GetProcAddress(g_obs_module, "obs_register_source_s");
    g_obs_source_output_audio = (obs_source_output_audio_t)GetProcAddress(g_obs_module, "obs_source_output_audio");
    g_os_gettime_ns = (os_gettime_ns_t)GetProcAddress(g_obs_module, "os_gettime_ns");
    g_obs_source_create = (obs_source_create_t)GetProcAddress(g_obs_module, "obs_source_create");
    g_obs_source_release = (obs_source_release_t)GetProcAddress(g_obs_module, "obs_source_release");
    g_obs_source_set_audio_mixers = (obs_source_set_audio_mixers_t)GetProcAddress(g_obs_module, "obs_source_set_audio_mixers");
    g_obs_set_output_source = (obs_set_output_source_t)GetProcAddress(g_obs_module, "obs_set_output_source");
    g_obs_source_active = (obs_source_active_t)GetProcAddress(g_obs_module, "obs_source_active");
    g_obs_source_get_width = (obs_source_get_width_t)GetProcAddress(g_obs_module, "obs_source_get_width");
    g_obs_source_get_height = (obs_source_get_height_t)GetProcAddress(g_obs_module, "obs_source_get_height");
    // Use the public, one-argument active-reference API. The internal
    // obs_source_activate function also requires a view type.
    g_obs_source_activate = (obs_source_activate_t)GetProcAddress(g_obs_module, "obs_source_inc_active");
    g_obs_source_deactivate = (obs_source_deactivate_t)GetProcAddress(g_obs_module, "obs_source_dec_active");
    
    // CRITICAL: Load video render function (needed to produce frames)
    g_obs_render_main_texture = (obs_render_main_texture_t)GetProcAddress(g_obs_module, "obs_render_main_texture");
    if (!g_obs_render_main_texture) {
        LOG_WARNING("Failed to load obs_render_main_texture - video may be black");
    } else {
        LOG_INFO("obs_render_main_texture loaded successfully - frame rendering available");
    }

    if (!g_obs_startup || !g_obs_shutdown || !g_obs_add_data_path ||
        !g_obs_add_module_path || !g_obs_reset_video || !g_obs_reset_audio ||
        !g_obs_load_all_modules || !g_obs_post_load_modules) {
        LOG_ERROR("Failed to load core OBS functions");
        return false;
    }

    if (!g_obs_data_create || !g_obs_data_release || !g_obs_source_create ||
        !g_obs_source_release || !g_obs_set_output_source ||
        !g_obs_source_activate || !g_obs_source_deactivate) {
        LOG_ERROR("Failed to load source/data OBS functions");
        return false;
    }

    // Encoder functions
    g_obs_enum_encoder_types = (obs_enum_encoder_types_t)GetProcAddress(g_obs_module, "obs_enum_encoder_types");
    g_obs_video_encoder_create = (obs_video_encoder_create_t)GetProcAddress(g_obs_module, "obs_video_encoder_create");
    g_obs_audio_encoder_create = (obs_audio_encoder_create_t)GetProcAddress(g_obs_module, "obs_audio_encoder_create");
    g_obs_encoder_release = (obs_encoder_release_t)GetProcAddress(g_obs_module, "obs_encoder_release");
    g_obs_encoder_set_video = (obs_encoder_set_video_t)GetProcAddress(g_obs_module, "obs_encoder_set_video");
    g_obs_encoder_set_audio = (obs_encoder_set_audio_t)GetProcAddress(g_obs_module, "obs_encoder_set_audio");
    g_obs_get_video = (obs_get_video_t)GetProcAddress(g_obs_module, "obs_get_video");
    g_obs_get_audio = (obs_get_audio_t)GetProcAddress(g_obs_module, "obs_get_audio");
    g_obs_get_active_fps = (obs_get_active_fps_t)GetProcAddress(g_obs_module, "obs_get_active_fps");
    g_obs_get_average_frame_time_ns = (obs_get_average_frame_time_ns_t)GetProcAddress(g_obs_module, "obs_get_average_frame_time_ns");
    g_obs_get_total_frames = (obs_get_total_frames_t)GetProcAddress(g_obs_module, "obs_get_total_frames");
    g_obs_get_lagged_frames = (obs_get_lagged_frames_t)GetProcAddress(g_obs_module, "obs_get_lagged_frames");
    g_video_output_get_total_frames = (video_output_get_total_frames_t)GetProcAddress(g_obs_module, "video_output_get_total_frames");
    g_video_output_get_skipped_frames = (video_output_get_skipped_frames_t)GetProcAddress(g_obs_module, "video_output_get_skipped_frames");
    g_obs_encoder_get_encoded_frames = (obs_encoder_get_encoded_frames_t)GetProcAddress(g_obs_module, "obs_encoder_get_encoded_frames");

    if (!g_obs_video_encoder_create || !g_obs_audio_encoder_create ||
        !g_obs_encoder_release || !g_obs_get_video || !g_obs_get_audio) {
        LOG_ERROR("Failed to load encoder OBS functions");
        return false;
    }

    // Output functions
    g_obs_output_create = (obs_output_create_t)GetProcAddress(g_obs_module, "obs_output_create");
    g_obs_output_release = (obs_output_release_t)GetProcAddress(g_obs_module, "obs_output_release");
    g_obs_output_set_video_encoder = (obs_output_set_video_encoder_t)GetProcAddress(g_obs_module, "obs_output_set_video_encoder");
    g_obs_output_set_audio_encoder = (obs_output_set_audio_encoder_t)GetProcAddress(g_obs_module, "obs_output_set_audio_encoder");
    g_obs_output_start = (obs_output_start_t)GetProcAddress(g_obs_module, "obs_output_start");
    g_obs_output_stop = (obs_output_stop_t)GetProcAddress(g_obs_module, "obs_output_stop");
    g_obs_output_active = (obs_output_active_t)GetProcAddress(g_obs_module, "obs_output_active");
    g_obs_output_get_total_frames = (obs_output_get_total_frames_t)GetProcAddress(g_obs_module, "obs_output_get_total_frames");
    g_obs_output_get_frames_dropped = (obs_output_get_frames_dropped_t)GetProcAddress(g_obs_module, "obs_output_get_frames_dropped");
    g_obs_output_get_signal_handler = (obs_output_get_signal_handler_t)GetProcAddress(g_obs_module, "obs_output_get_signal_handler");
    g_signal_handler_connect = (signal_handler_connect_t)GetProcAddress(g_obs_module, "signal_handler_connect");
    g_obs_output_get_last_error = (obs_output_get_last_error_t)GetProcAddress(g_obs_module, "obs_output_get_last_error");
    g_obs_output_can_begin_data_capture = (obs_output_can_begin_data_capture_t)GetProcAddress(g_obs_module, "obs_output_can_begin_data_capture");
    g_obs_output_set_mixers = (obs_output_set_mixers_t)GetProcAddress(g_obs_module, "obs_output_set_mixers");

// Debug functions (optional - don't fail if not found)
    g_obs_output_get_flags = (obs_output_get_flags_t)GetProcAddress(g_obs_module, "obs_output_get_flags");
    g_obs_encoder_get_id = (obs_encoder_get_id_t)GetProcAddress(g_obs_module, "obs_encoder_get_id");
    g_obs_encoder_active = (obs_encoder_active_t)GetProcAddress(g_obs_module, "obs_encoder_active");
    g_obs_output_get_id = (obs_output_get_id_t)GetProcAddress(g_obs_module, "obs_output_get_id");
    g_obs_output_get_name = (obs_output_get_name_t)GetProcAddress(g_obs_module, "obs_output_get_name");
    g_obs_output_get_video_encoder = (obs_output_get_video_encoder_t)GetProcAddress(g_obs_module, "obs_output_get_video_encoder");
    g_obs_output_get_audio_encoder = (obs_output_get_audio_encoder_t)GetProcAddress(g_obs_module, "obs_output_get_audio_encoder");
    g_obs_data_get_json = (obs_data_get_json_t)GetProcAddress(g_obs_module, "obs_data_get_json");

    // Procedure handler functions (for replay buffer save)
    g_obs_output_get_proc_handler = (obs_output_get_proc_handler_t)GetProcAddress(g_obs_module, "obs_output_get_proc_handler");
    g_proc_handler_call = (proc_handler_call_t)GetProcAddress(g_obs_module, "proc_handler_call");
    g_calldata_get_string = reinterpret_cast<decltype(g_calldata_get_string)>(GetProcAddress(g_obs_module, "calldata_get_string"));
    g_bfree = reinterpret_cast<decltype(g_bfree)>(GetProcAddress(g_obs_module, "bfree"));
    g_obs_output_update = reinterpret_cast<decltype(g_obs_output_update)>(GetProcAddress(g_obs_module, "obs_output_update"));

    // Scene functions (needed for video rendering pipeline)
    g_obs_scene_create = (obs_scene_create_t)GetProcAddress(g_obs_module, "obs_scene_create");
    g_obs_scene_release = (obs_scene_release_t)GetProcAddress(g_obs_module, "obs_scene_release");
    g_obs_scene_get_source = (obs_scene_get_source_t)GetProcAddress(g_obs_module, "obs_scene_get_source");
    g_obs_scene_add = (obs_scene_add_t)GetProcAddress(g_obs_module, "obs_scene_add");
    g_obs_output_pause = reinterpret_cast<decltype(g_obs_output_pause)>(GetProcAddress(g_obs_module, "obs_output_pause"));
    g_obs_output_force_stop = reinterpret_cast<decltype(g_obs_output_force_stop)>(GetProcAddress(g_obs_module, "obs_output_force_stop"));
    g_obs_sceneitem_set_bounds_type = reinterpret_cast<decltype(g_obs_sceneitem_set_bounds_type)>(GetProcAddress(g_obs_module, "obs_sceneitem_set_bounds_type"));
    g_obs_sceneitem_set_bounds = reinterpret_cast<decltype(g_obs_sceneitem_set_bounds)>(GetProcAddress(g_obs_module, "obs_sceneitem_set_bounds"));
    g_obs_sceneitem_set_alignment = reinterpret_cast<decltype(g_obs_sceneitem_set_alignment)>(GetProcAddress(g_obs_module, "obs_sceneitem_set_alignment"));
    g_obs_sceneitem_set_pos = reinterpret_cast<decltype(g_obs_sceneitem_set_pos)>(GetProcAddress(g_obs_module, "obs_sceneitem_set_pos"));
    g_obs_sceneitem_set_visible = reinterpret_cast<decltype(g_obs_sceneitem_set_visible)>(GetProcAddress(g_obs_module, "obs_sceneitem_set_visible"));
    g_obs_sceneitem_set_scale_filter = reinterpret_cast<decltype(g_obs_sceneitem_set_scale_filter)>(GetProcAddress(g_obs_module, "obs_sceneitem_set_scale_filter"));
    g_obs_sceneitem_remove = reinterpret_cast<decltype(g_obs_sceneitem_remove)>(GetProcAddress(g_obs_module, "obs_sceneitem_remove"));

    if (!g_obs_output_create || !g_obs_output_release || !g_obs_output_start ||
        !g_obs_output_stop || !g_obs_output_active || !g_obs_output_pause || !g_obs_output_update ||
        !g_obs_output_get_proc_handler || !g_proc_handler_call || !g_calldata_get_string || !g_bfree) {
        LOG_ERROR("Failed to load output OBS functions");
        return false;
    }

    // Scene functions are critical - fail if not found
    if (!g_obs_scene_create || !g_obs_scene_release || !g_obs_scene_get_source || !g_obs_scene_add ||
        !g_obs_sceneitem_set_bounds_type || !g_obs_sceneitem_set_bounds || !g_obs_sceneitem_set_alignment || !g_obs_sceneitem_set_pos ||
        !g_obs_sceneitem_set_visible || !g_obs_sceneitem_set_scale_filter || !g_obs_sceneitem_remove) {
        LOG_ERROR("Failed to load scene OBS functions");
        return false;
    }

    return true;
}

// Keep the OBS device at the driver's default GPU priority in production.
// Lower priorities caused measurable render starvation and duplicate frames.
// This opt-in override remains only for controlled A/B diagnostics (valid DXGI
// range: -7 through 7).
static void configure_background_gpu_priority()
{
    char override_value[16] = {};
    const DWORD override_length = GetEnvironmentVariableA(
        "CLIPVAULT_GPU_PRIORITY", override_value, sizeof(override_value));
    if (override_length == 0) {
        LOG_INFO("OBS GPU thread priority: driver default (diagnostic override not set)");
        return;
    }
    if (override_length >= sizeof(override_value)) {
        LOG_WARNING("Ignoring oversized CLIPVAULT_GPU_PRIORITY value");
        return;
    }

    char* end = nullptr;
    const long parsed = std::strtol(override_value, &end, 10);
    if (end == override_value || *end != '\0' || parsed < -7 || parsed > 7) {
        LOG_WARNING("Ignoring invalid CLIPVAULT_GPU_PRIORITY='" +
                    std::string(override_value) + "' (expected -7 through 7)");
        return;
    }

    if (!g_obs_enter_graphics || !g_obs_leave_graphics || !g_gs_get_device_obj) {
        LOG_WARNING("GPU priority diagnostics are unavailable in this OBS runtime");
        return;
    }

    const int requested_priority = static_cast<int>(parsed);

    g_obs_enter_graphics();
    IUnknown* device_object = static_cast<IUnknown*>(g_gs_get_device_obj());
    if (!device_object) {
        LOG_WARNING("Could not access OBS D3D11 device; GPU priority unchanged");
        g_obs_leave_graphics();
        return;
    }

    IDXGIDevice* dxgi_device = nullptr;
    const HRESULT query_result = device_object->QueryInterface(
        __uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgi_device));
    if (FAILED(query_result) || !dxgi_device) {
        LOG_WARNING("OBS graphics device does not expose IDXGIDevice; GPU priority unchanged");
        g_obs_leave_graphics();
        return;
    }

    INT previous_priority = 0;
    const HRESULT get_result = dxgi_device->GetGPUThreadPriority(&previous_priority);
    const HRESULT set_result = dxgi_device->SetGPUThreadPriority(requested_priority);
    if (SUCCEEDED(set_result)) {
        const std::string previous = SUCCEEDED(get_result)
            ? std::to_string(previous_priority)
            : "unknown";
        LOG_INFO("OBS GPU thread priority: " + previous + " -> " +
                 std::to_string(requested_priority) + " (background capture)");
    } else {
        LOG_WARNING("Failed to lower OBS GPU thread priority (HRESULT=" +
                    std::to_string(static_cast<unsigned long>(set_result)) + ")");
    }

    dxgi_device->Release();
    g_obs_leave_graphics();
}

bool OBSCore::initialize(const std::string& exe_dir)
{
    if (initialized_) {
        LOG_WARNING("OBS already initialized");
        return true;
    }

    LOG_INFO("Initializing OBS...");

    // Step 0: Load obs.dll dynamically
    LOG_INFO("  Step 0: Loading obs.dll");
    std::string obs_dll_path = exe_dir + "\\obs.dll";
    LOG_INFO("    Path: " + obs_dll_path);

    g_obs_module = LoadLibraryW(paths::to_wide(obs_dll_path).c_str());
    if (!g_obs_module) {
        DWORD error = GetLastError();
        last_error_ = "Failed to load obs.dll (error code: " + std::to_string(error) + ")";
        LOG_ERROR(last_error_);
        return false;
    }
    LOG_INFO("    obs.dll loaded successfully");

    if (!load_obs_functions()) {
        last_error_ = "Failed to load OBS function pointers";
        LOG_ERROR(last_error_);
        FreeLibrary(g_obs_module);
        g_obs_module = nullptr;
        return false;
    }
    LOG_INFO("    OBS functions loaded");
    use_timer_for_frame_pacing(g_obs_module);
    cover_obs_crashes(g_obs_module);
    using SetLogHandler = decltype(&base_set_log_handler);
    if (const auto set_log_handler = reinterpret_cast<SetLogHandler>(GetProcAddress(g_obs_module, "base_set_log_handler"))) {
        set_log_handler(log_obs_message, nullptr);
    }
    fix_nvenc_teardown(exe_dir);
    if (!recent_crashes()) use_single_threaded_drivers(exe_dir);

    // Step 1: Start OBS. Plugins keep their files in the folder given here;
    // without one they create it in whatever folder we were started from.
    LOG_INFO("  Step 1: obs_startup()");
    const std::string plugin_config = paths::local_dir() + "\\obs";
    paths::ensure_directory(plugin_config);
    if (!g_obs_startup("en-US", plugin_config.c_str(), nullptr)) {
        last_error_ = "obs_startup() failed";
        LOG_ERROR(last_error_);
        FreeLibrary(g_obs_module);
        g_obs_module = nullptr;
        return false;
    }

    // Step 2: Add data paths (MUST have trailing slash!)
    LOG_INFO("  Step 2: Adding data paths");
    // Convert backslashes to forward slashes for OBS compatibility
    std::string exe_dir_fwd = exe_dir;
    for (char& c : exe_dir_fwd) {
        if (c == '\\') c = '/';
    }

    std::string libobs_data = exe_dir_fwd + "/data/libobs/";
    LOG_INFO("    libobs data: " + libobs_data);
    g_obs_add_data_path(libobs_data.c_str());

    // Also add the bin directory itself for finding graphics modules
    std::string bin_data = exe_dir_fwd + "/";
    LOG_INFO("    bin data: " + bin_data);
    g_obs_add_data_path(bin_data.c_str());

    // Step 3: Add module paths (plugins)
    LOG_INFO("  Step 3: Adding module paths");
    std::string plugin_bin = exe_dir_fwd + "/obs-plugins/64bit";
    std::string plugin_data = exe_dir_fwd + "/data/obs-plugins/%module%";
    LOG_INFO("    plugin bin: " + plugin_bin);
    LOG_INFO("    plugin data: " + plugin_data);
    g_obs_add_module_path(plugin_bin.c_str(), plugin_data.c_str());

    // win-capture probes the graphics device during module load. Initialize it
    // first, as OBS Studio does, or WGC is disabled and legacy GDI is registered.
    LOG_INFO("  Step 4: obs_reset_video()");
    const auto& video_cfg = ConfigManager::instance().video();

    obs_video_info ovi = {};
    ovi.graphics_module = "libobs-d3d11";  // CRITICAL for Windows!
    ovi.fps_num = video_cfg.fps;
    ovi.fps_den = 1;
    ovi.base_width = video_cfg.width;
    ovi.base_height = video_cfg.height;
    ovi.output_width = video_cfg.width;
    ovi.output_height = video_cfg.height;
    ovi.output_format = VIDEO_FORMAT_NV12;  // From obs headers
    ovi.adapter = 0;
    ovi.gpu_conversion = true;
    ovi.colorspace = VIDEO_CS_709;          // From obs headers
    ovi.range = VIDEO_RANGE_PARTIAL;        // From obs headers
    ovi.scale_type = OBS_SCALE_BICUBIC;     // From obs headers

    int video_result = g_obs_reset_video(&ovi);
    if (video_result != OBS_VIDEO_SUCCESS) {
        const char* error_msg = "Unknown error";
        switch (video_result) {
            case -1: error_msg = "Video not supported (check graphics_module)"; break;
            case -2: error_msg = "Invalid video parameters"; break;
            case -3: error_msg = "Video already active"; break;
            case -4: error_msg = "libobs-d3d11.dll not found"; break;
            case -5: error_msg = "Video init failed (check data paths)"; break;
        }
        last_error_ = std::string("obs_reset_video() failed: ") + error_msg + " (code: " + std::to_string(video_result) + ")";
        LOG_ERROR(last_error_);
        g_obs_shutdown();
        FreeLibrary(g_obs_module);
        g_obs_module = nullptr;
        return false;
    }
    LOG_INFO("    Video initialized: " + std::to_string(video_cfg.width) + "x" +
             std::to_string(video_cfg.height) + "@" + std::to_string(video_cfg.fps) + "fps");
    configure_background_gpu_priority();

    LOG_INFO("  Step 5: obs_reset_audio()");
    const auto& audio_cfg = ConfigManager::instance().audio();

    obs_audio_info oai = {};
    oai.samples_per_sec = audio_cfg.sample_rate;
    oai.speakers = SPEAKERS_STEREO;  // From obs headers

    if (!g_obs_reset_audio(&oai)) {
        last_error_ = "obs_reset_audio() failed";
        LOG_ERROR(last_error_);
        g_obs_shutdown();
        FreeLibrary(g_obs_module);
        g_obs_module = nullptr;
        return false;
    }
    LOG_INFO("    Audio initialized: " + std::to_string(audio_cfg.sample_rate) + "Hz stereo");

    LOG_INFO("  Step 6: Loading modules with graphics and audio initialized");
    g_obs_load_all_modules();
    g_obs_post_load_modules();
    use_fast_aac_encoder();
    register_window_capture(g_obs_module);

    initialized_ = true;
    LOG_INFO("OBS initialized successfully!");

    return true;
}

void OBSCore::shutdown()
{
    if (!initialized_) {
        return;
    }

    LOG_INFO("Shutting down OBS...");

    if (g_obs_shutdown) {
        g_obs_shutdown();
    }

    if (g_obs_module) {
        FreeLibrary(g_obs_module);
        g_obs_module = nullptr;
    }

    // Clear function pointers
    g_obs_startup = nullptr;
    g_obs_shutdown = nullptr;
    g_obs_add_data_path = nullptr;
    g_obs_add_module_path = nullptr;
    g_obs_reset_video = nullptr;
    g_obs_reset_audio = nullptr;
    g_obs_load_all_modules = nullptr;
    g_obs_post_load_modules = nullptr;
    g_obs_enter_graphics = nullptr;
    g_obs_leave_graphics = nullptr;
    g_gs_get_device_obj = nullptr;

    initialized_ = false;
    LOG_INFO("OBS shutdown complete");
}

// OBS API wrapper implementations
namespace obs_api {

obs_data_t* data_create()
{
    return g_obs_data_create ? g_obs_data_create() : nullptr;
}

void data_release(obs_data_t* data)
{
    if (g_obs_data_release && data) g_obs_data_release(data);
}

void data_set_int(obs_data_t* data, const char* name, long long val)
{
    if (g_obs_data_set_int && data) g_obs_data_set_int(data, name, val);
}

void data_set_bool(obs_data_t* data, const char* name, bool val)
{
    if (g_obs_data_set_bool && data) g_obs_data_set_bool(data, name, val);
}

void data_set_string(obs_data_t* data, const char* name, const char* val)
{
    if (g_obs_data_set_string && data) g_obs_data_set_string(data, name, val);
}

const char* data_get_string(obs_data_t* data, const char* name)
{
    return (g_obs_data_get_string && data) ? g_obs_data_get_string(data, name) : nullptr;
}

void register_source_s(const struct obs_source_info* info, size_t size)
{
    if (g_obs_register_source_s && info) g_obs_register_source_s(info, size);
}

void source_output_audio(obs_source_t* source, const struct obs_source_audio* audio)
{
    if (g_obs_source_output_audio && source && audio) g_obs_source_output_audio(source, audio);
}

uint64_t get_time_ns()
{
    return g_os_gettime_ns ? g_os_gettime_ns() : 0;
}

obs_source_t* source_create(const char* id, const char* name, obs_data_t* settings, obs_data_t* hotkey_data)
{
    return g_obs_source_create ? g_obs_source_create(id, name, settings, hotkey_data) : nullptr;
}

void source_release(obs_source_t* source)
{
    if (g_obs_source_release && source) g_obs_source_release(source);
}

void source_set_audio_mixers(obs_source_t* source, uint32_t mixers)
{
    if (g_obs_source_set_audio_mixers && source) g_obs_source_set_audio_mixers(source, mixers);
}

void set_output_source(uint32_t channel, obs_source_t* source)
{
    if (g_obs_set_output_source) g_obs_set_output_source(channel, source);
}

bool source_active(obs_source_t* source)
{
    return g_obs_source_active && source ? g_obs_source_active(source) : false;
}

uint32_t source_get_width(obs_source_t* source)
{
    return g_obs_source_get_width && source ? g_obs_source_get_width(source) : 0;
}

uint32_t source_get_height(obs_source_t* source)
{
    return g_obs_source_get_height && source ? g_obs_source_get_height(source) : 0;
}

void source_activate(obs_source_t* source)
{
    if (g_obs_source_activate && source) g_obs_source_activate(source);
}

void source_deactivate(obs_source_t* source)
{
    if (g_obs_source_deactivate && source) g_obs_source_deactivate(source);
}

void render_main_texture()
{
    if (g_obs_render_main_texture) g_obs_render_main_texture();
}

// Encoder functions
std::vector<std::string> registered_encoders()
{
    std::vector<std::string> ids;
    const char* id = nullptr;
    for (size_t i = 0; g_obs_enum_encoder_types && g_obs_enum_encoder_types(i, &id); ++i) {
        ids.emplace_back(id);
    }
    return ids;
}

uint32_t graphics_vendor_id()
{
    if (!g_obs_enter_graphics || !g_obs_leave_graphics || !g_gs_get_device_obj) return 0;

    DXGI_ADAPTER_DESC desc = {};
    IDXGIDevice* dxgi_device = nullptr;
    IDXGIAdapter* adapter = nullptr;

    g_obs_enter_graphics();
    IUnknown* device = static_cast<IUnknown*>(g_gs_get_device_obj());
    if (device && SUCCEEDED(device->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgi_device)))) {
        if (SUCCEEDED(dxgi_device->GetAdapter(&adapter))) {
            adapter->GetDesc(&desc);
            adapter->Release();
        }
        dxgi_device->Release();
    }
    g_obs_leave_graphics();
    return desc.VendorId;
}

obs_encoder_t* video_encoder_create(const char* id, const char* name, obs_data_t* settings, obs_data_t* hotkey_data)
{
    return g_obs_video_encoder_create ? g_obs_video_encoder_create(id, name, settings, hotkey_data) : nullptr;
}

obs_encoder_t* audio_encoder_create(const char* id, const char* name, obs_data_t* settings, size_t mixer_idx, obs_data_t* hotkey_data)
{
    return g_obs_audio_encoder_create ? g_obs_audio_encoder_create(id, name, settings, mixer_idx, hotkey_data) : nullptr;
}

void encoder_release(obs_encoder_t* encoder)
{
    if (g_obs_encoder_release && encoder) g_obs_encoder_release(encoder);
}

void encoder_set_video(obs_encoder_t* encoder, video_t* video)
{
    if (g_obs_encoder_set_video && encoder) g_obs_encoder_set_video(encoder, video);
}

void encoder_set_audio(obs_encoder_t* encoder, audio_t* audio)
{
    if (g_obs_encoder_set_audio && encoder) g_obs_encoder_set_audio(encoder, audio);
}

video_t* get_video()
{
    return g_obs_get_video ? g_obs_get_video() : nullptr;
}

audio_t* get_audio()
{
    return g_obs_get_audio ? g_obs_get_audio() : nullptr;
}

double get_active_fps()
{
    return g_obs_get_active_fps ? g_obs_get_active_fps() : 0.0;
}

uint64_t get_average_frame_time_ns()
{
    return g_obs_get_average_frame_time_ns ? g_obs_get_average_frame_time_ns() : 0;
}

uint32_t get_total_frames()
{
    return g_obs_get_total_frames ? g_obs_get_total_frames() : 0;
}

uint32_t get_lagged_frames()
{
    return g_obs_get_lagged_frames ? g_obs_get_lagged_frames() : 0;
}

uint32_t video_output_get_total_frames(video_t* video)
{
    return g_video_output_get_total_frames && video ? g_video_output_get_total_frames(video) : 0;
}

uint32_t video_output_get_skipped_frames(video_t* video)
{
    return g_video_output_get_skipped_frames && video ? g_video_output_get_skipped_frames(video) : 0;
}

uint32_t encoder_get_encoded_frames(obs_encoder_t* encoder)
{
    return g_obs_encoder_get_encoded_frames && encoder ? g_obs_encoder_get_encoded_frames(encoder) : 0;
}

// Output functions
obs_output_t* output_create(const char* id, const char* name, obs_data_t* settings, obs_data_t* hotkey_data)
{
    return g_obs_output_create ? g_obs_output_create(id, name, settings, hotkey_data) : nullptr;
}

void output_release(obs_output_t* output)
{
    if (g_obs_output_release && output) g_obs_output_release(output);
}

void output_set_video_encoder(obs_output_t* output, obs_encoder_t* encoder)
{
    if (g_obs_output_set_video_encoder && output) g_obs_output_set_video_encoder(output, encoder);
}

void output_set_audio_encoder(obs_output_t* output, obs_encoder_t* encoder, size_t idx)
{
    if (g_obs_output_set_audio_encoder && output) g_obs_output_set_audio_encoder(output, encoder, idx);
}

void output_set_mixers(obs_output_t* output, uint32_t mixers)
{
    if (g_obs_output_set_mixers && output) g_obs_output_set_mixers(output, mixers);
}

bool output_start(obs_output_t* output)
{
    return g_obs_output_start && output ? g_obs_output_start(output) : false;
}

void output_stop(obs_output_t* output)
{
    if (g_obs_output_stop && output) g_obs_output_stop(output);
}

void output_force_stop(obs_output_t* output)
{
    if (g_obs_output_force_stop && output) g_obs_output_force_stop(output);
}

bool output_active(obs_output_t* output)
{
    return g_obs_output_active && output ? g_obs_output_active(output) : false;
}

int output_get_total_frames(obs_output_t* output)
{
    return g_obs_output_get_total_frames && output ? g_obs_output_get_total_frames(output) : 0;
}

int output_get_frames_dropped(obs_output_t* output)
{
    return g_obs_output_get_frames_dropped && output ? g_obs_output_get_frames_dropped(output) : 0;
}

signal_handler_t* output_get_signal_handler(obs_output_t* output)
{
    return g_obs_output_get_signal_handler && output ? g_obs_output_get_signal_handler(output) : nullptr;
}

void signal_handler_connect(signal_handler_t* handler, const char* signal, void (*callback)(void*, calldata_t*), void* data)
{
    if (g_signal_handler_connect && handler) g_signal_handler_connect(handler, signal, callback, data);
}

const char* output_get_last_error(obs_output_t* output)
{
    return g_obs_output_get_last_error && output ? g_obs_output_get_last_error(output) : nullptr;
}

bool output_can_begin_data_capture(obs_output_t* output, uint32_t flags)
{
    return g_obs_output_can_begin_data_capture && output ? g_obs_output_can_begin_data_capture(output, flags) : false;
}

uint32_t output_get_flags(obs_output_t* output)
{
    return g_obs_output_get_flags && output ? g_obs_output_get_flags(output) : 0;
}

const char* encoder_get_id(obs_encoder_t* encoder)
{
    return g_obs_encoder_get_id && encoder ? g_obs_encoder_get_id(encoder) : nullptr;
}

bool encoder_active(obs_encoder_t* encoder)
{
    return g_obs_encoder_active && encoder ? g_obs_encoder_active(encoder) : false;
}

const char* output_get_id(obs_output_t* output)
{
    return g_obs_output_get_id && output ? g_obs_output_get_id(output) : nullptr;
}

const char* output_get_name(obs_output_t* output)
{
    return g_obs_output_get_name && output ? g_obs_output_get_name(output) : nullptr;
}

obs_encoder_t* output_get_video_encoder(obs_output_t* output)
{
    return g_obs_output_get_video_encoder && output ? g_obs_output_get_video_encoder(output) : nullptr;
}

obs_encoder_t* output_get_audio_encoder(obs_output_t* output, size_t idx)
{
    return g_obs_output_get_audio_encoder && output ? g_obs_output_get_audio_encoder(output, idx) : nullptr;
}

const char* data_get_json(obs_data_t* data)
{
    return g_obs_data_get_json && data ? g_obs_data_get_json(data) : nullptr;
}

// Debug helper implementations
void debug_log_output_state(obs_output_t* output, const char* label)
{
    if (!output) {
        LOG_INFO(std::string("[DEBUG ") + label + "] Output is NULL");
        return;
    }

    const char* id = output_get_id(output);
    const char* name = output_get_name(output);
    uint32_t flags = output_get_flags(output);
    bool active = output_active(output);
    bool can_capture = output_can_begin_data_capture(output, 0);
    const char* last_error = output_get_last_error(output);

    obs_encoder_t* video_enc = output_get_video_encoder(output);

    LOG_INFO(std::string("[DEBUG ") + label + "] Output State:");
    LOG_INFO(std::string("  ID: ") + (id ? id : "null"));
    LOG_INFO(std::string("  Name: ") + (name ? name : "null"));
    LOG_INFO(std::string("  Flags: 0x") + std::to_string(flags));
    LOG_INFO(std::string("  Active: ") + (active ? "yes" : "no"));
    LOG_INFO(std::string("  Can capture: ") + (can_capture ? "yes" : "no"));
    LOG_INFO(std::string("  Last error: ") + (last_error ? last_error : "none"));
    LOG_INFO(std::string("  Video encoder: ") + (video_enc ? "connected" : "NULL"));
    for (size_t i = 0; i < 6; ++i) {
        obs_encoder_t* aenc = output_get_audio_encoder(output, i);
        if (aenc || i < 2) {
            LOG_INFO("  Audio encoder " + std::to_string(i) + ": " + (aenc ? "connected" : "NULL"));
        }
    }

    if (video_enc) {
        const char* venc_id = encoder_get_id(video_enc);
        bool venc_active = encoder_active(video_enc);
        LOG_INFO(std::string("    Video encoder ID: ") + (venc_id ? venc_id : "null"));
        LOG_INFO(std::string("    Video encoder active: ") + (venc_active ? "yes" : "no"));
    }
    obs_encoder_t* audio_enc0 = output_get_audio_encoder(output, 0);
    if (audio_enc0) {
        const char* aenc_id = encoder_get_id(audio_enc0);
        bool aenc_active = encoder_active(audio_enc0);
        LOG_INFO(std::string("    Audio0 encoder ID: ") + (aenc_id ? aenc_id : "null"));
        LOG_INFO(std::string("    Audio0 encoder active: ") + (aenc_active ? "yes" : "no"));
    }
}

void debug_log_encoder_state(obs_encoder_t* encoder, const char* label)
{
    if (!encoder) {
        LOG_INFO(std::string("[DEBUG ") + label + "] Encoder is NULL");
        return;
    }

    const char* id = encoder_get_id(encoder);
    bool active = encoder_active(encoder);

    LOG_INFO(std::string("[DEBUG ") + label + "] Encoder State:");
    LOG_INFO(std::string("  ID: ") + (id ? id : "null"));
    LOG_INFO(std::string("  Active: ") + (active ? "yes" : "no"));
}

bool replay_save(obs_output_t* output)
{
    calldata_t none = {};
    return output && g_proc_handler_call(g_obs_output_get_proc_handler(output), "save", &none);
}

std::string replay_last_path(obs_output_t* output)
{
    std::string path;
    calldata_t result = {};
    const char* value = nullptr;
    if (output && g_proc_handler_call(g_obs_output_get_proc_handler(output), "get_last_replay", &result) &&
        g_calldata_get_string(&result, "path", &value) && value) path = value;
    if (result.stack) g_bfree(result.stack);
    return path;
}

void replay_set_directory(obs_output_t* output, const std::string& directory)
{
    obs_data_t* settings = data_create();
    data_set_string(settings, "directory", directory.c_str());
    if (output && settings) g_obs_output_update(output, settings);
    data_release(settings);
}

// Scene functions (needed for video rendering pipeline)
obs_scene_t* scene_create(const char* name)
{
    return g_obs_scene_create ? g_obs_scene_create(name) : nullptr;
}

void scene_release(obs_scene_t* scene)
{
    if (g_obs_scene_release && scene) g_obs_scene_release(scene);
}

obs_source_t* scene_get_source(const obs_scene_t* scene)
{
    return g_obs_scene_get_source && scene ? g_obs_scene_get_source(scene) : nullptr;
}

obs_sceneitem_t* scene_add(obs_scene_t* scene, obs_source_t* source)
{
    return g_obs_scene_add && scene && source ? g_obs_scene_add(scene, source) : nullptr;
}

void scene_fit_item(obs_sceneitem_t* item, uint32_t width, uint32_t height)
{
    const vec2 bounds = {static_cast<float>(width), static_cast<float>(height)};
    const vec2 center = {bounds.x / 2.0f, bounds.y / 2.0f};
    g_obs_sceneitem_set_alignment(item, OBS_ALIGN_CENTER);
    g_obs_sceneitem_set_bounds_type(item, OBS_BOUNDS_SCALE_INNER);
    g_obs_sceneitem_set_bounds(item, &bounds);
    g_obs_sceneitem_set_pos(item, &center);
}

void scene_item_set_visible(obs_sceneitem_t* item, bool visible)
{
    if (item) g_obs_sceneitem_set_visible(item, visible);
}

void scene_item_set_scaled(obs_sceneitem_t* item, bool scaled)
{
    if (item) g_obs_sceneitem_set_scale_filter(item, scaled ? OBS_SCALE_BICUBIC : OBS_SCALE_DISABLE);
}

void scene_item_remove(obs_sceneitem_t* item)
{
    if (item) g_obs_sceneitem_remove(item);
}

bool output_pause(obs_output_t* output, bool pause)
{
    return output && g_obs_output_pause && g_obs_output_pause(output, pause);
}

} // namespace obs_api

} // namespace clipvault
