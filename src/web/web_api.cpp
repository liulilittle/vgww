#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
// ============================================================================
// web_api.cpp - REST API implementation.
// ============================================================================
#include "web/web_api.h"

#include "core/config.h"
#include "core/limits.h"
#include "core/memory.h"
#include "core/random.h"
#include "driver/installer.h"

#include <asio.hpp>
#include <nlohmann/json.hpp>
#ifdef _WIN32
#include <windows.h>
#include <io.h>
#ifndef _WIN32
#include <unistd.h>
#endif
#endif
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <array>
#include <set>
#include <sstream>
#include <tuple>
#include <unordered_set>

namespace vgww {
    namespace web {

        namespace {
            // P279 D2b test seam: invoked once per POST /api/config save, in the
            // window between the unlocked disk read/merge and the publish lock.
            // A test may mutate a binding's value in place (same count) to prove
            // the in-lock content recheck catches a same-count concurrent edit.
            std::mutex g_config_save_prelock_mutex;
            std::function<void(const std::string&)> g_config_save_prelock_hook;

            // P279 D2b: compare binding SETS BY CONTENT, not by count. Two
            // lists of equal size can still differ when one binding's value was
            // changed in place (same MAC/DUID, new ip/hostname) or when an equal
            // delete+add churn happened. The key is (identity, ip, hostname) so
            // any value change is detected. ip is compared numerically (the
            // wire-order value), hostname as a string.
            using V4BindingKey =
                std::tuple<core::MacAddress, uint32_t, std::string>;
            using V6BindingKey =
                std::tuple<std::vector<uint8_t>, std::array<uint8_t, 16>,
                           std::string>;

            std::set<V4BindingKey> V4BindingKeys(
                const std::vector<core::StaticBinding>& bindings) {
                std::set<V4BindingKey> keys;
                for (const auto& b : bindings) {
                    keys.emplace(b.mac, b.ip, b.hostname);
                }
                return keys;
            }

            std::set<V6BindingKey> V6BindingKeys(
                const std::vector<core::Dhcp6StaticBinding>& bindings) {
                std::set<V6BindingKey> keys;
                for (const auto& b : bindings) {
                    keys.emplace(b.duid, b.ip, b.hostname);
                }
                return keys;
            }

            // The single JSON string escaper lives in http_server.h
            // (web::JsonEscaped). batch121: this file used to carry a private
            // copy that DROPPED every byte below 0x20, so GET /api/console
            // served the whole captured log as one run-on line (its lines are
            // joined with '\n' before escaping) and any echoed multi-line
            // report lost its structure. Keeping one implementation is the
            // actual fix: the two copies had silently drifted apart.

            /// Bridge state vocabulary for /api/status (S3-Task4).
            const char* BridgeStateName(
                vgww::bridge::BridgeState state) noexcept {
                switch (state) {
                    case vgww::bridge::BridgeState::kRunning:
                        return "running";
                    case vgww::bridge::BridgeState::kFailed:
                        return "failed";
                    default:
                        return "stopped";
                }
            }

            /// P234: the /api/status bridge key for the configured MAC table
            /// capacity. Named so the emitting chain stays one `<<` per line -
            /// an inline escaped literal there drifts the chain's indent and
            /// trips source-hygiene (the same reason JsonIpv4List et al. are
            /// helpers rather than inline loops).
            constexpr const char* kBridgeCapacityKey = "table_size";

            std::string IpToString(uint32_t net_order) {
                // inet_addr numeric convention: first octet in the LOW byte.
                std::ostringstream out;
                out << (net_order & 0xFF) << '.' << ((net_order >> 8) & 0xFF)
                    << '.' << ((net_order >> 16) & 0xFF) << '.'
                    << ((net_order >> 24) & 0xFF);
                return out.str();
            }

            /// P8: web-ingest canonicalisation. The rule store and the data
            /// plane compare MACs case-insensitively and by parsed bytes, so
            /// mixed-case / dashed spellings all "worked" - but GET and the
            /// UI then echoed whatever the client happened to send, so one
            /// rule could render differently depending on who wrote it.
            /// Normalise once at the write boundary to core::FormatMac's
            /// canonical UPPERCASE colon form. Only values that already
            /// validate are rewritten (callers keep their 400 on failure).
            std::string CanonicalMac(const core::MacAddress& mac) {
                return core::FormatMac(mac);
            }

            /// batch141: the ONE canonical spelling for a ban's IP value.
            ///
            /// IPv4 goes through core::ParseIpv4 (strict decimal dotted quad),
            /// NOT asio's parser: asio reads a leading-zero octet as OCTAL, so
            /// "192.168.001.050" became 192.168.1.40 there while the native
            /// form reads it as 192.168.1.50 - the operator blocked an address
            /// they never named. Anything else must be a literal IPv6 address.
            ///
            /// The data plane matches IPv4 bans with an exact strcmp against
            /// the canonical dotted quad it builds per frame
            /// (Dataplane's ban-index canonical dotted-quad comparison), so a stored
            /// spelling that differs from
            /// this form is a rule that enforces nothing.
            bool CanonicalBanIp(const std::string& text, std::string& out) {
                bool v4_ok = false;
                const uint32_t parsed = core::ParseIpv4(text, v4_ok);
                if (v4_ok) {
                    out = core::FormatIpv4(parsed);
                    return true;
                }
                // A zone id ("fe80::1%1") is not a literal address the data
                // plane can enforce: make_address_v6 keeps the scope but
                // to_bytes() drops it, so the ban would silently match fe80::1
                // on EVERY interface. Reject it just like batch141 rejected
                // octal spellings - one canonical spelling at the write
                // boundary, shared by the POST route and the rules loader.
                if (std::string::npos != text.find('%')) {
                    return false;
                }
                std::error_code ec;
                const asio::ip::address_v6 v6 =
                    asio::ip::make_address_v6(text, ec);
                if (ec) {
                    return false;
                }
                out = v6.to_string();
                return true;
            }

            /// batch144: the IDENTITY of a ban target, independent of
            /// spelling. The data plane never compares ban text - it parses
            /// each entry once per refresh (Dataplane's ICMP relay path, MAC and
            /// IPv6 bytes) and matches the frame's parsed value - so
            /// "AA:BB:CC:DD:EE:44", "aa-bb-cc-dd-ee-44" and "aabbccddee44"
            /// are ONE ban. Storing them as separate rows produced a list the
            /// operator cannot read (three identical-looking entries) and,
            /// worse, a broken "Unblock": deleting one row left the others
            /// enforcing, so the UI reported success while the client stayed
            /// dropped. A value that is not a legal target for its kind has no
            /// identity beyond its own text (the loader drops those anyway).
            std::string BanTargetKey(const web::BanEntry& ban) {
                if ("mac" == ban.kind) {
                    core::MacAddress mac{};
                    if (core::ParseMac(ban.value, mac)) {
                        return core::FormatMac(mac);
                    }
                } else if ("ip" == ban.kind) {
                    std::string canonical;
                    if (CanonicalBanIp(ban.value, canonical)) {
                        return canonical;
                    }
                }
                return ban.value;
            }

            /// Two entries are the SAME ban when kind and target agree.
            bool SameBanTarget(const web::BanEntry& a, const web::BanEntry& b) {
                return a.kind == b.kind && BanTargetKey(a) == BanTargetKey(b);
            }

            /// P278 D8: the portmap identity (protocol + WAN port) as one
            /// comparable key, so the merge can index it once.
            std::string PortMappingKey(const std::string& proto, uint16_t port) {
                return proto + '\x1f' + std::to_string(port);
            }
            /// P278 D8: ASCII-lowered copy, standing in for the _stricmp
            /// comparison the rate-limit dedup used.
            std::string LowerAscii(std::string text) {
                for (char& ch : text) {
                    ch = static_cast<char>(
                        ::tolower(static_cast<unsigned char>(ch)));
                }
                return text;
            }

            /// Formats a LAN client address from the data-plane primitives:
            /// v4 uses the wire bytes at [12..15], v6 the full 16-byte blob.
            std::string JsonIp(const net::IpAddress& ip) {
                if (ip.IsV4()) {
                    uint8_t wire[4];
                    ip.ToV4Wire(wire);
                    std::ostringstream out;
                    out << static_cast<unsigned>(wire[0]) << '.'
                        << static_cast<unsigned>(wire[1]) << '.'
                        << static_cast<unsigned>(wire[2]) << '.'
                        << static_cast<unsigned>(wire[3]);
                    return out.str();
                }
                asio::ip::address_v6::bytes_type v6{};
                std::copy(ip.bytes.begin(), ip.bytes.end(), v6.begin());
                return asio::ip::make_address_v6(v6).to_string();
            }

            /// batch124: RFC 8259 section 2 defines insignificant whitespace
            /// as space, TAB, LF and CR. The hand-written readers below used
            /// to skip only ' ', so any TAB or newline (i.e. essentially every
            /// pretty-printed body from a third-party client) made a present
            /// field look ABSENT - and a NUMBER with a legal trailing space
            /// before ',' or '}' was rejected because the space was folded
            /// into the token. One helper so the string and number readers
            /// cannot drift apart (batch121 same-knowledge lesson).
            inline bool IsJsonWhitespace(char c) {
                return ' ' == c || '\t' == c || '\r' == c || '\n' == c;
            }

            /// P229: the comma-joined form of the failed-port list, built
            /// outside the `<<` chain so the chain's indentation stays one
            /// expression (source-hygiene rejects a drifted line). Empty when
            /// nothing failed, which is the same JSON shape the other array
            /// members use.
            /// P231: the bound adapter's IPv4 entries as a JSON array of
            /// "a.b.c.d/prefix" strings (the native dashboard line shows
            /// exactly that form). Built outside the `<<` chain for the same
            /// reason as JsonPortList.
            std::string JsonIpv4List(
                const std::vector<driver::AdapterIpv4Address>& ips) {
                std::ostringstream out;
                for (std::size_t i = 0; i < ips.size(); ++i) {
                    if (i != 0) out << ',';
                    out << '"';
                    out << IpToString(ips[i].address);
                    out << '/' << static_cast<unsigned>(ips[i].prefix_len);
                    out << '"';
                }
                return out.str();
            }

            /// P231: an array of already-validated strings. The adapter IPv6
            /// list comes from the driver, so it goes through JsonEscaped like
            /// every other free-text value.
            std::string JsonStringList(const std::vector<std::string>& items) {
                std::ostringstream out;
                for (std::size_t i = 0; i < items.size(); ++i) {
                    if (i != 0) out << ',';
                    out << '"' << JsonEscaped(items[i]) << '"';
                }
                return out.str();
            }

            std::string JsonPortList(const std::vector<uint16_t>& ports) {
                std::ostringstream out;
                for (std::size_t i = 0; i < ports.size(); ++i) {
                    if (i != 0) out << ',';
                    out << ports[i];
                }
                return out.str();
            }
        }  // namespace

        /// Finds the needle while SKIPPING every string VALUE, so a key name
        /// that appears inside another field's text can never be mistaken for
        /// the field itself. {"hostname":"x\"ip\":\"1.2.3.4","ip":"5.6.7.8"}
        /// used to answer with the inner decoy because body.find() scans the
        /// whole buffer. Returns npos when the key is absent at top level.
        size_t FindJsonKeyOutsideStrings(const std::string& body,
                                         const std::string& needle,
                                         size_t from) {
            // P394: only a member DIRECTLY inside the root object is a
            // top-level field. Every JsonGet* call site names a FLAT field,
            // and /api/config (the one route that reads a nested document)
            // goes through nlohmann::json - so a key found nested inside
            // another object or an array element is always a field the caller
            // never sent at the level the route reads. The walk used to scan
            // the whole buffer and matched nested keys, so the legal payload
            // {"outer":{"enabled":true}} drove /api/autostart's setter.
            //
            // `from` may point past earlier text (JsonKeyIsDuplicated resumes
            // after the first hit), so the walk always starts at 0 to keep the
            // depth count meaningful and only REPORTS matches at or after it.
            std::size_t depth = 0;
            size_t i = 0;
            while (i < body.size()) {
                const char c = body[i];
                if ('"' == c) {
                    // Walk the whole string literal, honouring escapes, then
                    // continue scanning AFTER it. Braces inside a literal are
                    // TEXT and must not move the depth.
                    size_t j = i + 1;
                    while (j < body.size()) {
                        if ('\\' == body[j] && j + 1 < body.size()) {
                            j += 2;
                            continue;
                        }
                        if ('"' == body[j]) {
                            break;
                        }
                        ++j;
                    }
                    // The literal that STARTS at i is a top-level key when it
                    // sits at depth 1 AND the needle begins exactly here AND a
                    // colon follows. P393: matching the start alone was not
                    // enough - a VALUE spelled like a key ("note":"enabled")
                    // matched too and the route then took a LATER field's
                    // colon, so a request with no such field invoked the
                    // setter. RFC 8259 separates a member name from its value
                    // by ':'.
                    if (1 == depth && i >= from &&
                        0 == body.compare(i, needle.size(), needle) &&
                        j < body.size() && '"' == body[j] &&
                        j + 1 == i + needle.size()) {
                        size_t after = j + 1;
                        while (after < body.size() &&
                               IsJsonWhitespace(body[after])) {
                            ++after;
                        }
                        if (after < body.size() && ':' == body[after]) {
                            return i;
                        }
                    }
                    i = (j < body.size()) ? j + 1 : body.size();
                    continue;
                }
                if ('{' == c || '[' == c) {
                    ++depth;
                } else if ('}' == c || ']' == c) {
                    if (depth > 0) {
                        --depth;
                    }
                }
                ++i;
            }
            return std::string::npos;
        }

        /// RFC 8259 4 leaves duplicate object names undefined, which is why
        /// a server must not silently pick one. This codebase already takes
        /// that stance for repeated HTTP header fields; the JSON readers
        /// follow it too, so a proxy that reads "last wins" and this server
        /// can never disagree about which value is in effect.
        bool JsonKeyIsDuplicated(const std::string& body,
                                 const std::string& needle,
                                 size_t first) {
            return std::string::npos !=
                   FindJsonKeyOutsideStrings(
                       body, needle, first + needle.size());
        }

        bool JsonGetString(const std::string& body, const char* key,
                           std::string& out) {
            const std::string needle = "\"" + std::string(key) + "\"";
            const size_t at = FindJsonKeyOutsideStrings(body, needle);
            if (std::string::npos == at) return false;
            if (JsonKeyIsDuplicated(body, needle, at)) return false;
            size_t scan = at + needle.size(); /* skip legal JSON whitespace after the key */
            while (scan < body.size() && IsJsonWhitespace(body[scan])) ++scan;
            if (scan >= body.size() || ':' != body[scan]) return false;
            ++scan;
            while (scan < body.size() && IsJsonWhitespace(body[scan])) ++scan;
            if (scan >= body.size() || '\"' != body[scan]) return false;
            const size_t start = scan + 1;
            // Scan to the closing quote, honouring backslash escapes so a
            // value like "a\"b" does not truncate at the escaped quote.
            //
            // batch122: RFC 8259 section 7 defines \uXXXX as the universal
            // escape and \b / \f as the remaining short escapes. They used to
            // fall through the switch into `value.push_back(next)`, so a
            // client that spells non-ASCII with \u escapes (Python's
            // json.dumps defaults to ensure_ascii=True; .NET and several
            // HTTP libraries do the same) had its text silently rewritten:
            // "\u5ba2" arrived as the literal characters u5ba2. The bundled
            // UI uses JSON.stringify, which emits raw UTF-8, so only
            // third-party clients tripped over it.
            std::string value;
            size_t i = start;
            auto hex_digit = [](char c) -> int {
                if (c >= '0' && c <= '9') return c - '0';
                if (c >= 'a' && c <= 'f') return c - 'a' + 10;
                if (c >= 'A' && c <= 'F') return c - 'A' + 10;
                return -1;
            };
            auto append_utf8 = [](std::string& dst, uint32_t cp) {
                if (cp <= 0x7F) {
                    dst.push_back(static_cast<char>(cp));
                } else if (cp <= 0x7FF) {
                    dst.push_back(static_cast<char>(0xC0 | (cp >> 6)));
                    dst.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                } else if (cp <= 0xFFFF) {
                    dst.push_back(static_cast<char>(0xE0 | (cp >> 12)));
                    dst.push_back(
                        static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                    dst.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                } else {
                    dst.push_back(static_cast<char>(0xF0 | (cp >> 18)));
                    dst.push_back(
                        static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
                    dst.push_back(
                        static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                    dst.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                }
            };
            while (i < body.size()) {
                const char c = body[i];
                if ('\\' == c && i + 1 < body.size()) {
                    const char next = body[i + 1];
                    if ('u' == next) {
                        // Four hex digits must follow; a malformed escape is a
                        // rejection, never a partial value.
                        if (i + 5 >= body.size()) return false;
                        uint32_t cp = 0;
                        for (size_t k = 0; k < 4; ++k) {
                            const int digit = hex_digit(body[i + 2 + k]);
                            if (digit < 0) return false;
                            cp = (cp << 4) | static_cast<uint32_t>(digit);
                        }
                        i += 6;
                        // A high surrogate must be followed by its low
                        // surrogate; combine the pair into one code point.
                        if (cp >= 0xD800 && cp <= 0xDBFF) {
                            if (i + 5 >= body.size() || '\\' != body[i] ||
                                'u' != body[i + 1]) {
                                return false;
                            }
                            uint32_t low = 0;
                            for (size_t k = 0; k < 4; ++k) {
                                const int digit = hex_digit(body[i + 2 + k]);
                                if (digit < 0) return false;
                                low = (low << 4) | static_cast<uint32_t>(digit);
                            }
                            if (low < 0xDC00 || low > 0xDFFF) return false;
                            i += 6;
                            cp = 0x10000 + ((cp - 0xD800) << 10) +
                                 (low - 0xDC00);
                        } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
                            // An unpaired low surrogate is not a character.
                            return false;
                        }
                        append_utf8(value, cp);
                        continue;
                    }
                    switch (next) {
                        case '"': value.push_back('"'); break;
                        case '\\': value.push_back('\\'); break;
                        case '/': value.push_back('/'); break;
                        case 'n': value.push_back('\n'); break;
                        case 't': value.push_back('\t'); break;
                        case 'r': value.push_back('\r'); break;
                        case 'b': value.push_back('\b'); break;
                        case 'f': value.push_back('\f'); break;
                        // batch314: RFC 8259 section 7 allows exactly these
                        // escapes and \uXXXX. Anything else used to fall
                        // through to push_back(next), so "\q" arrived as
                        // "q" and an unescaped Windows path like "C:\temp"
                        // silently turned into a TAB - a malformed request
                        // was accepted with corrupted data instead of being
                        // refused. Reject it, never rewrite it.
                        default: return false;
                    }
                    i += 2;
                    continue;
                }
                if ('"' == c) {
                    out = std::move(value);
                    return true;
                }
                // RFC 8259 7: an unescaped character inside a string may only
                // be %x20-21 / %x23-5B / %x5D-10FFFF. A raw C0 control byte
                // (NUL, 0x01-0x1F) is outside that set and must arrive as an
                // escape; the branches above handle every legal escape. This
                // is the same class as the unknown-escape and malformed-\u
                // rejections: a byte the grammar cannot represent is refused,
                // never passed through. Without it a raw 0x01 became data that
                // a DHCP binding then stored and re-served.
                const unsigned char byte = static_cast<unsigned char>(c);
                if (byte < 0x20) {
                    return false;
                }
                value.push_back(c);
                ++i;
            }
            return false;  // unterminated string
        }

        /// Extracts an unsigned number field (no quotes in JSON). Accepts
        /// only all-digit tokens; a sign, letter, or overflow is rejected so
        /// callers never see silently-truncated values.
        bool JsonGetNumber(const std::string& body, const char* key,
                           uint32_t& out) {
            const std::string needle = "\"" + std::string(key) + "\"";
            const size_t at = FindJsonKeyOutsideStrings(body, needle);
            if (std::string::npos == at) return false;
            if (JsonKeyIsDuplicated(body, needle, at)) return false;
            size_t start = at + needle.size(); /* skip legal whitespace up to the colon */
            while (start < body.size() && IsJsonWhitespace(body[start])) ++start;
            if (start >= body.size() || ':' != body[start]) return false;
            ++start;
            while (start < body.size() && IsJsonWhitespace(body[start])) ++start;
            const size_t end = body.find_first_of(",}\r\n", start);
            if (std::string::npos == end || start == end) return false;
            // batch124: a legal trailing space/tab before ',' or '}' must not
            // be folded into the numeric token (the token is digits only).
            size_t stop = end;
            while (stop > start && IsJsonWhitespace(body[stop - 1])) --stop;
            if (stop == start) return false;
            // P400: RFC 8259 6 defines int = zero / (digit1-9 *DIGIT) - "012"
            // is not a number and every standard parser rejects it (measured
            // with JSON.parse). This reader used to return 12, so a body a
            // conformant client considers malformed created a rule carrying a
            // value the caller never wrote. "0" alone is still legal.
            if (stop - start > 1 && '0' == body[start]) return false;
            unsigned long long value = 0;
            for (size_t i = start; i < stop; ++i) {
                const char c = body[i];
                if (c < '0' || c > '9') return false;
                value = value * 10 + static_cast<unsigned long long>(c - '0');
                if (value > UINT32_MAX) return false;
            }
            out = static_cast<uint32_t>(value);
            return true;
        }

        /// batch108: parse a `?index=N` list position. Both rule DELETEs used
        /// to run strtoull() and then only refuse "'\0' != *end", which is
        /// blind to the opposite failure: strtoull("") consumes NOTHING and
        /// still returns 0 with no error, so "?index=" (and "+0") deleted the
        /// FIRST rule while the caller never named an index - a 200 that
        /// denied what the request said. A leading '-' passed too, because
        /// strtoull wraps "-1" to ULLONG_MAX (an out-of-range 404, not a
        /// 400), and an overflowing digit string leaves end at '\0' with
        /// ERANGE. Same shape as batch107's "--ui-debug-port": a strto*
        /// whose endptr is only half-checked turns a malformed input into a
        /// valid one. Here the whole token must be ASCII digits and must fit.
        bool ParseListIndex(const std::string& text, size_t& out) {
            if (text.empty()) return false;
            constexpr size_t kMax = static_cast<size_t>(-1);
            size_t value = 0;
            for (const char c : text) {
                if (c < '0' || c > '9') return false;
                const size_t digit = static_cast<size_t>(c - '0');
                // Refuse before multiplying, so the accumulated value can
                // never wrap (an overflowed index would address a rule that
                // was never asked for).
                if (value > (kMax - digit) / 10) return false;
                value = value * 10 + digit;
            }
            out = value;
            return true;
        }

        bool ConstantTimeEquals(const std::string& a,
                                const std::string& b) noexcept {
            // Fold every byte difference into one accumulator, then fold the
            // length difference in too. No early exit: the loop always runs
            // max(a,b) times, so the work done does not reveal where the
            // first mismatch is.
            const size_t n = a.size() > b.size() ? a.size() : b.size();
            unsigned char diff = 0;
            for (size_t i = 0; i < n; ++i) {
                const unsigned char ca =
                    i < a.size() ? static_cast<unsigned char>(a[i]) : 0u;
                const unsigned char cb =
                    i < b.size() ? static_cast<unsigned char>(b[i]) : 0u;
                diff |= static_cast<unsigned char>(ca ^ cb);
                // A missing byte must still count as a difference even when
                // the other side happens to be 0x00.
                if (i >= a.size() || i >= b.size()) {
                    diff |= 1u;
                }
            }
            return 0 == diff && a.size() == b.size();
        }

        RuleStore& RuleStore::Instance() noexcept {
            static RuleStore store;
            return store;
        }

        uint64_t RuleStore::Rev() const noexcept {
            return rev_.load(std::memory_order_seq_cst);
        }

        size_t RuleStore::DiscardedOnLastLoad() const noexcept {
            std::lock_guard<std::mutex> lock(mutex_);
            return discarded_rules_;
        }

        void RuleStore::Clear() {
            {
                std::lock_guard<std::mutex> lock(mutex_);

                port_maps_.clear();
                port_map_snapshot_ =
                    std::make_shared<std::vector<PortMappingRule>>(
                        port_maps_);
                bans_.clear();

                ban_snapshot_ =
                    std::make_shared<std::vector<BanEntry>>(bans_);

                rate_limits_.clear();

                rate_limit_snapshot_ =
                    std::make_shared<std::vector<RateLimitRule>>(
                        rate_limits_);

                // P82: an empty rule set needs no tombstones - a fresh
                // document is the compaction the v1 writer never did.
                tombstones_.clear();
                tombstone_order_.clear();

                // P82: a wipe must stick - publish the empty snapshot without
                // adopting the on-disk rules the merge would re-import.
                StagePersistLocked(true);
            }
            FlushPersist();
        }

        void RuleStore::SetPortMap(PortMappingRule rule) {
            // batch206: this public insert path bypassed BOTH the
            // kMaxPortMaps ceiling and the proto:wan_port duplicate check that
            // AddPortMapTracked enforces, so a caller could exceed the cap and
            // create two rules for one WAN endpoint (the PortMapManager builds
            // its acceptor key from that pair, so the second acceptor never
            // binds). Delegate to the single validated insert path; the id it
            // mints is discarded here because this signature returns void.
            (void)AddPortMapTracked(std::move(rule));
        }

        void RuleStore::AttachFile(const std::string& path) {
            std::string ignored;
            (void)AttachFileChecked(path, ignored);
        }

        bool RuleStore::AttachFileChecked(const std::string& path,
                                          std::string& error) {
            error.clear();
            LoadOutcome outcome = LoadOutcome::kMissing;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                persist_path_ = path;
                // A new attach starts a new persistence session: the block
                // belongs to the file that failed to load, not to this path.
                persist_blocked_ = false;
                if (path.empty()) {
                    return true;  // persistence disabled: nothing to load
                }
                outcome = LoadLockedChecked();
                if (outcome == LoadOutcome::kOk) {
                    return true;
                }
                if (outcome == LoadOutcome::kMissing) {
                    // First run: the file does not exist yet. Not an error,
                    // and the (empty) store is the correct state.
                    return true;
                }
                if (outcome == LoadOutcome::kUnreadable) {
                    persist_blocked_ = true;
                }
            }
            if (outcome == LoadOutcome::kUnreadable) {
                // batch85: the file exists but could not be opened (a scanner
                // or indexer holds it, or permissions deny us). Nothing was
                // parsed, so nothing may be overwritten: pause persistence
                // and leave the file exactly as it is. A restart (or the
                // operator) resolves the lock.
                error = "rules file is not readable: " + path +
                        " (persistence paused so it is not overwritten)";
                return false;
            }
            // batch83: the file exists but is unreadable or violates the rule
            // contract. Report it AND preserve it: the next mutation's
            // FlushPersist writes a fresh document at the live path, so
            // without this the operator's only copy of the lost rules was
            // silently replaced and the cause became unrecoverable. Runs with
            // no lock held (disk I/O never under mutex_, D13); AttachFile
            // happens once at startup, before the API serves mutations.
            const bool preserved = core::SetAsideFile(path, ".corrupt");
            error = "rules file is corrupt or invalid: " + path;
            if (preserved) {
                error += " (preserved as " + path + ".corrupt)";
            }
            return false;
        }

        namespace {

#ifdef _WIN32
            inline std::wstring ToWideLongPath(const std::string& path)
            {
                int wlen = ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, nullptr, 0);

                if (wlen <= 0)
                {
                    return L"";
                }

                std::wstring wpath(static_cast<size_t>(wlen), L'\0');
                ::MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, wpath.data(), wlen);
                wpath.pop_back();  // wlen included the terminator

                if (wpath.size() >= 260 && wpath.rfind(L"\\\\?\\", 0) != 0)
                {
                    if (wpath.size() >= 2 && wpath[1] == L':')
                    {
                        wpath = L"\\\\?\\" + wpath;
                    }
                    else if (wpath.rfind(L"\\\\", 0) == 0)
                    {
                        wpath = L"\\\\?\\UNC\\" + wpath.substr(2);
                    }
                    else
                    {
                        wchar_t absBuf[32767];
                        DWORD len = ::GetFullPathNameW(wpath.c_str(), 32767, absBuf, nullptr);

                        if (0 != len && len < 32767)
                        {
                            wpath.assign(absBuf, len);

                            if (wpath.rfind(L"\\\\?\\", 0) != 0)
                            {
                                if (wpath.size() >= 2 && wpath[1] == L':')
                                {
                                    wpath = L"\\\\?\\" + wpath;
                                }
                                else if (wpath.rfind(L"\\\\", 0) == 0)
                                {
                                    wpath = L"\\\\?\\UNC\\" + wpath.substr(2);
                                }
                            }
                        }
                    }
                }

                return wpath;
            }
#endif

            /// batch93: record (or drop) a DHCP static binding in the config
            /// document so a restart keeps it. Runtime state is already live;
            /// returns false when the file cannot be updated (persistence
            /// disabled, unreadable or unwritable) so the route can report
            /// persisted:false instead of pretending durability.
            bool PersistDhcpBindingV4(const std::string& config_path,
                                      const std::string& mac,
                                      const std::string& ip,
                                      const std::string& hostname,
                                      bool remove) {
                if (config_path.empty()) {
                    return false;
                }
                core::MacAddress parsed{};
                if (!core::ParseMac(mac, parsed)) {
                    return false;
                }
                std::string error;
                if (remove) {
                    return core::DeleteDhcpBinding(config_path, parsed, error);
                }
                bool ip_ok = false;
                const uint32_t ipv4 = core::ParseIpv4(ip, ip_ok);
                if (!ip_ok) {
                    return false;
                }
                // batch94/97: the shared helper holds the config locks across
                // load->upsert->publish (one knowledge, also used by the UI).
                return core::UpsertDhcpBinding(config_path, parsed, ipv4,
                                               hostname, error);
            }

            /// batch93: same contract for the DHCPv6 binding list.
            bool PersistDhcpBindingV6(const std::string& config_path,
                                      const std::string& duid,
                                      const std::string& ip,
                                      const std::string& hostname,
                                      bool remove) {
                if (config_path.empty()) {
                    return false;
                }
                std::vector<uint8_t> wanted;
                if (!runtime::ParseDuidText(duid, wanted)) {
                    return false;
                }
                std::string error;
                if (remove) {
                    return core::DeleteDhcp6Binding(config_path, wanted,
                                                    error);
                }
                std::array<uint8_t, 16> parsed_ip{};
                if (!core::ParseIpv6(ip, parsed_ip)) {
                    return false;
                }
                return core::UpsertDhcp6Binding(config_path, wanted,
                                                parsed_ip, hostname, error);
            }

            /// batch92/93: {"ok":true,"persisted":<persisted>} with an explicit
            /// durability bit (used by the binding routes).
            Response OkWithPersistFlag(bool persisted) {
                return Response::Json(
                    std::string("{\"ok\":true,\"persisted\":") +
                    (persisted ? "true" : "false") + "}");
            }

        }  // namespace

        void RuleStore::StagePersistLocked(bool direct) {
            const uint64_t rev =
                rev_.fetch_add(1, std::memory_order_seq_cst) + 1;
            if (persist_path_.empty()) {
                return;   // persistence disabled: nothing to stage
            }
            // P82: the tombstone list travels with the snapshot so the writer
            // can emit "removed" without taking mutex_ again.
            auto pending = std::make_shared<PersistSnapshot>(PersistSnapshot{
                rev, port_maps_, bans_, rate_limits_, tombstone_order_, direct});
            std::shared_ptr<const PersistSnapshot> immutable =
                std::move(pending);
            std::atomic_store(&pending_snapshot_, std::move(immutable));
        }

        void RuleStore::FlushPersist() {
            std::string path;
            bool blocked = false;
            {
                // Read the path/blocked state under mutex_ (AttachFile owns
                // it), then do all serialization + I/O with NO lock held.
                std::lock_guard<std::mutex> lock(mutex_);
                path = persist_path_;
                blocked = persist_blocked_;
            }
            if (path.empty()) {
                return;
            }
            if (blocked) {
                // batch87: the file may have become readable again (the
                // scanner let go). Retry the load ONCE per flush, merge the
                // changes made while paused, then write the merged set. If it
                // is still unreadable the block stays and nothing is written.
                bool recovered = false;
                bool corrupt = false;
                {
                    std::lock_guard<std::mutex> lock(mutex_);
                    if (!persist_blocked_) {
                        recovered = true;  // another flush already recovered
                    } else {
                        recovered = RecoverBlockedLocked(corrupt);
                    }
                }
                if (!recovered && corrupt) {
                    // batch89: the document turned out to be corrupt (not just
                    // locked). Preserve it - same rule as the attach path and
                    // the lease writers - then write the in-memory rules to a
                    // fresh file. SetAsideFile runs with NO lock held.
                    if (!core::SetAsideFile(path, ".corrupt")) {
                        persist_failures_.fetch_add(1,
                                                    std::memory_order_relaxed);
                        return;
                    }
                    std::fprintf(stderr,
                                 "[vgww] rules file was corrupt and is "
                                 "preserved as %s.corrupt\n",
                                 path.c_str());
                    {
                        std::lock_guard<std::mutex> lock(mutex_);
                        persist_blocked_ = false;
                        StagePersistLocked();
                        recovery_count_.fetch_add(
                            1, std::memory_order_relaxed);
                    }
                    recovered = true;
                }
                if (!recovered) {
                    persist_failures_.fetch_add(1,
                                                std::memory_order_relaxed);
                    return;
                }
            }
            // One writer at a time; a late mutator that publishes while the
            // writer runs is picked up by the loop's final reload.
            std::lock_guard<std::mutex> writer(persist_mutex_);
            // P82: the cross-process read-modify-write. The lock is held
            // across read -> merge -> write so a second VGWW process cannot
            // interleave its own read-modify-write; WriteFileAtomicDurable
            // takes the same named mutex again, which is recursive for the
            // same thread (batch95/106 - no new core variant).
            core::ConfigFileLock file_lock(path);
            if (!file_lock.locked()) {
                persist_failures_.fetch_add(1, std::memory_order_relaxed);
                return;
            }
            for (;;) {
                auto snapshot = std::atomic_load(&pending_snapshot_);
                if (!snapshot) {
                    return;
                }
                if (persisted_rev_.load(std::memory_order_seq_cst) >=
                    snapshot->rev) {
                    return;
                }
                if (snapshot->direct) {
                    // P82: Clear() asked for a direct publish - write the
                    // in-memory snapshot WITHOUT reading or merging the disk.
                    if (!WriteSnapshot(path, *snapshot)) {
                        persist_failures_.fetch_add(1,
                                                    std::memory_order_relaxed);
                        return;
                    }
                    persisted_rev_.store(snapshot->rev,
                                         std::memory_order_seq_cst);
                    continue;
                }
                // P82: read the disk document with NO store lock held (disk
                // I/O never under mutex_, D13). The cross-process lock above
                // makes this read part of one atomic read-modify-write.
                RuleDocument disk;
                const LoadOutcome outcome = ReadRuleDocument(path, disk);
                if (outcome == LoadOutcome::kUnreadable) {
                    // batch85: the file exists but could not be opened. Pause
                    // persistence and leave it exactly as it is - it may be
                    // the operator's only copy.
                    std::lock_guard<std::mutex> lock(mutex_);
                    persist_blocked_ = true;
                    persist_failures_.fetch_add(1,
                                                std::memory_order_relaxed);
                    return;
                }
                bool corrupt = false;
                if (outcome == LoadOutcome::kCorrupt) {
                    // batch83/89: preserve the unreadable document, then
                    // write a fresh one. SetAsideFile runs with NO lock held.
                    if (!core::SetAsideFile(path, ".corrupt")) {
                        persist_failures_.fetch_add(1,
                                                    std::memory_order_relaxed);
                        return;
                    }
                    std::fprintf(stderr,
                                 "[vgww] rules file was corrupt and is "
                                 "preserved as %s.corrupt\n",
                                 path.c_str());
                    corrupt = true;
                }
                // kMissing: the file does not exist yet - the disk document is
                // empty. Merge under mutex_ against the CURRENT memory state.
                size_t dropped = 0;
                {
                    std::lock_guard<std::mutex> lock(mutex_);
                    RuleDocument memory;
                    memory.port_maps = port_maps_;
                    memory.bans = bans_;
                    memory.rate_limits = rate_limits_;
                    memory.tombstones = tombstones_;
                    memory.tombstone_order = tombstone_order_;
                    dropped = MergeRuleDocuments(
                        memory, disk, [this] { return MintRuleIdLocked(); });
                    port_maps_ = std::move(memory.port_maps);
                    bans_ = std::move(memory.bans);
                    rate_limits_ = std::move(memory.rate_limits);
                    tombstones_ = std::move(memory.tombstones);
                    tombstone_order_ = std::move(memory.tombstone_order);
                    // Register every merged id so a later mint cannot collide.
                    for (const auto& m : port_maps_) {
                        used_ids_.insert(m.id);
                    }
                    for (const auto& b : bans_) {
                        used_ids_.insert(b.id);
                    }
                    for (const auto& r : rate_limits_) {
                        used_ids_.insert(r.id);
                    }
                    port_map_snapshot_ =
                        std::make_shared<std::vector<PortMappingRule>>(
                            port_maps_);
                    ban_snapshot_ =
                        std::make_shared<std::vector<BanEntry>>(bans_);
                    rate_limit_snapshot_ =
                        std::make_shared<std::vector<RateLimitRule>>(
                            rate_limits_);
                    if (corrupt) {
                        recovery_count_.fetch_add(1,
                                                  std::memory_order_relaxed);
                    }
                    if (dropped > 0) {
                        discarded_rules_ += dropped;
                    }
                    StagePersistLocked();
                }
                // P82: the merge staged a newer revision - write THAT one, not
                // the snapshot captured before the disk read.
                snapshot = std::atomic_load(&pending_snapshot_);
                if (!snapshot) {
                    return;
                }
                if (persisted_rev_.load(std::memory_order_seq_cst) >=
                    snapshot->rev) {
                    return;
                }
                // batch34o D5: `persisted_rev_` means "this rev IS on disk".
                // Advancing it after a failed write would report durability
                // that does not exist: the process keeps running with the
                // rules in memory while the file is stale or missing, and the
                // loss only surfaces on the next restart. Only a successful
                // write may advance it; a failure leaves pending_snapshot_
                // untouched so the NEXT mutation's FlushPersist retries.
                if (!WriteSnapshot(path, *snapshot)) {
                    // Report the FIRST failure loudly, then stay quiet: a
                    // full disk would otherwise emit one line per mutation.
                    // The counter stays available for a UI/tooling surface.
                    const size_t failures =
                        persist_failures_.fetch_add(
                            1, std::memory_order_relaxed) +
                        1;
                    if (1 == failures) {
                        std::fprintf(stderr,
                                     "[vgww] rule file write FAILED (%s): "
                                     "changes are in memory only and will be "
                                     "lost on restart\n",
                                     path.c_str());
                    }
                    return;  // keep pending: the next flush retries
                }
                persisted_rev_.store(snapshot->rev,
                                     std::memory_order_seq_cst);
            }
        }

        size_t RuleStore::PersistFailureCount() const noexcept {
            return persist_failures_.load(std::memory_order_relaxed);
        }

        bool RuleStore::PersistBlocked() const noexcept {
            std::lock_guard<std::mutex> lock(mutex_);
            return persist_blocked_;
        }

        size_t RuleStore::RecoveryCount() const noexcept {
            return recovery_count_.load(std::memory_order_relaxed);
        }

        bool RuleStore::PersistUpToDate() const noexcept {
            std::lock_guard<std::mutex> lock(mutex_);
            if (persist_path_.empty()) {
                return true;  // persistence disabled: nothing can be lost
            }
            return persisted_rev_.load(std::memory_order_seq_cst) >=
                   rev_.load(std::memory_order_seq_cst);
        }

        namespace {

            /// batch92: a rule mutation applied in memory but not saved must
            /// not look like a durable success. `ok` keeps the API contract;
            /// `persisted:false` tells the caller the change is lost on
            /// restart (see the rules row on /api/status for the counters).
            Response OkWithPersist() {
                return Response::Json(
                    std::string("{\"ok\":true,\"persisted\":") +
                        (RuleStore::Instance().PersistUpToDate() ? "true"
                                                                 : "false") +
                        "}");
            }

            /// P92: the audit line for a rule mutation used to be written
            /// before the durability verdict was known, so a publish that
            /// failed still left a plain success record while the route
            /// answered persisted:false (and the native UI command reported
            /// the loss). A failed publish must leave a matching audit
            /// record: append (NOT saved) when the store is not up to date.
            /// Binding routes use their own explicit persisted verdict.
            /// `audit` is the per-route callback (not in this namespace).
            void AuditWithPersist(const AuditLog& audit,
                                  const std::string& line, bool persisted) {
                if (audit) {
                    audit(line + (persisted ? "" : " (NOT saved)"));
                }
            }

            void AuditRuleChange(const AuditLog& audit,
                                 const std::string& line) {
                AuditWithPersist(audit, line,
                                 RuleStore::Instance().PersistUpToDate());
            }

            /// batch208: the console ring must never re-serve a credential,
            /// but the old filter dropped every line containing the bare
            /// words "token" or "x-auth", so ordinary diagnostics such as
            /// "ratelimit token bucket refilled" disappeared from the WebUI
            /// (and "Authorization: Bearer ..." leaked, since it contains
            /// neither word). Match the SHAPES a credential takes instead:
            ///   * a header name followed by ':' (x-auth-token:, x-auth:)
            ///   * a key/value pair (token=, token:)
            ///   * a Bearer credential
            /// `lower` is the already lower-cased line.
            bool ConsoleLineLeaksCredential(const std::string& lower) {
                if (lower.find("x-auth-token:") != std::string::npos ||
                    lower.find("x-auth:") != std::string::npos) {
                    return true;
                }
                if (lower.find("token=") != std::string::npos ||
                    lower.find("token:") != std::string::npos) {
                    return true;
                }
                return lower.find("bearer ") != std::string::npos;
            }

        }  // namespace
        bool RuleStore::RecoverBlockedLocked(bool& corrupt_detected) {
            // What the operator changed while persistence was paused. These
            // survive the re-load below and are merged back on top.
            RuleDocument memory;
            memory.port_maps = port_maps_;
            memory.bans = bans_;
            memory.rate_limits = rate_limits_;
            memory.tombstones = tombstones_;
            memory.tombstone_order = tombstone_order_;

            RuleDocument disk;
            const LoadOutcome outcome = ReadRuleDocument(persist_path_, disk);
            if (outcome == LoadOutcome::kUnreadable) {
                // Still held open: keep the block, write nothing.
                return false;
            }
            if (outcome == LoadOutcome::kCorrupt) {
                // Readable but unparseable. The caller preserves it OUTSIDE
                // this lock (file I/O never under mutex_, D13) and then writes
                // the in-memory set to a fresh document.
                corrupt_detected = true;
                return false;
            }
            // kMissing: the file vanished - the in-memory set is all we have.
            // kOk: merge the on-disk document under the paused changes,
            // de-duplicated by the identities the loaders and writers already
            // agree on (C9: one identity definition). The tombstones are
            // unioned, so a deletion made before the block still wins.
            const size_t dropped = MergeRuleDocuments(
                memory, disk, [this] { return MintRuleIdLocked(); });
            port_maps_ = std::move(memory.port_maps);
            bans_ = std::move(memory.bans);
            rate_limits_ = std::move(memory.rate_limits);
            tombstones_ = std::move(memory.tombstones);
            tombstone_order_ = std::move(memory.tombstone_order);
            for (const auto& m : port_maps_) {
                used_ids_.insert(m.id);
            }
            for (const auto& b : bans_) {
                used_ids_.insert(b.id);
            }
            for (const auto& r : rate_limits_) {
                used_ids_.insert(r.id);
            }
            port_map_snapshot_ =
                std::make_shared<std::vector<PortMappingRule>>(port_maps_);
            ban_snapshot_ = std::make_shared<std::vector<BanEntry>>(bans_);
            rate_limit_snapshot_ =
                std::make_shared<std::vector<RateLimitRule>>(rate_limits_);
            if (dropped > 0) {
                discarded_rules_ += dropped;
            }
            persist_blocked_ = false;
            // The snapshot staged before the block was published reflects the
            // paused (in-memory only) set; publish the merged state instead.
            StagePersistLocked();
            recovery_count_.fetch_add(1, std::memory_order_relaxed);
            return true;
        }

        bool RuleStore::WriteSnapshot(const std::string& path,
                                      const PersistSnapshot& snapshot) {
            // Start from an object, not the default null: an empty rule set
            // must persist as "{}" - LoadLocked rejects non-object JSON
            // (is_object()), so writing "null" would leave the store
            // fake-empty after every restart with zero rules.
            nlohmann::json j = nlohmann::json::object();
            // P82: the document version and the durable tombstone list. A
            // reader that ignores "removed" (an older build) would resurrect
            // deleted rules, so the version travels with the list.
            j["version"] = 2;
            for (const auto& m : snapshot.port_maps) {
                // batch138: persist the stable identity. LoadLocked already
                // READ an ""id"" field, but this writer never emitted one, so
                // every restart re-minted ids and any id the UI was holding
                // became meaningless. Bans gain the same field.
                j["portmaps"].push_back({{"proto", m.proto},
                                         {"wan_port", m.wan_port},
                                         {"lan_ip", m.lan_ip},
                                         {"lan_port", m.lan_port},
                                         {"id", m.id}});
            }
            for (const auto& b : snapshot.bans) {
                j["bans"].push_back(
                    {{"kind", b.kind}, {"value", b.value}, {"id", b.id}});
            }
            for (const auto& r : snapshot.rate_limits) {
                // P82: the identity is persisted (the merge and the tombstone
                // set key on it) but GET /api/ratelimit still omits it.
                j["ratelimits"].push_back(
                    {{"mac", r.mac},
                     {"uplink_kbps", r.uplink_kbps},
                     {"downlink_kbps", r.downlink_kbps},
                     {"id", r.id}});
            }
            j["removed"] = snapshot.tombstones;
            // One shared durable writer (unique temp, checked device flush,
            // atomic replace with a bounded retry) - the same one the config
            // writers use. Rules must never be published after a failed
            // flush: that is a durability claim the volume did not make.
            std::string error;
            return core::AtomicWriteOutcome::kOk ==
                   core::WriteFileAtomicDurable(path, j.dump(), error);
        }

        RuleStore::LoadOutcome RuleStore::ReadRuleDocument(const std::string& path,
                                                           RuleDocument& doc) {
            doc = RuleDocument{};
            nlohmann::json j;

#ifdef _WIN32
            {
                std::wstring wpath = ToWideLongPath(path);

                if (!wpath.empty())
                {
                    FILE* f = nullptr;
                    // batch85: retry a transient holder (AV/indexer); a file
                    // that still will not open is NOT corrupt - it was never
                    // read, so it must not be quarantined or overwritten.
                    bool open_file_exists = true;
                    bool open_simulated = false;
                    constexpr int kOpenAttempts = 3;

                    for (int attempt = 0;; ++attempt)
                    {
                        const unsigned long simulated =
                            core::SimulatedOpenFailure(path);
                        const DWORD attrs = ::GetFileAttributesW(wpath.c_str());
                        open_file_exists = (INVALID_FILE_ATTRIBUTES != attrs);

                        if (0 == simulated)
                        {
                            if (0 == ::_wfopen_s(&f, wpath.c_str(), L"rb") &&
                                nullptr != f)
                            {
                                break;
                            }
                            open_simulated = false;
                        }
                        else
                        {
                            open_simulated = true;
                        }

                        if (!open_file_exists || attempt + 1 >= kOpenAttempts)
                        {
                            break;
                        }
                        ::Sleep(static_cast<DWORD>(attempt + 1));
                    }

                    if (nullptr == f)
                    {
                        if (!open_file_exists && !open_simulated) {
                            return LoadOutcome::kMissing;
                        }
                        if (open_file_exists && !open_simulated) {
                            // A DIRECTORY at the path is a misconfiguration,
                            // not a transient lock: it can never become
                            // readable, so report it as corrupt (the caller's
                            // quarantine attempt simply refuses to move it).
                            const DWORD attrs =
                                ::GetFileAttributesW(wpath.c_str());
                            if (INVALID_FILE_ATTRIBUTES != attrs &&
                                0 != (attrs & FILE_ATTRIBUTE_DIRECTORY)) {
                                return LoadOutcome::kCorrupt;
                            }
                        }
                        return LoadOutcome::kUnreadable;
                    }
                    {
                        ::fseek(f, 0, SEEK_END);
                        long sz = ::ftell(f);
                        ::fseek(f, 0, SEEK_SET);
                        constexpr long kRuleCap = static_cast<long>(::vgww::core::limits::kMaxRulesBytes);
                        if (sz > kRuleCap)
                        {
                            ::fclose(f);
                            return LoadOutcome::kCorrupt;
                        }
                        std::string raw;

                        if (sz > 0)
                        {
                            raw.resize(static_cast<size_t>(sz));
                            size_t got = ::fread(raw.data(), 1, raw.size(), f);
                            raw.resize(got);
                        }

                        ::fclose(f);

                        try
                        {
                            if (!raw.empty())
                            {
                                j = nlohmann::json::parse(raw);
                            }
                            else
                            {
                                // An EMPTY file is not a valid rule document:
                                // a crash mid-write leaves exactly this state,
                                // and treating it as "no rules" would silently
                                // drop every forward. Our own writer always
                                // emits at least "{}".
                                return LoadOutcome::kCorrupt;
                            }
                        }
                        catch (...)
                        {
                            return LoadOutcome::kCorrupt;
                        }

                        goto load_ok;
                    }
                }
                return LoadOutcome::kMissing;
            }
#endif
            {
                std::ifstream in(path, std::ios::binary | std::ios::ate);
                if (!in) {
                    return LoadOutcome::kMissing;
                }
                auto sz2 = in.tellg();
                constexpr std::streamoff kRuleCap2 = static_cast<std::streamoff>(::vgww::core::limits::kMaxRulesBytes);
                if (sz2 > kRuleCap2) return LoadOutcome::kCorrupt;
                if (sz2 <= 0) return LoadOutcome::kCorrupt;
                in.seekg(0, std::ios::beg);
                try {
                    in >> j;
                } catch (...) {
                    return LoadOutcome::kCorrupt;
                }
            }
#ifdef _WIN32
        load_ok:
#endif
            if (!j.is_object()) {
                return LoadOutcome::kCorrupt;
            }
            // Super-large guard (mirrors the API-side caps): an oversize file
            // is rejected WHOLESALE before the store is touched - a partial
            // load would leave a half-state that neither the file nor the
            // previous store describes.
            const auto array_size = [&j](const char* key) -> size_t {
                const auto it = j.find(key);
                return (it != j.end() && it->is_array()) ? it->size() : 0;
            };
            if (array_size("portmaps") > ::vgww::core::limits::kMaxPortMaps ||
                array_size("bans") > ::vgww::core::limits::kMaxBans ||
                array_size("ratelimits") >
                    ::vgww::core::limits::kMaxRateLimits) {
                return LoadOutcome::kCorrupt;
            }
            size_t discarded = 0;  // batch34o: invalid entries dropped
            // P82: the durable tombstone list. A list longer than the ceiling
            // is corrupt: the writer refuses to exceed it, so a longer list
            // can only come from a hand-edited or future document. Illegal
            // entries are dropped and counted, never silently ignored.
            if (auto it = j.find("removed"); it != j.end()) {
                if (!it->is_array()) {
                    return LoadOutcome::kCorrupt;
                }
                if (it->size() > ::vgww::web::kMaxTombstones) {
                    return LoadOutcome::kCorrupt;
                }
                for (const auto& e : *it) {
                    if (!e.is_number_unsigned()) {
                        ++discarded;
                        continue;
                    }
                    const uint64_t id = e.get<uint64_t>();
                    if (doc.tombstones.insert(id).second) {
                        doc.tombstone_order.push_back(id);
                    }
                }
            }
            // P82: per-kind identity sets for the duplicate-id collapse.
            std::set<uint64_t> seen_port_ids;
            std::set<uint64_t> seen_ban_ids;
            std::set<uint64_t> seen_rate_ids;
            if (auto it = j.find("portmaps"); it != j.end() && !it->is_array()) {
                return LoadOutcome::kCorrupt;
            }
            if (auto it = j.find("portmaps");
                it != j.end() && it->is_array()) {
                for (const auto& e : *it) {
                    PortMappingRule m;
                    if (e.contains("proto") && e["proto"].is_string()) {
                        m.proto = e["proto"].get<std::string>();
                    }
                    // Range-gate before narrowing: a silent uint64 -> uint16
                    // truncation would turn an out-of-range port into a
                    // DIFFERENT port (70000 -> 4464). Invalid fields stay 0,
                    // and the both-ports-nonzero check below skips the rule.
                    if (e.contains("wan_port") && e["wan_port"].is_number_unsigned()) {
                        const uint64_t port = e["wan_port"].get<uint64_t>();
                        if (port >= 1 && port <= 65535) {
                            m.wan_port = static_cast<uint16_t>(port);
                        }
                    }
                    if (e.contains("lan_ip") && e["lan_ip"].is_string()) {
                        m.lan_ip = e["lan_ip"].get<std::string>();
                    }
                    if (e.contains("lan_port") && e["lan_port"].is_number_unsigned()) {
                        const uint64_t port = e["lan_port"].get<uint64_t>();
                        if (port >= 1 && port <= 65535) {
                            m.lan_port = static_cast<uint16_t>(port);
                        }
                    }
                    // P82: read the identity FIRST so a tombstoned rule is
                    // skipped whole - it is an intentional deletion, not a
                    // parse failure, so it must not inflate `discarded`.
                    uint64_t raw_id = 0;
                    if (e.contains("id") && e["id"].is_number_unsigned()) {
                        raw_id = e["id"].get<uint64_t>();
                    }
                    if (0 != raw_id && doc.tombstones.count(raw_id) != 0) {
                        continue;
                    }
                    // batch34o: the file must satisfy the SAME contract the
                    // POST route enforces, otherwise a hand-written (or
                    // older-version) file injects rules that can never bind or
                    // dial while the UI lists them as active. A bad ENTRY is
                    // skipped (the existing contract: one poisoned rule must
                    // not discard the operator's other forwards); the count is
                    // reported so the drop is never silent.
                    if ("tcp" != m.proto) {
                        ++discarded;
                        continue;
                    }
                    bool lan_ok = false;
                    vgww::core::ParseIpv4(m.lan_ip, lan_ok);
                    if (!lan_ok) {
                        ++discarded;
                        continue;
                    }
                    if (0 == m.wan_port || 0 == m.lan_port) {
                        ++discarded;
                        continue;
                    }
                    // batch131: the POST route refuses a SECOND rule for the
                    // same WAN endpoint (:1806), but this loader used to keep
                    // it. PortMapManager keys acceptors by "proto:wan_port"
                    // (the acceptor key in PortMapManager), so the later copy can never
                    // bind: the UI listed a rule that was silently dead. The
                    // file contract is "the same contract the POST route
                    // enforces", so drop the duplicate and count it.
                    bool duplicate = false;
                    for (const auto& existing : doc.port_maps) {
                        if (existing.proto == m.proto &&
                            existing.wan_port == m.wan_port) {
                            duplicate = true;
                            break;
                        }
                    }
                    if (duplicate) {
                        ++discarded;
                        continue;
                    }
                    // P82: the same identity twice in one document - the
                    // latter copy is dropped and counted.
                    if (0 != raw_id && !seen_port_ids.insert(raw_id).second) {
                        ++discarded;
                        continue;
                    }
                    // Preserve identity across restarts; id 0 means "none"
                    // and is minted by the caller (the parser stays pure).
                    m.id = raw_id;
                    doc.port_maps.push_back(std::move(m));
                }
            }
            if (auto it = j.find("bans"); it != j.end() && !it->is_array()) {
                return LoadOutcome::kCorrupt;
            }
            if (auto it = j.find("bans"); it != j.end() && it->is_array()) {
                // batch144: collapse duplicates exactly like the port-forward
                // loader does (batch131). The API cannot create them any more
                // (AddBanChecked is idempotent), but a file written by an older
                // version can still carry two spellings of one target - and
                // that is precisely the state where "Unblock" silently fails.
                // Keyed by the shared BanTargetKey so the file and the write
                // path agree on what "the same ban" means.
                std::set<std::string> seen_bans;
                for (const auto& e : *it) {
                    BanEntry b;
                    if (e.contains("kind") && e["kind"].is_string()) {
                        b.kind = e["kind"].get<std::string>();
                    }
                    if (e.contains("value") && e["value"].is_string()) {
                        b.value = e["value"].get<std::string>();
                    }
                    uint64_t raw_id = 0;
                    if (e.contains("id") && e["id"].is_number_unsigned()) {
                        raw_id = e["id"].get<uint64_t>();
                    }
                    if (0 != raw_id && doc.tombstones.count(raw_id) != 0) {
                        continue;
                    }
                    // P8 deviation 1 (audit B): migrate a legacy non-canonical
                    // MAC
                    // value (dashed/lowercase) to canonical form so a later
                    // canonical POST/DELETE matches. IP bans are left as-is.
                    // batch87: an entry the data plane will refuse (unparseable
                    // MAC, non-address IP, unknown kind) must be DROPPED here,
                    // not stored as a silent no-op. POST /api/bans rejects the
                    // same values at :1646-1668; a file that skips that gate
                    // would list a ban the firewall never enforces.
                    if ("mac" == b.kind) {
                        core::MacAddress m;
                        if (!core::ParseMac(b.value, m)) {
                            ++discarded;
                            continue;
                        }
                        b.value = CanonicalMac(m);
                    } else if ("ip" == b.kind) {
                        // batch141: canonicalise exactly like the POST route.
                        // The old code only VALIDATED and kept the raw spelling,
                        // claiming "POST canonicalises on write, so re-saving
                        // converges" - but WriteSnapshot writes b.value verbatim,
                        // so it never converged. The data plane strcmp's IPv4
                        // bans against the canonical dotted quad, so a file
                        // holding "192.168.001.050" loaded fine and then blocked
                        // nothing at all.
                        std::string canonical_ip;
                        if (!CanonicalBanIp(b.value, canonical_ip)) {
                            ++discarded;
                            continue;
                        }
                        b.value = std::move(canonical_ip);
                    } else {
                        ++discarded;
                        continue;
                    }
                    if (!seen_bans
                             .insert(b.kind + '\x1f' + BanTargetKey(b))
                             .second) {
                        ++discarded;   // same target, another spelling
                        continue;
                    }
                    if (0 != raw_id && !seen_ban_ids.insert(raw_id).second) {
                        ++discarded;
                        continue;
                    }
                    b.id = raw_id;
                    doc.bans.push_back(std::move(b));
                }
            }
            if (auto it = j.find("ratelimits"); it != j.end() && !it->is_array()) {
                return LoadOutcome::kCorrupt;
            }
            if (auto it = j.find("ratelimits");
                it != j.end() && it->is_array()) {
                for (const auto& e : *it) {
                    RateLimitRule r;
                    if (e.contains("mac") && e["mac"].is_string()) {
                        r.mac = e["mac"].get<std::string>();
                    }
                    uint64_t raw_id = 0;
                    if (e.contains("id") && e["id"].is_number_unsigned()) {
                        raw_id = e["id"].get<uint64_t>();
                    }
                    if (0 != raw_id && doc.tombstones.count(raw_id) != 0) {
                        continue;
                    }
                    // P8 deviation 1 (audit B): same legacy-MAC migration as
                    // bans. batch87: a MAC the data plane cannot parse is a
                    // rule that throttles nobody (Dataplane::ControlLoop skips it),
                    // so it must be dropped and counted here instead of being
                    // echoed by GET /api/ratelimit as if it were live. POST
                    // /api/ratelimit enforces the same gate at :1724.
                    {
                        core::MacAddress m;
                        if (!core::ParseMac(r.mac, m)) {
                            ++discarded;
                            continue;
                        }
                        r.mac = CanonicalMac(m);
                    }
                    // Same narrowing guard as the ports above: values beyond
                    // uint32 range must be dropped, never wrapped. batch87: an
                    // out-of-range value now drops the WHOLE entry. Leaving the
                    // field at 0 while the other direction is valid used to keep
                    // the rule with one direction silently unlimited, whereas
                    // POST /api/ratelimit answers 400 "invalid kbps".
                    bool kbps_ok = true;
                    if (e.contains("uplink_kbps") && e["uplink_kbps"].is_number_unsigned()) {
                        const uint64_t kbps = e["uplink_kbps"].get<uint64_t>();
                        if (kbps <= UINT32_MAX) {
                            r.uplink_kbps = static_cast<uint32_t>(kbps);
                        } else {
                            kbps_ok = false;
                        }
                    }
                    if (e.contains("downlink_kbps") && e["downlink_kbps"].is_number_unsigned()) {
                        const uint64_t kbps = e["downlink_kbps"].get<uint64_t>();
                        if (kbps <= UINT32_MAX) {
                            r.downlink_kbps = static_cast<uint32_t>(kbps);
                        } else {
                            kbps_ok = false;
                        }
                    }
                    if (!kbps_ok) {
                        ++discarded;
                        continue;
                    }
                    // Mirror POST semantics: at least one direction > 0.
                    // batch87: this used to skip silently, so a rule the POST
                    // route rejects answered 400 while a file carrying the same
                    // rule loaded with no trace. Count it.
                    if (0 == r.uplink_kbps && 0 == r.downlink_kbps) {
                        ++discarded;
                        continue;
                    }
                    // batch131: SetRateLimitChecked upserts by MAC, so the
                    // write API can never hold two rules for one client. The
                    // loader appended both, and RateLimiter::Allow() takes the
                    // FIRST match (RateLimiter::SetRules), so the file's
                    // later (newer) values were silently ignored while the
                    // stale cap stayed in force. Mirror the upsert and count
                    // the collapse.
                    RateLimitRule* target = nullptr;
                    for (auto& existing : doc.rate_limits) {
                        if (0 ==
                            _stricmp(existing.mac.c_str(), r.mac.c_str())) {
                            target = &existing;
                            break;
                        }
                    }
                    if (nullptr != target) {
                        // P82: the surviving entry keeps its identity.
                        const uint64_t keep = target->id;
                        *target = std::move(r);
                        target->id = keep;
                        ++discarded;
                    } else {
                        if (0 != raw_id &&
                            !seen_rate_ids.insert(raw_id).second) {
                            ++discarded;
                            continue;
                        }
                        r.id = raw_id;
                        doc.rate_limits.push_back(std::move(r));
                    }
                }
            }
            // batch34o: a dropped entry is a config/file mismatch the operator
            // must be able to see. The count travels out through the store so
            // the caller can log it; silence here is how a hand-edited file
            // becomes an invisible outage.
            doc.discarded = discarded;
            return LoadOutcome::kOk;
        }

        size_t RuleStore::MergeRuleDocuments(
            RuleDocument& memory, const RuleDocument& disk,
            const std::function<uint64_t()>& mint_id) {
            size_t dropped = 0;
            // P82: tombstone union - memory's deletions first (in order), then
            // the disk's that memory has not seen yet.
            for (const uint64_t id : disk.tombstone_order) {
                if (memory.tombstones.insert(id).second) {
                    memory.tombstone_order.push_back(id);
                }
            }
            const auto tombstoned = [&memory](uint64_t id) {
                return 0 != id && memory.tombstones.count(id) != 0;
            };
            // Memory entries, minus the tombstoned ones.
            {
                std::vector<PortMappingRule> kept;
                kept.reserve(memory.port_maps.size());
                for (auto& m : memory.port_maps) {
                    if (tombstoned(m.id)) {
                        continue;
                    }
                    kept.push_back(std::move(m));
                }
                memory.port_maps = std::move(kept);
            }
            {
                std::vector<BanEntry> kept;
                kept.reserve(memory.bans.size());
                for (auto& b : memory.bans) {
                    if (tombstoned(b.id)) {
                        continue;
                    }
                    kept.push_back(std::move(b));
                }
                memory.bans = std::move(kept);
            }
            {
                std::vector<RateLimitRule> kept;
                kept.reserve(memory.rate_limits.size());
                for (auto& r : memory.rate_limits) {
                    if (tombstoned(r.id)) {
                        continue;
                    }
                    kept.push_back(std::move(r));
                }
                memory.rate_limits = std::move(kept);
            }
            // Disk-only entries: memory wins on the same id or the same
            // identity; the rest are added (id 0 minted) until the cap.
            for (const auto& m : disk.port_maps) {
                if (tombstoned(m.id)) {
                    continue;
                }
                bool duplicate = false;
                for (const auto& existing : memory.port_maps) {
                    if (0 != m.id && existing.id == m.id) {
                        duplicate = true;
                        break;
                    }
                    if (existing.proto == m.proto &&
                        existing.wan_port == m.wan_port) {
                        duplicate = true;
                        break;
                    }
                }
                if (duplicate) {
                    continue;
                }
                if (memory.port_maps.size() >=
                    ::vgww::core::limits::kMaxPortMaps) {
                    ++dropped;
                    continue;
                }
                PortMappingRule copy = m;
                if (0 == copy.id) {
                    copy.id = mint_id();
                }
                memory.port_maps.push_back(std::move(copy));
            }
            // P278 D8: index the memory side once. The old shape rescanned
            // the whole vector and called BanTargetKey() on every comparison
            // (millions of temporary strings at the 4096-entry cap, all inside
            // the rule-store mutex). Precedence is unchanged: id first, then
            // the (kind, canonical target) identity.
            std::unordered_set<uint64_t> ban_ids;
            std::unordered_set<std::string> ban_keys;
            ban_ids.reserve(memory.bans.size());
            ban_keys.reserve(memory.bans.size());
            for (const auto& e : memory.bans) {
                if (0 != e.id) ban_ids.insert(e.id);
                ban_keys.insert(e.kind + '\x1f' + BanTargetKey(e));
            }
            for (const auto& b : disk.bans) {
                if (tombstoned(b.id)) {
                    continue;
                }
                const bool duplicate =
                    (0 != b.id && ban_ids.count(b.id) != 0) ||
                    ban_keys.count(b.kind + '\x1f' + BanTargetKey(b)) != 0;
                if (duplicate) {
                    continue;
                }
                if (memory.bans.size() >= ::vgww::core::limits::kMaxBans) {
                    ++dropped;
                    continue;
                }
                BanEntry copy = b;
                if (0 == copy.id) {
                    copy.id = mint_id();
                }
                memory.bans.push_back(std::move(copy));
            }
            // P278 D8: same one-pass index; the identity rule stays the
            // case-insensitive MAC compare the original used (_stricmp).
            std::unordered_set<uint64_t> rate_ids;
            std::unordered_set<std::string> rate_macs;
            rate_ids.reserve(memory.rate_limits.size());
            rate_macs.reserve(memory.rate_limits.size());
            for (const auto& e : memory.rate_limits) {
                if (0 != e.id) rate_ids.insert(e.id);
                rate_macs.insert(LowerAscii(e.mac));
            }
            for (const auto& r : disk.rate_limits) {
                if (tombstoned(r.id)) {
                    continue;
                }
                const bool duplicate =
                    (0 != r.id && rate_ids.count(r.id) != 0) ||
                    rate_macs.count(LowerAscii(r.mac)) != 0;
                if (duplicate) {
                    continue;
                }
                if (memory.rate_limits.size() >=
                    ::vgww::core::limits::kMaxRateLimits) {
                    ++dropped;
                    continue;
                }
                RateLimitRule copy = r;
                if (0 == copy.id) {
                    copy.id = mint_id();
                }
                memory.rate_limits.push_back(std::move(copy));
            }
            // batch206: the tombstone union above is unbounded, but the loader
            // treats a "removed" array longer than kMaxTombstones as CORRUPT
            // (see the parser) and AddTombstoneLocked refuses to grow past the
            // same ceiling. Two VGWW processes sharing one rules file (a
            // --headless WebUI run, which config.h documents as supported)
            // each accumulate their own non-overlapping ids, so the union can
            // exceed the cap even though neither process did. Writing that
            // document would make it unreadable to its own loader: every
            // FlushPersist would then see kCorrupt, set the doc aside, merge
            // the same oversized union again and bump recovery_count_ forever,
            // losing every rule on the next restart. Converge to the cap by
            // dropping the OLDEST tombstones (insertion order): the newest
            // deletions are the ones a concurrent writer is least likely to
            // have observed, so keeping them is what preserves the
            // no-resurrection guarantee.
            if (memory.tombstone_order.size() > ::vgww::web::kMaxTombstones) {
                const size_t excess =
                    memory.tombstone_order.size() -
                    ::vgww::web::kMaxTombstones;
                for (size_t i = 0; i < excess; ++i) {
                    memory.tombstones.erase(memory.tombstone_order[i]);
                }
                memory.tombstone_order.erase(
                    memory.tombstone_order.begin(),
                    memory.tombstone_order.begin() +
                        static_cast<std::ptrdiff_t>(excess));
                dropped += excess;
            }
            return dropped;
        }

        void RuleStore::AdoptDocumentLocked(RuleDocument& doc) {
            // P82: entries without an identity get one now (the parser keeps
            // id 0 so it stays pure); every identity is registered so a later
            // mint cannot collide with it.
            for (auto& m : doc.port_maps) {
                if (0 == m.id) {
                    m.id = MintRuleIdLocked();
                }
            }
            for (auto& b : doc.bans) {
                if (0 == b.id) {
                    b.id = MintRuleIdLocked();
                }
            }
            for (auto& r : doc.rate_limits) {
                if (0 == r.id) {
                    r.id = MintRuleIdLocked();
                }
            }
            for (const auto& m : doc.port_maps) {
                used_ids_.insert(m.id);
            }
            for (const auto& b : doc.bans) {
                used_ids_.insert(b.id);
            }
            for (const auto& r : doc.rate_limits) {
                used_ids_.insert(r.id);
            }
            port_maps_ = std::move(doc.port_maps);
            bans_ = std::move(doc.bans);
            rate_limits_ = std::move(doc.rate_limits);
            tombstones_ = std::move(doc.tombstones);
            tombstone_order_ = std::move(doc.tombstone_order);
            port_map_snapshot_ =
                std::make_shared<std::vector<PortMappingRule>>(port_maps_);
            ban_snapshot_ =
                std::make_shared<std::vector<BanEntry>>(bans_);
            rate_limit_snapshot_ =
                std::make_shared<std::vector<RateLimitRule>>(rate_limits_);
            discarded_rules_ = doc.discarded;
            rev_.fetch_add(1, std::memory_order_seq_cst);
        }

        RuleStore::LoadOutcome RuleStore::LoadLockedChecked() {
            RuleDocument doc;
            const LoadOutcome outcome = ReadRuleDocument(persist_path_, doc);
            if (outcome != LoadOutcome::kOk) {
                return outcome;
            }
            AdoptDocumentLocked(doc);
            return LoadOutcome::kOk;
        }

        constexpr uint64_t kIdMarker = 1ull << 63;
        constexpr uint64_t kSalt32Mask = 0xFFFFFFFFull;
        constexpr uint64_t kCounter31Mask = (1ull << 31) - 1;

        void RuleStore::EnsureSaltLocked() {
            if (0 != id_salt_) {
                return;
            }
            uint8_t bytes[4] = {};
            uint64_t raw = 0;
            if (core::CsprngBytes(bytes, sizeof(bytes))) {
                for (size_t i = 0; i < sizeof(bytes); ++i) {
                    raw = (raw << 8) | static_cast<uint64_t>(bytes[i]);
                }
            }
            const uint64_t pid =
#ifdef _WIN32
                static_cast<uint64_t>(::GetCurrentProcessId());
#else
                static_cast<uint64_t>(::getpid());
#endif
            uint64_t salt = (raw & kSalt32Mask) ^ pid;
            if (0 == salt) {
                salt = 1;
            }
            id_salt_ = salt;
        }

        uint64_t RuleStore::MintRuleIdLocked() {
            EnsureSaltLocked();
            // P82: marker | salt32 | counter31. The counter is shared by all
            // three rule kinds and starts at 1; 2^31 values is far beyond any
            // real deployment, so there is no overflow path - used_ids_ is the
            // guard. The loop only matters for a counter wrap or a hand-edited
            // document that already used the value.
            for (uint32_t guard = 0; guard < 4096; ++guard) {
                const uint64_t id = kIdMarker | (id_salt_ << 31) |
                                    (static_cast<uint64_t>(id_counter_) &
                                     kCounter31Mask);
                ++id_counter_;
                if (used_ids_.insert(id).second) {
                    return id;
                }
            }
            // Unreachable in practice (4096 successive collisions): regenerate
            // the salt so the process keeps making progress.
            id_salt_ = 0;
            EnsureSaltLocked();
            id_counter_ = 2;
            const uint64_t id = kIdMarker | (id_salt_ << 31) | 1ull;
            used_ids_.insert(id);
            return id;
        }

        bool RuleStore::AddTombstoneLocked(uint64_t id) {
            if (0 == id) {
                return false;
            }
            if (tombstones_.count(id) != 0) {
                return true;   // already recorded
            }
            if (tombstones_.size() >= ::vgww::web::kMaxTombstones) {
                return false;   // ceiling reached: refuse the deletion
            }
            tombstones_.insert(id);
            tombstone_order_.push_back(id);
            return true;
        }

        void RuleStore::SetRuleIdSaltForTest(uint64_t salt) {
            std::lock_guard<std::mutex> lock(mutex_);
            // Keep the salt inside the 32-bit field so the marker bit and the
            // counter cannot be corrupted by an over-wide test value.
            const uint64_t masked = salt & kSalt32Mask;
            id_salt_ = (0 == masked) ? 1 : masked;
            id_counter_ = 1;
            used_ids_.clear();
        }

        RuleList<PortMappingRule> RuleStore::PortMaps() const {
            std::lock_guard<std::mutex> lock(mutex_);
            return RuleList<PortMappingRule>(port_map_snapshot_);
        }

        size_t RuleStore::PortMapCount() const noexcept {
            std::lock_guard<std::mutex> lock(mutex_);
            return port_maps_.size();
        }

        bool RuleStore::AddPortMap(PortMappingRule rule) {
            return 0 != AddPortMapTracked(std::move(rule));
        }

        uint64_t RuleStore::AddPortMapTracked(PortMappingRule rule) {
            uint64_t assigned = 0;
            bool duplicate = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                for (const auto& existing : port_maps_) {
                    if (existing.proto == rule.proto &&
                        existing.wan_port == rule.wan_port) {
                        duplicate = true;  // U8: reject in-lock (no TOCTOU)
                        break;
                    }
                }
                // batch34o: the cap must be enforced INSIDE this lock. The API
                // used to check PortMaps().size() first and then call in, so
                // concurrent callers all observed "below cap" and all
                // inserted; a cap that can be exceeded is not a cap.
                if (!duplicate &&
                    port_maps_.size() >= ::vgww::core::limits::kMaxPortMaps) {
                    duplicate = true;  // treated as a refusal by the caller
                }
                if (!duplicate) {
                    // P82: process-unique identity (marker | salt32 | counter31).
                    assigned = MintRuleIdLocked();
                    rule.id = assigned;
                    port_maps_.push_back(std::move(rule));
                    port_map_snapshot_ =
                        std::make_shared<std::vector<PortMappingRule>>(
                            port_maps_);
                    StagePersistLocked();
                }
            }
            if (!duplicate) {
                FlushPersist();  // disk I/O OUTSIDE mutex_
            }
            return assigned;
        }

        bool RuleStore::RemovePortMapById(uint64_t id) {
            bool ignored = false;
            return RemovePortMapById(id, ignored);
        }

        bool RuleStore::RemovePortMapById(uint64_t id, bool& refused) {
            refused = false;
            if (0 == id) {
                return false;
            }
            bool changed = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                for (auto it = port_maps_.begin(); it != port_maps_.end();
                     ++it) {
                    if (it->id == id) {
                        // P82: record the deletion durably. When the tombstone
                        // ceiling is reached the removal is refused whole -
                        // the rule stays in memory and on disk, so a concurrent
                        // writer cannot resurrect it.
                        if (!AddTombstoneLocked(it->id)) {
                            refused = true;
                            return false;
                        }
                        port_maps_.erase(it);
                        port_map_snapshot_ =
                            std::make_shared<std::vector<PortMappingRule>>(
                                port_maps_);
                        StagePersistLocked();
                        changed = true;
                        break;
                    }
                }
            }
            if (changed) {
                FlushPersist();
            }
            return changed;
        }

        void RuleStore::RemovePortMap(size_t index) {
            (void)RemovePortMapChecked(index);
        }

        bool RuleStore::RemovePortMapChecked(size_t index) {
            bool ignored = false;
            return RemovePortMapChecked(index, ignored);
        }

        bool RuleStore::RemovePortMapChecked(size_t index, bool& refused) {
            refused = false;
            bool changed = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (index < port_maps_.size()) {
                    if (!AddTombstoneLocked(port_maps_[index].id)) {
                        refused = true;
                        return false;
                    }
                    port_maps_.erase(port_maps_.begin() +
                                     static_cast<ptrdiff_t>(index));
                    port_map_snapshot_ =
                        std::make_shared<std::vector<PortMappingRule>>(
                            port_maps_);
                    StagePersistLocked();
                    changed = true;
                }
            }
            if (changed) {
                FlushPersist();
            }
            return changed;
        }

        RuleList<BanEntry> RuleStore::Bans() const {
            std::lock_guard<std::mutex> lock(mutex_);
            return RuleList<BanEntry>(ban_snapshot_);
        }

        size_t RuleStore::BanCount() const noexcept {
            std::lock_guard<std::mutex> lock(mutex_);
            return bans_.size();
        }

        std::shared_ptr<const std::vector<BanEntry>> RuleStore::BanSnapshot() const {
            std::lock_guard<std::mutex> lock(mutex_);
            return ban_snapshot_;
        }

        void RuleStore::AddBan(BanEntry ban) {
            (void)AddBanChecked(std::move(ban));
        }

        bool RuleStore::AddBanChecked(BanEntry ban) {
            bool inserted = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);

                // batch144: the list is a SET of targets, and the check comes
                // BEFORE the cap test on purpose. A duplicate means the
                // requested state ("this target is blocked") already holds, so
                // the add reports success and changes nothing - it neither
                // adds a row nor needs cap headroom. The old code appended
                // unconditionally, so the same MAC blocked twice became two
                // rows, and unblocking one left the other dropping the client.
                // Same rule for every entry point (Web POST, native form, and
                // the loader below) because they all funnel through here.
                for (const auto& existing : bans_) {
                    if (SameBanTarget(existing, ban)) {
                        return true;   // already in force: idempotent
                    }
                }

                // batch89: the cap is enforced INSIDE the lock, for the same
                // reason AddPortMap documents at :782: an out-of-lock
                // Bans().size() check lets two concurrent writers both observe
                // "below cap" and both insert.
                if (bans_.size() < ::vgww::core::limits::kMaxBans) {
                    // batch138: assign the stable identity under this same
                    // lock, exactly like AddPortMapTracked does for rules.
                    // P82: process-unique identity (marker | salt32 | counter31).
                    ban.id = MintRuleIdLocked();
                    bans_.push_back(std::move(ban));

                    ban_snapshot_ =
                        std::make_shared<std::vector<BanEntry>>(bans_);

                    StagePersistLocked();
                    inserted = true;
                }
            }
            if (inserted) {
                FlushPersist();
            }
            return inserted;
        }

        void RuleStore::RemoveBan(size_t index) {
            (void)RemoveBanChecked(index);
        }

        bool RuleStore::RemoveBanById(uint64_t id) {
            bool ignored = false;
            return RemoveBanById(id, ignored);
        }

        bool RuleStore::RemoveBanById(uint64_t id, bool& refused) {
            refused = false;
            if (0 == id) {
                return false;
            }
            bool changed = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                for (auto it = bans_.begin(); it != bans_.end(); ++it) {
                    if (it->id == id) {
                        // P82: durable tombstone; refused whole at the ceiling.
                        if (!AddTombstoneLocked(it->id)) {
                            refused = true;
                            return false;
                        }
                        bans_.erase(it);
                        ban_snapshot_ =
                            std::make_shared<std::vector<BanEntry>>(bans_);
                        StagePersistLocked();
                        changed = true;
                        break;
                    }
                }
            }
            if (changed) {
                FlushPersist();
            }
            return changed;
        }

        bool RuleStore::RemoveBanChecked(size_t index) {
            bool ignored = false;
            return RemoveBanChecked(index, ignored);
        }

        bool RuleStore::RemoveBanChecked(size_t index, bool& refused) {
            refused = false;
            bool changed = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);

                if (index < bans_.size()) {
                    if (!AddTombstoneLocked(bans_[index].id)) {
                        refused = true;
                        return false;
                    }
                    bans_.erase(bans_.begin() + static_cast<ptrdiff_t>(index));

                    ban_snapshot_ =
                        std::make_shared<std::vector<BanEntry>>(bans_);

                    StagePersistLocked();
                    changed = true;
                }
            }
            if (changed) {
                FlushPersist();
            }
            return changed;
        }

        RuleList<RateLimitRule> RuleStore::RateLimits() const {
            std::lock_guard<std::mutex> lock(mutex_);
            return RuleList<RateLimitRule>(rate_limit_snapshot_);
        }

        void RuleStore::SetRateLimit(RateLimitRule rule) {
            (void)SetRateLimitChecked(std::move(rule));
        }

        bool RuleStore::SetRateLimitChecked(RateLimitRule rule) {
            bool applied = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);

                bool upserted = false;
                for (auto& existing : rate_limits_) {
                    if (0 == _stricmp(existing.mac.c_str(), rule.mac.c_str())) {
                        // P82: the upsert must not lose the stable identity -
                        // a caller-supplied id 0 would make the rule
                        // unreachable (and re-mint on every edit).
                        const uint64_t keep = existing.id;
                        existing = std::move(rule);  // upsert
                        existing.id = keep;

                        rate_limit_snapshot_ =
                            std::make_shared<std::vector<RateLimitRule>>(
                                rate_limits_);

                        StagePersistLocked();
                        upserted = true;
                        applied = true;
                        break;
                    }
                }

                if (!upserted) {
                    // batch89: only a NEW mac grows the collection, so only a
                    // NEW mac can be refused by the cap. Deciding this outside
                    // the lock required callers to re-implement this scan.
                    if (rate_limits_.size() <
                        ::vgww::core::limits::kMaxRateLimits) {
                        // P82: process-unique identity.
                        rule.id = MintRuleIdLocked();
                        rate_limits_.push_back(std::move(rule));

                        rate_limit_snapshot_ =
                            std::make_shared<std::vector<RateLimitRule>>(
                                rate_limits_);

                        StagePersistLocked();
                        applied = true;
                    }
                }
            }
            if (applied) {
                FlushPersist();
            }
            return applied;
        }

        bool RuleStore::ReplaceRateLimitChecked(const std::string& old_mac,
                                                RateLimitRule rule) {
            // Mirrors SetRateLimitChecked's own validity contract: at least one
            // direction must be capped, otherwise the "rule" throttles nobody.
            if (0 == rule.uplink_kbps && 0 == rule.downlink_kbps) {
                return false;
            }
            bool applied = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);

                // Does the NEW mac already own a slot? If yes this is an
                // upsert and never grows the collection. If no, a free slot is
                // required - the same rule SetRateLimitChecked applies.
                bool target_exists = false;
                for (const auto& existing : rate_limits_) {
                    if (0 == _stricmp(existing.mac.c_str(), rule.mac.c_str())) {
                        target_exists = true;
                        break;
                    }
                }
                // Removing old_mac frees its slot, so a re-key at the cap is
                // allowed as long as old_mac is really present and different.
                const bool frees_a_slot =
                    !old_mac.empty() &&
                    0 != _stricmp(old_mac.c_str(), rule.mac.c_str()) &&
                    [this, &old_mac] {
                        for (const auto& existing : rate_limits_) {
                            if (0 == _stricmp(existing.mac.c_str(),
                                              old_mac.c_str())) {
                                return true;
                            }
                        }
                        return false;
                    }();

                if (!target_exists && !frees_a_slot &&
                    rate_limits_.size() >=
                        ::vgww::core::limits::kMaxRateLimits) {
                    return false;  // would overrun the cap: change NOTHING
                }

                // From here on the operation always completes: the cap was
                // checked above, so no partial write is possible.
                if (frees_a_slot) {
                    for (auto it = rate_limits_.begin();
                         it != rate_limits_.end(); ++it) {
                        if (0 == _stricmp(it->mac.c_str(), old_mac.c_str())) {
                            // P82: a MAC change deletes the old rule, so its
                            // identity is tombstoned. At the ceiling the whole
                            // change is refused - a rename is a deletion too,
                            // and dropping the tombstone would let a concurrent
                            // writer resurrect the old rule.
                            if (!AddTombstoneLocked(it->id)) {
                                return false;
                            }
                            rate_limits_.erase(it);
                            break;
                        }
                    }
                }
                bool upserted = false;
                for (auto& existing : rate_limits_) {
                    if (0 == _stricmp(existing.mac.c_str(), rule.mac.c_str())) {
                        // P82: an upsert keeps the identity it already has.
                        const uint64_t keep = existing.id;
                        existing = std::move(rule);
                        existing.id = keep;
                        upserted = true;
                        break;
                    }
                }
                if (!upserted) {
                    // P82: the new entry gets a fresh process-unique id.
                    rule.id = MintRuleIdLocked();
                    rate_limits_.push_back(std::move(rule));
                }
                rate_limit_snapshot_ =
                    std::make_shared<std::vector<RateLimitRule>>(rate_limits_);
                StagePersistLocked();
                applied = true;
            }
            if (applied) {
                FlushPersist();
            }
            return applied;
        }

        bool RuleStore::RemoveRateLimit(const std::string& mac) {
            bool ignored = false;
            return RemoveRateLimit(mac, ignored);
        }

        bool RuleStore::RemoveRateLimit(const std::string& mac, bool& refused) {
            refused = false;
            bool changed = false;
            {
                std::lock_guard<std::mutex> lock(mutex_);

                for (size_t i = 0; i < rate_limits_.size(); ++i) {
                    if (0 == _stricmp(rate_limits_[i].mac.c_str(),
                                      mac.c_str())) {
                        // P82: durable tombstone; refused whole at the ceiling.
                        if (!AddTombstoneLocked(rate_limits_[i].id)) {
                            refused = true;
                            return false;
                        }
                        rate_limits_.erase(rate_limits_.begin() +
                                           static_cast<ptrdiff_t>(i));

                        rate_limit_snapshot_ =
                            std::make_shared<std::vector<RateLimitRule>>(
                                rate_limits_);

                        StagePersistLocked();
                        changed = true;
                        break;
                    }
                }
            }
            if (changed) {
                FlushPersist();
            }
            return changed;
        }

        std::shared_ptr<const std::vector<RateLimitRule>>
        RuleStore::RateLimitSnapshot() const {
            std::lock_guard<std::mutex> lock(mutex_);
            return rate_limit_snapshot_;
        }

        /// P279: RAII holder for the entry point's Config mutex.
        ///
        /// The route handlers outlive RegisterApiLive (the server keeps them
        /// for the listener's lifetime), so they must capture the shared_ptr
        /// by value and take the lock inside the call. A null pointer means
        /// the harness owns an immutable config (the unit tests), which is the
        /// legacy single-threaded assumption.
        ///
        /// Why every Config reader needs this: the entry point swaps the whole
        /// Config object on a live apply and rebuilds config.dhcp /
        /// ipv6.dhcpv6.static_bindings from the runtime store, both under this
        /// mutex (main.cpp apply_config_live and on_binding_changed). HTTP
        /// handlers run on the server's connection workers, so an unlocked GET
        /// walked a vector while another worker replaced it.
        struct ConfigLock final {
            explicit ConfigLock(const std::shared_ptr<std::mutex>& mutex)
                : owner(mutex) {
                if (owner != nullptr) lock = std::unique_lock<std::mutex>(*owner);
            }

            std::shared_ptr<std::mutex> owner;
            std::unique_lock<std::mutex> lock;
        };

        void SetConfigSavePreLockHookForTest(
            std::function<void(const std::string&)> hook) {
            std::lock_guard<std::mutex> lock(g_config_save_prelock_mutex);
            g_config_save_prelock_hook = std::move(hook);
        }

        void RegisterApiLive(HttpServer& server,
                     runtime::Dataplane& dataplane,
                     const core::Config& config,
                     const std::string& config_path,
                     std::shared_ptr<AuthTokenState> auth_token,
                     ConsoleTextProvider console_provider,
                     RepairRequester repair_requester,
                     AutostartSetter autostart_setter,
                     AuditLog audit_log,
                     ConfigApplier config_applier,
                     std::shared_ptr<ConfigApplyStatus> apply_status,
                     ConsoleDroppedProvider console_dropped,
                     AutostartGetter autostart_getter,
                     BindingChangedHook binding_changed,
                     ConfigMutex config_mutex) {
            // Persist rules next to the config so port-maps/bans/rate-limits
            // survive process restarts.
            {
                // batch34o: a corrupt rules file must be VISIBLE at startup.
                // It used to be swallowed and the process ran with zero rules
                // while the file still looked authoritative; the first rule
                // change then overwrote it. Report it on stderr (the operator's
                // only channel before the API is up) and keep serving with the
                // rules that could be read.
                std::string rules_error;
                const std::string rules_path =
                    config_path.empty() ? std::string{}
                                        : config_path + ".rules.json";
                if (!RuleStore::Instance().AttachFileChecked(rules_path,
                                                             rules_error)) {
                    std::fprintf(stderr, "[vgww] %s\n", rules_error.c_str());
                }
                const size_t dropped =
                    RuleStore::Instance().DiscardedOnLastLoad();
                if (0 != dropped) {
                    std::fprintf(stderr,
                                 "[vgww] %zu rule(s) (port-forward, ban or "
                                 "rate-limit) in %s were invalid and were "
                                 "skipped\n",
                                 dropped, rules_path.c_str());
                }
            }
            // Token auth for mutating calls (industrial default: a router
            // must not let every LAN device rewrite its configuration). The
            // caller may pass a generated default when the config left the
            // token empty.
            //
            // batch37s (user: settings must apply immediately): the credential
            // is LIVE. A settings save can rotate/clear it while the server is
            // running, so the guard reads a thread-safe snapshot per request
            // instead of capturing the startup value.
            //
            // batch22 B4 fix: the two PRIVILEGED routes must distinguish
            // "no credential is configured" (403) from "the credential is
            // wrong" (401). The caller's generated default would make the
            // global guard answer 401 for an empty config, hiding the real
            // condition, so the guard passes those two paths through and the
            // endpoints run the full check themselves. Every other route keeps
            // exactly the previous behaviour.
            const auto is_privileged_path = [](const Request& request) {
                return request.path == "/api/repair-driver" ||
                       request.path == "/api/autostart";
            };
            auto audit = [audit_log](const std::string& line) {
                if (audit_log) audit_log(line);
            };
            // P125: an authentication refusal used to leave no audit line -
            // only the HTTP 401/403. The ring is the operator's durable
            // record of who tried to change the router, so a refused
            // credential must be visible there too. The global write guard
            // answers before any route handler runs, so the audit callback
            // must be reachable from the guard itself.
            if (auth_token != nullptr) {
                server.SetWriteGuard(
                    [auth_token, is_privileged_path,
                     audit_log](const Request& request) -> Response {
                        Response pass = Response::Json("{\"ok\":true}");
                        pass.status = 200;
                        if (is_privileged_path(request)) {
                            // Auth is decided inside the endpoint (403/401).
                            return pass;
                        }
                        const AuthTokenSnapshot state = auth_token->Get();
                        if (state.token.empty()) {
                            return pass;  // no credential configured
                        }
                        static constexpr char kHeader[] = "x-auth-token";
                        const auto it = request.headers.find(kHeader);
                        bool ok = request.headers.end() != it &&
                                  ConstantTimeEquals(it->second, state.token);
                        if (!ok) {
                            // Also accept the standard Bearer form.
                            const auto auth =
                                request.headers.find("authorization");
                            ok = request.headers.end() != auth &&
                                 auth->second.size() == 7 + state.token.size() &&
                                 0 == auth->second.compare(0, 7, "Bearer ") &&
                                 ConstantTimeEquals(
                                     auth->second.substr(7), state.token);
                        }
                        if (!ok) {
                            if (audit_log) {
                                audit_log(
                                    "request refused (unauthorized: "
                                    "invalid token)");
                            }
                            return Response::Error(401, "unauthorized");
                        }
                        return pass;
                    });
            }
            // P148 P2-5: reads skipped the token check entirely, so a listener
            // the operator pointed at the LAN (web.bind = 0.0.0.0 / a LAN IP)
            // served /api/config (bind/port, DHCP pools, static bindings),
            // /api/console, /api/status and the rule lists to any neighbour
            // with no credential. A loopback listener stays open on purpose
            // (only the operator's own machine can reach it, and the page has
            // to paint before a token exists), so this guard is registered
            // unconditionally and HttpServer::Dispatch consults it ONLY while
            // the live listener is bound off-loopback (classified in Start()
            // from the socket itself). That keeps a live re-apply honest: a
            // settings save that moves the bind from 127.0.0.1 to the LAN
            // starts gating reads without re-registering the API.
            //
            // Refusals are deliberately NOT audited: the page polls
            // /api/status every 2 s, so one unauthenticated tab would flush
            // the ring - and the ring is itself a read route.
            server.SetReadGuard([auth_token](const Request& request) -> Response {
                // D1: the WebUI token lives in the page's localStorage and can
                // only be entered FROM that page. Gating the static/embedded
                // assets would 401 `/` and `/index.html` on a LAN-IP visit, so
                // the operator could never reach the token input (chicken and
                // egg). Every sensitive value the page shows comes from a
                // /api/* data route, and the HTML itself carries no token, so
                // let everything outside /api/ through and gate only data.
                // Use "/api/" (with the slash) so a bare "/api" is not treated
                // as a data route and accidentally opened.
                if (request.path.rfind("/api/", 0) != 0) {
                    return Response::Json("{\"ok\":true}");
                }
                const AuthTokenSnapshot state =
                    auth_token != nullptr ? auth_token->Get()
                                          : AuthTokenSnapshot{};
                if (!state.configured || state.token.empty()) {
                    return Response::Error(403, "forbidden");
                }
                static constexpr char kHeader[] = "x-auth-token";
                const auto it = request.headers.find(kHeader);
                bool ok = request.headers.end() != it &&
                          ConstantTimeEquals(it->second, state.token);
                if (!ok) {
                    const auto auth = request.headers.find("authorization");
                    ok = request.headers.end() != auth &&
                         auth->second.size() == 7 + state.token.size() &&
                         0 == auth->second.compare(0, 7, "Bearer ") &&
                         ConstantTimeEquals(auth->second.substr(7),
                                            state.token);
                }
                if (!ok) {
                    return Response::Error(401, "unauthorized");
                }
                return Response::Json("{\"ok\":true}");
            });
            // batch207: read-only credential probe. The WebUI must answer "is
            // this token right?" BEFORE it stores the token and reports
            // success, but every GET route is deliberately unauthenticated
            // (the page has to load before any token is known), so a GET
            // proves nothing; and POST /api/config is a FULL REPLACEMENT, so
            // probing with it would rewrite the configuration as a side
            // effect. This route exists only to be refused: the write guard
            // above answers before any handler runs, so a wrong token is 401
            // here with no state touched, and the handler body below is
            // reached only when the credential is already accepted (or none
            // is configured, the same pass-through every write route has).
            server.Route("POST", "/api/auth/verify",
                         [](const Request&) {
                             return Response::Json("{\"ok\":true}");
                         });
            server.Route("GET", "/api/status",
                         [&dataplane, &config, &server,
                          config_mutex](const Request&) {
                             const ConfigLock config_lock(config_mutex);
                             const auto& stats = dataplane.GetStats();
                             const auto portmap = dataplane.GetPortmapStats();
                             const auto binding = dataplane.GetAdapterBinding();
                             std::ostringstream json;
                             json << "{\"gateway\":{\"ip\":\""
                                  << IpToString(config.gateway.ipv4)
                                  << "\",\"ipv6\":" << (config.ipv6.enabled
                                                             ? "true"
                                                             : "false")
                                  << "},\"stats\":{\"rx_frames\":"
                                  << stats.rx_frames.load()
                                  << ",\"tx_frames\":" << stats.tx_frames.load()
                                  << ",\"tcp_accepted\":"
                                  << stats.tcp_accepted.load()
                                  << ",\"arp_replies\":"
                                  << stats.arp_replies.load()
                                  << ",\"icmp_replies\":"
                                  << stats.icmp_replies.load()
                                  << ",\"mac_misses\":"
                                  << stats.mac_misses.load()
                                  << ",\"rate_limited\":"
                                  << stats.rate_limited.load()
                                  << ",\"rx_dropped\":" << stats.rx_dropped.load()
                                  // P263: a policy refusal (ban hit, foreign
                                  // VLAN, bridge refusal) is a working rule,
                                  // not a saturated ring - the two need
                                  // opposite operator responses, so they are
                                  // separate fields.
                                  << ",\"policy_dropped\":"
                                  << stats.policy_dropped.load()
                                  // P3-10: the per-window rate table refuses
                                  // new source MACs once saturated (one /20
                                  // scan hits it 4096 keys/s). The counter is
                                  // non-zero exactly when an operator needs to
                                  // see it; it was never on any status surface.
                                  << ",\"rate_table_dropped\":"
                                  << stats.rate_table_dropped.load()
                                  << ",\"host_passthrough\":"
                                  << stats.host_passthrough.load()
                                  << ",\"rx_vlan_frames\":"
                                  << stats.rx_vlan_frames.load()
                                  << ",\"tx_vlan_frames\":"
                                  << stats.tx_vlan_frames.load()
                                  // P145-D: echo replies refused because the
                                  // frame cannot fit the effective send cap
                                  // (VLAN-tagged). Distinct from
                                  // icmp_replies, which stays truthful.
                                  << ",\"icmp_too_big\":"
                                  << stats.icmp_too_big.load()
                                  // The ICMP relay tag pool and the driver send
                                  // path were the two counters the data plane
                                  // kept but no reader consumed: a saturated tag
                                  // pool silently stopped answering pings, and a
                                  // failing send IOCTL dropped every frame in
                                  // the batch with no trace anywhere.
                                  << ",\"icmp_tag_exhausted\":"
                                  << stats.icmp_tag_exhausted.load()
                                  << ",\"portmap_send_dropped\":"
                                  << stats.portmap_send_dropped.load()
                                  << ",\"tx_send_failed_frames\":"
                                  << stats.tx_send_failed_frames.load()
                                  // batch128: capacity-boundary faults the
                                  // native UI surfaces (bridge page) but the
                                  // WebUI status poll never carried.
                                  << ",\"udp_flow_evictions\":"
                                  << dataplane.UdpFlowEvictions()
                                  // Firewall counters: an exception swallowed
                                  // per event (one dial/connection lost, the
                                  // thread lives) and the fatal-escape count.
                                  << ",\"thread_errors\":"
                                  << stats.thread_errors.load()
                                  << ",\"handler_errors\":"
                                  << stats.handler_errors.load()
                                  // P206: a SYN accepted by the stack but REFUSED
                                  // here because the worker's pending-accept
                                  // backlog hit kMaxPendingAccepts. The refusal
                                  // is correct (it bounds a SYN flood) but it
                                  // used to leave no trace anywhere.
                                   << ",\"tcp_accept_rejected\":"
                                   << stats.tcp_accept_rejected.load()
                                   // P210: an accepted NAT flow whose upstream
                                   // dial failed (refused/unreachable/timeout)
                                   // and was RST. Distinct from the accept-side
                                   // refusal above: this one got past the
                                   // backlog, then could not reach the target.
                                   << ",\"tcp_dial_failed\":"
                                   << stats.tcp_dial_failed.load()
                                   // P212: an echo reply whose tag was consumed
                                   // (ours) but which could not be rebuilt for
                                   // the client. Distinct from the normal
                                   // unknown-tag early return.
                                   << ",\"icmp_reply_build_failed\":"
                                   << stats.icmp_reply_build_failed.load()
                                   // P213: relay send-side losses (a dead UDP
                                   // socket mid-flow, a raw ICMP socket that
                                   // stopped sending).
                                   << ",\"udp_relay_send_failures\":"
                                   << dataplane.UdpRelaySendFailures()
                                   << ",\"icmp_relay_send_failures\":"
                                   << dataplane.IcmpRelaySendFailures()
                                  // batch129: the failure TEXT was native-UI-only
                                  // (UiSnapshot); the WebUI had counters but no
                                  // reason. Empty when healthy.
                                  << "},\"dataplane_error\":\""
                                  << JsonEscaped(dataplane.LastError())
                                  << "\",\"bridge_error\":\""
                                  << JsonEscaped(dataplane.GetBridgeError())
                                  // batch130: runtime state and the adapter the
                                  // plane actually bound were native-UI-only;
                                  // the WebUI could not tell "stopped" from
                                  // "running with no adapter".
                                  << "\",\"dataplane_running\":"
                                  << (dataplane.IsRunning() ? "true"
                                                            : "false")
                                  << ",\"dhcp_active\":"
                                  << (dataplane.DhcpActive() ? "true"
                                                             : "false")
                                  << ",\"dhcp6_active\":"
                                  << (dataplane.Dhcp6Active() ? "true"
                                                              : "false")
                                  // P248: StopPersistFailed() is a GLOBAL
                                  // verdict ("v4 and/or v6", dataplane.h:519-
                                  // 523): the last Stop() lost a lease document.
                                  // It lived only inside the dhcp object, so the
                                  // v6 half had no way to read it and no web
                                  // consumer read it at all. Published at the top
                                  // level (where the runtime state lives) and kept
                                  // in dhcp for existing consumers.
                                  << ",\"stop_persist_failed\":"
                                  << (dataplane.StopPersistFailed() ? "true"
                                                                    : "false")
                                  // P324: the Web leases page renders BOTH
                                  // families at once, so one hint line serves
                                  // them - without the split it can only say
                                  // "a lease file was lost", not which table.
                                  << ",\"stop_persist_failed4\":"
                                  << (dataplane.StopPersistFailed4() ? "true"
                                                                     : "false")
                                  << ",\"stop_persist_failed6\":"
                                  << (dataplane.StopPersistFailed6() ? "true"
                                                                     : "false")
                                  << ",\"adapter_name\":\""
                                  << JsonEscaped(binding.friendly_name)
                                  << "\",\"adapter_link_up\":"
                                  << ((binding.is_up &&
                                       binding.media_connected)
                                          ? "true"
                                          : "false")
                                  // P231: the adapter the plane bound is the
                                  // first thing an operator needs when the
                                  // gateway looks idle, and /api/status only
                                  // carried its NAME. The native dashboard line
                                  // reads "adapter · ethernet · ip/prefix ·
                                  // v6"; those fields were never published, so
                                  // the Web console could not reproduce even
                                  // half of that sentence.
                                  << ",\"adapter_ipv4\":["
                                  << JsonIpv4List(binding.ipv4)
                                  << "],\"adapter_ipv6\":["
                                  << JsonStringList(binding.ipv6)
                                  << "],\"adapter_if_type\":"
                                  << binding.if_type
                                  << ",\"portmap_health\":{\"accepted\":"
                                  << portmap.accepted
                                  << ",\"dial_failed\":" << portmap.dial_failed
                                  << ",\"accept_errors\":"
                                  << portmap.accept_errors
                                  << ",\"bind_failed\":" << portmap.bind_failed
                                  << ",\"handler_errors\":"
                                  << portmap.handler_errors
                                  << ",\"loop_errors\":" << portmap.loop_errors
                                  << ",\"rearm_errors\":"
                                  << portmap.rearm_errors
                                  << ",\"escaped_handler_errors\":"
                                  << portmap.escaped_handler_errors
                                   // P209: the two capacity refusals. A WAN
                                   // connection closed because the relay budget
                                   // was exhausted must be distinguishable from
                                   // a rule that simply forwards.
                                   << ",\"relay_cap_refused\":"
                                   << portmap.relay_cap_refused
                                   << ",\"rule_cap_refused\":"
                                   << portmap.rule_cap_refused
                                   // P257: `accepted` is cumulative and the
                                   // rules live in RuleStore, so without the
                                   // live count "3 rules exist" and "3
                                   // connections are forwarding" read the same.
                                   << ",\"live_relays\":" << portmap.live_relays
                                   // P257: relays the idle sweep reclaimed.
                                   // Rising with no live relays means clients
                                   // keep opening mappings and abandoning them.
                                   << ",\"idle_reaped\":"
                                   << portmap.idle_reaped
                                   // P229: the ports whose bind failed. The
                                   // native page names them (batch34f) so an
                                   // operator can tell WHICH rule is dead;
                                   // counting alone left that to guesswork.
                                   << ",\"failed_ports\":["
                                   << JsonPortList(portmap.failed_ports)
                                   << "]"
                                   << "},\"dhcp\":{\"leases\":"
                                   << dataplane.DhcpLeaseCount()
                                  // batch86: a paused writer is the visible
                                  // answer to "why do my changes disappear on
                                  // restart" - the lease file exists but could
                                  // not be read, so it is deliberately kept.
                                  << ",\"persistence_paused\":"
                                  << (dataplane.DhcpPersistBlocked() ? "true"
                                                                    : "false")
                                  // batch100: a failed periodic/stop snapshot
                                  // is a count, not a boolean - the operator
                                  // can tell "never written" from "paused".
                                  << ",\"persist_failures\":"
                                  << dataplane.DhcpPersistFailureCount()
                                  // batch101: the previous Stop could not
                                  // write the lease document (e.g. during a
                                  // live config apply); the leases it held are
                                  // gone, and this survives the restart.
                                  << ",\"stop_persist_failed\":"
                                  << (dataplane.StopPersistFailed() ? "true"
                                                                    : "false")
                                  // batch105: the v4 pool-exhaustion counter
                                  // was only visible in the native UI; the
                                  // status surface carries it like dhcp6 does.
                                  << ",\"pool_exhausted\":"
                                  << dataplane.DhcpPoolExhaustedCount()
                                  // batch119: lease entries dropped at load
                                  // (malformed / expired / outside LAN /
                                  // reserved / duplicate address) were silent.
                                  << ",\"leases_dropped\":"
                                  << dataplane.DhcpDroppedLeaseCount()
                                  // batch120: the document was corrupt and
                                  // preserved aside; mappings did not survive.
                                  << ",\"leases_corrupt\":"
                                  << (dataplane.DhcpLeaseFileCorrupt()
                                          ? "true"
                                          : "false")
                                  // batch121: frames refused by strict parse
                                  // validation were counted but never shown.
                                  << ",\"parse_rejected\":"
                                  << dataplane.DhcpParseRejectedCount()
                                  // batch128: rate-limited DHCP replies were
                                  // counted but only visible in the native UI.
                                  << ",\"rate_limit_resets\":"
                                  << dataplane.DhcpRateLimitResets()
                                  // batch152: this endpoint is the dashboard's
                                  // 2 s poll, so its body must stay O(1) in
                                  // size. The v6 lease LIST used to be embedded
                                  // here (formatted DUID + IPv6 text per lease,
                                  // bounded only by the configured pool) and no
                                  // consumer read it; it now lives on
                                  // GET /api/dhcp6/leases, beside the v4 list.
                                  // Only the counters remain.
                                  << "},\"dhcp6\":{\"leases6_count\":"
                                  << dataplane.Dhcp6LeaseCount()
                                  << ",\"persistence_paused\":"
                                  << (dataplane.Dhcp6PersistBlocked() ? "true"
                                                                     : "false")
                                  << ",\"persist_failures\":"
                                  << dataplane.Dhcp6PersistFailureCount()
                                  // batch104: v6 pool exhaustion had no
                                  // surface either; the client that got no
                                  // address left no trace.
                                  << ",\"pool_exhausted\":"
                                  << dataplane.Dhcp6PoolExhaustedCount()
                                  << ",\"leases_dropped\":"
                                  << dataplane.Dhcp6DroppedLeaseCount()
                                  << ",\"leases_corrupt\":"
                                  << (dataplane.Dhcp6LeaseFileCorrupt()
                                          ? "true"
                                          : "false")
                                  << ",\"parse_rejected\":"
                                  << dataplane.Dhcp6ParseRejectedCount()
                                  << ",\"bindings6_count\":"
                                  << dataplane.Dhcp6BindingCount()
                                   // batch128: v6 sibling of dhcp.rate_limit_resets.
                                   << ",\"rate_limit_resets\":"
                                   << dataplane.Dhcp6RateLimitResets()
                                   // P211: frames actually refused by that
                                   // budget (v4 counts its refusals too).
                                   << ",\"rate_limited_frames\":"
                                   << dataplane.Dhcp6RateLimitedFrames()
                                  // batch152: "bridge" is a TOP-LEVEL member.
                                  // It had drifted inside "dhcp6", so the
                                  // WebUI's st.bridge was undefined and the whole
                                  // Bridge page rendered blank - while the test,
                                  // which used a body-wide substring find, stayed
                                  // green.
                                  << "},\"bridge\":{\"enabled\":"
                                  << (config.bridge.enabled ? "true"
                                                            : "false")
                                   << ",\"upstream\":\""
                                   << JsonEscaped(config.bridge.upstream)
                                   << "\",\"downstream\":\""
                                   << JsonEscaped(config.bridge.downstream)
                                   << "\",\"mac_count\":"
                                   << dataplane.GetBridgeMacCount()
                                   // P234: the live count alone cannot answer "is
                                   // the table full, or is it configured small?".
                                   // The native bridge page pairs the two
                                   // (bridge_page.cpp:87/133), so the status
                                   // surface publishes the configured capacity
                                   // from the same config the /api/config row
                                   // uses. Built outside the chain (the
                                   // JsonIpv4List/JsonPortList pattern) - a
                                   // multi-line expression here drifts the
                                   // chain's indent and trips source-hygiene.
                                   << ",\"" << kBridgeCapacityKey << "\":"
                                   << config.bridge.mac_table_size
                                   << ",\"state\":\""
                                   << BridgeStateName(
                                         dataplane.GetBridgeState())
                                  // P247: the state alone says "failed" but not
                                  // WHY. The native UI pairs the two - a red
                                  // banner with LocalizeBridgeError(
                                  // bridge_error) (app.cpp:912-914) - while
                                  // the web console could only print the bare
                                  // word. Same reason, same object as state.
                                   << "\",\"error\":\""
                                   << JsonEscaped(dataplane.GetBridgeError())
                                  // batch128: bridge MAC-table evictions and
                                  // flood-guard neighbour rejections were
                                  // native-UI-only surfaces.
                                  << "\",\"mac_evictions\":"
                                  << dataplane.GetBridgeMacEvictions()
                                  << ",\"neighbor_rejections\":"
                                  << dataplane.GetNeighborRejections()
                                  // P210: frames the bridge decided to forward
                                  // but could not send (send failure, or the
                                  // control queue over its cap). Counted with
                                  // no reader until now.
                                  << ",\"dropped_frames\":"
                                  << dataplane.GetBridgeDroppedFrames()
                                  << "},\"web\":{\"handler_errors\":"
                                  << server.HandlerErrors()
                                  << ",\"rearm_errors\":" << server.RearmErrors()
                                  << ",\"escaped_handler_errors\":"
                                  << server.EscapedHandlerErrors()
                                  // batch86: rule-file persistence health:
                                  // blocked = the file exists but could not be
                                  // read, so writes are paused (the file is
                                  // never overwritten in that state).
                                  << "},\"rules\":{\"persist_failures\":"
                                  << RuleStore::Instance().PersistFailureCount()
                                  << ",\"persist_blocked\":"
                                  << (RuleStore::Instance().PersistBlocked()
                                          ? "true"
                                          : "false")
                                  << ",\"recoveries\":"
                                  << RuleStore::Instance().RecoveryCount()
                                  << ",\"discarded\":"
                                  << RuleStore::Instance().DiscardedOnLastLoad()
                                  << "}}";
                             return Response::Json(json.str());
                         });

            server.Route("GET", "/api/clients",
                         [&dataplane](const Request&) {
                             const auto clients = dataplane.ClientRates();
                             std::ostringstream json;
                             json << "{\"clients\":[";
                             for (size_t i = 0; i < clients.size(); ++i) {
                                 if (i != 0) {
                                     json << ",";
                                 }
                                 const auto& c = clients[i];
                                 char mac[18];
                                 std::snprintf(mac, sizeof(mac),
                                               "%02X:%02X:%02X:%02X:%02X:%02X",
                                               c.mac[0], c.mac[1], c.mac[2],
                                               c.mac[3], c.mac[4], c.mac[5]);
                                 json << "{\"ip\":\"" << JsonIp(c.ip)
                                      << "\",\"mac\":\"" << mac
                                      << "\",\"up_bps\":" << c.up_bps
                                      << ",\"down_bps\":" << c.down_bps
                                      << ",\"last_seen_s\":" << c.last_seen_s
                                      << ",\"lan\":" << (c.lan ? "true"
                                                               : "false")
                                      << "}";
                             }
                             json << "]}";
                             return Response::Json(json.str());
                         });

            // batch22 B4: privileged operations. Policy:
            //   * a privileged call with NO configured token is refused with 403
            //     (never expose driver repair / startup changes to a LAN that
            //     has no credential), instead of relying on the write guard;
            //   * a wrong/missing token is 401 (handled by the global write
            //     guard installed above because auth_token is non-empty);
            //   * a repair already in flight is 409.
            // batch22 B4 fix: full auth for the privileged routes.
            //   403 = the operator never configured a token (privileged
            //         operations stay refused - we do NOT invent a credential),
            //   401 = a credential exists but the request did not carry it.
            const auto privileged_denied =
                [auth_token, audit](const Request& request)
                -> std::optional<Response> {
                const AuthTokenSnapshot state =
                    auth_token != nullptr ? auth_token->Get()
                                          : AuthTokenSnapshot{};
                if (!state.configured) {
                    audit("request refused (forbidden: no credential "
                          "configured)");
                    return Response::Error(403, "forbidden");
                }
                std::string provided;
                if (const auto it = request.headers.find("x-auth-token");
                    it != request.headers.end()) {
                    provided = it->second;
                } else if (const auto auth =
                               request.headers.find("authorization");
                           auth != request.headers.end()) {
                    const std::string& value = auth->second;
                    if (value.size() >= 7 &&
                        value.compare(0, 7, "Bearer ") == 0) {
                        provided = value.substr(7);
                    }
                }
                if (!ConstantTimeEquals(provided, state.token)) {
                    audit("request refused (unauthorized: invalid token)");
                    return Response::Error(401, "unauthorized");
                }
                return std::nullopt;
            };
            auto repair_pending_until =
                std::make_shared<std::atomic<std::int64_t>>(0);  // steady ms
            server.Route(
                "POST", "/api/repair-driver",
                [privileged_denied, repair_requester, repair_pending_until,
                 audit](const Request& request) {
                    if (const auto denied = privileged_denied(request)) {
                        return *denied;  // 403 no credential / 401 wrong token
                    }
                    if (!repair_requester) {
                        audit("repair-driver refused (unavailable)");
                        return Response::Error(503, "unavailable");
                    }
                    const std::int64_t now = static_cast<std::int64_t>(
                        std::chrono::duration_cast<std::chrono::milliseconds>(
                            std::chrono::steady_clock::now().time_since_epoch())
                            .count());
                    const std::int64_t until =
                        repair_pending_until->load(std::memory_order_acquire);
                    if (until > now) {
                        audit("repair-driver refused (busy)");
                        return Response::Error(409, "busy");
                    }
                    // 60 s guard window: a second call while the first repair is
                    // still running (UAC prompt / driver restart) is refused.
                    repair_pending_until->store(now + 60000,
                                                std::memory_order_release);
                    if (!repair_requester()) {
                        repair_pending_until->store(0, std::memory_order_release);
                        audit("repair-driver refused (busy)");
                        return Response::Error(409, "busy");
                    }
                    audit("repair-driver requested");
                    return Response::Json("{\"requested\":true}");
                });
            // P146 D7: the console's "Start with Windows" checkbox had no way
            // to learn the registry state - only POST existed, so a machine
            // that already started VGWW at logon still showed an unchecked
            // box. The read is a plain GET like every other read route (the
            // page must be able to paint before a token is configured); it
            // answers the value the OS holds, not a cached wish. It must NOT
            // go through the setter: writing the current value to read it back
            // would be a needless registry write (and, at `false`, would
            // actually disable autostart).
            server.Route(
                "GET", "/api/autostart",
                [autostart_getter](const Request& /*request*/) {
                    if (!autostart_getter) {
                        return Response::Error(503, "unavailable");
                    }
                    std::ostringstream out;
                    out << "{\"enabled\":"
                        << (autostart_getter() ? "true" : "false") << "}";
                    return Response::Json(out.str());
                });
            server.Route(
                "POST", "/api/autostart",
                [privileged_denied, autostart_setter, audit](
                    const Request& request) {
                    if (const auto denied = privileged_denied(request)) {
                        return *denied;  // 403 no credential / 401 wrong token
                    }
                    if (!autostart_setter) {
                        audit("autostart refused (unavailable)");
                        return Response::Error(503, "unavailable");
                    }
                    const std::size_t key = FindJsonKeyOutsideStrings(request.body,
                                                      "\"enabled\"");
                    if (key == std::string::npos) {
                        audit("autostart rejected (enabled required)");
                        return Response::Error(400, "enabled required");
                    }
                    // F1: this hand-rolled reader is the only key lookup that
                    // resolved a repeated name instead of refusing it. RFC 8259 4
                    // leaves duplicates undefined; a last-wins proxy would act on
                    // a different value than the setter here. Match the stance of
                    // JsonGetString/JsonGetNumber and refuse the second occurrence.
                    if (JsonKeyIsDuplicated(request.body, "\"enabled\"", key)) {
                        audit("autostart rejected (duplicate enabled key)");
                        return Response::Error(400, "invalid value");
                    }
                    const std::size_t colon =
                        request.body.find(':', key + 9);
                    if (colon == std::string::npos) {
                        audit("autostart rejected (enabled required)");
                        return Response::Error(400, "enabled required");
                    }
                    std::size_t v = colon + 1;
                    // P402: RFC 8259 2 whitespace is SP, TAB, LF and CR; the
                    // hand-rolled loop here accepted only SP/TAB, so a
                    // pretty-printed body ({"enabled":\ntrue}) was refused.
                    while (v < request.body.size() &&
                           IsJsonWhitespace(request.body[v])) {
                        ++v;
                    }
                    // P399: the boolean must END at a token boundary. A
                    // prefix compare accepted "truex", "truefalse" or "falsey"
                    // and drove the setter for a malformed request. RFC 8259
                    // 3: a literal is followed by whitespace or structural
                    // punctuation (,) (}) (]) (,) or end of input here.
                    bool want = false;
                    bool token_ok = false;
                    if (0 == request.body.compare(v, 4, "true")) {
                        want = true;
                        v += 4;
                        token_ok = true;
                    } else if (0 == request.body.compare(v, 5, "false")) {
                        want = false;
                        v += 5;
                        token_ok = true;
                    }
                    if (!token_ok ||
                        (v < request.body.size() &&
                         !IsJsonWhitespace(request.body[v]) &&
                         ',' != request.body[v] && '}' != request.body[v] &&
                         ']' != request.body[v])) {
                        audit("autostart rejected (enabled must be boolean)");
                        return Response::Error(400, "enabled must be boolean");
                    }
                    const bool actual = autostart_setter(want);
                    // P93: the audit line used to record the DESIRED state
                    // (`want`) while the response reports the ACTUAL state.
                    // The production setter ignores SetAutostart's return
                    // value and reads the registry back, so a failed write
                    // leaves `actual` at the old value: the ring claimed
                    // "autostart set 1" while the route answered
                    // {"enabled":false}. Record the outcome, not the wish.
                    if (actual == want) {
                        audit(std::string("autostart set ") +
                              (actual ? "1" : "0"));
                    } else {
                        audit(std::string("autostart set ") +
                              (actual ? "1" : "0") + " (NOT applied)");
                    }
                    std::ostringstream out;
                    out << "{\"enabled\":" << (actual ? "true" : "false") << "}";
                    return Response::Json(out.str());
                });

            // batch22 B1: read-only console ring snapshot. Two guarantees:
            //   1. token-shaped lines are filtered out (the capture ring can
            //      contain a pasted/echoed X-Auth-Token; never re-serve secrets
            //      over the LAN) - same policy as the native About page's "the
            //      token never reaches the snapshot";
            //   2. at most the last 2000 lines (bounded response).
            server.Route("GET", "/api/console",
                         [console_provider, console_dropped](const Request&) {
                             if (!console_provider) {
                                 return Response::Json(
                                     "{\"text\":\"\",\"count\":0,"
                                     "\"available\":false}");
                             }
                             std::string all = console_provider();
                             std::vector<std::string> kept;
                             std::size_t start = 0;
                             // batch208: `start <= all.size()` entered the
                             // loop once more after the final line, so an
                             // EMPTY snapshot produced one phantom empty line
                             // (count 1) and every snapshot ending in '\n'
                             // gained a trailing empty line. A line only
                             // exists when there is a byte at `start`.
                             while (start < all.size()) {
                                 const std::size_t nl = all.find('\n', start);
                                 const std::size_t end =
                                     (nl == std::string::npos) ? all.size()
                                                               : nl;
                                 std::string line = all.substr(start, end - start);
                                 if (!line.empty() &&
                                     line.back() == '\r') {
                                     line.pop_back();
                                 }
                                 // Case-insensitive "token" filter.
                                 std::string lower;
                                 lower.reserve(line.size());
                                 for (const char c : line) {
                                     lower.push_back(static_cast<char>(
                                         ::tolower(static_cast<unsigned char>(c))));
                                 }
                                 // batch208: credential SHAPES only (see
                                 // ConsoleLineLeaksCredential); the bare
                                 // words "token"/"x-auth" used to drop
                                 // legitimate diagnostics.
                                 if (!ConsoleLineLeaksCredential(lower)) {
                                     kept.push_back(line);
                                 }
                                 if (nl == std::string::npos) break;
                                 start = nl + 1;
                             }
                             const std::size_t kMaxLines = 2000;
                             const std::size_t from =
                                 kept.size() > kMaxLines ? kept.size() - kMaxLines
                                                         : 0;
                             std::string text;
                             for (std::size_t i = from; i < kept.size(); ++i) {
                                 if (!text.empty()) text += "\n";
                                 text += kept[i];
                             }
                             std::ostringstream out;
                             out << "{\"text\":\"" << JsonEscaped(text)
                                 << "\",\"count\":" << (kept.size() - from)
                                 << ",\"available\":true"
                                 // batch126: evicted lines are a silent loss
                                 // until the count is visible.
                                 << ",\"dropped\":"
                                 << (console_dropped ? console_dropped() : 0)
                                 << "}";
                             return Response::Json(out.str());
                         });

            // The system endpoint is registered once at boot, so a
            // steady-clock anchor taken here is the service uptime base for the
            // About page (the native one measures from controller start).
            const auto system_boot_time = std::chrono::steady_clock::now();
            server.Route("GET", "/api/system",
                         [system_boot_time, &dataplane,
                          config_path](const Request&) {
                             const auto s = dataplane.GetSystem();
                             const auto tp = dataplane.ThroughputBps();
                             std::ostringstream json;
                             json << "{\"proc\":{\"cpu_percent\":";
                             json.precision(1);
                             json << std::fixed << s.proc_cpu_percent
                                  << ",\"cores\":" << s.cpu_cores
                                  << ",\"ws_bytes\":" << s.proc_ws_bytes
                                  << ",\"virt_bytes\":" << s.proc_virt_bytes
                                  << "},\"throughput\":{\"up_bps\":"
                                  << tp.up_bps << ",\"down_bps\":"
                                  << tp.down_bps << "}";
                             // batch22 B5: the About page's identity rows.
                             // version mirrors CMake's `project(vgww VERSION
                             // 0.1.0)` (the same literal main's banner and the
                             // native About page show).
                             json << ",\"version\":\"0.1.0\"";
                             json << ",\"memory\":\""
                                  << JsonEscaped(core::MemoryBackendName()) << " "
                                  << JsonEscaped(core::MemoryBackendVersion())
                                  << "\"";
                             json << ",\"config_path\":\""
                                  << JsonEscaped(config_path) << "\"";
                             // batch43 (About parity): the native page shows
                             // uptime + driver state; the web page used to show
                             // a permanent dash for both because the API emitted
                             // neither field (comment said "no web-side source
                             // exists"). Uptime is the same steady-clock base
                             // the dashboard uses; driver state comes from the
                             // data plane's 1 s service-state cache.
                             // batch208: the cache replaced a per-request
                             // OpenSCManager/OpenService/QueryServiceStatus
                             // round-trip (4 SCM calls) on a route the
                             // dashboard polls every 2 s with only 2 workers.
                             const uint64_t uptime_s = static_cast<uint64_t>(
                                 std::chrono::duration_cast<std::chrono::seconds>(
                                     std::chrono::steady_clock::now() -
                                     system_boot_time)
                                     .count());
                             const bool driver_ok = s.ndisrd_service_running;
                             json << ",\"uptime_s\":" << uptime_s;
                             json << ",\"driver\":\""
                                  << (driver_ok ? "running" : "stopped") << "\"";
                             json << "}";
                             return Response::Json(json.str());
                         });

            server.Route(
                "GET", "/api/config", [&config, config_mutex](const Request&) {
                    // P279: see ConfigLock. This handler serializes the whole
                    // document, including the binding vectors the entry point
                    // rebuilds under the same mutex.
                    const ConfigLock config_lock(config_mutex);
                    // THE GET SCHEMA MUST MIRROR WHAT POST ACCEPTS: the UI
                    // reads this object, tweaks fields, and POSTs the whole
                    // thing back - POST is a full replacement. Any section
                    // omitted here is silently erased on the next save (e.g.
                    // mode/dhcp/ipv6.dhcpv6/bridge used to vanish the same
                    // way web.token would drop the auth token). No secrets
                    // go out: the token is deliberately absent.
                    std::ostringstream json;
                    json << "{\"mode\":\""
                         << (core::Mode::kMain == config.mode ? "main"
                                                              : "bypass")
                         << "\",\"adapter\":\"" << JsonEscaped(config.adapter)
                         << "\",\"gateway\":{\"ipv4\":\""
                         << IpToString(config.gateway.ipv4)
                         << "\",\"mask\":\""
                         << IpToString(config.gateway.mask)
                         << "\",\"mac\":\""
                         << core::FormatMac(config.gateway.mac) << "\"}";

                    // DHCPv4: pool/dns/static bindings round-trip so a
                    // full-replacement save never erases them.
                    json << ",\"dhcp\":{\"enabled\":"
                         << (config.dhcp.enabled ? "true" : "false");
                    if (0 != config.dhcp.pool_start &&
                        0 != config.dhcp.pool_end) {
                        json << ",\"pool\":[\""
                             << IpToString(config.dhcp.pool_start)
                             << "\",\"" << IpToString(config.dhcp.pool_end)
                             << "\"]";
                    }
                    json << ",\"lease_hours\":"
                         << (config.dhcp.lease_seconds / 3600u)
                         << ",\"dns\":[";
                    for (size_t i = 0; i < config.dhcp.dns.size(); ++i) {
                        if (i != 0) json << ",";
                        json << "\"" << IpToString(config.dhcp.dns[i])
                             << "\"";
                    }
                    json << "],\"static_bindings\":[";
                    for (size_t i = 0; i < config.dhcp.static_bindings.size();
                         ++i) {
                        if (i != 0) json << ",";
                        const auto& b = config.dhcp.static_bindings[i];
                        json << "{\"mac\":\"" << core::FormatMac(b.mac)
                             << "\",\"ip\":\"" << IpToString(b.ip) << "\"";
                        if (!b.hostname.empty()) {
                            json << ",\"hostname\":\""
                                 << JsonEscaped(b.hostname) << "\"";
                        }
                        json << "}";
                    }
                    json << "]}";

                    // batch22 H1: the native-only preferences must be part of
                    // the GET schema - the UI echoes the object back on save,
                    // so omitting them made every Web save reset the app
                    // language/scale to their defaults.
                    json << ",\"ui_language\":\"" << JsonEscaped(config.ui_language)
                         << "\"";
                    json << ",\"ui_scale\":\"" << JsonEscaped(config.ui_scale)
                         << "\"";
                    // batch22 A1: native appearance (dark|light|auto).
                    json << ",\"theme\":\"" << JsonEscaped(config.theme) << "\"";

                    json << ",\"ipv6\":{\"enabled\":"
                         << (config.ipv6.enabled ? "true" : "false");
                    {
                        asio::ip::address_v6::bytes_type p{};
                        std::copy(config.ipv6.ula_prefix.begin(),
                                  config.ipv6.ula_prefix.end(), p.begin());
                        json << ",\"ula_prefix\":\""
                             << asio::ip::make_address_v6(p).to_string()
                             << "\",\"prefix_len\":"
                             << static_cast<unsigned>(config.ipv6.prefix_len)
                             << ",\"ra_lifetime_s\":"
                             << config.ipv6.ra_lifetime_s << ",\"dns\":[";
                    }
                    // RDNSS servers: emit every configured address so the
                    // settings panel round-trips them (a missing section here
                    // would be silently erased by a full-replacement save).
                    for (size_t i = 0; i < config.ipv6.dns.size(); ++i) {
                        if (i != 0) json << ",";
                        asio::ip::address_v6::bytes_type d6{};
                        std::copy(config.ipv6.dns[i].begin(),
                                  config.ipv6.dns[i].end(), d6.begin());
                        json << "\""
                             << asio::ip::make_address_v6(d6).to_string()
                             << "\"";
                    }

                    // Stateful DHCPv6 (lease in seconds, matching the file
                    // schema and the settings panel control).
                    json << "],\"dhcpv6\":{\"enabled\":"
                         << (config.ipv6.dhcpv6.enabled ? "true" : "false")
                         << ",\"pool_start\":\"";
                    {
                        asio::ip::address_v6::bytes_type p6{};
                        std::copy(config.ipv6.dhcpv6.pool_start.begin(),
                                  config.ipv6.dhcpv6.pool_start.end(),
                                  p6.begin());
                        json << asio::ip::make_address_v6(p6).to_string()
                             << "\",\"pool_end\":\"";
                        std::copy(config.ipv6.dhcpv6.pool_end.begin(),
                                  config.ipv6.dhcpv6.pool_end.end(),
                                  p6.begin());
                        json << asio::ip::make_address_v6(p6).to_string()
                             << "\",\"lease_seconds\":"
                             << config.ipv6.dhcpv6.lease_seconds;
                    }
                    json << ",\"static_bindings\":[";
                    for (size_t i = 0;
                         i < config.ipv6.dhcpv6.static_bindings.size(); ++i) {
                        if (i != 0) json << ",";
                        const auto& b =
                            config.ipv6.dhcpv6.static_bindings[i];
                        json << "{\"duid\":\"";
                        static const char* kHex = "0123456789abcdef";
                        for (const uint8_t byte : b.duid) {
                            json << kHex[byte >> 4] << kHex[byte & 0x0F];
                        }
                        json << "\",\"ip\":\"";
                        asio::ip::address_v6::bytes_type bip{};
                        std::copy(b.ip.begin(), b.ip.end(), bip.begin());
                        json << asio::ip::make_address_v6(bip).to_string()
                             << "\"";
                        if (!b.hostname.empty()) {
                            json << ",\"hostname\":\""
                                 << JsonEscaped(b.hostname) << "\"";
                        }
                        json << "}";
                    }
                    // Close static_bindings + dhcpv6, then the ipv6 object
                    // (a missing brace made the whole document unparseable:
                    // the settings panel's JSON.parse would have blanked).
                    json << "]}";
                    json << "}";

                    json << ",\"perf\":{\"workers\":"
                         << config.perf.workers
                         << ",\"rx_batch\":" << config.perf.rx_batch
                         << ",\"max_conns\":" << config.perf.max_conns
                         << ",\"udp_flow_cap\":" << config.perf.udp_flow_cap
                         << ",\"ring_capacity\":"
                         << config.perf.ring_capacity
                         << ",\"dial_timeout_ms\":"
                         << config.perf.dial_timeout_ms
                         // batch206: rx_poll_ms was persisted and validated
                         // (Config::ToJsonString) but never emitted here, so the
                         // settings form loaded it as absent and a save wrote
                         // the default back over the operator value.
                         << ",\"rx_poll_ms\":" << config.perf.rx_poll_ms
                         // batch206: same contract gap for rx_flush_eager -
                         // Config::ToJsonString emits it,
                         // this GET did not, so a Web save silently reset an
                         // operator's `false` back to the default `true`.
                         << ",\"rx_flush_eager\":"
                         << (config.perf.rx_flush_eager ? "true" : "false")
                         // P147 P2-4: Config::ToJsonString persists
                         // web.enabled (Config::ToJsonString) but this GET never
                         // emitted it, and POST is a full replacement, so any
                         // Web save wrote the default `true` back over an
                         // operator's `false` and silently re-enabled the UI.
                         << "},\"web\":{\"enabled\":"
                         << (config.web.enabled ? "true" : "false")
                         << ",\"port\":" << config.web.port
                         << ",\"bind\":\"" << JsonEscaped(config.web.bind)
                         << "\"}";
                    if (config.vlan.enabled()) {
                        json << ",\"vlan\":{\"id\":"
                             << static_cast<unsigned>(config.vlan.id) << "}";
                    } else {
                        json << ",\"vlan\":{}";
                    }
                    json << ",\"bridge\":{\"enabled\":"
                         << (config.bridge.enabled ? "true" : "false")
                         << ",\"upstream\":\""
                         << JsonEscaped(config.bridge.upstream)
                         << "\",\"downstream\":\""
                         << JsonEscaped(config.bridge.downstream)
                         << "\",\"mac_table_size\":"
                         << config.bridge.mac_table_size << "}";
                    // P147 P1-7/P1-8: the port-forwarding accept-side bounds
                    // are persisted (Config::ToJsonString) and accepted by the
                    // loader, so the GET schema MUST echo them: POST is a full
                    // replacement, so an omitted section would reset an
                    // operator's tuned cap/timeout to the default on the next
                    // Web save (the same defect class as P2-4 for web.enabled).
                    json << ",\"portmap\":{\"max_relays\":"
                         << config.portmap.max_relays
                         << ",\"max_relays_per_rule\":"
                         << config.portmap.max_relays_per_rule
                         << ",\"idle_timeout_s\":"
                         << config.portmap.idle_timeout_s << "}}";
                    return Response::Json(json.str());
                });

            // batch38: the Web page polls this after POST /api/config to learn
            // the async apply's true outcome instead of trusting the "applied"
            // note unconditionally (a headless/UI apply can still fail on a
            // port conflict or an adapter error; the file was saved but the
            // live switch was rolled back).
            if (apply_status) {
                server.Route(
                    "GET", "/api/config/apply-status",
                    [apply_status](const Request&) {
                        const auto st = apply_status->Get();
                        std::ostringstream json;
                        json << "{\"attempt_id\":" << st.attempt_id
                             << ",\"completed_id\":" << st.completed_id
                             << ",\"ok\":" << (st.ok ? "true" : "false")
                             << ",\"error\":\"" << JsonEscaped(st.error) << "\"}";
                        return Response::Json(json.str());
                    });
            }

            server.Route("GET", "/api/portmap", [](const Request&) {
                std::ostringstream json;
                json << "[";
                bool first = true;
                for (const auto& rule : RuleStore::Instance().PortMaps()) {
                    if (!first) json << ",";
                    first = false;
                    // batch138: expose the stable identity so both clients can delete by
                    // id instead of by position (position shifts under a
                    // concurrent add and the user loses the wrong rule).
                    json << "{\"id\":\"" << rule.id << "\",\"proto\":\""
                         << JsonEscaped(rule.proto) << "\",\"wan_port\":"
                         << rule.wan_port << ",\"lan_ip\":\""
                         << JsonEscaped(rule.lan_ip) << "\",\"lan_port\":"
                         << rule.lan_port << "}";
                }
                json << "]";
                return Response::Json(json.str());
            });

            server.Route("POST", "/api/portmap", [audit](const Request& request) {
                PortMappingRule rule;
                rule.proto = "tcp";
                std::string value;
                // P401: presence is decided syntactically, like batch140's
                // replace_mac. JsonGetString returns false for a non-string
                // value, a malformed escape or a duplicate key, and the old
                // code read that as "field absent" and kept the default "tcp":
                // {"proto":123,...} created a TCP rule the caller never asked
                // for. Omitting proto still means the default tcp; a present
                // proto must parse.
                const bool proto_present = std::string::npos !=
                    FindJsonKeyOutsideStrings(request.body, "\"proto\"");
                const bool proto_ok =
                    JsonGetString(request.body, "proto", value);
                if (proto_present && !proto_ok) {
                    return Response::Error(400, "invalid proto");
                }
                if (proto_ok) {
                    rule.proto = value;
                }
                // The data plane only implements TCP forwarding: accepting any
                // other proto would store a rule that NEVER binds a WAN port
                // while reporting success - a plausible-but-broken fake.
                if ("tcp" != rule.proto) {
                    return Response::Error(
                        400, "only tcp port-forwarding is supported");
                }
                // P412: presence is probed syntactically (like P401/P411).
                // JsonGetString also returns false for a PRESENT non-string
                // ("lan_ip":123, null, true, a malformed escape, a repeated
                // key); the old code answered "lan_ip required" for a field
                // the caller did send. Absent -> required; present but
                // unparseable -> "invalid ip address" (the same token the
                // ParseIpv4 check below uses).
                if (std::string::npos ==
                    FindJsonKeyOutsideStrings(request.body, "\"lan_ip\"")) {
                    audit("portmap add rejected (lan_ip required)");
                    return Response::Error(400, "lan_ip required");
                }
                if (!JsonGetString(request.body, "lan_ip", value)) {
                    audit("portmap add rejected (invalid ip address)");
                    return Response::Error(400, "invalid ip address");
                }
                // The data plane dials host sockets via sscanf_s "%u.%u.%u.%u"
                // (portmap_manager.cpp); a non-IPv4 value would be stored as a
                // rule that can never connect - a plausible-but-broken fake.
                // Validate a strict dotted-quad here, at the API boundary.
                {
                    bool ok = false;
                    const uint32_t parsed = vgww::core::ParseIpv4(value, ok);
                    if (!ok) {
                        audit("portmap add rejected (invalid ip address)");
                        return Response::Error(400, "invalid ip address");
                    }
                    // batch140: store the CANONICAL spelling, exactly like the
                    // native form (portmap.cpp re-emits FormatIpv4(parsed)).
                    // ParseIpv4 accepts a leading-zero octet, so keeping the raw
                    // text made one address render as "192.168.001.050" in the
                    // web console and "192.168.1.50" in the native page (C9:
                    // one datum, one name). The data plane re-parses this text
                    // with sscanf_s when dialing, so the canonical form is what
                    // it would have resolved to anyway.
                    rule.lan_ip = vgww::core::FormatIpv4(parsed);
                }
                // P411: presence is decided syntactically, like P401's proto.
                // JsonGetNumber returns false for a present non-number
                // ("wan_port":"8080", null, true, 1.5, -1, an overflow) AND for
                // a repeated key, and the old code read every false return as
                // "field absent": the port stayed 0 and the answer blamed
                // "ports must be non-zero", pointing the operator at a zero
                // they never sent. The rate-limit sibling already probes its
                // numeric fields; the port pair now does the same. An OMITTED
                // field still means 0 ("ports must be non-zero"), and a
                // well-formed number outside [1, 65535] keeps "port out of
                // range".
                uint32_t number = 0;
                if (std::string::npos !=
                    FindJsonKeyOutsideStrings(request.body, "\"wan_port\"")) {
                    if (!JsonGetNumber(request.body, "wan_port", number)) {
                        audit("portmap add rejected (invalid port)");
                        return Response::Error(400, "invalid port");
                    }
                    if (number < 1 || number > 65535) {
                        audit("portmap add rejected (port out of range)");
                        return Response::Error(400, "port out of range");
                    }
                    rule.wan_port = static_cast<uint16_t>(number);
                }
                number = 0;
                if (std::string::npos !=
                    FindJsonKeyOutsideStrings(request.body, "\"lan_port\"")) {
                    if (!JsonGetNumber(request.body, "lan_port", number)) {
                        audit("portmap add rejected (invalid port)");
                        return Response::Error(400, "invalid port");
                    }
                    if (number < 1 || number > 65535) {
                        audit("portmap add rejected (port out of range)");
                        return Response::Error(400, "port out of range");
                    }
                    rule.lan_port = static_cast<uint16_t>(number);
                }
                if (0 == rule.wan_port || 0 == rule.lan_port) {
                    audit("portmap add rejected (ports must be non-zero)");
                    return Response::Error(400, "ports must be non-zero");
                }
                // ApplyRules keys acceptors by "proto:wan_port": a duplicate
                // WAN endpoint would silently shadow the earlier rule. The
                // pre-check below is a fast path; AddPortMap re-checks inside
                // its lock so concurrent web + UI writers cannot both slip a
                // duplicate through (U8).
                // batch128: one snapshot reused for the duplicate scan AND the
                // cap check; both are re-verified under AddPortMap's lock.
                const auto existing_rules = RuleStore::Instance().PortMaps();
                for (const auto& existing : existing_rules) {
                    if (existing.proto == rule.proto &&
                        existing.wan_port == rule.wan_port) {
                        audit(std::string("portmap add ") + rule.proto + ":" +
                              std::to_string(rule.wan_port) +
                              " failed (wan endpoint already mapped)");
                        return Response::Error(
                            400, "wan endpoint already mapped");
                    }
                }
                // Super-large guard: token-driven cap.
                if (RuleStore::Instance().PortMapCount() >= ::vgww::core::limits::kMaxPortMaps) {
                    audit(std::string("portmap add ") + rule.proto + ":" +
                          std::to_string(rule.wan_port) +
                          " failed (too many portmaps)");
                    return Response::Error(400, "too many portmaps");
                }
                const std::string line = "portmap add " + rule.proto + ":" +
                                          std::to_string(rule.wan_port) + " -> " +
                                          rule.lan_ip + ":" +
                                          std::to_string(rule.lan_port);
                if (!RuleStore::Instance().AddPortMap(std::move(rule))) {
                    audit(line + " failed (wan endpoint already mapped)");
                    return Response::Error(400, "wan endpoint already mapped");
                }
                AuditRuleChange(audit, line);
                return OkWithPersist();
            });

            server.Route("DELETE", "/api/portmap", [audit](const Request& request) {
                RuleStore& store = RuleStore::Instance();
                // batch138: id is the authoritative handle. A rule's POSITION
                // shifts whenever anything is added or removed, so a client
                // that rendered the list a moment ago could delete someone
                // else's rule. GET /api/portmap now emits id; index stays
                // supported for older clients but is checked and erased under
                // one lock (batch34d).
                if (const auto by_id = request.query.find("id");
                    request.query.end() != by_id) {
                    uint64_t id = 0;
                    if (!ParseListIndex(by_id->second, id) || 0 == id) {
                        audit("portmap delete rejected (invalid id)");
                        return Response::Error(400, "invalid id");
                    }
                    // P82: a removal refused because the tombstone store is
                    // full is a server-side failure (500), NOT a missing rule
                    // (404) - the caller must not read it as "already gone".
                    bool refused = false;
                    if (!store.RemovePortMapById(id, refused)) {
                        audit(std::string("portmap delete id=") +
                              std::to_string(id) +
                              (refused ? " failed (tombstone store full)"
                                       : " failed (no such id)"));
                        return Response::Error(
                            refused ? 500 : 404,
                            refused ? "rule tombstone store is full"
                                    : "no such id");
                    }
                    AuditRuleChange(audit, "portmap delete id=" + std::to_string(id));
                    return OkWithPersist();
                }
                const auto it = request.query.find("index");
                if (request.query.end() == it) {
                    audit("portmap delete rejected (index or id required)");
                    return Response::Error(400, "index or id required");
                }
                size_t index = 0;
                // batch108: see ParseListIndex - the old strtoull + "'\0' !=
                // *end" guard accepted an EMPTY value (consumed nothing, index
                // 0) and a leading '+', so "?index=" deleted the first rule.
                if (!ParseListIndex(it->second, index)) {
                    audit("portmap delete rejected (invalid index)");
                    return Response::Error(400, "invalid index");
                }
                // batch34d: one lock does the range check AND the erase. The
                // old two-step (size() then remove) let a concurrent add shift
                // the indices, so this request deleted a DIFFERENT rule.
                bool refused = false;
                if (!store.RemovePortMapChecked(index, refused)) {
                    audit(std::string("portmap delete index=") +
                          std::to_string(index) +
                          (refused ? " failed (tombstone store full)"
                                   : " failed (no such index)"));
                    return Response::Error(
                        refused ? 500 : 404,
                        refused ? "rule tombstone store is full"
                                : "no such index");
                }
                AuditRuleChange(audit, "portmap delete index=" +
                                std::to_string(index));
                return OkWithPersist();
            });

            server.Route("GET", "/api/bans", [](const Request&) {
                std::ostringstream json;
                json << "[";
                bool first = true;
                for (const auto& ban : RuleStore::Instance().Bans()) {
                    if (!first) json << ",";
                    first = false;
                    json << "{\"id\":\"" << ban.id << "\",\"kind\":\""
                         << JsonEscaped(ban.kind) << "\",\"value\":\""
                         << JsonEscaped(ban.value) << "\"}";
                }
                json << "]";
                return Response::Json(json.str());
            });

            server.Route("POST", "/api/bans", [audit](const Request& request) {
                BanEntry ban;
                // P412: presence is probed syntactically. A present
                // non-string kind or value ("kind":123, "value":null, a
                // malformed escape or a repeated key) used to answer "kind and
                // value required" - naming neither half and claiming a field
                // was missing when it was sent. Absent -> required; present
                // but unparseable -> "invalid kind" / "invalid value".
                if (std::string::npos ==
                        FindJsonKeyOutsideStrings(request.body, "\"kind\"") ||
                    std::string::npos ==
                        FindJsonKeyOutsideStrings(request.body, "\"value\"")) {
                    audit("ban add rejected (kind and value required)");
                    return Response::Error(400, "kind and value required");
                }
                if (!JsonGetString(request.body, "kind", ban.kind)) {
                    audit("ban add rejected (invalid kind)");
                    return Response::Error(400, "invalid kind");
                }
                if (!JsonGetString(request.body, "value", ban.value)) {
                    audit("ban add rejected (invalid value)");
                    return Response::Error(400, "invalid value");
                }
                // The data plane enforces exactly these two kinds; accepting a
                // "domain"/"dns" rule would silently no-op (fake privilege).
                if ("ip" != ban.kind && "mac" != ban.kind) {
                    audit("ban add rejected (kind must be ip or mac)");
                    return Response::Error(400, "kind must be ip or mac");
                }
                // Validate the value NOW so a malformed entry never enters the
                // store as a silent no-op rule.
                if ("ip" == ban.kind) {
                    // batch141: one canonical spelling, shared with the loader.
                    std::string canonical_ip;
                    if (!CanonicalBanIp(ban.value, canonical_ip)) {
                        audit("ban add rejected (invalid ip address)");
                        return Response::Error(400, "invalid ip address");
                    }
                    ban.value = std::move(canonical_ip);
                } else {
                    core::MacAddress m;
                    if (!core::ParseMac(ban.value, m)) {
                        audit("ban add rejected (invalid mac address)");
                        return Response::Error(400, "invalid mac address");
                    }
                    // P8: canonical UPPERCASE colon form (matches /api/clients
                    // and the UI) instead of the client's raw spelling.
                    ban.value = CanonicalMac(m);
                }
                // batch89: the cap check and the insert happen inside ONE lock
                // (AddBanChecked). The old route read Bans().size() out here,
                // so a concurrent UI/web writer could pass its own check and
                // overrun the cap between this read and the insert.
                const std::string line = "ban add " + ban.kind + " " + ban.value;
                if (!RuleStore::Instance().AddBanChecked(std::move(ban))) {
                    audit(line + " failed (firewall rule limit reached)");
                    return Response::Error(400, "too many bans");
                }
                AuditRuleChange(audit, line);
                return OkWithPersist();
            });

            server.Route("DELETE", "/api/bans", [audit](const Request& request) {
                RuleStore& store = RuleStore::Instance();
                // batch138: same id-first contract as /api/portmap.
                if (const auto by_id = request.query.find("id");
                    request.query.end() != by_id) {
                    uint64_t id = 0;
                    if (!ParseListIndex(by_id->second, id) || 0 == id) {
                        audit("ban delete rejected (invalid id)");
                        return Response::Error(400, "invalid id");
                    }
                    // P82: tombstone-full is a 500, not a 404.
                    bool refused = false;
                    if (!store.RemoveBanById(id, refused)) {
                        audit(std::string("ban delete id=") +
                              std::to_string(id) +
                              (refused ? " failed (tombstone store full)"
                                       : " failed (no such id)"));
                        return Response::Error(
                            refused ? 500 : 404,
                            refused ? "rule tombstone store is full"
                                    : "no such id");
                    }
                    AuditRuleChange(audit, "ban delete id=" + std::to_string(id));
                    return OkWithPersist();
                }
                const auto it = request.query.find("index");
                if (request.query.end() == it) {
                    audit("ban delete rejected (index or id required)");
                    return Response::Error(400, "index or id required");
                }
                // Mirror the portmap DELETE parsing: reject trailing junk so
                // "index=abc" cannot silently resolve to 0 and delete the
                // first ban - a plausible-but-broken fake success. batch108:
                // both routes now share ParseListIndex, because the old
                // hand-rolled guard here missed the empty and signed forms for
                // the exact reason it missed them there.
                size_t index = 0;
                if (!ParseListIndex(it->second, index)) {
                    audit("ban delete rejected (invalid index)");
                    return Response::Error(400, "invalid index");
                }
                // batch88: one lock does the range check AND the erase (same
                // fix batch34d applied to port-maps). The old two-step read
                // Bans().size() under lock #1 and then erased under lock #2, so
                // a concurrent delete could make the erase a silent no-op while
                // this route still answered {"ok":true}.
                bool refused = false;
                if (!store.RemoveBanChecked(index, refused)) {
                    audit(std::string("ban delete index=") +
                          std::to_string(index) +
                          (refused ? " failed (tombstone store full)"
                                   : " failed (no such index)"));
                    return Response::Error(
                        refused ? 500 : 404,
                        refused ? "rule tombstone store is full"
                                : "no such index");
                }
                AuditRuleChange(audit, "ban delete index=" + std::to_string(index));
                return OkWithPersist();
            });

            server.Route("GET", "/api/ratelimit", [](const Request&) {
                std::ostringstream json;
                json << "[";
                bool first = true;
                for (const auto& rule : RuleStore::Instance().RateLimits()) {
                    if (!first) json << ",";
                    first = false;
                    json << "{\"mac\":\"" << JsonEscaped(rule.mac)
                         << "\",\"uplink_kbps\":" << rule.uplink_kbps
                         << ",\"downlink_kbps\":" << rule.downlink_kbps << '}';
                }
                json << "]";
                return Response::Json(json.str());
            });

            server.Route("POST", "/api/ratelimit", [audit](const Request& request) {
                RateLimitRule rule;
                // P412: presence is probed syntactically (same rule as the
                // optional replace_mac below and P401/P411). A present
                // non-string mac used to answer "mac required".
                if (std::string::npos ==
                    FindJsonKeyOutsideStrings(request.body, "\"mac\"")) {
                    audit("ratelimit set rejected (mac required)");
                    return Response::Error(400, "mac required");
                }
                if (!JsonGetString(request.body, "mac", rule.mac)) {
                    audit("ratelimit set rejected (invalid mac address)");
                    return Response::Error(400, "invalid mac address");
                }
                // batch139: optional ""replace_mac"". When present the rule
                // keyed by that MAC is dropped in the SAME store transaction as
                // the new one is stored. The web console used to DELETE the old
                // rule and then POST the new one; either call could fail on its
                // own (400 too many ratelimits, network drop, another tab's
                // delete), leaving the client with NO cap at all - the exact
                // half-state the native UI stopped producing in batch136.
                std::string replace_mac;
                // batch140: PRESENCE is decided syntactically, not by the
                // parser's success. JsonGetString returns false for a non-string
                // value ("replace_mac": 123) and for an empty string, which the
                // old code read as "field absent" and then silently performed a
                // PLAIN ADD: the old rule survived and a second rule for the
                // new MAC appeared. RateLimiter::Allow takes the FIRST match, so
                // the stale cap stayed in force while the UI showed the new one
                // - the batch131 failure mode through a new door. Omitting the
                // field is the only way to mean "plain add"; if it is present it
                // must be a valid MAC.
                const bool replace_present =
                    std::string::npos !=
                    FindJsonKeyOutsideStrings(request.body, "\"replace_mac\"");
                if (replace_present &&
                    !JsonGetString(request.body, "replace_mac", replace_mac)) {
                    audit("ratelimit set rejected (invalid replace_mac)");
                    return Response::Error(400, "invalid replace_mac");
                }
                const bool has_replace = replace_present;
                // The data plane keys rate limits by the client MAC; storing
                // an unparseable value would silently throttle nobody - a
                // plausible-but-broken fake. Validate like /api/bans does.
                {
                    core::MacAddress m;
                    if (!core::ParseMac(rule.mac, m)) {
                        audit("ratelimit set rejected (invalid mac address)");
                        return Response::Error(400, "invalid mac address");
                    }
                    // P8: canonical UPPERCASE colon form so GET/UI echo a
                    // single spelling however the MAC was posted.
                    rule.mac = CanonicalMac(m);
                }
                uint32_t number = 0;
                // A present-but-unparseable kbps field must not silently fall
                // back to 0 (unlimited): 5000000000 -> 0 would report success
                // while throttling nobody - a plausible-but-broken fake.
                if (std::string::npos != FindJsonKeyOutsideStrings(request.body,
                                                         "\"uplink_kbps\"")) {
                    if (!JsonGetNumber(request.body, "uplink_kbps", number)) {
                        audit("ratelimit set rejected (invalid kbps)");
                        return Response::Error(400, "invalid kbps");
                    }
                    rule.uplink_kbps = number;
                }
                if (std::string::npos != FindJsonKeyOutsideStrings(request.body,
                                                           "\"downlink_kbps\"")) {
                    if (!JsonGetNumber(request.body, "downlink_kbps", number)) {
                        audit("ratelimit set rejected (invalid kbps)");
                        return Response::Error(400, "invalid kbps");
                    }
                    rule.downlink_kbps = number;
                }
                if (0 == rule.uplink_kbps && 0 == rule.downlink_kbps) {
                    audit("ratelimit set rejected (at least one direction > 0)");
                    return Response::Error(400, "at least one direction > 0");
                }
                if (has_replace) {
                    // Canonicalise the OLD key too: the store compares with
                    // _stricmp, but a malformed key would silently match
                    // nothing and leave the stale rule in place while this
                    // request answered success.
                    core::MacAddress old_parsed;
                    if (!core::ParseMac(replace_mac, old_parsed)) {
                        audit("ratelimit set rejected (invalid replace_mac)");
                        return Response::Error(400, "invalid replace_mac");
                    }
                    const std::string line =
                        "ratelimit set " + rule.mac + " up=" +
                        std::to_string(rule.uplink_kbps) + " down=" +
                        std::to_string(rule.downlink_kbps) +
                        " replace=" + replace_mac;
                    if (!RuleStore::Instance().ReplaceRateLimitChecked(
                            CanonicalMac(old_parsed), std::move(rule))) {
                        audit(line + " failed (rate-limit rule limit reached)");
                        return Response::Error(400, "too many ratelimits");
                    }
                    AuditRuleChange(audit, line);
                    return OkWithPersist();
                }
                // batch89: the upsert decision, the cap test and the insert all
                // happen inside ONE lock, so replacing an existing MAC is never
                // mistaken for growth (it does not need cap headroom) and two
                // concurrent inserters cannot both slip past the cap.
                const std::string line =
                    "ratelimit set " + rule.mac + " up=" +
                    std::to_string(rule.uplink_kbps) + " down=" +
                    std::to_string(rule.downlink_kbps);
                if (!RuleStore::Instance().SetRateLimitChecked(std::move(rule))) {
                    audit(line + " failed (rate-limit rule limit reached)");
                    return Response::Error(400, "too many ratelimits");
                }
                AuditRuleChange(audit, line);
                return OkWithPersist();
            });

            server.Route("DELETE", "/api/ratelimit", [audit](const Request& request) {
                const auto it = request.query.find("mac");
                if (request.query.end() == it) {
                    audit("ratelimit delete rejected (mac required)");
                    return Response::Error(400, "mac required");
                }
                // P8 regression (audit A2): POST stores the MAC in canonical
                // form, so DELETE must canonicalise the query string too - else
                // a client reusing a non-canonical spelling (case/separator)
                // would silently no-op while getting {"ok":true}.
                // P410: invalid text is a 400, not a 404 miss - the POST route
                // already answers "invalid mac address" for the same syntax,
                // and a 404 told the operator the rule was absent when the key
                // they typed simply was not a MAC.
                std::string mac = it->second;
                core::MacAddress m;
                if (!core::ParseMac(mac, m)) {
                    audit("ratelimit delete rejected (invalid mac address)");
                    return Response::Error(400, "invalid mac address");
                }
                mac = CanonicalMac(m);
                // batch40 (live CRUD audit): mirror the portmap/ban DELETEs -
                // a delete that matched nothing must NOT report success (the
                // old unconditional {"ok":true} was a plausible-but-broken fake
                // and inconsistent with the other rule lists). P82: a removal
                // refused because the tombstone store is full is a 500.
                bool refused = false;
                if (!RuleStore::Instance().RemoveRateLimit(mac, refused)) {
                    // P408: this route is keyed by MAC, not by a list index,
                    // so its miss token names a rate-limit rule. It reused
                    // portmap/ban's "no such index" wording, which told the
                    // operator to look for a positional list slot they never
                    // sent.
                    audit("ratelimit delete " + mac +
                          (refused ? " failed (tombstone store full)"
                                   : " failed (no such ratelimit)"));
                    return Response::Error(
                        refused ? 500 : 404,
                        refused ? "rule tombstone store is full"
                                : "no such ratelimit");
                }
                AuditRuleChange(audit, "ratelimit delete " + mac);
                return OkWithPersist();
            });

            // ---- DHCPv4 (S2): lease snapshot + static-binding CRUD ----
            // Every endpoint degrades safely when no DHCP server is assembled
            // (bypass / dhcp.enabled=false): the lists are empty and mutations
            // fail loudly instead of pretending to work.
            server.Route("GET", "/api/dhcp/leases",
                         [&dataplane](const Request&) {
                             const auto leases = dataplane.GetLeases();
                             std::ostringstream json;
                             json << "[";
                             bool first = true;
                             for (const auto& lease : leases) {
                                 if (!first) json << ",";
                                 first = false;
                                 json << "{\"mac\":\"" << JsonEscaped(lease.mac)
                                      << "\",\"ip\":\"" << JsonEscaped(lease.ip)
                                      << "\",\"expires_in_s\":"
                                      << lease.expires_in_s << ",\"is_static\":"
                                      << (lease.is_static ? "true" : "false")
                                      << ",\"hostname\":\""
                                      << JsonEscaped(lease.hostname) << "\"}";
                             }
                             json << "]";
                             return Response::Json(json.str());
                         });

            server.Route("GET", "/api/dhcp/bindings",
                         [&dataplane](const Request&) {
                             const auto bindings = dataplane.GetDhcpBindings();
                             std::ostringstream json;
                             json << "[";
                             bool first = true;
                             for (const auto& binding : bindings) {
                                 if (!first) json << ",";
                                 first = false;
                                 json << "{\"mac\":\"" << JsonEscaped(binding.mac)
                                      << "\",\"ip\":\"" << JsonEscaped(binding.ip)
                                      << "\",\"hostname\":\""
                                      << JsonEscaped(binding.hostname) << "\"}";
                             }
                             json << "]";
                             return Response::Json(json.str());
                         });

            server.Route("POST", "/api/dhcp/bindings",
                         [&dataplane, config_path, audit,
                          binding_changed](const Request& request) {
                             // batch41 (live CRUD audit): while the service is
                             // stopped there is no DHCP server to bind into;
                             // say "service not running" instead of the old
                             // misleading "invalid mac/ip" (the values were
                             // valid - the runtime was not there).
                              if (!dataplane.DhcpActive()) {
                                  audit("dhcp binding add failed (service not "
                                        "running)");
                                  return Response::Error(409,
                                                         "service not running");
                              }
                              std::string mac, ip, hostname;
                              // P412: presence is probed syntactically. A
                              // present non-string mac or ip used to answer
                              // "mac and ip required", claiming a field the
                              // caller sent was missing. Absent -> required;
                              // present but unparseable -> "invalid mac" /
                              // "invalid ip address".
                              if (std::string::npos ==
                                      FindJsonKeyOutsideStrings(request.body,
                                                                "\"mac\"") ||
                                  std::string::npos ==
                                      FindJsonKeyOutsideStrings(request.body,
                                                                "\"ip\"")) {
                                  audit("dhcp binding add rejected (mac and ip "
                                        "required)");
                                  return Response::Error(400, "mac and ip required");
                              }
                              if (!JsonGetString(request.body, "mac", mac)) {
                                  audit("dhcp binding add rejected (invalid mac)");
                                  return Response::Error(400, "invalid mac");
                              }
                              if (!JsonGetString(request.body, "ip", ip)) {
                                  audit("dhcp binding add rejected (invalid ip "
                                        "address)");
                                  return Response::Error(400, "invalid ip address");
                              }
                              // P401: the hostname is OPTIONAL, so a false
                              // return used to mean "not sent" - but
                              // JsonGetString also returns false for a
                              // present non-string, a malformed escape or a
                              // duplicate key, and the binding was then stored
                              // with an empty name (meaning "keep the
                              // config-derived one") while the route answered
                              // 200. Present means it must parse.
                              const bool v4_host_present =
                                  std::string::npos != FindJsonKeyOutsideStrings(
                                      request.body, "\"hostname\"");
                              if (v4_host_present &&
                                  !JsonGetString(request.body, "hostname",
                                                 hostname)) {
                                  audit("dhcp binding add rejected (invalid "
                                        "hostname)");
                                  return Response::Error(400,
                                                         "invalid hostname");
                              }
                              core::MacAddress wanted{};
                              if (!core::ParseMac(mac, wanted)) {
                                  audit("dhcp binding add rejected (invalid mac)");
                                  return Response::Error(400, "invalid mac");
                              }
                             // A duplicate MAC is a conflict, not a silent
                             // upsert: retargeting an existing client is the
                             // kind of plausible-but-broken success the UI
                             // cannot tell apart from a real update.
                             const auto existing = dataplane.GetDhcpBindings();
                             for (const auto& binding : existing) {
                                 core::MacAddress bound{};
                                  if (core::ParseMac(binding.mac, bound) &&
                                      bound == wanted) {
                                      audit("dhcp binding add " + mac +
                                            " -> " + ip +
                                            " failed (binding exists)");
                                      return Response::Error(400, "binding exists");
                                  }
                             }
                             // Cap the store like every other rule list so a
                             // scripted POST flood cannot grow it unbounded.
                              if (existing.size() >=
                                  ::vgww::core::limits::kMaxStaticBindings) {
                                  audit("dhcp binding add " + mac +
                                        " -> " + ip +
                                        " failed (too many bindings)");
                                  return Response::Error(400, "too many bindings");
                              }
                              if (!dataplane.SetDhcpBinding(mac, ip, hostname)) {
                                  // batch111: the store now also rejects a
                                  // hostname longer than a DHCP option value,
                                  // so name it instead of blaming only mac/ip.
                                  audit("dhcp binding add " + mac +
                                        " -> " + ip +
                                        " failed (invalid mac/ip or hostname "
                                        "too long)");
                                  return Response::Error(
                                      400, "invalid mac/ip or hostname too long");
                              }
                             // batch93: the runtime change is live; also record
                             // it in the config so a restart keeps it.
                             const bool persisted = PersistDhcpBindingV4(
                                 config_path, mac, ip, hostname, false);
                             AuditWithPersist(audit,
                                 "dhcp binding add " + mac + " -> " + ip,
                                 persisted);
                             // P148 P2-2: mirror the row into the
                             // authoritative Config; a later failed apply must
                             // not roll back to a snapshot without it.
                             if (persisted && binding_changed) {
                                 binding_changed(mac, true);
                             }
                             return OkWithPersistFlag(persisted);
                        });

            server.Route("DELETE", "/api/dhcp/bindings",
                         [&dataplane, config_path, audit,
                          binding_changed](const Request& request) {
                              if (!dataplane.DhcpActive()) {
                                  audit("dhcp binding delete failed (service not "
                                        "running)");
                                  return Response::Error(409,
                                                         "service not running");
                              }
                              const auto it = request.query.find("mac");
                              if (request.query.end() == it) {
                                  audit("dhcp binding delete rejected (mac "
                                        "required)");
                                  return Response::Error(400, "mac required");
                              }
                              // P410: a key the MAC grammar cannot produce is a
                              // client error, not a miss. Reporting it as 404
                              // "binding not found" told an operator whose MAC
                              // lost a digit that the rule was gone while it was
                              // still in force - and the POST sibling refuses
                              // the same spelling with 400.
                              {
                                  core::MacAddress parsed{};
                                  if (!core::ParseMac(it->second, parsed)) {
                                      audit("dhcp binding delete rejected (invalid mac)");
                                      return Response::Error(400, "invalid mac");
                                  }
                              }
                              if (!dataplane.RemoveDhcpBinding(it->second)) {
                                  audit("dhcp binding delete " + it->second +
                                        " failed (no such binding)");
                                  return Response::Error(404, "binding not found");
                              }
                             const bool persisted = PersistDhcpBindingV4(
                                 config_path, it->second, std::string(),
                                 std::string(), true);
                             AuditWithPersist(audit, "dhcp binding delete " +
                                                  it->second,
                                              persisted);
                             // P148 P2-2: the binding is gone in memory and on
                             // disk; the authoritative Config must not keep
                             // the stale row (a later failed apply would
                             // otherwise write it back).
                             if (persisted && binding_changed) {
                                 binding_changed(it->second, false);
                             }
                             return OkWithPersistFlag(persisted);
                        });

            // batch152: the v6 lease LIST moved off /api/status (which the
            // WebUI polls every 2 s) onto its own endpoint, mirroring
            // GET /api/dhcp/leases for v4: a top-level array, empty when the
            // v6 server is not assembled.
            server.Route("GET", "/api/dhcp6/leases",
                         [&dataplane](const Request&) {
                             const auto leases = dataplane.GetLeases6();
                             std::ostringstream json;
                             json << "[";
                             bool first = true;
                             for (const auto& lease : leases) {
                                 if (!first) json << ",";
                                 first = false;
                                 json << "{\"duid\":\""
                                      << JsonEscaped(lease.duid)
                                      << "\",\"iaid\":" << lease.iaid
                                      << ",\"ip\":\""
                                      << JsonEscaped(lease.ip)
                                      << "\",\"expires_in_s\":"
                                      << lease.expires_in_s
                                      << ",\"is_static\":"
                                      << (lease.is_static ? "true" : "false")
                                      << ",\"hostname\":\""
                                      << JsonEscaped(lease.hostname)
                                      << "\"}";
                             }
                             json << "]";
                             return Response::Json(json.str());
                         });

            // ---- DHCPv6 (S2-Task8): GET /api/dhcp6/leases above serves the
            // live lease list; static bindings get the same CRUD contract as
            // v4 (DUID keyed). Every endpoint degrades safely when no v6
            // server is assembled.
            server.Route("GET", "/api/dhcp6/bindings",
                         [&dataplane](const Request&) {
                             const auto bindings = dataplane.GetDhcp6Bindings();
                             std::ostringstream json;
                             json << "[";
                             bool first = true;
                             for (const auto& binding : bindings) {
                                 if (!first) json << ",";
                                 first = false;
                                 json << "{\"duid\":\""
                                      << JsonEscaped(binding.duid)
                                      << "\",\"ip\":\"" << JsonEscaped(binding.ip)
                                      << "\",\"hostname\":\""
                                      << JsonEscaped(binding.hostname) << "\"}";
                             }
                             json << "]";
                             return Response::Json(json.str());
                         });

            server.Route("POST", "/api/dhcp6/bindings",
                         [&dataplane, config_path, audit,
                          binding_changed](const Request& request) {
                              if (!dataplane.Dhcp6Active()) {
                                  audit("dhcp6 binding add failed (service not "
                                        "running)");
                                  return Response::Error(409,
                                                         "service not running");
                              }
                              std::string duid, ip, hostname;
                              // P412: same rule as the v4 sibling - presence
                              // is probed syntactically; a present non-string
                              // duid or ip answers "invalid duid" /
                              // "invalid ip address" instead of "required".
                              if (std::string::npos ==
                                      FindJsonKeyOutsideStrings(request.body,
                                                                "\"duid\"") ||
                                  std::string::npos ==
                                      FindJsonKeyOutsideStrings(request.body,
                                                                "\"ip\"")) {
                                  audit("dhcp6 binding add rejected (duid and ip "
                                        "required)");
                                  return Response::Error(400,
                                                         "duid and ip required");
                              }
                              if (!JsonGetString(request.body, "duid", duid)) {
                                  audit("dhcp6 binding add rejected (invalid duid)");
                                  return Response::Error(400, "invalid duid");
                              }
                              if (!JsonGetString(request.body, "ip", ip)) {
                                  audit("dhcp6 binding add rejected (invalid ip "
                                        "address)");
                                  return Response::Error(400, "invalid ip address");
                              }
                              // P401: optional hostname, present means it
                              // must parse (same shape as the v4 route).
                              const bool v6_host_present =
                                  std::string::npos != FindJsonKeyOutsideStrings(
                                      request.body, "\"hostname\"");
                              if (v6_host_present &&
                                  !JsonGetString(request.body, "hostname",
                                                 hostname)) {
                                  audit("dhcp6 binding add rejected (invalid "
                                        "hostname)");
                                  return Response::Error(400,
                                                         "invalid hostname");
                              }
                             // batch142: compare DUIDs by VALUE. The old check
                             // compared the POSTed text with the canonical text
                             // the snapshot returns, so any other legal spelling
                             // (upper case, '-' / '.' separators, no separators)
                             // slipped past "binding exists" and the store -
                             // keyed by the parsed bytes - silently upserted,
                             // replacing the existing binding's address and
                             // hostname. The v4 sibling always parsed both
                             // sides; this is the same rule, implemented once.
                             // ParseDuidText already refuses an empty text, so
                             // its false result covers "malformed" and "empty".
                              std::vector<uint8_t> wanted_duid;
                              if (!runtime::ParseDuidText(duid, wanted_duid)) {
                                  audit("dhcp6 binding add rejected (invalid duid)");
                                  return Response::Error(400, "invalid duid");
                              }
                             const auto existing =
                                 dataplane.GetDhcp6Bindings();
                             for (const auto& binding : existing) {
                                 std::vector<uint8_t> bound_duid;
                                  if (runtime::ParseDuidText(binding.duid,
                                                             bound_duid) &&
                                      bound_duid == wanted_duid) {
                                      audit("dhcp6 binding add " + duid +
                                            " -> " + ip +
                                            " failed (binding exists)");
                                      return Response::Error(400,
                                                             "binding exists");
                                  }
                             }
                              if (existing.size() >=
                                  ::vgww::core::limits::kMaxStaticBindings6) {
                                  audit("dhcp6 binding add " + duid +
                                        " -> " + ip +
                                        " failed (too many bindings)");
                                  return Response::Error(400, "too many bindings");
                              }
                              if (!dataplane.SetDhcp6Binding(duid, ip, hostname)) {
                                  audit("dhcp6 binding add " + duid +
                                        " -> " + ip +
                                        " failed (invalid duid/ip or hostname "
                                        "too long)");
                                  return Response::Error(
                                      400, "invalid duid/ip or hostname too long");
                              }
                             const bool persisted = PersistDhcpBindingV6(
                                 config_path, duid, ip, hostname, false);
                              AuditWithPersist(audit,
                                  "dhcp6 binding add " + duid + " -> " + ip,
                                  persisted);
                              // P178: mirror v6 into the authoritative Config
                              // like the v4 route (P148 P2-2). The hook mirrors
                              // the whole runtime set and ignores the key.
                              if (persisted && binding_changed) {
                                  binding_changed(duid, true);
                              }
                              return OkWithPersistFlag(persisted);
                         });

            server.Route("DELETE", "/api/dhcp6/bindings",
                         [&dataplane, config_path, audit,
                          binding_changed](const Request& request) {
                              if (!dataplane.Dhcp6Active()) {
                                  audit("dhcp6 binding delete failed (service not "
                                        "running)");
                                  return Response::Error(409,
                                                         "service not running");
                              }
                              const auto it = request.query.find("duid");
                              if (request.query.end() == it) {
                                  audit("dhcp6 binding delete rejected (duid "
                                        "required)");
                                  return Response::Error(400, "duid required");
                              }
                              // P410: same rule as the v4 sibling - a malformed
                              // DUID is a 400, never a 404 miss.
                              {
                                  std::vector<uint8_t> parsed;
                                  if (!runtime::ParseDuidText(it->second, parsed)) {
                                      audit("dhcp6 binding delete rejected (invalid duid)");
                                      return Response::Error(400, "invalid duid");
                                  }
                              }
                              if (!dataplane.RemoveDhcp6Binding(it->second)) {
                                  audit("dhcp6 binding delete " + it->second +
                                        " failed (no such binding)");
                                  return Response::Error(404, "binding not found");
                              }
                             const bool persisted = PersistDhcpBindingV6(
                                 config_path, it->second, std::string(),
                                 std::string(), true);
                              AuditWithPersist(audit, "dhcp6 binding delete " +
                                                   it->second,
                                               persisted);
                              // P178: mirror the removal into the authoritative
                              // Config (see the v4 DELETE route).
                              if (persisted && binding_changed) {
                                  binding_changed(it->second, false);
                              }
                              return OkWithPersistFlag(persisted);
                         });

            server.Route("POST", "/api/config",
                         [config_path, &config, config_applier, apply_status, audit,
                          config_mutex](
                             const Request& request) {
                             // Validate the submitted JSON is a loadable
                             // config before touching the file on disk.
                             std::string error;
                            // P279: the merge below preserves running values
                            // the Web form does not own. Snapshot them under
                            // the entry point's mutex instead of reading the
                            // live object from an HTTP worker; the lock is
                            // released before any disk I/O (D13: no I/O under
                            // a lock).
                            std::string running_token;
                            std::string running_language;
                            std::string running_scale;
                            std::string running_theme;
                            {
                                const ConfigLock config_lock(config_mutex);
                                running_token = config.web.token;
                                running_language = config.ui_language;
                                running_scale = config.ui_scale;
                                running_theme = config.theme;
                            }
                            // The durable write (unique temp, checked device
                            // flush, validate, atomic replace) is shared with
                            // the UI writer and the rule store: one place,
                            // one durability discipline (C6/C9).
                             // The GET schema intentionally never emits the
                             // auth token (secret boundary). A full-replacement
                             // POST therefore arrives WITHOUT it - blindly
                             // persisting the body would wipe the token and
                             // lock everyone out on the next restart. Keep the
                             // running token when the body omits/empties it.
                             std::string body = request.body;
                             {
                                 try {
                                     nlohmann::json j =
                                         nlohmann::json::parse(request.body);
                                     if (j.contains("web") &&
                                         j["web"].is_object()) {
                                         const bool has_token =
                                             j["web"].contains("token") &&
                                             j["web"]["token"].is_string() &&
                                             !j["web"]["token"]
                                                  .get<std::string>()
                                                  .empty();
                                          if (!has_token &&
                                              !running_token.empty()) {
                                              j["web"]["token"] =
                                                  running_token;
                                              body = j.dump();
                                          }
                                      }
                                      // batch22 H1: the Web UI never edits the
                                      // native-only preferences, so a body
                                      // that omits them must PRESERVE the
                                      // running values instead of resetting
                                      // them (merge semantics for the keys the
                                      // GET schema exposes but the Web form
                                      // does not own).
                                      if (!j.contains("ui_language")) {
                                          j["ui_language"] = running_language;
                                          body = j.dump();
                                      }
                                      if (!j.contains("ui_scale")) {
                                          j["ui_scale"] = running_scale;
                                          body = j.dump();
                                      }
                                      // batch22 A1: the native appearance is a
                                      // native-only preference (the Web page has
                                      // its own theme); preserve it when the Web
                                      // form omits it.
                                      if (!j.contains("theme")) {
                                          j["theme"] = running_theme;
                                          body = j.dump();
                                      }
                                 } catch (const std::exception&) {
                                     body = request.body;  // malformed:
                                 }
                             }
                             // batch37t (user: settings must apply
                             // immediately): after the file is atomically
                             // replaced, hand the parsed config to the entry
                             // point. It queues the save on the UI/command
                             // thread and returns true; the actual apply then
                             // stops/restarts the HTTP server from that thread
                             // (never from this worker - self-join).
                             const auto finish_save = [&]() -> Response {
                                std::string load_error;
                                const auto applied = core::Config::LoadFromFile(
                                    config_path, load_error);
                                // batch111/113: stamp the attempt BEFORE the
                                // applier runs (a fast worker can record its
                                // outcome before this returns), but ONLY when an
                                // applier exists and the saved document loaded.
                                // Stamping without a recorder leaves
                                // completed_id behind forever: any page already
                                // polling would see a permanently pending apply.
                                if (!config_applier || !applied.has_value()) {
                                return Response::Json(
                                    "{\"ok\":true,\"note\":\"applies on "
                                    "restart\"}");
                                }
                                const uint64_t apply_id =
                                    apply_status ? apply_status->MarkAttempt() : 0;
                                if (config_applier(*applied, apply_id)) {
                                    // batch38: stamp the live-apply attempt so
                                    // the page can poll its outcome.
                                    if (apply_status) {
                                        return Response::Json(
                                            "{\"ok\":true,\"note\":\"applied\","
                                            "\"apply_id\":" +
                                            std::to_string(apply_id) + "}");
                                    }
                                    return Response::Json(
                                        "{\"ok\":true,\"note\":\"applied\"}");
                                }
                                // batch114: the applier refused the save
                                // (no worker will run). Close the attempt we
                                // stamped so no page is left polling forever.
                                if (apply_status && 0 != apply_id) {
                                    apply_status->Record(
                                        apply_id, false,
                                        "apply unavailable; applies on "
                                        "restart");
                                }
                                return Response::Json(
                                    "{\"ok\":true,\"note\":\"applies on restart\"}");
                            };
                              std::set<V4BindingKey> merged_from_v4;
                              std::set<V6BindingKey> merged_from_v6;
                              // batch112: a binding added at runtime AFTER this
                              // page was rendered is on disk but not in the
                              // submitted document. A full-document replace used
                              // to erase it (the settings page silently undid a
                              // freshly added static binding). Keep unmentioned
                              // disk bindings, exactly like
                              // Config::SaveToFilePreservingBindings does for
                              // the native UI. Deletions go through the DELETE
                              // endpoints, not through this body.
                              {
                                  nlohmann::json submitted;
                                  bool parsed_ok = false;
                                  try {
                                      submitted =
                                          nlohmann::json::parse(body);
                                      parsed_ok = submitted.is_object();
                                  } catch (const std::exception&) {
                                      parsed_ok = false;
                                  }
                                   std::string disk_error;
                                  const auto disk = parsed_ok
                                      ? core::Config::LoadFromFile(
                                            config_path, disk_error)
                                      : std::optional<core::Config>();
                                  if (disk.has_value()) {
                                      // batch117: count disk-only bindings that
                                      // cannot be merged (the document is at
                                      // the cap). Dropping them silently is
                                      // the P65 defect on the Web path.
                                      size_t dropped = 0;
                                      auto& dhcp = submitted["dhcp"];
                                      if (!dhcp.is_object()) {
                                          dhcp = nlohmann::json::object();
                                      }
                                      auto& v4 = dhcp["static_bindings"];
                                      if (!v4.is_array()) {
                                          v4 = nlohmann::json::array();
                                      }
                                      for (const auto& binding :
                                           disk->dhcp.static_bindings) {
                                          bool known = false;
                                          for (const auto& e : v4) {
                                              core::MacAddress mac{};
                                              if (e.is_object() &&
                                                  e.contains("mac") &&
                                                  e["mac"].is_string() &&
                                                  core::ParseMac(
                                                      e["mac"].get<std::string>(),
                                                      mac) &&
                                                  mac == binding.mac) {
                                                  known = true;
                                                  break;
                                              }
                                          }
                                          if (known) {
                                              continue;
                                          }
                                          if (v4.size() >=
                                              ::vgww::core::limits::
                                                  kMaxStaticBindings) {
                                              ++dropped;
                                              continue;
                                          }
                                          nlohmann::json entry = {
                                              {"mac",
                                               core::FormatMac(binding.mac)},
                                              {"ip",
                                               core::FormatIpv4(binding.ip)}};
                                          if (!binding.hostname.empty()) {
                                              entry["hostname"] =
                                                  binding.hostname;
                                          }
                                          v4.push_back(std::move(entry));
                                      }
                                      auto& ipv6 = submitted["ipv6"];
                                      if (!ipv6.is_object()) {
                                          ipv6 = nlohmann::json::object();
                                      }
                                      auto& d6 = ipv6["dhcpv6"];
                                      if (!d6.is_object()) {
                                          d6 = nlohmann::json::object();
                                      }
                                      auto& v6 = d6["static_bindings"];
                                      if (!v6.is_array()) {
                                          v6 = nlohmann::json::array();
                                      }
                                      for (const auto& binding :
                                           disk->ipv6.dhcpv6
                                               .static_bindings) {
                                          std::string duid;
                                          {
                                              static const char* kHex =
                                                  "0123456789abcdef";
                                              for (const uint8_t byte :
                                                   binding.duid) {
                                                  duid.push_back(
                                                      kHex[byte >> 4]);
                                                  duid.push_back(
                                                      kHex[byte & 0x0F]);
                                              }
                                          }
                                           // batch142/P123: match the DUID by VALUE.
                                           // The old check compared the posted
                                           // text with the canonical text, so
                                           // any other legal spelling (upper
                                           // case, ':' / '-' separators) slipped
                                           // past "known" and the disk binding
                                           // was merged back as a SECOND entry -
                                           // the same value stored twice under
                                           // different text, which the loader
                                           // then rejected as a duplicate DUID.
                                           // The v4 sibling parses MACs by
                                           // value; this is the same rule.
                                           bool known = false;
                                           for (const auto& e : v6) {
                                               if (!e.is_object() ||
                                                   !e.contains("duid") ||
                                                   !e["duid"].is_string()) {
                                                   continue;
                                               }
                                               std::vector<uint8_t> posted;
                                               if (runtime::ParseDuidText(
                                                       e["duid"]
                                                           .get<std::string>(),
                                                       posted) &&
                                                   posted == binding.duid) {
                                                   known = true;
                                                   break;
                                               }
                                           }
                                          if (known) {
                                              continue;
                                          }
                                          if (v6.size() >=
                                              ::vgww::core::limits::
                                                  kMaxStaticBindings6) {
                                              ++dropped;
                                              continue;
                                          }
                                          nlohmann::json entry = {
                                              {"duid", duid},
                                              {"ip", core::FormatIpv6(
                                                         binding.ip)}};
                                          if (!binding.hostname.empty()) {
                                              entry["hostname"] =
                                                  binding.hostname;
                                          }
                                          v6.push_back(std::move(entry));
                                      }
                                       if (dropped > 0) {
                                           audit("config save refused (binding cap reached)");
                                           return Response::Error(
                                               409,
                                               "too many bindings");
                                       }
                                       // batch142/P123: the submitted entry is
                                       // echoed verbatim, so a DUID the page
                                       // spelled differently (':' separators,
                                       // upper case) would be written back in
                                       // that form and the loader - which
                                       // accepts bare hex only - would reject
                                       // the whole document. Normalize every
                                       // entry to the canonical bare-hex form.
                                       for (auto& e : v6) {
                                           std::vector<uint8_t> parsed;
                                           if (e.is_object() &&
                                               e.contains("duid") &&
                                               e["duid"].is_string() &&
                                               runtime::ParseDuidText(
                                                   e["duid"]
                                                       .get<std::string>(),
                                                   parsed)) {
                                               static const char* kHex =
                                                   "0123456789abcdef";
                                               std::string canonical;
                                               for (const uint8_t byte : parsed) {
                                                   canonical.push_back(
                                                       kHex[byte >> 4]);
                                                   canonical.push_back(
                                                       kHex[byte & 0x0F]);
                                               }
                                               e["duid"] = canonical;
                                           }
                                       }
                                       body = submitted.dump();
                                  }
                                   // P278 D2b: record the exact binding CONTENT
                                   // the unlocked read consumed, so the locked
                                   // section can detect any binding write that
                                   // landed in between - even a same-count value
                                   // change or an equal delete+add churn.
                                   if (disk) {
                                       merged_from_v4 = V4BindingKeys(
                                           disk->dhcp.static_bindings);
                                       merged_from_v6 = V6BindingKeys(
                                           disk->ipv6.dhcpv6.static_bindings);
                                   }
                               }
                               // P279 D2b test seam: fire in the unlocked window
                               // between the merge read and the publish lock so a
                               // test can deterministically change a binding's
                               // value in place (same count) and prove the
                               // in-lock content recheck catches it.
                               {
                                   std::function<void(const std::string&)> hook;
                                   {
                                       std::lock_guard<std::mutex> lock(
                                           g_config_save_prelock_mutex);
                                       hook = g_config_save_prelock_hook;
                                   }
                                   if (hook) hook(config_path);
                               }
                               std::string write_error;
                              // batch94: hold the per-path config lock while
                              // publishing, so a binding read-modify-write
                              // cannot interleave and republish a stale list.
                              std::lock_guard<std::mutex> publish_lock(
                                  core::Config::FileMutex(config_path));
                              // batch95: and exclude a second VGWW process
                              // (headless WebUI) for the same window.
                              core::ConfigFileLock process_lock(config_path);
                              if (!process_lock.locked()) {
                                  // batch107: never publish without the
                                  // cross-process lock; the message stays in
                                  // the existing 500 contract.
                                  audit("config save failed (cross-process lock)");
                                  return Response::Error(500,
                                                         "config save failed");
                              }
                               // P278 D2b: close the lost-update window. The
                               // merge above ran unlocked, so a binding written
                               // after that read and before this lock would be
                               // erased by the full-document replace below.
                               // Re-read under the lock; if either binding set
                               // CHANGED IN CONTENT (not merely in count) - a
                               // new/removed binding, an in-place value change,
                               // or an equal delete+add churn - the merged
                               // document is stale, so refuse (409) and let the
                               // operator retry against the current document.
                               {
                                   std::string recheck_error;
                                   const auto fresh = core::Config::LoadFromFile(
                                       config_path, recheck_error);
                                   if (fresh.has_value() &&
                                       (V4BindingKeys(
                                            fresh->dhcp.static_bindings) !=
                                            merged_from_v4 ||
                                        V6BindingKeys(
                                            fresh->ipv6.dhcpv6.static_bindings) !=
                                            merged_from_v6)) {
                                       audit("config save merged a concurrent "
                                             "binding change");
                                       return Response::Error(
                                           409, "config changed during save");
                                   }
                               }
                              // The loader's own message names the field that
                              // failed (config.cpp ReadInteger/Require*), so
                              // keep it: a 400 that says only "rejected" leaves
                              // the operator guessing among twenty inputs.
                              std::string validation_error;
                              const core::AtomicWriteOutcome outcome =
                                  core::WriteFileAtomicDurable(
                                      config_path, body, write_error,
                                      [&validation_error](
                                          const std::string& temp_path) {
                                          return core::Config::LoadFromFile(
                                                     temp_path,
                                                     validation_error)
                                              .has_value();
                                      });
                              if (core::AtomicWriteOutcome::
                                      kValidationFailed == outcome) {
                                  audit("config save rejected (invalid configuration)");
                                  // The "error" token stays byte-for-byte the
                                  // same (the UI translates it as err.<token>);
                                  // "reason" carries the field-level detail.
                                  // Response::Json does not escape, so the
                                  // free-text reason goes through JsonEscaped.
                                  return Response::Json(
                                      "{\"error\":\"invalid configuration rejected\",\"reason\":\"" +
                                          JsonEscaped(validation_error) + "\"}",
                                      400);
                              }
                              if (core::AtomicWriteOutcome::kOk != outcome) {
                                  audit("config save failed (write error)");
                                  return Response::Error(500,
                                                         "config save failed");
                              }
                              const Response saved = finish_save();
                              // batch123: a config save is a privileged
                              // change; the audit ring records it like the
                              // repair/autostart actions.
                              if (200 == saved.status) {
                                  audit("config saved");
                              }
                              return saved;
                         });
        }

        void RegisterApi(HttpServer& server, runtime::Dataplane& dataplane,
                         const core::Config& config,
                         const std::string& config_path,
                         std::string auth_token,
                         ConsoleTextProvider console_provider,
                         RepairRequester repair_requester,
                         AutostartSetter autostart_setter,
                         AuditLog audit_log,
                         ConfigApplier config_applier,
                         std::shared_ptr<ConfigApplyStatus> apply_status,
                         ConsoleDroppedProvider console_dropped,
                         AutostartGetter autostart_getter,
                         BindingChangedHook binding_changed,
                         ConfigMutex config_mutex) {
            // Fixed-token compatibility overload: freeze the same effective
            // credential and configured bit the old implementation used.
            auto state = std::make_shared<AuthTokenState>();
            const std::string effective =
                auth_token.empty() ? config.web.token : auth_token;
            state->Set(effective, !config.web.token.empty());
            RegisterApiLive(server, dataplane, config, config_path,
                            std::move(state), std::move(console_provider),
                            std::move(repair_requester),
                            std::move(autostart_setter),
                            std::move(audit_log),
                            std::move(config_applier),
                            std::move(apply_status),
                            std::move(console_dropped),
                            std::move(autostart_getter),
                            std::move(binding_changed),
                            std::move(config_mutex));
        }
    }  // namespace web
}  // namespace vgww
