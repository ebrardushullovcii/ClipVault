#include "encoder.h"
#include "capture.h"
#include "logger.h"
#include "config.h"
#include "obs_core.h"

#include <algorithm>

namespace clipvault {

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
    LOG_INFO("Encoders shutdown complete");
}

bool EncoderManager::create_video_encoder()
{
    const auto& video_cfg = ConfigManager::instance().video();
    const std::vector<std::string> registered = obs_api::registered_encoders();
    const EncoderVendor render_gpu = vendor_from_pci_id(obs_api::graphics_vendor_id());

    candidates_ = select_encoders(registered, video_cfg.encoder, video_cfg.codec, render_gpu);
    next_candidate_ = 0;

    std::string order;
    for (const auto& candidate : candidates_) {
        if (!order.empty()) order += " > ";
        order += candidate.id;
    }

    LOG_INFO("  Creating video encoder...");
    LOG_INFO("    Encoder setting: " + video_cfg.encoder + "; codec: " + video_cfg.codec +
             "; quality: " + std::to_string(video_cfg.quality));
    LOG_INFO("    Rendering on: " + std::string(vendor_name(render_gpu)) + " GPU");
    if (registered.empty()) {
        LOG_WARNING("    OBS did not list its encoders; trying every known one");
    }
    LOG_INFO("    Encoder order: " + order);

    return create_next_encoder();
}

bool EncoderManager::create_next_encoder()
{
    const auto& video_cfg = ConfigManager::instance().video();

    while (next_candidate_ < candidates_.size()) {
        const EncoderCandidate& candidate = candidates_[next_candidate_++];
        const std::vector<EncoderOption> options = encoder_options(
            candidate, video_cfg.quality, video_cfg.nvenc_preset, video_cfg.adaptive_quantization);

        obs_data_t* settings = obs_api::data_create();
        if (!settings) {
            break;
        }
        for (const auto& option : options) {
            const char* key = option.key.c_str();
            if (const int* number = std::get_if<int>(&option.value)) {
                obs_api::data_set_int(settings, key, *number);
            } else if (const bool* flag = std::get_if<bool>(&option.value)) {
                obs_api::data_set_bool(settings, key, *flag);
            } else {
                obs_api::data_set_string(settings, key, std::get<std::string>(option.value).c_str());
            }
        }

        video_encoder_ = obs_api::video_encoder_create(candidate.id, "video_encoder", settings, nullptr);
        obs_api::data_release(settings);
        if (!video_encoder_) {
            LOG_WARNING("    Failed to create " + std::string(candidate.id));
            continue;
        }

        obs_api::encoder_set_video(video_encoder_, obs_api::get_video());
        encoder_name_ = candidate.name;
        LOG_INFO("    Video encoder: " + encoder_name_ + " (" + describe_options(options) + ")");
        return true;
    }

    last_error_ = "Failed to create a video encoder";
    LOG_ERROR(last_error_);
    return false;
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

bool EncoderManager::try_next_encoder()
{
    if (!initialized_ || next_candidate_ >= candidates_.size()) {
        return false;
    }

    LOG_WARNING("  " + encoder_name_ + " could not start; switching encoder");
    if (video_encoder_) {
        obs_api::encoder_release(video_encoder_);
        video_encoder_ = nullptr;
    }
    return create_next_encoder();
}

} // namespace clipvault
