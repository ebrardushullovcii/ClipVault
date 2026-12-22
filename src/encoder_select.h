#pragma once

#include <string>
#include <variant>
#include <vector>

// Which encoder to record with, and how to configure it. Nothing here touches
// OBS or the GPU, so every vendor's path can be tested on any PC.
namespace clipvault {

enum class EncoderVendor { None, Nvidia, Amd, Intel, Software };

EncoderVendor vendor_from_pci_id(unsigned int pci_vendor_id);
const char* vendor_name(EncoderVendor vendor);

struct EncoderCandidate {
    const char* id;    // OBS encoder id
    const char* name;  // For logs
    EncoderVendor vendor;
    bool av1;
};

// The encoders to try, best first, always ending at x264.
//   registered: encoder ids OBS registered on this PC. Empty means unknown, so try everything.
//   encoder:    "auto", "nvenc", "amf", "qsv" or "x264"
//   codec:      "h264" or "av1"
//   render_gpu: vendor of the GPU OBS renders on
std::vector<EncoderCandidate> select_encoders(
    const std::vector<std::string>& registered,
    const std::string& encoder,
    const std::string& codec,
    EncoderVendor render_gpu);

struct EncoderOption {
    std::string key;
    std::variant<int, bool, std::string> value;
};

// OBS settings that give the requested quality tier on this encoder.
//   effort: "p1" (lightest) to "p7", the saved nvenc_preset value
std::vector<EncoderOption> encoder_options(
    const EncoderCandidate& encoder,
    int quality,
    const std::string& effort,
    bool adaptive_quantization);

std::string describe_options(const std::vector<EncoderOption>& options);

} // namespace clipvault
