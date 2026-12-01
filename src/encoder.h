#pragma once

#include <string>
#include <vector>
#include "obs_core.h"  // For obs_encoder_t and obs_data_t

namespace clipvault {

// Quality preset mappings
struct QualityMapping {
    int cqp;      // NVENC CQP value (lower = better quality, 15-51)
    int crf;      // x264 CRF value (lower = better quality, 0-51)
    const char* x264_preset;   // preset name for x264
};

class EncoderManager {
public:
    static EncoderManager& instance();

    bool initialize();
    void shutdown();

    bool is_initialized() const { return initialized_; }
    const std::string& last_error() const { return last_error_; }

    // Get encoders for output setup
    obs_encoder_t* get_video_encoder() const { return video_encoder_; }
    size_t audio_encoder_count() const { return audio_encoders_.size(); }
    obs_encoder_t* get_audio_encoder(size_t idx) const {
        return idx < audio_encoders_.size() ? audio_encoders_[idx] : nullptr;
    }
    obs_encoder_t* get_audio_encoder_track1() const { return get_audio_encoder(0); }
    obs_encoder_t* get_audio_encoder_track2() const { return get_audio_encoder(1); }

    // Get encoder name (for logging)
    const std::string& encoder_name() const { return encoder_name_; }

    // Fallback to x264 if NVENC fails (returns true if switched)
    bool fallback_to_x264();

    // Try the next NVENC encoder when current one fails at runtime
    // Returns true if successfully switched to a different NVENC encoder
    bool try_next_nvenc_encoder();

    // Check if current encoder is NVENC (not x264)
    bool is_using_nvenc() const;

private:
    EncoderManager() = default;
    ~EncoderManager();

    EncoderManager(const EncoderManager&) = delete;
    EncoderManager& operator=(const EncoderManager&) = delete;

    bool create_video_encoder();
    bool create_audio_encoders();
    static obs_data_t* create_nvenc_settings(
        const char* encoder_id,
        const QualityMapping& quality,
        const std::string& nvenc_preset,
        bool adaptive_quantization);

    obs_encoder_t* video_encoder_ = nullptr;
    std::vector<obs_encoder_t*> audio_encoders_; // Contiguous mixer indices 0..(N-1), up to 6

    bool initialized_ = false;
    std::string last_error_;
    std::string encoder_name_;
    int current_nvenc_index_ = -1;  // Tracks which NVENC encoder we're using
};

} // namespace clipvault
