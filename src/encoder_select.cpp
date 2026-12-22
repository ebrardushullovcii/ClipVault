#include "encoder_select.h"

#include <algorithm>
#include <cstring>

namespace clipvault {

namespace {

// Ids come from OBS 31: obs-nvenc, obs-ffmpeg/texture-amf.cpp and obs-qsv11. OBS registers
// them only after its test helper (obs-*-test.exe) finds a GPU that supports the codec.
// Within a vendor and codec, the zero-copy texture encoder comes first.
constexpr EncoderCandidate kHardwareEncoders[] = {
    {"obs_nvenc_av1_tex", "NVENC AV1 (OBS native texture)", EncoderVendor::Nvidia, true},
    {"obs_nvenc_h264_tex", "NVENC H.264 (OBS native texture)", EncoderVendor::Nvidia, false},
    {"jim_nvenc", "NVENC H.264 (jim_nvenc compatibility)", EncoderVendor::Nvidia, false},
    {"obs_nvenc_h264_soft", "NVENC H.264 (OBS native software input)", EncoderVendor::Nvidia, false},
    {"ffmpeg_nvenc", "NVENC H.264 (FFmpeg fallback)", EncoderVendor::Nvidia, false},

    // The AMF texture encoders switch to their own system-memory variant on any failure.
    {"av1_texture_amf", "AMD AV1 (AMF)", EncoderVendor::Amd, true},
    {"h264_texture_amf", "AMD H.264 (AMF)", EncoderVendor::Amd, false},

    // The Quick Sync ones do so only when OBS renders on another GPU, so the variant is listed.
    {"obs_qsv11_av1", "Intel AV1 (Quick Sync)", EncoderVendor::Intel, true},
    {"obs_qsv11_av1_soft", "Intel AV1 (Quick Sync, system memory)", EncoderVendor::Intel, true},
    {"obs_qsv11_v2", "Intel H.264 (Quick Sync)", EncoderVendor::Intel, false},
    {"obs_qsv11_soft_v2", "Intel H.264 (Quick Sync, system memory)", EncoderVendor::Intel, false},
};

constexpr EncoderCandidate kSoftwareEncoder = {
    "obs_x264", "x264 (Software)", EncoderVendor::Software, false};

struct QualityMapping {
    int qp;   // H.264 quantizer for hardware encoders (lower = better)
    int crf;  // x264 CRF
};

QualityMapping quality_mapping(int quality)
{
    // Settings offer 15 (maximum), 18 (detailed), 23 (balanced), 27 (efficient) and
    // 30 (compact). The thresholds keep older saved values working.
    if (quality <= 15) return {15, 18};
    if (quality <= 18) return {18, 21};
    if (quality <= 23) return {23, 23};
    if (quality <= 27) return {27, 26};
    return {30, 28};
}

int effort_level(const std::string& effort)
{
    if (effort.size() == 2 && (effort[0] == 'p' || effort[0] == 'P') &&
        effort[1] >= '1' && effort[1] <= '7') {
        return effort[1] - '0';
    }
    return 3;
}

} // namespace

EncoderVendor vendor_from_pci_id(unsigned int pci_vendor_id)
{
    switch (pci_vendor_id) {
        case 0x10DE: return EncoderVendor::Nvidia;
        case 0x1002: return EncoderVendor::Amd;
        case 0x8086: return EncoderVendor::Intel;
        default: return EncoderVendor::None;
    }
}

const char* vendor_name(EncoderVendor vendor)
{
    switch (vendor) {
        case EncoderVendor::Nvidia: return "NVIDIA";
        case EncoderVendor::Amd: return "AMD";
        case EncoderVendor::Intel: return "Intel";
        case EncoderVendor::Software: return "CPU";
        default: return "unknown";
    }
}

std::vector<EncoderCandidate> select_encoders(
    const std::vector<std::string>& registered,
    const std::string& encoder,
    const std::string& codec,
    EncoderVendor render_gpu)
{
    std::vector<EncoderCandidate> chain;

    if (encoder != "x264") {
        const bool wants_av1 = codec == "av1";
        const auto add = [&](EncoderVendor vendor, bool av1) {
            for (const auto& candidate : kHardwareEncoders) {
                if (candidate.vendor == vendor && candidate.av1 == av1 &&
                    (registered.empty() ||
                     std::find(registered.begin(), registered.end(), candidate.id) != registered.end())) {
                    chain.push_back(candidate);
                }
            }
        };

        // A chosen vendor is used for both codecs before leaving it for another one.
        const EncoderVendor chosen = encoder == "nvenc" ? EncoderVendor::Nvidia
                                   : encoder == "amf"   ? EncoderVendor::Amd
                                   : encoder == "qsv"   ? EncoderVendor::Intel
                                                        : EncoderVendor::None;
        if (chosen != EncoderVendor::None) {
            if (wants_av1) add(chosen, true);
            add(chosen, false);
        }

        // The GPU that renders already holds the frame. Any other GPU needs every frame
        // copied through system memory, so it comes after.
        std::vector<EncoderVendor> vendors = {
            EncoderVendor::Nvidia, EncoderVendor::Amd, EncoderVendor::Intel};
        std::stable_partition(vendors.begin(), vendors.end(),
            [render_gpu](EncoderVendor vendor) { return vendor == render_gpu; });
        vendors.erase(std::remove(vendors.begin(), vendors.end(), chosen), vendors.end());

        if (wants_av1) {
            for (EncoderVendor vendor : vendors) add(vendor, true);
        }
        for (EncoderVendor vendor : vendors) add(vendor, false);
    }

    chain.push_back(kSoftwareEncoder);
    return chain;
}

std::vector<EncoderOption> encoder_options(
    const EncoderCandidate& encoder,
    int quality,
    const std::string& effort,
    bool adaptive_quantization)
{
    using namespace std::string_literals;

    const QualityMapping mapping = quality_mapping(quality);
    const int level = effort_level(effort);

    if (encoder.vendor == EncoderVendor::Software) {
        // This runs beside a game. Recording fast 1080p60 on a Ryzen 5 5500, ultrafast takes about
        // one core and drops nothing; "fast" took six and dropped a quarter of the frames. At the
        // same CRF ultrafast looks no worse, it only makes larger files, about NVENC H.264's size.
        return {
            {"rate_control", "CRF"s},
            {"crf", mapping.crf},
            {"preset", "ultrafast"s},
        };
    }

    // H.264 QP is the same quantizer on every vendor. For AV1 all three OBS plugins multiply
    // the value by four into the codec's own 0-255 index, and +4 keeps the tiers near their
    // H.264 look: Efficient is AV1 31 (index 124) instead of H.264 27.
    std::vector<EncoderOption> options = {
        {"rate_control", "CQP"s},
        {"cqp", mapping.qp + (encoder.av1 ? 4 : 0)},
        {"profile", encoder.av1 ? "main"s : "high"s},
    };

    switch (encoder.vendor) {
        case EncoderVendor::Nvidia: {
            const std::string preset = "p" + std::to_string(level);
            options.push_back({"tune", "hq"s});
            options.push_back({"multipass", "disabled"s});
            options.push_back({"bf", 2});
            if (std::strcmp(encoder.id, "jim_nvenc") == 0) {
                // OBS 31's deprecated compatibility object reads preset2 and psycho_aq,
                // then migrates them to the native encoder's keys.
                options.push_back({"preset2", preset});
                options.push_back({"psycho_aq", adaptive_quantization});
                options.push_back({"lookahead", false});
            } else if (std::strcmp(encoder.id, "ffmpeg_nvenc") == 0) {
                options.push_back({"preset2", preset});
                options.push_back({"psycho_aq", adaptive_quantization});
            } else {
                options.push_back({"preset", preset});
                options.push_back({"adaptive_quantization", adaptive_quantization});
                options.push_back({"lookahead", false});
            }
            break;
        }
        case EncoderVendor::Amd:
            // The plugin lowers the preset itself when the GPU cannot keep up, and drops
            // B-frames on GPUs without them. It has no B-frame setting for AV1.
            options.push_back({"preset", level <= 2 ? "speed"s : level <= 5 ? "balanced"s : "quality"s});
            if (!encoder.av1) options.push_back({"bf", 2});
            break;
        case EncoderVendor::Intel:
            // Target usage runs the other way: TU7 is the lightest, TU1 the best quality.
            options.push_back({"target_usage", "TU" + std::to_string(8 - level)});
            options.push_back({"bframes", 2});
            break;
        default:
            break;
    }

    return options;
}

std::string describe_options(const std::vector<EncoderOption>& options)
{
    std::string text;
    for (const auto& option : options) {
        if (!text.empty()) text += ", ";
        text += option.key + "=";
        if (const int* number = std::get_if<int>(&option.value)) {
            text += std::to_string(*number);
        } else if (const bool* flag = std::get_if<bool>(&option.value)) {
            text += *flag ? "on" : "off";
        } else {
            text += std::get<std::string>(option.value);
        }
    }
    return text;
}

} // namespace clipvault
