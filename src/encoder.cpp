#include "encoder.h"
#include "capture.h"
#include "logger.h"
#include "config.h"
#include "obs_core.h"

#include <algorithm>
#include <cstring>  // For strcmp

namespace clipvault {

// NVENC encoder IDs to try in order
// Multiple IDs for compatibility with different NVIDIA driver/GPU combinations
static const char* nvenc_ids[] = {
    "obs_nvenc_av1_tex",    // Opt-in AV1, with H.264 fallback if unavailable or startup fails
    "obs_nvenc_h264_tex",   // Native OBS 31 D3D11 texture encoder (zero-copy path)
    "jim_nvenc",            // Deprecated OBS compatibility ID; reroutes to native texture encoder
    "obs_nvenc_h264_soft",  // Native CUDA-upload fallback
    "ffmpeg_nvenc"          // FFmpeg-based NVENC fallback
};

static const char* nvenc_names[] = {
    "NVENC AV1 (OBS native texture)",
    "NVENC H.264 (OBS native texture)",
    "NVENC H.264 (jim_nvenc compatibility)",
    "NVENC H.264 (OBS native software input)",
    "NVENC H.264 (FFmpeg fallback)"
};

static const size_t nvenc_count = sizeof(nvenc_ids) / sizeof(nvenc_ids[0]);

static int nvenc_cqp(const char* encoder_id, const QualityMapping& quality)
{
    // OBS 31 multiplies AV1 CQP by four internally (0-63 becomes 0-252).
    // The AV1 offset keeps the quality tiers near the H.264 reference;
    // e.g. Efficient is AV1 31 / native QP 124 instead of H.264 27.
    return quality.cqp + (strcmp(encoder_id, "obs_nvenc_av1_tex") == 0 ? 4 : 0);
}

// Map the visual quality value to encoder-specific quantizer settings.
// Encoder speed is configured independently through VideoConfig::nvenc_preset.
QualityMapping get_quality_mapping(int quality) {
    // quality comes from settings (15=maximum, 18=detailed, 23=balanced,
    // 27=efficient, 30=compact). Thresholds preserve older saved values.
    if (quality <= 15) {
        // Maximum quality
        return {15, 18, "slow"};
    } else if (quality <= 18) {
        // Detailed quality
        return {18, 21, "medium"};
    } else if (quality <= 23) {
        // Balanced quality
        return {23, 23, "fast"};
    } else if (quality <= 27) {
        // Efficient quality
        return {27, 26, "veryfast"};
    } else {
        // Compact quality (30 and above)
        return {30, 28, "veryfast"};
    }
}

static std::string validate_nvenc_preset(const std::string& preset)
{
    if (preset.size() == 2 && (preset[0] == 'p' || preset[0] == 'P') &&
        preset[1] >= '1' && preset[1] <= '7') {
        return std::string("p") + preset[1];
    }

    LOG_WARNING("    Invalid NVENC preset '" + preset + "'; using p3");
    return "p3";
}

EncoderManager& EncoderManager::instance()
{
    static EncoderManager instance;
    return instance;
}

EncoderManager::~EncoderManager()
{
    shutdown();
}

bool EncoderManager::initialize()
{
    if (initialized_) {
        LOG_WARNING("Encoder already initialized");
        return true;
    }

    LOG_INFO("Initializing encoders...");

    if (!create_video_encoder()) {
        return false;
    }

    if (!create_audio_encoders()) {
        if (video_encoder_) {
            obs_api::encoder_release(video_encoder_);
            video_encoder_ = nullptr;
        }
        return false;
    }

    initialized_ = true;
    LOG_INFO("Encoders initialized successfully!");
    return true;
}

void EncoderManager::shutdown()
{
    if (!initialized_) {
        return;
    }

    LOG_INFO("Shutting down encoders...");

    for (auto it = audio_encoders_.rbegin(); it != audio_encoders_.rend(); ++it) {
        if (*it) {
            obs_api::encoder_release(*it);
        }
    }
    audio_encoders_.clear();

    if (video_encoder_) {
        obs_api::encoder_release(video_encoder_);
        video_encoder_ = nullptr;
    }

    initialized_ = false;
    current_nvenc_index_ = -1;
    LOG_INFO("Encoders shutdown complete");
}

bool EncoderManager::create_video_encoder()
{
    const auto& video_cfg = ConfigManager::instance().video();
    current_nvenc_index_ = -1;
    const size_t first_nvenc_index = video_cfg.codec == "av1" ? 0 : 1;

    LOG_INFO("  Creating video encoder...");
    LOG_INFO("    Encoder setting: " + video_cfg.encoder);
    LOG_INFO("    Requested codec: " + video_cfg.codec + "; H.264 fallback enabled");
    LOG_INFO("    Adaptive quantization: " + std::string(video_cfg.adaptive_quantization ? "on" : "off"));
    LOG_INFO("    Quality setting (raw): " + std::to_string(video_cfg.quality));

    // Get quality mapping for encoder-specific settings
    QualityMapping quality = get_quality_mapping(video_cfg.quality);
    const std::string nvenc_preset = validate_nvenc_preset(video_cfg.nvenc_preset);
    LOG_INFO("    Quality mapping - CQP/CRF: " + std::to_string(quality.cqp) + "/" + std::to_string(quality.crf));
    LOG_INFO("    NVENC preset: " + nvenc_preset + ", x264 preset: " + std::string(quality.x264_preset));

    bool encoder_created = false;

    // Check encoder preference
    if (video_cfg.encoder == "x264") {
        // User explicitly wants x264 - ONLY create x264, don't try NVENC
        LOG_INFO("    Encoder set to x264 only...");
        
        obs_data_t* settings = obs_api::data_create();
        if (!settings) {
            LOG_ERROR("    Failed to allocate x264 encoder settings");
            last_error_ = "Failed to allocate x264 encoder settings";
            return false;
        }
        obs_api::data_set_string(settings, "rate_control", "CRF");
        obs_api::data_set_int(settings, "crf", quality.crf);
        obs_api::data_set_string(settings, "preset", quality.x264_preset);

        video_encoder_ = obs_api::video_encoder_create("obs_x264", "video_encoder", settings, nullptr);
        obs_api::data_release(settings);

        if (video_encoder_) {
            encoder_name_ = "x264 (Software)";
            LOG_INFO("    SUCCESS: x264 encoder created with CRF=" + std::to_string(quality.crf) + ", preset=" + quality.x264_preset);
            encoder_created = true;
        } else {
            LOG_ERROR("    Failed to create x264 encoder");
            last_error_ = "Failed to create x264 encoder as requested";
            return false;
        }
    } else if (video_cfg.encoder == "nvenc") {
        // User explicitly wants NVENC - try NVENC variants, don't fall back to x264
        LOG_INFO("    Encoder set to NVENC only...");
        
        for (size_t i = first_nvenc_index; i < nvenc_count; ++i) {
            LOG_INFO("    Trying " + std::string(nvenc_ids[i]) + "...");
            
            obs_data_t* settings = create_nvenc_settings(nvenc_ids[i], quality, nvenc_preset, video_cfg.adaptive_quantization);
            if (!settings) {
                LOG_WARNING("    Failed to create NVENC settings for " + std::string(nvenc_ids[i]));
                continue;
            }
            video_encoder_ = obs_api::video_encoder_create(nvenc_ids[i], "video_encoder", settings, nullptr);
            obs_api::data_release(settings);

            if (video_encoder_) {
                encoder_name_ = nvenc_names[i];
                current_nvenc_index_ = static_cast<int>(i);
                LOG_INFO("    SUCCESS: Using " + std::string(nvenc_ids[i]) + " with CQP=" + std::to_string(nvenc_cqp(nvenc_ids[i], quality)));
                encoder_created = true;
                break;
            } else {
                LOG_WARNING("    Failed to create " + std::string(nvenc_ids[i]));
            }
        }

        if (!encoder_created) {
            last_error_ = "Failed to create NVENC encoder as requested (all NVENC variants failed)";
            LOG_ERROR(last_error_);
            return false;
        }
    } else {
        // "auto" (default) - Try NVENC first, fall back to x264 if all fail
        LOG_INFO("    Encoder set to auto - trying NVENC first with x264 fallback...");
        
        for (size_t i = first_nvenc_index; i < nvenc_count; ++i) {
            LOG_INFO("    Trying " + std::string(nvenc_ids[i]) + "...");
            
            obs_data_t* settings = create_nvenc_settings(nvenc_ids[i], quality, nvenc_preset, video_cfg.adaptive_quantization);
            if (!settings) {
                LOG_WARNING("    Failed to create NVENC settings for " + std::string(nvenc_ids[i]));
                continue;
            }
            video_encoder_ = obs_api::video_encoder_create(nvenc_ids[i], "video_encoder", settings, nullptr);
            obs_api::data_release(settings);

            if (video_encoder_) {
                encoder_name_ = nvenc_names[i];
                current_nvenc_index_ = static_cast<int>(i);
                LOG_INFO("    SUCCESS: Using " + std::string(nvenc_ids[i]) + " with CQP=" + std::to_string(nvenc_cqp(nvenc_ids[i], quality)));
                encoder_created = true;
                break;
            } else {
                LOG_WARNING("    Failed to create " + std::string(nvenc_ids[i]));
            }
        }

        // Fallback to x264 if no NVENC encoder worked
        if (!encoder_created) {
            LOG_INFO("    All NVENC variants failed, falling back to x264 (CPU encoding)...");
            
            obs_data_t* settings = obs_api::data_create();
            if (!settings) {
                last_error_ = "Failed to allocate x264 encoder settings";
                return false;
            }
            obs_api::data_set_string(settings, "rate_control", "CRF");
            obs_api::data_set_int(settings, "crf", quality.crf);
            obs_api::data_set_string(settings, "preset", quality.x264_preset);
            
            video_encoder_ = obs_api::video_encoder_create("obs_x264", "video_encoder", settings, nullptr);
            obs_api::data_release(settings);

            if (video_encoder_) {
                encoder_name_ = "x264 (Software)";
                LOG_INFO("    SUCCESS: x264 encoder created with CRF=" + std::to_string(quality.crf) + ", preset=" + quality.x264_preset);
                encoder_created = true;
            }
        }
    }

    if (!encoder_created || !video_encoder_) {
        last_error_ = "Failed to create video encoder (neither NVENC nor x264 available)";
        LOG_ERROR(last_error_);
        return false;
    }

    // Connect encoder to video output
    obs_api::encoder_set_video(video_encoder_, obs_api::get_video());
    LOG_INFO("    Video encoder: " + encoder_name_);

    return true;
}

obs_data_t* EncoderManager::create_nvenc_settings(
    const char* encoder_id,
    const QualityMapping& quality,
    const std::string& nvenc_preset,
    bool adaptive_quantization)
{
    obs_data_t* settings = obs_api::data_create();
    
    // Null check to avoid using nullptr in subsequent calls
    if (!settings) {
        return nullptr;
    }
    
    obs_api::data_set_string(settings, "rate_control", "CQP");
    obs_api::data_set_int(settings, "cqp", nvenc_cqp(encoder_id, quality));
    obs_api::data_set_string(settings, "tune", "hq");
    obs_api::data_set_string(settings, "multipass", "disabled");
    obs_api::data_set_int(settings, "bf", 2);
    obs_api::data_set_string(settings, "profile", strcmp(encoder_id, "obs_nvenc_av1_tex") == 0 ? "main" : "high");

    if (strcmp(encoder_id, "jim_nvenc") == 0) {
        // OBS 31's deprecated jim_nvenc compatibility object reads preset2,
        // then migrates it to the native encoder's preset key.
        obs_api::data_set_string(settings, "preset2", nvenc_preset.c_str());
        obs_api::data_set_bool(settings, "psycho_aq", adaptive_quantization);
        obs_api::data_set_bool(settings, "lookahead", false);
    } else if (strcmp(encoder_id, "ffmpeg_nvenc") == 0) {
        // OBS 31's FFmpeg NVENC implementation also uses CQP/cqp and preset2.
        obs_api::data_set_string(settings, "preset2", nvenc_preset.c_str());
        obs_api::data_set_bool(settings, "psycho_aq", adaptive_quantization);
    } else {
        // Native OBS 31 texture and software-input encoders use preset and
        // adaptive_quantization. Keep the existing quality features explicit.
        obs_api::data_set_string(settings, "preset", nvenc_preset.c_str());
        obs_api::data_set_bool(settings, "adaptive_quantization", adaptive_quantization);
        obs_api::data_set_bool(settings, "lookahead", false);
    }
    
    return settings;
}

bool EncoderManager::create_audio_encoders()
{
    const auto& audio_cfg = ConfigManager::instance().audio();
    const size_t track_count = std::clamp<size_t>(CaptureManager::instance().total_audio_tracks(), 2, 6);

    LOG_INFO("  Creating " + std::to_string(track_count) + " contiguous AAC audio encoder(s)...");

    obs_data_t* settings = obs_api::data_create();
    if (!settings) {
        last_error_ = "Failed to allocate audio encoder settings";
        LOG_ERROR(last_error_);
        return false;
    }
    obs_api::data_set_int(settings, "bitrate", audio_cfg.bitrate);

    audio_encoders_.clear();
    audio_encoders_.reserve(track_count);

    for (size_t i = 0; i < track_count; ++i) {
        const std::string name = "aac_track" + std::to_string(i + 1);
        obs_encoder_t* enc = obs_api::audio_encoder_create("ffmpeg_aac", name.c_str(), settings, i, nullptr);
        if (!enc) {
            obs_api::data_release(settings);
            for (obs_encoder_t* prev : audio_encoders_) {
                if (prev) obs_api::encoder_release(prev);
            }
            audio_encoders_.clear();
            last_error_ = "Failed to create audio encoder for track " + std::to_string(i + 1);
            LOG_ERROR(last_error_);
            return false;
        }
        obs_api::encoder_set_audio(enc, obs_api::get_audio());
        audio_encoders_.push_back(enc);
        LOG_INFO("    Track " + std::to_string(i + 1) + " AAC encoder created (mixer " + std::to_string(i) + ")");
    }

    obs_api::data_release(settings);

    LOG_INFO("    Audio encoders: " + std::to_string(track_count) + "x AAC @ " + std::to_string(audio_cfg.bitrate) + "kbps");
    return true;
}

bool EncoderManager::fallback_to_x264()
{
    if (!initialized_ || ConfigManager::instance().video().encoder == "nvenc") {
        return false;
    }

    // Check if already using x264
    if (encoder_name_.find("x264") != std::string::npos) {
        LOG_INFO("  Already using x264, no fallback needed");
        return false;
    }

    LOG_INFO("  Switching video encoder from NVENC/ffmpeg_nvenc to x264...");

    // Release the current video encoder
    if (video_encoder_) {
        obs_api::encoder_release(video_encoder_);
        video_encoder_ = nullptr;
    }

    // Create x264 encoder with quality mapping
    const auto& video_cfg = ConfigManager::instance().video();
    QualityMapping quality = get_quality_mapping(video_cfg.quality);
    
    obs_data_t* settings = obs_api::data_create();
    if (!settings) {
        last_error_ = "Failed to allocate x264 fallback settings";
        LOG_ERROR(last_error_);
        return false;
    }
    obs_api::data_set_string(settings, "rate_control", "CRF");
    obs_api::data_set_int(settings, "crf", quality.crf);
    obs_api::data_set_string(settings, "preset", quality.x264_preset);

    video_encoder_ = obs_api::video_encoder_create("obs_x264", "video_encoder", settings, nullptr);
    obs_api::data_release(settings);

    if (!video_encoder_) {
        last_error_ = "Failed to create x264 fallback encoder";
        LOG_ERROR(last_error_);
        return false;
    }

    obs_api::encoder_set_video(video_encoder_, obs_api::get_video());
    encoder_name_ = "x264 (Software - Fallback)";
    current_nvenc_index_ = -1;
    LOG_INFO("    Switched to x264 encoder with CRF=" + std::to_string(quality.crf) + ", preset=" + quality.x264_preset);

    return true;
}

bool EncoderManager::try_next_nvenc_encoder()
{
    if (!initialized_ || !video_encoder_) {
        return false;
    }

    // Check if we've exhausted all NVENC options
    if (current_nvenc_index_ < 0 || static_cast<size_t>(current_nvenc_index_) >= nvenc_count - 1) {
        LOG_INFO("  No more NVENC encoders to try");
        return false;
    }

    // Try the next NVENC encoder
    size_t next_index = static_cast<size_t>(current_nvenc_index_) + 1;
    LOG_INFO("  Current NVENC encoder failed at runtime, trying next: " + std::string(nvenc_ids[next_index]));

    // Release current encoder
    obs_api::encoder_release(video_encoder_);
    video_encoder_ = nullptr;

    const auto& video_cfg = ConfigManager::instance().video();
    QualityMapping quality = get_quality_mapping(video_cfg.quality);
    const std::string nvenc_preset = validate_nvenc_preset(video_cfg.nvenc_preset);

    // Try each remaining NVENC encoder
    for (size_t i = next_index; i < nvenc_count; ++i) {
        LOG_INFO("    Trying " + std::string(nvenc_ids[i]) + "...");

        obs_data_t* settings = create_nvenc_settings(nvenc_ids[i], quality, nvenc_preset, video_cfg.adaptive_quantization);
        if (!settings) {
            LOG_WARNING("    Failed to create NVENC settings for " + std::string(nvenc_ids[i]));
            continue;
        }
        video_encoder_ = obs_api::video_encoder_create(nvenc_ids[i], "video_encoder", settings, nullptr);
        obs_api::data_release(settings);

        if (video_encoder_) {
            encoder_name_ = nvenc_names[i];
            current_nvenc_index_ = static_cast<int>(i);
            obs_api::encoder_set_video(video_encoder_, obs_api::get_video());
            LOG_INFO("    SUCCESS: Switched to " + std::string(nvenc_ids[i]) + " with CQP=" + std::to_string(nvenc_cqp(nvenc_ids[i], quality)));
            return true;
        } else {
            LOG_WARNING("    Failed to create " + std::string(nvenc_ids[i]));
        }
    }

    LOG_INFO("  All NVENC encoders exhausted");
    return false;
}

bool EncoderManager::is_using_nvenc() const
{
    return encoder_name_.find("NVENC") != std::string::npos;
}

} // namespace clipvault
