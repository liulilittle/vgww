// ============================================================================
// error_class.cpp - driver fault classifier (see error_class.h).
// ============================================================================
#include "driver/error_class.h"

#include <algorithm>
#include <cctype>

namespace vgww {
    namespace driver {
        namespace {

            std::string LoweredAscii(std::string text) {
                std::transform(text.begin(), text.end(), text.begin(),
                               [](unsigned char c) {
                                   return static_cast<char>(std::tolower(c));
                               });
                return text;
            }

        }  // namespace

        DriverFault ClassifyDriverFault(const std::string& text) {
            if (text.empty()) {
                return DriverFault::None;
            }
            // P323: match case-insensitively. The producers write the phrases
            // in lower case, but the string reaches the banner through the
            // snapshot and the engine's own wrapping, and the wizard's helper
            // already folded the case - two classifiers disagreeing about the
            // same sentence meant the same failure rendered two ways.
            const std::string lower = LoweredAscii(text);
            if (lower.find("ndisrd driver not installed") != std::string::npos ||
                lower.find("winpkfilter missing") != std::string::npos) {
                return DriverFault::DriverMissing;
            }
            if (lower.find("access denied opening") != std::string::npos) {
                return DriverFault::AccessDenied;
            }
            // P323: the dataplane has TWO adapter-resolution failures. The
            // ambiguous one needs the "choose another adapter" sentence the
            // most - the hint matched more than one NIC - but it used to fall
            // through to Other and read "Dataplane error, see details".
            if (lower.find("no adapter matches") != std::string::npos ||
                lower.find("adapter matching is ambiguous") !=
                    std::string::npos) {
                return DriverFault::AdapterMissing;
            }
            return DriverFault::Other;
        }

    }  // namespace driver
}  // namespace vgww
