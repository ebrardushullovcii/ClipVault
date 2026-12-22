// Prints what src/encoder_select.cpp decides, for scripts/encoder-select.test.mjs.
//   order <encoder> <codec> <render GPU PCI vendor, hex> [registered ids...]
//   options <encoder id> <quality> <effort> <aq: on|off>
#include "../src/encoder_select.h"

#include <cstdlib>
#include <iostream>

using namespace clipvault;

int main(int argc, char** argv)
{
    const std::vector<std::string> args(argv + 1, argv + argc);

    if (args.size() >= 4 && args[0] == "order") {
        const std::vector<std::string> registered(args.begin() + 4, args.end());
        const auto render_gpu = vendor_from_pci_id(std::strtoul(args[3].c_str(), nullptr, 16));
        for (const auto& candidate : select_encoders(registered, args[1], args[2], render_gpu)) {
            std::cout << candidate.id << "\n";
        }
        return 0;
    }

    if (args.size() == 5 && args[0] == "options") {
        for (const auto& candidate : select_encoders({}, "auto", "av1", EncoderVendor::None)) {
            if (args[1] == candidate.id) {
                std::cout << describe_options(
                    encoder_options(candidate, std::atoi(args[2].c_str()), args[3], args[4] == "on"));
                return 0;
            }
        }
    }

    std::cerr << "bad arguments\n";
    return 1;
}
