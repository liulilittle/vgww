// ============================================================================
// tools/soak.cpp - Long-run soak/load harness (manual diagnostic, NOT ctest).
//
//   vgww_soak.exe [--seconds=N] [--flows=N] [--pps=N] [--workers=N]
//                 [--driver=fake|real] [--adapter=NAME] [--out=FILE]
//
// fake (default): an in-memory driver feeds scripted ARP + UDP churn at the
// requested pps, so the harness runs on any machine without the kernel
// driver. real: binds the production NdisrdClient and only OBSERVES live
// traffic (no injection into a live adapter).
//
// Every second it appends a CSV row (working set, private bytes, handle
// count, counters) to --out and at exit prints first/last deltas - the
// memory & handle curve requested by the S1 acceptance criteria.
// ============================================================================
#include <winsock2.h>
#include <ws2ipdef.h>
#include <windows.h>
#include <psapi.h>

#include <asio.hpp>

#include "driver/idriver_client.h"
#include "driver/ndisrd_client.h"
#include "ndisapi/Common.h"
#include "net/checksum.h"
#include "net/eth.h"
#include "proto/arp.h"
#include "proto/udp.h"
#include "runtime/dataplane.h"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

    using vgww::driver::AdapterEntry;
    using vgww::driver::IDriverClient;
    using namespace vgww::net;
    using namespace vgww::proto;

    constexpr uint32_t kGatewayIp =
        (192u) | (0u << 8) | (168u << 16) | (40u << 24);   // 192.168.0.40
    constexpr uint32_t kClientIpBase =
        (192u) | (168u << 8) | (1u << 16) | (10u << 24);   // 192.168.1.10
    const WireMac kGatewayMac{0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

    /// In-memory driver: scripted frames in, captured frames out.
    class SoakDriver final : public IDriverClient {
    public:
        SoakDriver() {
            AdapterEntry entry;
            entry.name = L"\\\\SoakNIC";
            entry.handle = this;
            entry.mtu = 1500;
            adapters_.push_back(entry);
        }

        void InjectNow(std::vector<uint8_t> bytes) {
            std::lock_guard<std::mutex> lock(mutex_);
            inbound_.push_back(std::move(bytes));
        }

        void EnableLoopback(bool enabled) {
            std::lock_guard<std::mutex> lock(mutex_);
            loopback_ = enabled;
        }

        size_t PendingInbound() const {
            std::lock_guard<std::mutex> lock(mutex_);
            return inbound_.size();
        }

        uint64_t SentDownCount() const {
            std::lock_guard<std::mutex> lock(mutex_);
            return sent_down_;
        }

        /// Re-queues every captured downstream frame as a fresh inbound one,
        /// giving the closed RX -> relay -> TX -> loopback loop that the
        /// standalone harness needs (P217). Counted, never stored: the corpus
        /// of replies must not grow memory under sustained load.
        void LoopBackCaptured(uint32_t count) {
            (void)count;   // drain whatever was captured this tick
            std::deque<std::vector<uint8_t>> copies;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                copies.swap(sent_frames_);
            }
            if (copies.empty()) {
                return;
            }
            std::lock_guard<std::mutex> lock(mutex_);
            for (const std::vector<uint8_t>& frame : copies) {
                if (inbound_.size() >= 8192) {
                    break;   // bound the queue: an echo storm is not a soak
                }
                inbound_.push_back(frame);
            }
        }

        const std::vector<AdapterEntry>& Adapters() const noexcept override {
            return adapters_;
        }

        const AdapterEntry* FindAdapter(
            const std::wstring& hint,
            bool* = nullptr) const noexcept override {
            for (const AdapterEntry& adapter : adapters_) {
                if (hint.empty() ||
                    adapter.name.find(hint) != std::wstring::npos) {
                    return &adapter;
                }
            }
            return nullptr;
        }

        bool SetAdapterMode(const AdapterEntry&, uint32_t,
                            std::string&) override {
            return true;
        }

        bool SetHwPacketFilter(const AdapterEntry&, uint32_t, std::string&) override {
            return true;
        }

        bool GetHwPacketFilter(const AdapterEntry&, uint32_t& filter,
                               std::string&) override {
            filter = 0;
            return true;
        }

        bool ArmRxEvent(const AdapterEntry&, void*,
                        std::string&) override {
            return true;
        }

        uint32_t ReadPackets(void*, INTERMEDIATE_BUFFER* buffers,
                             uint32_t max_packets, std::string&) override {
            std::lock_guard<std::mutex> lock(mutex_);
            uint32_t count = 0;
            while (count < max_packets && !inbound_.empty()) {
                const std::vector<uint8_t>& front = inbound_.front();
                if (front.size() > sizeof(buffers[count].m_IBuffer)) {
                    inbound_.erase(inbound_.begin());
                    continue;
                }
                INTERMEDIATE_BUFFER& ib = buffers[count++];
                std::memset(&ib, 0, sizeof(ib));
                ib.m_dwDeviceFlags = PACKET_FLAG_ON_RECEIVE;
                ib.m_hAdapter = adapters_[0].handle;
                ib.m_Length = static_cast<DWORD>(front.size());
                std::memcpy(ib.m_IBuffer, front.data(), front.size());
                inbound_.erase(inbound_.begin());
            }
            return count;
        }

        bool SendPacketsToAdapter(void*, INTERMEDIATE_BUFFER* buffers,
                                  uint32_t count, std::string&) override {
            std::lock_guard<std::mutex> lock(mutex_);
            sent_down_ += count;   // counters only: soak must not grow memory
            if (loopback_) {
                for (uint32_t i = 0; i < count; ++i) {
                    const uint32_t len = buffers[i].m_Length;
                    if (len <= sizeof(buffers[i].m_IBuffer)) {
                        sent_frames_.emplace_back(
                            buffers[i].m_IBuffer,
                            buffers[i].m_IBuffer + len);
                    }
                }
            }
            return true;
        }

        bool SendPacketsToMstcp(void*, INTERMEDIATE_BUFFER*,
                                uint32_t, std::string&) override {
            return true;
        }

        bool FlushAdapterQueue(const AdapterEntry&, std::string&) override {
            return true;
        }

        bool ResetAdapterMode(const AdapterEntry&, std::string&) override {
            return true;
        }

    private:
        std::vector<AdapterEntry> adapters_;
        mutable std::mutex mutex_;
        std::deque<std::vector<uint8_t>> inbound_;
        /// Captured downstream frames awaiting loopback (bounded drain).
        std::deque<std::vector<uint8_t>> sent_frames_;
        bool loopback_ = false;
        uint64_t sent_down_ = 0;
    };

    std::string ArgValue(int argc, char** argv, const char* name,
                         const std::string& fallback) {
        const std::string prefix = std::string(name) + "=";
        for (int i = 1; i < argc; ++i) {
            const std::string a = argv[i];
            if (a.rfind(prefix, 0) == 0) {
                return a.substr(prefix.size());
            }
        }
        return fallback;
    }

    std::vector<uint8_t> BuildArp(uint32_t sender_ip, const WireMac& mac) {
        std::vector<uint8_t> f(kArpFrameLen, 0);
        BuildArpFrame(f.data(), ArpOperation::kRequest, mac, sender_ip,
                      kBroadcastMac, kGatewayIp);
        return f;
    }

    std::vector<uint8_t> BuildUdp(uint32_t sender_ip, const WireMac& mac,
                                  uint16_t sport) {
        // P255: wire order (big-endian) - BuildUdpFrame memcpy's these.
        // The old little-endian split made 192.168.1.10 travel as
        // 192.1.168.10, so every relayed flow was NAT'd toward a host
        // that does not exist.
        const uint8_t src_ip[4] = {
            static_cast<uint8_t>((sender_ip >> 24) & 0xFF),
            static_cast<uint8_t>((sender_ip >> 16) & 0xFF),
            static_cast<uint8_t>((sender_ip >> 8) & 0xFF),
            static_cast<uint8_t>(sender_ip & 0xFF)};
        const uint8_t dst_ip[4] = {192, 0, 2, 1};   // RFC 5737 TEST-NET-1
        std::vector<uint8_t> f;
        BuildUdpFrame(f, kGatewayMac, mac, src_ip, sport, dst_ip, 9, nullptr,
                      0);
        return f;
    }

    /// P217: a local UDP sink that answers every datagram, so the RX ->
    /// relay -> host socket -> TX path stays closed inside one process.
    void RunUdpEcho(uint16_t port, std::atomic<bool>& stop,
                    std::atomic<bool>& ready) {
        asio::io_context io;
        asio::ip::udp::socket sock(io);
        std::error_code err;
        sock.open(asio::ip::udp::v4(), err);
        sock.bind(asio::ip::udp::endpoint(
                      asio::ip::make_address("127.0.0.1"), port), err);
        if (err) {
            std::fprintf(stderr, "[soak] udp_echo BIND FAILED: %s\n",
                         err.message().c_str());
            return;
        }
        sock.non_blocking(true);
        ready.store(true);
        while (!stop.load()) {
            char buf[2048];
            asio::ip::udp::endpoint peer;
            std::error_code recv_err;
            const size_t n = sock.receive_from(asio::buffer(buf), peer, 0,
                                               recv_err);
            if (recv_err == asio::error::would_block) {
                std::this_thread::sleep_for(std::chrono::milliseconds(1));
                continue;
            }
            if (recv_err || 0 == n) {
                continue;
            }
            std::error_code send_err;
            sock.send_to(asio::buffer(buf, n), peer, 0, send_err);
        }
    }

    /// A client->upstream UDP frame aimed at the in-process echo sink: the
    /// dataplane relays it to 127.0.0.1:port through its per-flow socket and
    /// rebuilds the reply toward the LAN client.
    std::vector<uint8_t> BuildUdpEcho(uint32_t sender_ip, const WireMac& mac,
                                      uint16_t sport, uint16_t dport) {
        // P255: wire order (big-endian) - BuildUdpFrame memcpy's these
        const uint8_t src_ip[4] = {
            static_cast<uint8_t>((sender_ip >> 24) & 0xFF),
            static_cast<uint8_t>((sender_ip >> 16) & 0xFF),
            static_cast<uint8_t>((sender_ip >> 8) & 0xFF),
            static_cast<uint8_t>(sender_ip & 0xFF)};
        const uint8_t dst_ip[4] = {127, 0, 0, 1};
        const uint8_t payload[16] = {0x76, 0x67, 0x77, 0x77, 0x65, 0x63, 0x68,
                                     0x6F, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                                     0x00, 0x00};
        std::vector<uint8_t> f;
        BuildUdpFrame(f, kGatewayMac, mac, src_ip, sport, dst_ip, dport,
                      payload, sizeof(payload));
        return f;
    }

    void PrintUsage() {
        std::printf(
            "vgww_soak --seconds=N --flows=N --pps=N --workers=N\n"
            "          --ring=N --driver=fake|real --adapter=NAME --out=FILE\n");
    }

}  // namespace

int main(int argc, char** argv) {
    for (int i = 1; i < argc; ++i) {
        if (0 == std::strcmp(argv[i], "--help")) {
            PrintUsage();
            return 0;
        }
    }
    const std::string seconds_arg = ArgValue(argc, argv, "--seconds", "60");
    const std::string flows_arg = ArgValue(argc, argv, "--flows", "256");
    const std::string pps_arg = ArgValue(argc, argv, "--pps", "500");
    const std::string workers_arg = ArgValue(argc, argv, "--workers", "2");
    // P277: ring_capacity is a real, operator-tunable config key
    // (config.cpp:1050, [1, 1048576]). Pinning it here made every drop curve
    // report only "the hardcoded 4096 was too small", so the harness could not
    // separate a capacity limit from a defect. Exposing it is what makes the
    // drop attribution testable: raising the ring must reduce the drops.
    const std::string ring_arg = ArgValue(argc, argv, "--ring", "4096");
    const bool echo_mode = ArgValue(argc, argv, "--mode", "churn") == "echo";
    const int seconds = std::atoi(seconds_arg.c_str());
    const int flows = std::atoi(flows_arg.c_str());
    const int pps = std::atoi(pps_arg.c_str());
    const int workers = std::atoi(workers_arg.c_str());
    const int ring = std::atoi(ring_arg.c_str());
    const bool use_real = ArgValue(argc, argv, "--driver", "fake") == "real";
    const std::string out_path = ArgValue(argc, argv, "--out", "soak.csv");
    const std::string adapter = ArgValue(argc, argv, "--adapter", "");
    if (seconds <= 0 || flows <= 0 || pps <= 0 || workers <= 0 || ring <= 0) {
        PrintUsage();
        return 2;
    }

    vgww::core::Config cfg;
    cfg.adapter = adapter;
    cfg.gateway.ipv4 = kGatewayIp;
    cfg.gateway.mask = (255u << 24) | (255u << 16);
    cfg.gateway.mac = kGatewayMac;
    cfg.perf.workers = static_cast<uint32_t>(workers);
    cfg.perf.rx_batch = 512;
    cfg.perf.ring_capacity = static_cast<uint32_t>(ring);
    cfg.perf.max_conns = 4096;
    cfg.perf.udp_flow_cap = 8192;
    cfg.perf.dial_timeout_ms = 400;

    std::unique_ptr<vgww::driver::IDriverClient> driver;
    SoakDriver* fake = nullptr;
    std::string error;
    if (use_real) {
        driver = vgww::driver::NdisrdClient::Open(error);
        if (!driver) {
            std::fprintf(stderr, "soak: cannot open ndisrd: %s\n",
                         error.c_str());
            return 2;
        }
    } else {
        auto holder = std::make_unique<SoakDriver>();
        fake = holder.get();
        driver = std::move(holder);
    }

    // Pre-build the per-flow corpus: steady state must not allocate.
    std::vector<std::vector<uint8_t>> corpus;
    uint16_t echo_port = 0;
    std::thread echo_thread;
    std::atomic<bool> echo_stop{false};
    std::atomic<bool> echo_ready{false};
    if (nullptr != fake && echo_mode) {
        asio::io_context probe_io;
        asio::ip::udp::socket probe(probe_io);
        std::error_code err;
        probe.open(asio::ip::udp::v4(), err);
        if (!err) {
            probe.bind(asio::ip::udp::endpoint(
                           asio::ip::make_address("127.0.0.1"), 0), err);
            if (!err) {
                echo_port = probe.local_endpoint(err).port();
            }
        }
        // The probe socket is closed BEFORE the echo server binds: Windows
        // without SO_REUSEADDR refuses a second bind to the same port, and a
        // held probe would make the harness report "BIND FAILED".
        probe.close();
        if (echo_port == 0) {
            std::fprintf(stderr, "soak: cannot allocate echo port\n");
            return 3;
        }
        echo_thread = std::thread([&] {
            RunUdpEcho(echo_port, echo_stop, echo_ready);
        });
        while (!echo_ready.load()) {
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
        fake->EnableLoopback(true);
    }
    if (nullptr != fake) {
        for (int i = 0; i < flows; ++i) {
            const uint32_t ip =
                kClientIpBase + static_cast<uint32_t>(i & 0xFF);
            const WireMac mac{0x02, 0x00, 0x00, 0x00,
                              static_cast<uint8_t>((i >> 8) & 0xFF),
                              static_cast<uint8_t>(i & 0xFF)};
            if (echo_mode) {
                corpus.push_back(BuildUdpEcho(
                    ip, mac, static_cast<uint16_t>(20000 + (i % 40000)),
                    echo_port));
            } else if (i % 4 == 0) {
                corpus.push_back(BuildArp(ip, mac));
            } else {
                corpus.push_back(BuildUdp(
                    ip, mac, static_cast<uint16_t>(20000 + (i % 40000))));
            }
        }
    }

    vgww::runtime::Dataplane dp(cfg);
    dp.SetDriverClient(std::move(driver));
    if (!dp.Start(error)) {
        std::fprintf(stderr, "soak: dataplane start failed: %s\n",
                     error.c_str());
        return 3;
    }

    FILE* csv = nullptr;
    if (0 != ::fopen_s(&csv, out_path.c_str(), "wb")) {
        csv = nullptr;
    }
    if (nullptr == csv) {
        std::fprintf(stderr, "soak: cannot open %s\n", out_path.c_str());
        dp.Stop();
        return 3;
    }
    std::fprintf(csv, "elapsed_s,ws_bytes,private_bytes,handles,rx_frames,"
                      "tx_frames,rx_dropped,rate_limited\n");

    const auto t0 = std::chrono::steady_clock::now();
    auto next_sample = t0;
    size_t cursor = 0;
    unsigned long long first_ws = 0;
    unsigned long long first_handles = 0;
    unsigned long long last_ws = 0;
    unsigned long long last_handles = 0;
    int elapsed = 0;
    const int frames_per_tick = pps / 100 > 0 ? pps / 100 : 1;
    while (elapsed < seconds) {
        const auto now = std::chrono::steady_clock::now();
        elapsed = static_cast<int>(
            std::chrono::duration_cast<std::chrono::seconds>(now - t0)
                .count());
        if (nullptr != fake && fake->PendingInbound() < 8192) {
            for (int i = 0; i < frames_per_tick; ++i) {
                fake->InjectNow(corpus[cursor % corpus.size()]);
                ++cursor;
            }
        }
        if (nullptr != fake && echo_mode) {
            // Drain captured TX frames back into RX so the relay's reply is
            // consumed by the data plane itself (bounded: never beyond the
            // inbound cap, so an echo storm cannot grow memory).
            fake->LoopBackCaptured(frames_per_tick * 4);
        }
        if (now >= next_sample) {
            PROCESS_MEMORY_COUNTERS pmc{};
            pmc.cb = sizeof(pmc);
            K32GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc));
            DWORD handles = 0;
            ::GetProcessHandleCount(::GetCurrentProcess(), &handles);
            const auto& stats = dp.GetStats();
            std::fprintf(csv, "%d,%llu,%llu,%lu,%llu,%llu,%llu,%llu\n",
                         elapsed,
                         (unsigned long long)pmc.WorkingSetSize,
                         (unsigned long long)pmc.PagefileUsage,
                         (unsigned long)handles,
                         (unsigned long long)stats.rx_frames.load(),
                         (unsigned long long)stats.tx_frames.load(),
                         (unsigned long long)stats.rx_dropped.load(),
                         (unsigned long long)stats.rate_limited.load());
            if (0 == first_ws) {
                first_ws = (unsigned long long)pmc.WorkingSetSize;
                first_handles = (unsigned long long)handles;
            }
            last_ws = (unsigned long long)pmc.WorkingSetSize;
            last_handles = (unsigned long long)handles;
            next_sample = now + std::chrono::seconds(1);
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    std::fclose(csv);

    dp.Stop();
    if (echo_mode) {
        echo_stop.store(true);
        if (echo_thread.joinable()) {
            echo_thread.join();
        }
    }
    std::printf(
        "soak: %ds flows=%d pps=%d workers=%d driver=%s mode=%s\n"
        "soak: ws delta=%lld bytes, handle delta=%lld\n"
        "soak: rx=%llu tx=%llu dropped=%llu rate_limited=%llu\n",
        seconds, flows, pps, workers, use_real ? "real" : "fake",
        echo_mode ? "echo" : "churn",
        static_cast<long long>(last_ws) - static_cast<long long>(first_ws),
        static_cast<long long>(last_handles) -
            static_cast<long long>(first_handles),
        (unsigned long long)dp.GetStats().rx_frames.load(),
        (unsigned long long)dp.GetStats().tx_frames.load(),
        (unsigned long long)dp.GetStats().rx_dropped.load(),
        (unsigned long long)dp.GetStats().rate_limited.load());
    return 0;
}
