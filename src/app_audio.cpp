#include "app_audio.h"
#include "capture_windows.h"
#include "game_catalog.h"
#include "game_detector.h"
#include "json.hpp"
#include "logger.h"
#include "paths.h"
#include "wasapi_loopback.h"

#include <obs.h>
#include <obs-source.h>

#include <windows.h>
#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <mmsystem.h>
#include <tlhelp32.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <set>
#include <thread>
#include <unordered_map>
#include <unordered_set>

namespace clipvault {
namespace {

const IID kIidAudioSessionNotification = {
    0x641DD20B, 0x4D41, 0x49CC, {0xAB, 0xA3, 0x17, 0x4B, 0x94, 0x77, 0xBB, 0x08}
};
const IID kIidMMDeviceEnumeratorLocal = {
    0xA95664D2, 0x9614, 0x4F35, {0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}
};
const CLSID kClsidMMDeviceEnumeratorLocal = {
    0xBCDE0395, 0xE52F, 0x467C, {0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}
};
const IID kIidMMNotificationClient = {
    0x7991EEC9, 0x7E89, 0x4D85, {0x83, 0x90, 0x6C, 0x70, 0x3C, 0xEC, 0x60, 0xC0}
};
const IID kIidAudioSessionManager2Local = {
    0x77AA99A0, 0x1BD6, 0x484F, {0x8B, 0xC7, 0x2C, 0x65, 0x4C, 0x9A, 0x9B, 0x6F}
};

constexpr float kActivityPeakThreshold = 0.001f; // ~ -60 dBFS
constexpr size_t kActivityRingSeconds = 600;     // 10 minutes max history

uint64_t steady_epoch_sec()
{
    return GetTickCount64() / 1000ULL;
}

// ============================================================================
// Custom OBS source ("clipvault_app_audio") registered at runtime via obs.dll
// ============================================================================

struct DummyObsSourceData {
    obs_source_t* source = nullptr;
};

const char* app_audio_get_name(void*)
{
    return "ClipVault Per-App Audio";
}

void* app_audio_create(obs_data_t*, obs_source_t* source)
{
    auto* data = new DummyObsSourceData();
    data->source = source;
    return data;
}

void app_audio_destroy(void* data)
{
    delete static_cast<DummyObsSourceData*>(data);
}

void register_app_audio_obs_source()
{
    static bool registered = false;
    if (registered) return;

    obs_source_info info{};
    info.id = "clipvault_app_audio";
    info.type = OBS_SOURCE_TYPE_INPUT;
    info.output_flags = OBS_SOURCE_AUDIO;
    info.get_name = app_audio_get_name;
    info.create = app_audio_create;
    info.destroy = app_audio_destroy;

    obs_api::register_source_s(&info, sizeof(info));
    registered = true;
    LOG_INFO("[APP_AUDIO] Registered custom OBS source: clipvault_app_audio");
}

// ============================================================================
// IAudioSessionNotification implementation (wakes router on new audio apps)
// ============================================================================

class SessionNotificationListener final : public IAudioSessionNotification {
public:
    explicit SessionNotificationListener(std::atomic<bool>& dirty_flag)
        : dirty_flag_(dirty_flag)
    {
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override
    {
        if (!ppv) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, kIidAudioSessionNotification)) {
            *ppv = static_cast<IAudioSessionNotification*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override
    {
        return static_cast<ULONG>(ref_count_.fetch_add(1, std::memory_order_relaxed) + 1);
    }

    ULONG STDMETHODCALLTYPE Release() override
    {
        const ULONG next = static_cast<ULONG>(ref_count_.fetch_sub(1, std::memory_order_acq_rel) - 1);
        if (next == 0) delete this;
        return next;
    }

    HRESULT STDMETHODCALLTYPE OnSessionCreated(IAudioSessionControl*) override
    {
        dirty_flag_.store(true, std::memory_order_release);
        return S_OK;
    }

private:
    std::atomic<ULONG> ref_count_{1};
    std::atomic<bool>& dirty_flag_;
};

// Notices outputs coming and going, so new ones are listened to as well.
class DeviceListener final : public IMMNotificationClient {
public:
    explicit DeviceListener(std::atomic<bool>& changed)
        : changed_(changed)
    {
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override
    {
        if (!ppv) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, kIidMMNotificationClient)) {
            *ppv = static_cast<IMMNotificationClient*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref_count_; }
    ULONG STDMETHODCALLTYPE Release() override
    {
        const ULONG next = --ref_count_;
        if (next == 0) delete this;
        return next;
    }
    HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return note(); }
    HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return note(); }
    HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return note(); }
    HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow, ERole, LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }

private:
    HRESULT note()
    {
        changed_ = true;
        return S_OK;
    }

    std::atomic<ULONG> ref_count_{1};
    std::atomic<bool>& changed_;
};

// ============================================================================
// Process snapshot + root-PID tree deduplication
// ============================================================================

struct ProcSnapEntry {
    DWORD pid = 0;
    DWORD ppid = 0;
    std::string exe_name;
    std::string exe_lower;
};

std::unordered_map<DWORD, ProcSnapEntry> snapshot_processes()
{
    std::unordered_map<DWORD, ProcSnapEntry> map;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return map;

    PROCESSENTRY32 pe{};
    pe.dwSize = sizeof(pe);
    if (Process32First(snap, &pe)) {
        do {
            if (pe.th32ProcessID == 0) continue;
            ProcSnapEntry entry;
            entry.pid = pe.th32ProcessID;
            entry.ppid = pe.th32ParentProcessID;
            entry.exe_name = pe.szExeFile;
            entry.exe_lower = to_lower_ascii(entry.exe_name);
            map[entry.pid] = std::move(entry);
        } while (Process32Next(snap, &pe));
    }
    CloseHandle(snap);
    return map;
}

// Collapse parent+child PIDs to root PIDs so PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
// never double-captures the same audio stream.
std::vector<DWORD> collapse_to_root_pids(
    const std::unordered_set<DWORD>& candidate_pids,
    const std::unordered_map<DWORD, ProcSnapEntry>& proc_map)
{
    std::vector<DWORD> roots;
    roots.reserve(candidate_pids.size());

    for (DWORD pid : candidate_pids) {
        bool has_candidate_ancestor = false;
        DWORD cur = pid;
        for (int depth = 0; depth < 32; ++depth) {
            auto it = proc_map.find(cur);
            if (it == proc_map.end() || it->second.ppid == 0 || it->second.ppid == cur) {
                break;
            }
            cur = it->second.ppid;
            if (candidate_pids.count(cur) > 0) {
                has_candidate_ancestor = true;
                break;
            }
        }
        if (!has_candidate_ancestor) {
            roots.push_back(pid);
        }
    }

    std::sort(roots.begin(), roots.end());
    return roots;
}

// Check if `pid` or any of its ancestors is in `claimed_roots`.
bool is_descendant_of_any(
    DWORD pid,
    const std::unordered_set<DWORD>& claimed_roots,
    const std::unordered_map<DWORD, ProcSnapEntry>& proc_map)
{
    if (claimed_roots.count(pid) > 0) return true;
    DWORD cur = pid;
    for (int depth = 0; depth < 32; ++depth) {
        auto it = proc_map.find(cur);
        if (it == proc_map.end() || it->second.ppid == 0 || it->second.ppid == cur) {
            break;
        }
        cur = it->second.ppid;
        if (claimed_roots.count(cur) > 0) return true;
    }
    return false;
}

} // namespace

// ============================================================================
// AppAudioTrackSlot: manages 0..N ProcessLoopbackStreams -> 1 OBS source
// ============================================================================

class AppAudioTrackSlot {
public:
    AppAudioTrackSlot(int track_index, PerAppTrackConfig cfg, uint32_t sample_rate)
        : track_index_(track_index)
        , config_(std::move(cfg))
        , sample_rate_(sample_rate > 0 ? sample_rate : 48000)
    {
    }

    ~AppAudioTrackSlot()
    {
        shutdown();
    }

    bool initialize()
    {
        const std::string src_name = "per_app_track_" + std::to_string(track_index_) + "_" + config_.id;
        obs_source_ = obs_api::source_create("clipvault_app_audio", src_name.c_str(), nullptr, nullptr);
        if (!obs_source_) {
            LOG_ERROR("[APP_AUDIO] Failed to create OBS source for track " + std::to_string(track_index_) + " (" + config_.name + ")");
            return false;
        }

        obs_api::source_activate(obs_source_);
        obs_api::set_output_source(static_cast<uint32_t>(track_index_), obs_source_);
        const uint32_t mixer_bit = 1u << static_cast<uint32_t>(track_index_ - 1);
        obs_api::source_set_audio_mixers(obs_source_, mixer_bit);

        char mixer_hex[16];
        std::snprintf(mixer_hex, sizeof(mixer_hex), "0x%02X", mixer_bit);
        LOG_INFO("[APP_AUDIO] Track " + std::to_string(track_index_) + " (" + config_.name +
                 ", role=" + config_.role + ") -> OBS channel " + std::to_string(track_index_) +
                 ", mixer bit " + std::string(mixer_hex));
        return true;
    }

    void shutdown()
    {
        shutting_down_.store(true);
        stop_mixer_thread();

        std::vector<std::unique_ptr<ProcessLoopbackStream>> to_stop;
        {
            std::lock_guard<std::mutex> lock(streams_mutex_);
            for (auto& kv : streams_) {
                to_stop.push_back(std::move(kv.second.stream));
            }
            streams_.clear();
            multi_mode_.store(false);
        }
        for (auto& s : to_stop) {
            if (s) s->stop();
        }

        if (obs_source_) {
            obs_api::set_output_source(static_cast<uint32_t>(track_index_), nullptr);
            obs_api::source_deactivate(obs_source_);
            obs_api::source_release(obs_source_);
            obs_source_ = nullptr;
        }
    }

    struct TargetPidInfo {
        DWORD pid = 0;
        std::string exe_name;
        std::string game_name;
    };

    void update_targets(const std::vector<TargetPidInfo>& desired)
    {
        if (shutting_down_.load() || !obs_source_) return;

        std::unordered_map<DWORD, TargetPidInfo> desired_map;
        for (const auto& t : desired) {
            if (t.pid != 0) desired_map[t.pid] = t;
        }

        std::vector<std::unique_ptr<ProcessLoopbackStream>> removed_streams;
        std::vector<TargetPidInfo> added_targets;
        size_t new_count = 0;

        {
            std::lock_guard<std::mutex> lock(streams_mutex_);

            // Remove streams that are no longer desired or whose target exited.
            for (auto it = streams_.begin(); it != streams_.end();) {
                const bool keep = desired_map.count(it->first) > 0 &&
                                  it->second.stream && !it->second.stream->target_exited();
                if (!keep) {
                    removed_streams.push_back(std::move(it->second.stream));
                    it = streams_.erase(it);
                } else {
                    // Refresh metadata (e.g. game name)
                    it->second.exe_name = desired_map[it->first].exe_name;
                    it->second.game_name = desired_map[it->first].game_name;
                    ++it;
                }
            }

            // Identify new PIDs to start.
            for (const auto& kv : desired_map) {
                if (streams_.count(kv.first) == 0) {
                    added_targets.push_back(kv.second);
                }
            }

            new_count = streams_.size() + added_targets.size();
        }

        // Stop removed streams outside lock (avoids deadlock with packet callback).
        for (auto& s : removed_streams) {
            if (s) s->stop();
        }

        // Start new streams outside lock, then insert.
        for (const auto& t : added_targets) {
            auto stream = std::make_unique<ProcessLoopbackStream>(
                t.pid,
                sample_rate_,
                [this, pid = t.pid, exe = t.exe_name, game = t.game_name](
                    const float* samples,
                    uint32_t frames,
                    uint64_t ts_ns,
                    bool silent,
                    uint32_t) {
                    on_packet(pid, exe, game, samples, frames, ts_ns, silent);
                });

            if (stream->start()) {
                LOG_INFO("[APP_AUDIO] Track " + std::to_string(track_index_) + " (" + config_.name +
                         ") attached PID=" + std::to_string(t.pid) + " (" + t.exe_name +
                         (t.game_name.empty() ? "" : ", game=" + t.game_name) + ")");
                std::lock_guard<std::mutex> lock(streams_mutex_);
                StreamEntry entry;
                entry.exe_name = t.exe_name;
                entry.game_name = t.game_name;
                entry.stream = std::move(stream);
                streams_[t.pid] = std::move(entry);
            }
        }

        {
            std::lock_guard<std::mutex> lock(streams_mutex_);
            new_count = streams_.size();
            multi_mode_.store(new_count >= 2, std::memory_order_release);
        }

        if (new_count >= 2) {
            start_mixer_thread();
        } else {
            stop_mixer_thread();
        }
    }

    ClipAudioTrackSnapshot snapshot_activity(
        int window_seconds,
        const std::string& dominant_game) const
    {
        ClipAudioTrackSnapshot snap;
        snap.index = track_index_;
        snap.id = config_.id;
        snap.role = config_.role;
        snap.label = config_.name;
        snap.enabled = true;
        snap.muted = false;
        snap.volume = 1.0;

        const uint64_t now_sec = steady_epoch_sec();
        const uint64_t win = static_cast<uint64_t>(std::max(window_seconds, 5));

        std::set<std::string> heard_apps;
        std::unordered_map<std::string, uint64_t> game_counts;
        bool heard_any = false;

        {
            std::lock_guard<std::mutex> lock(activity_mutex_);
            for (const auto& bucket : activity_ring_) {
                if (bucket.sec == 0 || now_sec < bucket.sec || (now_sec - bucket.sec) > win) {
                    continue;
                }
                if (bucket.peak >= kActivityPeakThreshold) {
                    heard_any = true;
                    if (!bucket.exe_name.empty()) {
                        heard_apps.insert(bucket.exe_name);
                    }
                    if (!bucket.game_name.empty()) {
                        game_counts[bucket.game_name]++;
                    }
                }
            }
        }

        snap.has_audio = heard_any;
        if (!heard_apps.empty()) {
            snap.apps.assign(heard_apps.begin(), heard_apps.end());
        } else {
            snap.apps = config_.apps;
        }

        if (config_.role == "game") {
            std::string label_game = dominant_game;
            if (label_game.empty() && !game_counts.empty()) {
                uint64_t best = 0;
                for (const auto& kv : game_counts) {
                    if (kv.second > best) {
                        best = kv.second;
                        label_game = kv.first;
                    }
                }
            }
            if (!label_game.empty()) {
                snap.label = label_game;
            }
        } else if (heard_apps.size() == 1 &&
                   (config_.id == "voice" || config_.id == "music" || config_.id == "browser")) {
            // Keep user's track name clean, e.g. "Voice Chat", and apps holds ["Discord.exe"]
            // so the UI can show e.g. "Discord" or "Voice Chat · Discord".
        }

        return snap;
    }

    bool has_exited_target() const
    {
        std::lock_guard<std::mutex> lock(streams_mutex_);
        for (const auto& entry : streams_) {
            if (entry.second.stream && entry.second.stream->target_exited()) return true;
        }
        return false;
    }

    int track_index() const { return track_index_; }
    const PerAppTrackConfig& config() const { return config_; }

private:
    struct StreamEntry {
        std::string exe_name;
        std::string game_name;
        std::unique_ptr<ProcessLoopbackStream> stream;
    };

    struct ActivityBucket {
        uint64_t sec = 0;
        float peak = 0.0f;
        std::string exe_name;
        std::string game_name;
    };

    void record_activity(const std::string& exe_name, const std::string& game_name, const float* samples, uint32_t frames, bool silent)
    {
        if (silent || !samples || frames == 0) return;
        float peak = 0.0f;
        const size_t n = static_cast<size_t>(frames) * 2;
        for (size_t i = 0; i < n; ++i) {
            const float a = std::fabs(samples[i]);
            if (a > peak) peak = a;
        }
        if (peak < kActivityPeakThreshold) return;

        const uint64_t sec = steady_epoch_sec();
        std::lock_guard<std::mutex> lock(activity_mutex_);
        auto& bucket = activity_ring_[sec % kActivityRingSeconds];
        if (bucket.sec != sec) {
            bucket.sec = sec;
            bucket.peak = peak;
            bucket.exe_name = exe_name;
            bucket.game_name = game_name;
        } else if (peak > bucket.peak) {
            bucket.peak = peak;
            if (!exe_name.empty()) bucket.exe_name = exe_name;
            if (!game_name.empty()) bucket.game_name = game_name;
        }
    }

    void on_packet(
        DWORD pid,
        const std::string& exe_name,
        const std::string& game_name,
        const float* samples,
        uint32_t frames,
        uint64_t ts_ns,
        bool silent)
    {
        if (shutting_down_.load() || !obs_source_ || !samples || frames == 0) return;

        record_activity(exe_name, game_name, samples, frames, silent);

        if (!multi_mode_.load(std::memory_order_acquire)) {
            // Fast path: 1 active root PID -> forward directly to OBS with exact WASAPI timestamp.
            obs_source_audio audio{};
            audio.data[0] = reinterpret_cast<const uint8_t*>(samples);
            audio.frames = frames;
            audio.speakers = SPEAKERS_STEREO;
            audio.format = AUDIO_FORMAT_FLOAT;
            audio.samples_per_sec = sample_rate_;
            audio.timestamp = ts_ns;
            obs_api::source_output_audio(obs_source_, &audio);
            return;
        }

        // Silence adds nothing to a mix, and skipping it lets the mixer thread sleep.
        if (silent) return;

        // Multi-root path: push into this stream's FIFO for the 10ms stereo float mixer thread.
        // Keep standing FIFO bounded tightly (40ms) so multi-PID tracks stay tightly in sync with Track 1.
        const size_t max_fifo_samples = static_cast<size_t>(sample_rate_) / 25 * 2; // 40ms cap
        const size_t count = static_cast<size_t>(frames) * 2;
        std::lock_guard<std::mutex> lock(fifo_mutex_);
        auto& fifo = mix_fifos_[pid];
        if (fifo.size() + count > max_fifo_samples) {
            const size_t drop = std::min(fifo.size(), (fifo.size() + count) - max_fifo_samples);
            fifo.erase(fifo.begin(), fifo.begin() + static_cast<std::ptrdiff_t>(drop));
        }
        fifo.insert(fifo.end(), samples, samples + count);
        mixer_wake_.notify_one();
    }

    void start_mixer_thread()
    {
        if (mixer_running_.exchange(true)) return;
        mixer_thread_ = std::thread(&AppAudioTrackSlot::mixer_loop, this);
    }

    void stop_mixer_thread()
    {
        if (!mixer_running_.exchange(false)) {
            if (mixer_thread_.joinable()) mixer_thread_.join();
            return;
        }
        { std::lock_guard<std::mutex> lock(fifo_mutex_); } // The mixer sees the flag or gets the wake-up.
        mixer_wake_.notify_one();
        if (mixer_thread_.joinable()) {
            mixer_thread_.join();
        }
        std::lock_guard<std::mutex> lock(fifo_mutex_);
        mix_fifos_.clear();
    }

    void mixer_loop()
    {
        const uint32_t chunk_frames = sample_rate_ / 100; // 10ms (480 frames @ 48kHz)
        const size_t chunk_samples = static_cast<size_t>(chunk_frames) * 2;
        const uint64_t chunk_ns = 10000000ULL;
        std::vector<float> mixed(chunk_samples, 0.0f);

        // 10 ms steps need a finer clock than Windows' default, but only while there is sound.
        bool precise = false;
        auto next_wake = std::chrono::steady_clock::now();
        while (mixer_running_.load() && !shutting_down_.load()) {
            {
                std::unique_lock<std::mutex> lock(fifo_mutex_);
                const auto has_work = [this] {
                    if (!mixer_running_.load() || shutting_down_.load()) return true;
                    for (const auto& entry : mix_fifos_) if (!entry.second.empty()) return true;
                    return false;
                };
                if (!has_work()) {
                    if (precise) timeEndPeriod(1);
                    precise = false;
                    mixer_wake_.wait(lock, has_work);
                    next_wake = std::chrono::steady_clock::now();
                }
            }
            if (!precise) {
                timeBeginPeriod(1);
                precise = true;
            }
            next_wake += std::chrono::milliseconds(10);
            std::this_thread::sleep_until(next_wake);
            const auto now_tp = std::chrono::steady_clock::now();
            if (next_wake + std::chrono::milliseconds(20) < now_tp) next_wake = now_tp;

            std::fill(mixed.begin(), mixed.end(), 0.0f);
            bool any_data = false;
            size_t max_remaining_samples = 0;

            {
                std::lock_guard<std::mutex> lock(fifo_mutex_);
                for (auto it = mix_fifos_.begin(); it != mix_fifos_.end();) {
                    auto& fifo = it->second;
                    if (fifo.empty()) {
                        ++it;
                        continue;
                    }
                    const size_t avail = std::min(chunk_samples, fifo.size());
                    for (size_t i = 0; i < avail; ++i) {
                        mixed[i] += fifo[i];
                    }
                    fifo.erase(fifo.begin(), fifo.begin() + static_cast<std::ptrdiff_t>(avail));
                    if (fifo.size() > max_remaining_samples) {
                        max_remaining_samples = fifo.size();
                    }
                    any_data = true;
                    ++it;
                }
            }

            if (any_data && obs_source_ && !shutting_down_.load()) {
                // Soft-limit to avoid digital clipping when summing multiple independent apps.
                for (float& s : mixed) {
                    if (s > 0.95f || s < -0.95f) {
                        s = std::tanh(s);
                    }
                }
                const uint64_t remaining_frames = static_cast<uint64_t>(max_remaining_samples / 2);
                const uint64_t backlog_ns = (remaining_frames * 1000000000ULL) / sample_rate_;
                const uint64_t total_delay_ns = chunk_ns + backlog_ns;
                const uint64_t now_ns = obs_api::get_time_ns();
                obs_source_audio audio{};
                audio.data[0] = reinterpret_cast<const uint8_t*>(mixed.data());
                audio.frames = chunk_frames;
                audio.speakers = SPEAKERS_STEREO;
                audio.format = AUDIO_FORMAT_FLOAT;
                audio.samples_per_sec = sample_rate_;
                audio.timestamp = (now_ns > total_delay_ns) ? (now_ns - total_delay_ns) : now_ns;
                obs_api::source_output_audio(obs_source_, &audio);
            }
        }

        if (precise) timeEndPeriod(1);
    }

    int track_index_ = 0;
    PerAppTrackConfig config_;
    uint32_t sample_rate_ = 48000;
    obs_source_t* obs_source_ = nullptr;

    std::atomic<bool> shutting_down_{false};
    std::atomic<bool> multi_mode_{false};

    mutable std::mutex streams_mutex_;
    std::unordered_map<DWORD, StreamEntry> streams_;

    std::mutex fifo_mutex_;
    std::condition_variable mixer_wake_;
    std::unordered_map<DWORD, std::deque<float>> mix_fifos_;
    std::atomic<bool> mixer_running_{false};
    std::thread mixer_thread_;

    mutable std::mutex activity_mutex_;
    std::array<ActivityBucket, kActivityRingSeconds> activity_ring_{};
};

// ============================================================================
// AppAudioManager Implementation
// ============================================================================

struct AppAudioManager::SessionWatcherState {
    IMMDeviceEnumerator* enumerator = nullptr;
    DeviceListener* devices = nullptr;
    SessionNotificationListener* sessions = nullptr;
    std::vector<IAudioSessionManager2*> outputs; // Every active output, not just the default one
    std::atomic<bool> outputs_changed{false};
};

AppAudioManager& AppAudioManager::instance()
{
    static AppAudioManager instance;
    return instance;
}

AppAudioManager::~AppAudioManager()
{
    shutdown();
}

void AppAudioManager::start_session_watcher()
{
    if (watcher_) return;
    auto state = std::make_unique<SessionWatcherState>();
    if (FAILED(CoCreateInstance(kClsidMMDeviceEnumeratorLocal, nullptr, CLSCTX_ALL,
            kIidMMDeviceEnumeratorLocal, reinterpret_cast<void**>(&state->enumerator)))) return;
    state->sessions = new SessionNotificationListener(sessions_dirty_);
    state->devices = new DeviceListener(state->outputs_changed);
    state->enumerator->RegisterEndpointNotificationCallback(state->devices);
    watcher_ = std::move(state);
    watch_outputs();
}

// An app announces itself when it opens an audio session on whichever output it plays to.
void AppAudioManager::watch_outputs()
{
    auto& state = *watcher_;
    const auto forget = [&state] {
        for (auto* output : state.outputs) {
            output->UnregisterSessionNotification(state.sessions);
            output->Release();
        }
        state.outputs.clear();
    };
    forget();

    IMMDeviceCollection* devices = nullptr;
    if (FAILED(state.enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &devices)) || !devices) return;
    UINT count = 0;
    devices->GetCount(&count);
    for (UINT i = 0; i < count; ++i) {
        IMMDevice* device = nullptr;
        if (FAILED(devices->Item(i, &device)) || !device) continue;
        IAudioSessionManager2* output = nullptr;
        if (SUCCEEDED(device->Activate(kIidAudioSessionManager2Local, CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&output))) && output) {
            // Notifications only start once the existing sessions have been listed.
            IAudioSessionEnumerator* existing = nullptr;
            if (SUCCEEDED(output->RegisterSessionNotification(state.sessions)) &&
                SUCCEEDED(output->GetSessionEnumerator(&existing)) && existing) existing->Release();
            state.outputs.push_back(output);
        }
        device->Release();
    }
    devices->Release();
    LOG_INFO("[APP_AUDIO] Listening for new apps on " + std::to_string(state.outputs.size()) + " output(s)");
}

void AppAudioManager::stop_session_watcher()
{
    if (!watcher_) return;
    auto& state = *watcher_;
    state.enumerator->UnregisterEndpointNotificationCallback(state.devices);
    for (auto* output : state.outputs) {
        output->UnregisterSessionNotification(state.sessions);
        output->Release();
    }
    state.devices->Release();
    state.sessions->Release();
    state.enumerator->Release();
    watcher_.reset();
}

bool AppAudioManager::needs_sync()
{
    if (watcher_ && watcher_->outputs_changed.exchange(false)) {
        watch_outputs();
        return true;
    }
    if (sessions_dirty_.exchange(false)) return true;
    std::lock_guard<std::mutex> lock(slots_mutex_);
    for (const auto& slot : slots_) {
        if (slot->has_exited_target()) return true;
    }
    return false;
}

bool AppAudioManager::initialize()
{
    if (active_.load()) return true;

    const auto& audio_cfg = ConfigManager::instance().audio();
    if (audio_cfg.capture_mode != "per_app") {
        LOG_INFO("[APP_AUDIO] Audio capture mode is 'classic' (2 tracks)");
        return true;
    }

    if (!is_process_loopback_supported()) {
        LOG_WARNING("[APP_AUDIO] Windows process loopback requires Windows 10 2004+ (build 19041+); staying in classic 2-track mode");
        return true;
    }

    register_app_audio_obs_source();

    std::vector<std::unique_ptr<AppAudioTrackSlot>> created;
    int next_track_index = 3; // Track 1 = System Backup, Track 2 = Mic, Tracks 3..6 = Per-App
    for (const auto& track_cfg : audio_cfg.per_app_tracks) {
        if (!track_cfg.enabled) continue;
        if (next_track_index > 6) break;

        auto slot = std::make_unique<AppAudioTrackSlot>(
            next_track_index, track_cfg, static_cast<uint32_t>(audio_cfg.sample_rate));
        if (!slot->initialize()) {
            for (auto& s : created) s->shutdown();
            return false;
        }
        created.push_back(std::move(slot));
        next_track_index++;
    }

    {
        std::lock_guard<std::mutex> lock(slots_mutex_);
        slots_ = std::move(created);
    }

    if (!slots_.empty()) {
        active_.store(true);
        start_session_watcher();
        sync_routes();
        LOG_INFO("[APP_AUDIO] Per-app audio engine active with " + std::to_string(slots_.size()) + " per-app track(s)");
    }

    return true;
}

void AppAudioManager::shutdown()
{
    active_.store(false);
    stop_session_watcher();

    std::vector<std::unique_ptr<AppAudioTrackSlot>> to_destroy;
    {
        std::lock_guard<std::mutex> lock(slots_mutex_);
        to_destroy = std::move(slots_);
        slots_.clear();
    }
    for (auto& slot : to_destroy) {
        if (slot) slot->shutdown();
    }
}

size_t AppAudioManager::slot_count() const
{
    std::lock_guard<std::mutex> lock(slots_mutex_);
    return slots_.size();
}

void AppAudioManager::sync_routes()
{
    if (!active_.load()) return;

    const DWORD self_pid = GetCurrentProcessId();
    const auto proc_map = snapshot_processes();

    std::lock_guard<std::mutex> lock(slots_mutex_);
    if (slots_.empty()) return;

    std::unordered_set<DWORD> claimed_non_game_roots;

    // Pass 1: Explicit non-game tracks FIRST (Precedence Rule: Discord/Browser/Music
    // assigned to custom tracks can NEVER be hijacked by Game detection).
    for (auto& slot : slots_) {
        if (slot->config().role == "game") continue;

        std::unordered_set<std::string> wanted_exes;
        for (const auto& app : slot->config().apps) {
            wanted_exes.insert(to_lower_ascii(app));
        }
        if (wanted_exes.empty()) {
            slot->update_targets({});
            continue;
        }

        std::unordered_set<DWORD> candidates;
        for (const auto& kv : proc_map) {
            if (kv.first == self_pid) continue;
            if (wanted_exes.count(kv.second.exe_lower) > 0) {
                candidates.insert(kv.first);
            }
        }

        const auto roots = collapse_to_root_pids(candidates, proc_map);
        std::vector<AppAudioTrackSlot::TargetPidInfo> targets;
        targets.reserve(roots.size());
        for (DWORD pid : roots) {
            claimed_non_game_roots.insert(pid);
            auto it = proc_map.find(pid);
            targets.push_back({pid, it != proc_map.end() ? it->second.exe_name : "", ""});
        }
        slot->update_targets(targets);
    }

    // Pass 2: Game (Auto) track
    const ActiveGameState locked = GameDetector::instance().locked_game();
    for (auto& slot : slots_) {
        if (slot->config().role != "game") continue;

        std::unordered_set<DWORD> candidates;
        std::unordered_map<DWORD, std::string> pid_game_name;

        if (locked.pid != 0 && locked.pid != self_pid &&
            !is_descendant_of_any(locked.pid, claimed_non_game_roots, proc_map)) {
            candidates.insert(locked.pid);
            pid_game_name[locked.pid] = locked.name;
        }

        // Also include any explicit apps the user placed directly on the Game track.
        if (!slot->config().apps.empty()) {
            std::unordered_set<std::string> wanted_exes;
            for (const auto& app : slot->config().apps) {
                wanted_exes.insert(to_lower_ascii(app));
            }
            for (const auto& kv : proc_map) {
                if (kv.first == self_pid) continue;
                if (wanted_exes.count(kv.second.exe_lower) > 0 &&
                    !is_descendant_of_any(kv.first, claimed_non_game_roots, proc_map)) {
                    candidates.insert(kv.first);
                    if (pid_game_name.count(kv.first) == 0) {
                        pid_game_name[kv.first] = GameCatalog::instance().friendly_app_name(kv.second.exe_name);
                    }
                }
            }
        }

        const auto roots = collapse_to_root_pids(candidates, proc_map);
        std::vector<AppAudioTrackSlot::TargetPidInfo> targets;
        targets.reserve(roots.size());
        for (DWORD pid : roots) {
            auto it = proc_map.find(pid);
            std::string exe = it != proc_map.end() ? it->second.exe_name : locked.executable;
            targets.push_back({pid, exe, pid_game_name[pid]});
        }
        slot->update_targets(targets);
    }
}

std::vector<ClipAudioTrackSnapshot> AppAudioManager::snapshot_clip_tracks(
    int window_seconds,
    const std::string& dominant_game) const
{
    std::vector<ClipAudioTrackSnapshot> per_app_snaps;
    bool any_per_app_audio = false;

    {
        std::lock_guard<std::mutex> lock(slots_mutex_);
        per_app_snaps.reserve(slots_.size());
        for (const auto& slot : slots_) {
            auto snap = slot->snapshot_activity(window_seconds, dominant_game);
            if (snap.has_audio) any_per_app_audio = true;
            per_app_snaps.push_back(std::move(snap));
        }
    }

    const auto& audio_cfg = ConfigManager::instance().audio();

    // Track 1: System Audio (Backup).
    // When any per-app track captured audio, System Audio starts muted (OFF) by default.
    // If ZERO per-app tracks captured audio, System Audio automatically starts ON!
    ClipAudioTrackSnapshot sys_track;
    sys_track.index = 1;
    sys_track.id = "system";
    sys_track.label = "System Audio";
    sys_track.role = per_app_snaps.empty() ? "system" : "system-backup";
    sys_track.has_audio = audio_cfg.system_audio_enabled || !per_app_snaps.empty();
    sys_track.enabled = per_app_snaps.empty() ? audio_cfg.system_audio_enabled : !any_per_app_audio;
    sys_track.muted = !sys_track.enabled;
    sys_track.volume = 1.0;

    // Track 2: Microphone.
    ClipAudioTrackSnapshot mic_track;
    mic_track.index = 2;
    mic_track.id = "microphone";
    mic_track.label = "Microphone";
    mic_track.role = "microphone";
    mic_track.has_audio = audio_cfg.microphone_enabled;
    mic_track.enabled = audio_cfg.microphone_enabled;
    mic_track.muted = !audio_cfg.microphone_enabled;
    mic_track.volume = 1.0;

    std::vector<ClipAudioTrackSnapshot> all;
    all.reserve(2 + per_app_snaps.size());
    all.push_back(std::move(sys_track));
    all.push_back(std::move(mic_track));
    for (auto& s : per_app_snaps) {
        all.push_back(std::move(s));
    }
    return all;
}

// ============================================================================
// Standalone `--list-audio-apps` discovery command
// ============================================================================

std::string build_list_audio_apps_json()
{
    // Suppress console log lines so stdout remains pure JSON for the Electron UI.
    Logger::instance().set_console_output(false);

    // Load persisted user settings (best-effort) so custom_games / ignored_executables apply.
    ConfigManager::instance().load(paths::config_dir() + "\\settings.json");

    GameDatabase::instance().load("config/games_database.json");
    auto& catalog = GameCatalog::instance();
    catalog.initialize();

    struct RunningEntry {
        std::string executable;
        std::string display_name;
        std::string full_path;
        std::string category;
        bool has_audio_session = false;
        bool is_game = false;
        std::string game_name;
    };

    std::unordered_map<std::string, RunningEntry> running_map;
    std::unordered_set<std::string> running_exes_lower;

    // 1. Active & inactive audio sessions (catches tray apps like Discord/Spotify!)
    for (const auto& sess : enumerate_audio_sessions()) {
        if (sess.executable.empty()) continue;
        const std::string lower = to_lower_ascii(sess.executable);
        if (lower == "clipvault.exe" || lower == "audiodg.exe" || lower == "svchost.exe" ||
            lower == "msedgewebview2.exe" || lower == "webviewhost.exe") continue;
        running_exes_lower.insert(lower);

        auto& entry = running_map[lower];
        if (entry.executable.empty()) {
            entry.executable = sess.executable;
            entry.full_path = sess.full_path;
            entry.display_name = catalog.friendly_app_name(sess.executable, sess.full_path);
            entry.category = catalog.app_category(sess.executable);
        }
        entry.has_audio_session = true;
    }

    // 2. Visible windows (catches running apps that haven't played audio yet)
    for (const auto& win : list_capture_windows()) {
        if (win.executable.empty()) continue;
        const std::string lower = to_lower_ascii(win.executable);
        if (lower == "clipvault.exe" || lower == "explorer.exe" || lower == "searchhost.exe" ||
            lower == "shellexperiencehost.exe" || lower == "applicationframehost.exe" ||
            lower == "textinputhost.exe") {
            continue;
        }
        running_exes_lower.insert(lower);

        auto& entry = running_map[lower];
        if (entry.executable.empty()) {
            entry.executable = win.executable;
            entry.full_path = win.full_path;
            entry.display_name = catalog.friendly_app_name(win.executable, win.full_path);
            entry.category = catalog.app_category(win.executable);
        }
        if (entry.game_name.empty()) {
            const std::string g = catalog.identify_game(
                win.executable, win.full_path, win.title, win.window_class, false, entry.has_audio_session);
            if (!g.empty()) {
                entry.is_game = true;
                entry.game_name = g;
            }
        }
    }

    std::vector<RunningEntry> running_list;
    running_list.reserve(running_map.size());
    for (auto& kv : running_map) {
        if (kv.second.game_name.empty()) {
            const std::string g = catalog.identify_game(
                kv.second.executable, kv.second.full_path, "", "", false, kv.second.has_audio_session);
            if (!g.empty()) {
                kv.second.is_game = true;
                kv.second.game_name = g;
            }
        }
        running_list.push_back(std::move(kv.second));
    }

    std::sort(running_list.begin(), running_list.end(), [](const RunningEntry& a, const RunningEntry& b) {
        if (a.has_audio_session != b.has_audio_session) return a.has_audio_session > b.has_audio_session;
        return to_lower_ascii(a.display_name) < to_lower_ascii(b.display_name);
    });

    nlohmann::json running_json = nlohmann::json::array();
    for (const auto& r : running_list) {
        running_json.push_back({
            {"executable", r.executable},
            {"displayName", r.display_name},
            {"hasAudioSession", r.has_audio_session},
            {"category", r.category},
            {"isGame", r.is_game},
            {"gameName", r.game_name}
        });
    }

    nlohmann::json installed_apps_json = nlohmann::json::array();
    for (const auto& app : catalog.detect_installed_curated_apps(running_exes_lower)) {
        installed_apps_json.push_back({
            {"executable", app.executable},
            {"displayName", app.display_name},
            {"category", app.category},
            {"suggestedTrack", app.suggested_track},
            {"installed", app.installed}
        });
    }

    nlohmann::json catalog_apps_json = nlohmann::json::array();
    for (const auto& app : catalog.get_full_curated_catalog(running_exes_lower)) {
        catalog_apps_json.push_back({
            {"executable", app.executable},
            {"displayName", app.display_name},
            {"category", app.category},
            {"suggestedTrack", app.suggested_track},
            {"installed", app.installed}
        });
    }

    nlohmann::json installed_games_json = nlohmann::json::array();
    for (const auto& g : catalog.installed_games()) {
        installed_games_json.push_back({
            {"name", g.name},
            {"executable", g.executable},
            {"installDir", g.install_dir},
            {"source", g.source}
        });
    }

    nlohmann::json root = {
        {"loopbackSupported", is_process_loopback_supported()},
        {"runningApps", running_json},
        {"installedApps", installed_apps_json},
        {"catalogApps", catalog_apps_json},
        {"installedGames", installed_games_json}
    };
    return root.dump();
}

} // namespace clipvault
