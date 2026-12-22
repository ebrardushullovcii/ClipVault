#pragma once

#include <string>
#include <vector>
#include "encoder_select.h"
#include "obs_core.h"  // For obs_encoder_t and obs_data_t

namespace clipvault {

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

    // Replace an encoder that failed to start with the next one for this PC.
    // Returns false once x264, the last one, has been used.
    bool try_next_encoder();

private:
    EncoderManager() = default;
    ~EncoderManager();

    EncoderManager(const EncoderManager&) = delete;
    EncoderManager& operator=(const EncoderManager&) = delete;

    bool create_video_encoder();
    bool create_next_encoder();
    bool create_audio_encoders();

    obs_encoder_t* video_encoder_ = nullptr;
    std::vector<obs_encoder_t*> audio_encoders_; // Contiguous mixer indices 0..(N-1), up to 6

    bool initialized_ = false;
    std::string last_error_;
    std::string encoder_name_;
    std::vector<EncoderCandidate> candidates_; // Best first, x264 last
    size_t next_candidate_ = 0;
};

} // namespace clipvault
