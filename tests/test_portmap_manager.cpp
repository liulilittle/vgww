// ============================================================================
// test_portmap_manager.cpp - H4 lifecycle regression:
//   * Start -> Stop -> Start must accept WAN connections again (io_context
//     needs restart() after stop()).
//   * The accept loop must not leak through a self-captured shared_ptr
//     cycle: LiveAcceptLoops() returns to 0 once the rule is gone/stopped.
//   * Stop() is idempotent (no hang, no double free).
// ============================================================================
#include <winsock2.h>
#include <ws2ipdef.h>
#include <windows.h>

#include <asio.hpp>
#include <xtcp/buf/bufref.h>
#include <xtcp/core/stack.h>
#include <xtcp/ndi.h>

#include "relay/portmap_manager.h"
#include "web/web_api.h"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>

namespace {

    int g_failures = 0;

#define CHECK(cond)                                                        \
    do {                                                                   \
        if (!(cond)) {                                                     \
            std::fprintf(stderr, "CHECK failed at %s:%d: %s\n", __FILE__,  \
                         __LINE__, #cond);                                 \
            ++g_failures;                                                  \
        }                                                                  \
    } while (0)

    /// inet_addr numeric convention (first octet in the LOW byte), matching
    /// the config parser and the manager's dotted-quad reconstruction.
    constexpr uint32_t kGatewayIp =
        (192u) | (0u << 8) | (168u << 16) | (40u << 24);

    /// Absorbs every stack-emitted packet: the manager's reverse dial only
    /// needs Connect() to return a conn id, not a real handshake.
    class NullBackend final : public xtcp::ndi::Backend {
    public:
        void SetRxHandler(xtcp::ndi::RxHandler) noexcept override {}
        xtcp::ndi::BackendCaps Caps() const noexcept override {
            return xtcp::ndi::kCapNone;
        }
        bool Tx(xtcp::ndi::Packet&&) noexcept override { return true; }
    };

    uint16_t ProbeFreePort() {
        asio::io_context io;
        asio::ip::tcp::acceptor probe(io);
        std::error_code ec;
        probe.open(asio::ip::tcp::v4(), ec);
        if (!ec) {
            probe.bind(asio::ip::tcp::endpoint(
                           asio::ip::address_v4::loopback(), 0),
                       ec);
        }
        uint16_t port = 0;
        if (!ec) {
            port = probe.local_endpoint().port();
        }
        probe.close(ec);
        return port;
    }

    bool TryConnect(uint16_t port) {
        asio::io_context io;
        asio::ip::tcp::socket sock(io);
        std::error_code ec;
        sock.connect(asio::ip::tcp::endpoint(
                         asio::ip::make_address("127.0.0.1"), port),
                     ec);
        return !ec;
    }

    template <typename Pred>
    bool WaitFor(Pred&& predicate, int timeout_ms) {
        for (int waited = 0; waited < timeout_ms; waited += 50) {
            if (predicate()) {
                return true;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(50));
        }
        return predicate();
    }

    void TestRestartAndLoopLifetime() {
        xtcp::buf::InitPools();

        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};

        // Cycle 1: bind, accept, dial.
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));
        CHECK(WaitFor([&] { return TryConnect(wan_port); }, 5000));
        CHECK(WaitFor(
            [&] { return manager.GetStats().accepted.load() >= 1; }, 5000));

        manager.Stop();
        // H4: the loop chain must be freed, not leaked through a cycle.
        CHECK(0 == manager.LiveAcceptLoops());
        manager.Stop();  // idempotent: no hang, no double free
        CHECK(0 == manager.LiveAcceptLoops());

        // Cycle 2 (H4): the recycled io_context must drive again after
        // io_.restart(); without it, async_accept never completes and the
        // accepted counter stays frozen.
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));
        CHECK(WaitFor([&] { return TryConnect(wan_port); }, 5000));
        CHECK(WaitFor(
            [&] { return manager.GetStats().accepted.load() >= 2; }, 5000));
        manager.Stop();
        CHECK(0 == manager.LiveAcceptLoops());

        vgww::web::RuleStore::Instance().RemovePortMap(0);
        std::fprintf(stderr,
                     "[portmap] accepted=%llu dial_failed=%llu errors=%llu\n",
                     static_cast<unsigned long long>(
                         manager.GetStats().accepted.load()),
                     static_cast<unsigned long long>(
                         manager.GetStats().dial_failed.load()),
                     static_cast<unsigned long long>(
                         manager.GetStats().accept_errors.load()));
    }

    /// P328: Stop() must clear the failed-port state it is reporting.
    ///
    /// `FailedPorts()` feeds PortmapStats -> the native port-map page, which
    /// names the ports that could not bind. Stop() already drops the acceptors,
    /// the relays and both queues, but it left `failed_ports_` (and the retry
    /// schedule) behind - so after a stop the page still lists ports that the
    /// manager is no longer even trying to open, and a later Start() inherits a
    /// stale backoff for a port it has not attempted yet.
    void TestP328StopClearsFailedPorts() {
        xtcp::buf::InitPools();

        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        // Hold a port so the manager's bind must fail and record it.
        asio::io_context io;
        asio::ip::tcp::acceptor holder(io);
        std::error_code ec;
        holder.open(asio::ip::tcp::v4(), ec);
        CHECK(!ec);
        holder.bind(asio::ip::tcp::endpoint(asio::ip::address_v4::any(), 0), ec);
        CHECK(!ec);
        holder.listen(1, ec);
        CHECK(!ec);
        const uint16_t held_port = holder.local_endpoint().port();
        CHECK(0 != held_port);

        auto& store = vgww::web::RuleStore::Instance();
        store.AttachFile("");
        store.Clear();
        store.AddPortMap({"tcp", held_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};

        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] {
            const auto ports = manager.FailedPorts();
            return !ports.empty() && ports.front() == held_port;
        }, 3000));

        // Precondition: the failed port really is being reported while running.
        {
            const auto ports = manager.FailedPorts();
            CHECK(!ports.empty());
            CHECK(ports.front() == held_port);
        }

        manager.Stop();
        holder.close(ec);

        // After the stop nothing is being attempted, so nothing may be reported.
        // `FailedPorts()` feeds PortmapStats -> the port-map page, which names
        // the ports it could not bind; without this the page keeps listing dead
        // ports as "in use" after the service was stopped.
        const auto after_stop = manager.FailedPorts();
        CHECK(after_stop.empty());

        store.Clear();
    }

    /// A throwing accept completion must cost that one connection, not the
    /// manager thread (which is a std::thread body: an escape terminates the
    /// process) and not the accept chain (the handler is the only place that
    /// re-arms it; skipping the re-arm turns the rule deaf while the UI keeps
    /// listing it).
    void TestAcceptHandlerThrowKeepsTheRuleAlive() {
        xtcp::buf::InitPools();

        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        vgww::web::RuleStore::Instance().Clear();
        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};

        auto threw = std::make_shared<std::atomic<int>>(0);
        manager.SetAcceptProbeForTest([threw] {
            if (0 == threw->fetch_add(1)) {
                throw std::runtime_error("accept body exploded");
            }
        });
        // A previous test can leave connections queued in this recycled WAN
        // port's backlog; those complete the moment the loop arms. Snapshot
        // BEFORE Start so the assertions measure OUR traffic.
        const uint64_t accepted_before = manager.GetStats().accepted.load();
        const uint64_t errors_before = manager.GetStats().handler_errors.load();
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        // Connections: at least one accept body must throw (handler_errors
        // rises), and the chain must keep dialing AFTER that - so the dialed
        // count has to climb by MORE than the number of failures. A single
        // extra dial would be satisfied by the pre-throw accept and would
        // not prove the re-arm survived.
        CHECK(WaitFor(
            [&] {
                TryConnect(wan_port);
                const uint64_t dialed =
                    manager.GetStats().accepted.load() - accepted_before;
                const uint64_t failed =
                    manager.GetStats().handler_errors.load() - errors_before;
                return failed >= 1 && dialed >= failed + 2;
            },
            8000));

        std::printf("B342 accept guard: handler_errors=%llu escaped=%llu "
                    "accepted=%llu\n",
                    static_cast<unsigned long long>(
                        manager.GetStats().handler_errors.load()),
                    static_cast<unsigned long long>(
                        manager.GetStats().escaped_handler_errors.load()),
                    static_cast<unsigned long long>(
                        manager.GetStats().accepted.load()));
        // The firewall must stop the exception INSIDE the completion: nothing
        // may unwind through asio's dispatch frame.
        CHECK(0 == manager.GetStats().escaped_handler_errors.load());

        manager.Stop();
        manager.SetAcceptProbeForTest(nullptr);
        vgww::web::RuleStore::Instance().RemovePortMap(0);
        vgww::web::RuleStore::Instance().Clear();
    }

    /// The RE-ARM half: the next async_accept allocates a socket + operation.
    /// An allocation failure there used to escape the completion handler and
    /// be misattributed as an "escaped handler"; the rule went deaf at that
    /// point. With the firewall it is counted as a re-arm error and the
    /// connection already dialed is unaffected.
    void TestAcceptRearmThrowKeepsTheManagerAlive() {
        xtcp::buf::InitPools();

        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        vgww::web::RuleStore::Instance().Clear();
        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};

        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        const uint64_t accepted_before = manager.GetStats().accepted.load();
        CHECK(WaitFor(
            [&] {
                TryConnect(wan_port);
                return manager.GetStats().accepted.load() >=
                       accepted_before + 1;
            },
            8000));

        auto threw = std::make_shared<std::atomic<int>>(0);
        manager.SetAcceptRearmProbeForTest([threw] {
            if (0 == threw->fetch_add(1)) {
                throw std::runtime_error("re-arm exploded");
            }
        });
        const uint64_t rearm_before = manager.GetStats().rearm_errors.load();
        const uint64_t accepted_mid = manager.GetStats().accepted.load();
        CHECK(WaitFor(
            [&] {
                TryConnect(wan_port);
                return manager.GetStats().accepted.load() >= accepted_mid + 1;
            },
            8000));
        CHECK(WaitFor(
            [&] {
                return manager.GetStats().rearm_errors.load() >=
                       rearm_before + 1;
            },
            3000));
        CHECK(0 == manager.GetStats().escaped_handler_errors.load());
        std::printf("b-rearm portmap: rearm=%llu accepted=%llu\n",
                    static_cast<unsigned long long>(
                        manager.GetStats().rearm_errors.load()),
                    static_cast<unsigned long long>(
                        manager.GetStats().accepted.load()));

        manager.SetAcceptRearmProbeForTest(nullptr);
        manager.Stop();
        vgww::web::RuleStore::Instance().Clear();
    }

    /// A throwing RunLoop ITERATION must cost that iteration, not the manager
    /// thread: the thread body is a std::thread entry, so an escape calls
    /// std::terminate and takes the whole process down. The next pass must
    /// retry the work (here: build the acceptors) and keep forwarding.
    void TestRunLoopThrowKeepsTheManagerAlive() {
        xtcp::buf::InitPools();

        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        vgww::web::RuleStore::Instance().Clear();
        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};

        auto threw = std::make_shared<std::atomic<int>>(0);
        manager.SetLoopProbeForTest([threw] {
            if (0 == threw->fetch_add(1)) {
                throw std::runtime_error("loop body exploded");
            }
        });
        const uint64_t loops_before = manager.GetStats().loop_errors.load();
        manager.Start(&stack, config, send_to_lan, teardown);

        // The throw happens BEFORE the first ApplyRules, so only a surviving
        // thread reaches the next pass and builds the acceptor.
        CHECK(WaitFor(
            [&] {
                return manager.GetStats().loop_errors.load() >=
                       loops_before + 1;
            },
            3000));
        CHECK(WaitFor(
            [&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        // And it still forwards: a real WAN connection is accepted + dialed.
        const uint64_t accepted_before = manager.GetStats().accepted.load();
        CHECK(WaitFor(
            [&] {
                TryConnect(wan_port);
                return manager.GetStats().accepted.load() >=
                       accepted_before + 1;
            },
            8000));
        std::printf("B-loop guard: loop_errors=%llu accepted=%llu\n",
                    static_cast<unsigned long long>(
                        manager.GetStats().loop_errors.load()),
                    static_cast<unsigned long long>(
                        manager.GetStats().accepted.load()));

        manager.SetLoopProbeForTest(nullptr);
        manager.Stop();
        vgww::web::RuleStore::Instance().Clear();
    }

    /// C6: OnStackData must report the truth - a packet that was actually
    /// queued returns true, and only a packet refused by the hard cap is
    /// dropped+counted. The old enqueue-then-test report made the 64th packet
    /// (already queued) return false: the stack saw a spurious window-0.
    void TestOnStackDataBoundary() {
        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();  // idle: the queue is drained nowhere, so it holds
        const uint64_t dropped_before = manager.DroppedPackets();
        uint8_t byte = 1;
        // Exactly 64 fit (the hard cap); every admission reports true.
        for (int i = 0; i < 64; ++i) {
            CHECK(manager.OnStackData(0x1234, &byte, 1));
        }
        // The 65th is TRULY refused (nothing enqueued) and counted.
        CHECK(!manager.OnStackData(0x1234, &byte, 1));
        CHECK(manager.DroppedPackets() == dropped_before + 1);
        std::fprintf(stderr, "[portmap] C6 on-stack boundary ok\n");
    }

    /// C1: one drain feeds two+ packets to the same WAN socket; asio forbids
    /// concurrent composed async_write on one socket. The write_in_flight_
    /// gate must keep at most ONE outstanding write per relay and preserve
    /// byte order (FIFO) end to end.
    void TestSingleOutstandingWanWrite() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};

        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        // batch74: same defect batch34q fixed further down, in a case that
        // was missed. The accept callback runs on the manager thread and can
        // complete before connect() returns, so a baseline sampled AFTER
        // connect() already contains the increment and the predicate
        // "accepted > before" then never fires on a healthy manager
        // (reproduced 2/20 standalone, 2/12 under ctest).
        //
        // Rather than sample the baseline earlier (batch34q's fix, still a
        // before/after delta across an async boundary), this waits on the
        // OBSERVABLE END STATE: Stop() zeroes last_relay_conn_id_, and the
        // accept path stores it before returning, so a non-zero id proves
        // THIS connect() was accepted - no sampling race, and no dependence
        // on counter history carried across Start/Stop cycles.
        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        // Established: the drain now pumps LAN->WAN data through the socket.
        manager.OnStackState(conn_id, 4);
        // Give the manager's RunLoop a few iterations to process the state
        // event (drain drops packets for not-yet-established relays).
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // Inject many packets in rounds with pauses so the bounded data
        // queue drains between rounds; each round's burst must still only
        // start ONE outstanding async_write (the write_in_flight_ gate).
        std::vector<uint8_t> payload(256);
        std::vector<uint8_t> expected;
        uint64_t ordinal = 0;
        for (int round = 0; round < 8; ++round) {
            for (int i = 0; i < 32; ++i) {
                for (size_t j = 0; j < payload.size(); ++j) {
                    payload[j] = static_cast<uint8_t>((ordinal * 7 + j) & 0xFF);
                }
                if (manager.OnStackData(
                        conn_id, payload.data(),
                        static_cast<uint32_t>(payload.size()))) {
                    expected.insert(expected.end(), payload.begin(),
                                    payload.end());
                }
                ++ordinal;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(30));
        }
        CHECK(!expected.empty());

        std::vector<uint8_t> received;
        std::error_code rerr;
        client.non_blocking(true, rerr);
        CHECK(!rerr);
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (received.size() < expected.size() &&
               std::chrono::steady_clock::now() < deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                received.insert(received.end(), buf.begin(),
                                buf.begin() + n);
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } else {
                break;
            }
        }
        CHECK(received.size() == expected.size());
        CHECK(received == expected);
        CHECK(manager.GetStats().wan_write_peak.load() <= 1);
        std::fprintf(stderr,
                     "[portmap] C1 peak-outstanding-writes=%llu sent=%llu "
                     "recvd=%llu\n",
                     static_cast<unsigned long long>(
                         manager.GetStats().wan_write_peak.load()),
                     static_cast<unsigned long long>(expected.size()),
                     static_cast<unsigned long long>(received.size()));

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    /// P1: the LAN->WAN write queue (`Relay::pending`) had NO bound of its own.
    /// RunLoop drains the 64-packet `data_queue_` into `relay.pending` on EVERY
    /// pass, so the "queue full -> OnStackData false -> window 0" backpressure
    /// documented in portmap_manager.h never fires: pending grows at line rate
    /// for as long as the WAN peer does not read, and every packet is up to a
    /// link-frame of memory. That is an unbounded allocation driven by a remote
    /// peer (OOM), not a slow reader.
    ///
    /// The test drives the real path: one WAN connection, established relay, and
    /// a WAN peer that never reads. `receive_buffer_size` is pinned small so the
    /// manager's socket send buffer fills fast and the 1-in-flight write stalls.
    /// Packets are fed SLOWLY (12 per 15 ms, far below the manager's 64-packets-
    /// per-pass drain), so the transient `data_queue_` never overflows: any drop
    /// counted here is the PENDING bound refusing a packet, and any growth of
    /// the pending byte counter past the bound is the unbounded queue itself.
    void TestPendingQueueIsBounded() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.open(asio::ip::tcp::v4(), ec);
        CHECK(!ec);
        client.set_option(asio::socket_base::receive_buffer_size(1024), ec);
        CHECK(!ec);
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        manager.OnStackState(conn_id, 4);   // established: drain pumps to WAN
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // The client never reads, so the WAN write chain stalls and `pending`
        // accumulates. 1024-byte packets, 12 per round, 2 ms apart: ~6 MB/s,
        // far above the ~800 KB/s a non-reading loopback peer drains at, so the
        // queue reaches the cap and the bound must refuse packets.
        constexpr size_t kPacketBytes = 1024;
        const uint64_t dropped_before = manager.PendingDroppedPackets();
        std::vector<uint8_t> payload(kPacketBytes, 0x5A);
        bool overflowed = false;
        size_t admitted = 0;
        for (int round = 0; round < 400 && !overflowed; ++round) {
            for (int i = 0; i < 12; ++i) {
                if (manager.OnStackData(conn_id, payload.data(),
                                        static_cast<uint32_t>(payload.size()))) {
                    ++admitted;
                }
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
            if (manager.PendingDroppedPackets() > dropped_before) {
                overflowed = true;
            }
        }
        const uint64_t peak = manager.PeakPendingBytes();
        std::printf(
            "P1 pending-bounded: admitted=%zu pending_dropped=%llu "
            "peak_bytes=%llu cap=%zu\n",
            admitted,
            static_cast<unsigned long long>(manager.PendingDroppedPackets() -
                                           dropped_before),
            static_cast<unsigned long long>(peak),
            manager.MaxPendingBytes());
        // The relay really carried data into `pending` (not a path that
        // silently discarded everything).
        CHECK(peak > 0);
        // BOUNDED: one packet of slack covers the chunk already handed to the
        // single in-flight async_write when the cap is tested.
        CHECK(peak <= manager.MaxPendingBytes() + kPacketBytes);
        // ... and the bound is ENFORCED by dropping, not by a lucky producer.
        CHECK(overflowed);
        CHECK(admitted > 0);

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    /// P1b: the byte accounting must be SYMMETRIC. `pending_bytes` is raised
    /// when a packet is queued and must fall when PumpOne hands a chunk to the
    /// single in-flight async_write. Without the decrement the counter only
    /// grows, so after 256 KiB of CUMULATIVE traffic (not queued traffic!) the
    /// cap test is permanently true and the relay drops every later packet -
    /// a total stall that is worse than the unbounded queue it replaced.
    ///
    /// The WAN peer READS here, so writes complete and the queue drains. Total
    /// fed is 512 KiB, twice the cap: a leaking counter refuses the second half
    /// and PendingDroppedPackets() becomes non-zero.
    void TestPendingBytesDecrementOnDrain() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        constexpr size_t kPacketBytes = 1024;
        constexpr int kRounds = 32;      // 32 * 16 * 1 KiB = 512 KiB total
        constexpr int kPerRound = 16;
        const uint64_t dropped_before = manager.PendingDroppedPackets();
        std::vector<uint8_t> payload(kPacketBytes, 0x33);
        size_t admitted = 0;
        size_t received = 0;
        client.non_blocking(true, ec);
        CHECK(!ec);
        for (int round = 0; round < kRounds; ++round) {
            for (int i = 0; i < kPerRound; ++i) {
                if (manager.OnStackData(conn_id, payload.data(),
                                        static_cast<uint32_t>(payload.size()))) {
                    ++admitted;
                }
            }
            // Drain the WAN side so the single in-flight write completes and
            // PumpOne keeps popping chunks (the decrement path).
            const auto until =
                std::chrono::steady_clock::now() + std::chrono::milliseconds(20);
            while (std::chrono::steady_clock::now() < until) {
                std::array<uint8_t, 65536> buf{};
                std::error_code e;
                const size_t n = client.read_some(asio::buffer(buf), e);
                if (!e && n > 0) {
                    received += n;
                } else if (e == asio::error::would_block ||
                           e == asio::error::try_again) {
                    std::this_thread::sleep_for(std::chrono::milliseconds(2));
                } else {
                    break;
                }
            }
        }
        // Let the tail drain.
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(5);
        while (received < admitted * kPacketBytes &&
               std::chrono::steady_clock::now() < deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                received += n;
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(2));
            } else {
                break;
            }
        }
        const uint64_t pending_dropped =
            manager.PendingDroppedPackets() - dropped_before;
        std::printf(
            "P1b drain: admitted=%zu received=%zu pending_dropped=%llu "
            "peak_bytes=%llu cap=%zu\n",
            admitted, received,
            static_cast<unsigned long long>(pending_dropped),
            static_cast<unsigned long long>(manager.PeakPendingBytes()),
            manager.MaxPendingBytes());
        CHECK(admitted > 0);
        // 512 KiB of cumulative traffic through a 256 KiB cap: a leaking
        // counter refuses the second half.
        CHECK(0 == pending_dropped);
        CHECK(manager.PeakPendingBytes() <= manager.MaxPendingBytes());

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    /// C5: WAN->LAN backpressure. A LanSender returning false (peer window
    /// full / queue capped) must PAUSE the WAN receive chain - further WAN
    /// data must not be read (and buffered) until the queue drains. Once the
    /// sender accepts again, ResumePausedWanReads (the data plane's drain
    /// signal) re-arms the chain.
    void TestWanReadBackpressure() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        std::atomic<bool> accepting{false};
        std::atomic<uint64_t> lan_calls{0};
        auto send_to_lan = [&](uint64_t, const uint8_t*, uint32_t) -> bool {
            lan_calls.fetch_add(1, std::memory_order_relaxed);
            return accepting.load(std::memory_order_relaxed);
        };
        const auto teardown = [](uint64_t, bool) {};

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        // batch34q: read the baseline BEFORE connecting. The accept callback
        // runs on the manager thread and can complete before connect()
        // returns; a baseline sampled afterwards already contains the
        // increment, so the wait below could never succeed (flaky test).
        const uint64_t accepted_before = manager.GetStats().accepted.load();

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] {
            return manager.GetStats().accepted.load() > accepted_before;
        }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();

        manager.OnStackState(conn_id, 4);  // established -> ArmWanRead
        // Give the RunLoop time to process the state event (arm the read).
        std::this_thread::sleep_for(std::chrono::milliseconds(300));
        // First WAN datagram: the sender rejects it -> the chain pauses.
        std::error_code send_err;
        client.send(asio::buffer("aaa", 3), 0, send_err);
        CHECK(!send_err);
        CHECK(WaitFor([&] { return lan_calls.load() >= 1; }, 3000));

        // More WAN data arrives while the LAN side is still full: the receive
        // chain must stay HARD-paused (no further send_to_lan_ invocation,
        // no matter how much data is buffered).
        client.send(asio::buffer("bbb", 3), 0, ec);
        CHECK(!ec);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));
        CHECK(lan_calls.load() == 1);

        // Queue drains (accepted): the drain signal re-arms the chain, which
        // consumes the buffered WAN datagram.
        accepting.store(true, std::memory_order_relaxed);
        manager.ResumePausedWanReads();
        CHECK(WaitFor([&] { return lan_calls.load() >= 2; }, 3000));

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

// batch83: the data plane implements TCP forwarding ONLY. A "udp" rule must
// never bind a TCP acceptor on the WAN port: that would both fake a feature the
// relay cannot honor and squat the port against a real UDP service.
//
// Three layers enforce this today (native form offers tcp only,
// POST /api/portmap answers 400 for non-tcp, ApplyRules skips non-tcp), but the
// manager layer - the one that actually owns the sockets - had NO test. Someone
// "helpfully" widening the accept path would bind a TCP listener for a UDP rule
// and every existing test would stay green.
//
// The assertion is deterministic, not timing based: LiveAcceptLoops() is a
// process-wide count of live accept chains, so a UDP-only rule set must leave it
// at 0 while a TCP rule drives it to 1.
void TestB83UdpRuleNeverBindsTcpAcceptor() {
    NullBackend backend;
    xtcp::XtcpStack stack(&backend);
    stack.SetMaxConnections(16);

    vgww::core::Config config;
    config.gateway.ipv4 = kGatewayIp;
    config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
    config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

    auto& manager = vgww::relay::PortMapManager::Instance();
    manager.Stop();
    const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
        return true;
    };
    const auto teardown = [](uint64_t, bool) {};

    vgww::web::RuleStore::Instance().AttachFile("");
    vgww::web::RuleStore::Instance().Clear();
    CHECK(0 == vgww::relay::PortMapManager::LiveAcceptLoops());

    // (1) A UDP-only rule must NOT create an accept chain, and must not even be
    //     reported as a failed bind (it is skipped by design, not attempted).
    const uint16_t udp_port = ProbeFreePort();
    CHECK(0 != udp_port);
    vgww::web::RuleStore::Instance().AddPortMap(
        {"udp", udp_port, "127.0.0.1", 45678});

    // batch312: bind_failed is cumulative across the process; assert the
    // DELTA so an earlier test that exercised a failed bind cannot break
    // this one (the rule must not even attempt a bind).
    const uint64_t bind_failed_before_udp =
        manager.GetStats().bind_failed.load();
    manager.Start(&stack, config, send_to_lan, teardown);
    // Give the manager the same window a real TCP rule needs to come up.
    const bool udp_spawned_a_loop =
        WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 1500);
    const uint64_t bind_failed_udp =
        manager.GetStats().bind_failed.load() - bind_failed_before_udp;
    std::printf("B83 udp-only: accept_loops=%zu spawned=%d bind_failed=%llu\n",
                vgww::relay::PortMapManager::LiveAcceptLoops(),
                udp_spawned_a_loop ? 1 : 0,
                static_cast<unsigned long long>(bind_failed_udp));
    CHECK(!udp_spawned_a_loop);                       // no TCP acceptor
    CHECK(0 == vgww::relay::PortMapManager::LiveAcceptLoops());
    CHECK(0 == bind_failed_udp);                      // skipped, not attempted
    // NOTE: binding a UDP socket here to prove the port is "still free" would
    // be a DIFFERENT assertion with a different failure mode - ProbeFreePort()
    // reserves the port over TCP, so its UDP side has no reservation at all and
    // any unrelated process can hold it. What this test owns is the accept-chain
    // count above; port availability is not its contract.
    manager.Stop();
    CHECK(0 == vgww::relay::PortMapManager::LiveAcceptLoops());

    // (2) Positive control: the SAME manager with a TCP rule on the SAME port
    //     DOES create the chain. Without this the test above could pass simply
    //     because the manager never starts at all.
    vgww::web::RuleStore::Instance().Clear();
    vgww::web::RuleStore::Instance().AddPortMap(
        {"tcp", udp_port, "127.0.0.1", 45678});
    manager.Start(&stack, config, send_to_lan, teardown);
    const bool tcp_spawned_a_loop =
        WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000);
    std::printf("B83 tcp-control: accept_loops=%zu spawned=%d\n",
                vgww::relay::PortMapManager::LiveAcceptLoops(),
                tcp_spawned_a_loop ? 1 : 0);
    CHECK(tcp_spawned_a_loop);
    manager.Stop();
    CHECK(0 == vgww::relay::PortMapManager::LiveAcceptLoops());

    vgww::web::RuleStore::Instance().Clear();
}

// batch86: the accept path dials the LAN client by parsing rule_copy.lan_ip
// with sscanf_s("%u.%u.%u.%u"). That return value used to be ignored: a short
// parse left the zero-initialised octets in place, so the stack was asked to
// connect to 0.0.0.0 instead of the rule being rejected - a plausible-but-broken
// endpoint rather than an error.
//
// Every shipped producer validates the address first (POST /api/portmap and the
// rules-file loader both run ParseIpv4, and the native form formats a parsed
// value), so this guard is a redundancy. It still has to be TESTED, because the
// failure mode is a wrong ADDRESS, not an error: a future fourth producer that
// writes RuleStore::AddPortMap directly - which performs no address validation,
// as this test does - would dial 0.0.0.0 silently and nothing would notice.
//
// Assertion shape: the WAN accept must happen (so the accept loop is provably
// alive and the rule was really matched), and then the DIAL must be refused and
// COUNTED, with `accepted` unchanged. Counting is what separates "rejected" from
// "silently did nothing".
void TestB86MalformedLanIpIsRefusedNotZeroDialed() {
    NullBackend backend;
    xtcp::XtcpStack stack(&backend);
    stack.SetMaxConnections(16);

    vgww::core::Config config;
    config.gateway.ipv4 = kGatewayIp;
    config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
    config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

    auto& manager = vgww::relay::PortMapManager::Instance();
    manager.Stop();
    const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
        return true;
    };
    const auto teardown = [](uint64_t, bool) {};

    vgww::web::RuleStore::Instance().AttachFile("");
    vgww::web::RuleStore::Instance().Clear();

    const uint16_t wan_port = ProbeFreePort();
    CHECK(0 != wan_port);
    // Bypass the route-layer validation on purpose: this is exactly the
    // "fourth producer" the guard exists for.
    vgww::web::RuleStore::Instance().AddPortMap(
        {"tcp", wan_port, "not-an-ip", 45678});

    const uint64_t dial_failed_before = manager.GetStats().dial_failed.load();
    const uint64_t accepted_before = manager.GetStats().accepted.load();

    manager.Start(&stack, config, send_to_lan, teardown);
    CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));
    // Drive one accepted WAN connection through the dial path.
    CHECK(WaitFor([&] { return TryConnect(wan_port); }, 5000));
    const bool counted = WaitFor(
        [&] {
            return manager.GetStats().dial_failed.load() > dial_failed_before;
        },
        5000);
    std::printf(
        "B86 malformed lan_ip: accept_loops=%zu dial_failed=%llu "
        "(was %llu) accepted=%llu (was %llu)\n",
        vgww::relay::PortMapManager::LiveAcceptLoops(),
        static_cast<unsigned long long>(manager.GetStats().dial_failed.load()),
        static_cast<unsigned long long>(dial_failed_before),
        static_cast<unsigned long long>(manager.GetStats().accepted.load()),
        static_cast<unsigned long long>(accepted_before));
    CHECK(counted);  // the dial was refused AND observed
    CHECK(0 == manager.GetStats().accepted.load() - accepted_before);
    manager.Stop();
    CHECK(0 == vgww::relay::PortMapManager::LiveAcceptLoops());

    // Positive control: the same manager and port with a WELL-FORMED address
    // must reach the stack (conn_id != 0 -> accepted increments). Without this
    // the assertions above could pass because the dial never happens at all.
    vgww::web::RuleStore::Instance().Clear();
    vgww::web::RuleStore::Instance().AddPortMap(
        {"tcp", wan_port, "127.0.0.1", 45678});
    const uint64_t dial_failed_before_ok = manager.GetStats().dial_failed.load();
    manager.Start(&stack, config, send_to_lan, teardown);
    CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));
    CHECK(WaitFor([&] { return TryConnect(wan_port); }, 5000));
    const bool dialed = WaitFor(
        [&] { return manager.GetStats().accepted.load() > accepted_before; },
        5000);
    std::printf(
        "B86 valid lan_ip: dial_failed=%llu (was %llu) accepted=%llu\n",
        static_cast<unsigned long long>(manager.GetStats().dial_failed.load()),
        static_cast<unsigned long long>(dial_failed_before_ok),
        static_cast<unsigned long long>(manager.GetStats().accepted.load()));
    CHECK(dialed);
    CHECK(0 == manager.GetStats().dial_failed.load() - dial_failed_before_ok);
    manager.Stop();
    CHECK(0 == vgww::relay::PortMapManager::LiveAcceptLoops());

    vgww::web::RuleStore::Instance().Clear();
}

/// P148 P2-9: a WAN port held by another process must NOT be re-bound on
/// every ApplyRules pass. The RunLoop polls the RuleStore every 20 ticks of a
/// 200 us loop (250 passes/s), so the pre-fix retry burned ~250 failing
/// open/bind/listen syscalls, ~250 stderr lines and +250 on bind_failed every
/// second. With the exponential backoff (1 s, 2 s, 4 s ... 60 s) a one-second
/// window may contain at most the first retry plus a couple of scheduling
/// slop attempts.
void TestP148FailedBindRetriesWithBackoff() {
    vgww::core::Config config;
    config.gateway.ipv4 = kGatewayIp;
    config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
    config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

    NullBackend backend;
    xtcp::XtcpStack stack(&backend);
    stack.SetMaxConnections(16);

    auto& manager = vgww::relay::PortMapManager::Instance();
    auto& store = vgww::web::RuleStore::Instance();
    manager.Stop();
    store.AttachFile("");
    store.Clear();

    const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
        return true;
    };
    const auto teardown = [](uint64_t, bool) {};

    // Hold the port exclusively so every manager bind attempt fails.
    asio::io_context io;
    asio::ip::tcp::acceptor holder(io);
    std::error_code ec;
    holder.open(asio::ip::tcp::v4(), ec);
    CHECK(!ec);
    BOOL exclusive = TRUE;
    CHECK(0 == ::setsockopt(holder.native_handle(), SOL_SOCKET,
                            SO_EXCLUSIVEADDRUSE,
                            reinterpret_cast<const char*>(&exclusive),
                            sizeof(exclusive)));
    holder.bind(asio::ip::tcp::endpoint(asio::ip::address_v4::any(), 0), ec);
    CHECK(!ec);
    holder.listen(1, ec);
    CHECK(!ec);
    const uint16_t held_port = holder.local_endpoint().port();
    CHECK(0 != held_port);
    store.AddPortMap({"tcp", held_port, "127.0.0.1", 45678});

    manager.Start(&stack, config, send_to_lan, teardown);
    const uint64_t before = manager.GetStats().bind_failed.load();
    CHECK(WaitFor([&] {
        return manager.GetStats().bind_failed.load() > before;
    }, 3000));

    // Deterministic gate. ApplyRules is manager-thread confined, so the
    // manager is stopped first (Stop joins the thread) and the seam is driven
    // synchronously. At this point the FIRST 1 s backoff is still outstanding,
    // so an unchanged-rule pass must return before touching the port at all.
    // This is the assertion that actually pins the fix - a wall-clock rate
    // depends on how fast the RunLoop polls under load, while this asserts the
    // branch itself. Pre-fix (no gate) each pass ran the full body and bumped
    // both counters.
    manager.Stop();
    const uint64_t gate_bind_before = manager.GetStats().bind_failed.load();
    const uint64_t gate_pass_before = manager.GetStats().apply_passes.load();
    manager.ApplyRulesForTest();
    manager.ApplyRulesForTest();
    manager.ApplyRulesForTest();
    const uint64_t gate_bind_after = manager.GetStats().bind_failed.load();
    const uint64_t gate_pass_after = manager.GetStats().apply_passes.load();
    std::printf("P148 gate: bind_failed %llu -> %llu, apply_passes %llu -> %llu\n",
                static_cast<unsigned long long>(gate_bind_before),
                static_cast<unsigned long long>(gate_bind_after),
                static_cast<unsigned long long>(gate_pass_before),
                static_cast<unsigned long long>(gate_pass_after));
    CHECK(gate_bind_after == gate_bind_before);    // backoff honoured
    CHECK(gate_pass_after == gate_pass_before);    // no wasted rebuild

    // Wall-clock cross-check on a fresh manager: one failed bind, then a
    // one-second window. Restart rebuilds the acceptors once (binds again);
    // the retry schedule carried over from the run above is >= 1 s out, so
    // the window may hold at most that single rebuild attempt.
    manager.Start(&stack, config, send_to_lan, teardown);
    const uint64_t restart_base = manager.GetStats().bind_failed.load();
    CHECK(WaitFor([&] {
        return manager.GetStats().bind_failed.load() > restart_base;
    }, 3000));
    const uint64_t window_start = manager.GetStats().bind_failed.load();
    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    const uint64_t window_end = manager.GetStats().bind_failed.load();
    const uint64_t delta = window_end - window_start;
    std::printf("P148 backoff: bind_failed delta over 1s = %llu\n",
                static_cast<unsigned long long>(delta));
    // Backoff >= 1 s => at most one scheduled retry in the window; the cap of
    // 5 tolerates scheduler slop while staying 50x below the pre-fix ~250.
    CHECK(delta <= 5);

    manager.Stop();
    holder.close(ec);
    store.Clear();
    CHECK(WaitFor([&] {
        return vgww::relay::PortMapManager::LiveAcceptLoops() == 0;
    }, 3000));
}

/// batch312: ApplyRules is change-driven (RuleStore::Rev) instead of
/// rebuilding the wanted set on every RunLoop pass (~10/s, allocating in
/// proportion to the rule count for the life of the process), but a failed
/// bind must still be retried without a rule change - the WAN port may be
/// released by another process later.
void TestB312ApplyRulesIsChangeDriven() {
    NullBackend backend;
    xtcp::XtcpStack stack(&backend);
    stack.SetMaxConnections(16);

    vgww::core::Config config;
    config.gateway.ipv4 = kGatewayIp;
    config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
    config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

    auto& manager = vgww::relay::PortMapManager::Instance();
    auto& store = vgww::web::RuleStore::Instance();
    manager.Stop();
    store.AttachFile("");
    store.Clear();

    const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
        return true;
    };
    const auto teardown = [](uint64_t, bool) {};

    // (1) An unchanged (empty) rule set must not rebuild on every pass. The
    //     counter is cumulative across the process, so wait for THIS start's
    //     first pass (a delta), not for an absolute >= 1.
    const uint64_t passes_before_start =
        manager.GetStats().apply_passes.load();
    manager.Start(&stack, config, send_to_lan, teardown);
    CHECK(WaitFor([&] {
        return manager.GetStats().apply_passes.load() > passes_before_start;
    }, 3000));
    const uint64_t settled = manager.GetStats().apply_passes.load();
    std::this_thread::sleep_for(std::chrono::milliseconds(1500));
    const uint64_t idle = manager.GetStats().apply_passes.load();
    std::printf("B312 idle: apply_passes %llu -> %llu\n",
                static_cast<unsigned long long>(settled),
                static_cast<unsigned long long>(idle));
    CHECK(idle == settled);   // nothing changed: no rebuild at all

    // (2) A rule change must still be picked up within a poll.
    const uint16_t wan_port = ProbeFreePort();
    CHECK(0 != wan_port);
    store.AddPortMap({"tcp", wan_port, "127.0.0.1", 45678});
    CHECK(WaitFor([&] {
        return manager.GetStats().apply_passes.load() > idle;
    }, 3000));
    CHECK(WaitFor([&] { return vgww::relay::PortMapManager::LiveAcceptLoops() >= 1; }, 3000));
    const uint64_t after_add = manager.GetStats().apply_passes.load();
    std::this_thread::sleep_for(std::chrono::milliseconds(1500));
    CHECK(manager.GetStats().apply_passes.load() == after_add);

    manager.Stop();
    store.Clear();

    // (3) A failed bind must be retried WITHOUT a rule change: hold the port
    //     exclusively, let the manager fail to bind it, then release it. The
    //     manager must bind on a later pass and go quiet again afterwards.
    asio::io_context io;
    asio::ip::tcp::acceptor holder(io);
    std::error_code ec;
    holder.open(asio::ip::tcp::v4(), ec);
    CHECK(!ec);
    BOOL exclusive = TRUE;
    CHECK(0 == ::setsockopt(holder.native_handle(), SOL_SOCKET,
                            SO_EXCLUSIVEADDRUSE,
                            reinterpret_cast<const char*>(&exclusive),
                            sizeof(exclusive)));
    holder.bind(asio::ip::tcp::endpoint(asio::ip::address_v4::any(), 0), ec);
    CHECK(!ec);
    holder.listen(1, ec);
    CHECK(!ec);
    const uint16_t held_port = holder.local_endpoint().port();
    CHECK(0 != held_port);
    store.AddPortMap({"tcp", held_port, "127.0.0.1", 45678});

    const uint64_t bind_failed_before = manager.GetStats().bind_failed.load();
    manager.Start(&stack, config, send_to_lan, teardown);
    CHECK(WaitFor([&] {
        return manager.GetStats().bind_failed.load() > bind_failed_before;
    }, 3000));
    const uint64_t retrying = manager.GetStats().apply_passes.load();
    std::this_thread::sleep_for(std::chrono::milliseconds(1500));
    const uint64_t retried = manager.GetStats().apply_passes.load();
    std::printf("B312 retry: apply_passes %llu -> %llu bind_failed=%llu\n",
                static_cast<unsigned long long>(retrying),
                static_cast<unsigned long long>(retried),
                static_cast<unsigned long long>(
                    manager.GetStats().bind_failed.load()));
    CHECK(retried > retrying);   // failed bind keeps being retried

    holder.close(ec);
    CHECK(WaitFor([&] { return vgww::relay::PortMapManager::LiveAcceptLoops() >= 1; }, 5000));
    const uint64_t bound = manager.GetStats().apply_passes.load();
    std::this_thread::sleep_for(std::chrono::milliseconds(1500));
    CHECK(manager.GetStats().apply_passes.load() == bound);  // quiet again

    manager.Stop();
    store.Clear();
}

    void TestW11WanEofIsGraceful() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<int> seen{-1};
        const auto teardown = [&seen](uint64_t, bool g) {
            seen.store(g ? 1 : 0);
        };
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // A normal WAN half-close must deliver a graceful FIN to the LAN
        // side rather than an abrupt reset.
        client.close(ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return seen.load() >= 0; }, 5000));
        CHECK(seen.load() == 1);

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    void TestW11CloseWaitDrainsBeforeFin() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<int> resets{0};
        std::atomic<bool> graceful_teardown_seen{false};
        const auto teardown = [&resets, &graceful_teardown_seen](uint64_t,
                                                                 bool graceful) {
            if (!graceful) {
                resets.fetch_add(1);
            } else {
                graceful_teardown_seen.store(true);
            }
        };
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // A LAN half-close must not truncate data already queued for the WAN
        // peer: every pending byte must arrive before the FIN, and the
        // teardown must not be an abrupt reset. Enqueue the payload first and
        // wait until it has actually reached the WAN peer before announcing
        // kCloseWait, mirroring xtcp's in-order delivery (data, then FIN).
        std::vector<uint8_t> payload(512);
        std::vector<uint8_t> expected;
        for (int i = 0; i < 4; ++i) {
            for (size_t j = 0; j < payload.size(); ++j) {
                payload[j] = static_cast<uint8_t>((i * 31 + j) & 0xFF);
            }
            if (manager.OnStackData(
                    conn_id, payload.data(),
                    static_cast<uint32_t>(payload.size()))) {
                expected.insert(expected.end(), payload.begin(),
                                payload.end());
            }
        }
        CHECK(!expected.empty());

        std::vector<uint8_t> received;
        client.non_blocking(true, ec);
        CHECK(!ec);
        const auto data_deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (received.size() < expected.size() &&
               std::chrono::steady_clock::now() < data_deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                received.insert(received.end(), buf.begin(), buf.begin() + n);
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } else {
                break;
            }
        }
        CHECK(received.size() == expected.size());
        CHECK(received == expected);

        manager.OnStackState(conn_id, 7);
        bool saw_eof = false;
        const auto fin_deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (!saw_eof && std::chrono::steady_clock::now() < fin_deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                received.insert(received.end(), buf.begin(), buf.begin() + n);
            } else if (e == asio::error::eof) {
                saw_eof = true;
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } else {
                break;
            }
        }
        CHECK(saw_eof);
        client.close(ec);
        CHECK(WaitFor([&] { return graceful_teardown_seen.load(); }, 5000));
        CHECK(resets.load() == 0);
        CHECK(graceful_teardown_seen.load());
        std::fprintf(stderr,
                     "[portmap] W11 D2 drain-before-FIN recvd=%llu "
                     "eof=%d resets=%d graceful=%d\n",
                     static_cast<unsigned long long>(received.size()),
                     saw_eof ? 1 : 0, resets.load(),
                     graceful_teardown_seen.load() ? 1 : 0);

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    void TestW11StateQueueIsDeduplicatedAndBounded() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // Repeating the same (conn_id, state) must not accumulate: a peer
        // that floods identical transitions must not grow the state queue
        // without bound.
        for (int i = 0; i < 200; ++i) {
            manager.OnStackState(conn_id, 7);
        }
        CHECK(manager.StateQueueDepth() <= 1);

        // Many DIFFERENT states in one burst are still capped at the hard
        // limit, so a hostile/buggy caller cannot drive unbounded growth.
        for (int i = 0; i < 500; ++i) {
            manager.OnStackState(static_cast<uint64_t>(0x9000 + i),
                                 1 + (i % 11));
        }
        CHECK(manager.StateQueueDepth() <= 64);
        std::fprintf(stderr,
                     "[portmap] W11 D3 state-queue depth=%llu\n",
                     static_cast<unsigned long long>(
                         manager.StateQueueDepth()));

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    void TestW11CloseWaitUnderFullStateQueue() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<bool> graceful_teardown_seen{false};
        const auto teardown = [&graceful_teardown_seen](uint64_t, bool g) {
            if (g) graceful_teardown_seen.store(true);
        };
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // A saturated state queue must NOT swallow the half-close intent:
        // the relay still has to emit a FIN toward the WAN peer.
        for (int i = 0; i < 500; ++i) {
            manager.OnStackState(static_cast<uint64_t>(0xA000 + i),
                                 1 + (i % 11));
        }
        manager.OnStackState(conn_id, 7);

        client.non_blocking(true, ec);
        CHECK(!ec);
        bool saw_eof = false;
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (!saw_eof && std::chrono::steady_clock::now() < deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                (void)n;
            } else if (e == asio::error::eof) {
                saw_eof = true;
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } else {
                break;
            }
        }
        CHECK(saw_eof);
        client.close(ec);
        CHECK(WaitFor([&] { return graceful_teardown_seen.load(); }, 5000));
        CHECK(graceful_teardown_seen.load());
        std::fprintf(stderr,
                     "[portmap] W11 full-state-queue closewait eof=%d "
                     "graceful=%d\n",
                     saw_eof ? 1 : 0, graceful_teardown_seen.load() ? 1 : 0);

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    void TestW11CloseWaitDrainsQueuedDataBeforeFin() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<int> resets{0};
        std::atomic<bool> graceful_teardown_seen{false};
        const auto teardown = [&resets, &graceful_teardown_seen](uint64_t,
                                                                 bool g) {
            if (!g) resets.fetch_add(1);
            else graceful_teardown_seen.store(true);
        };
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // Queue several chunks and announce the half-close back-to-back: the
        // manager must drain every queued byte before it shuts the WAN send
        // direction, even though the FIN intent may be seen mid-pass.
        std::vector<uint8_t> expected;
        std::vector<uint8_t> payload(64 * 1024, 0);
        for (int i = 0; i < 4; ++i) {
            for (size_t j = 0; j < payload.size(); ++j) {
                payload[j] = static_cast<uint8_t>((i * 37 + 11) & 0xFF);
            }
            if (manager.OnStackData(conn_id, payload.data(),
                                    static_cast<uint32_t>(payload.size()))) {
                expected.insert(expected.end(), payload.begin(),
                                payload.end());
            }
        }
        CHECK(!expected.empty());
        manager.OnStackState(conn_id, 7);

        std::vector<uint8_t> received;
        client.non_blocking(true, ec);
        CHECK(!ec);
        bool saw_eof = false;
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (!saw_eof && std::chrono::steady_clock::now() < deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                received.insert(received.end(), buf.begin(), buf.begin() + n);
            } else if (e == asio::error::eof) {
                saw_eof = true;
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } else {
                break;
            }
        }
        CHECK(saw_eof);
        CHECK(received.size() == expected.size());
        CHECK(received == expected);
        CHECK(resets.load() == 0);
        client.close(ec);
        CHECK(WaitFor([&] { return graceful_teardown_seen.load(); }, 5000));
        CHECK(graceful_teardown_seen.load());
        std::fprintf(stderr,
                     "[portmap] W11 queued-drain closewait recvd=%llu "
                     "eof=%d\n",
                     static_cast<unsigned long long>(received.size()),
                     saw_eof ? 1 : 0);

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    void TestW11LateDataAfterFinIsDroppedNotReset() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<int> resets{0};
        std::atomic<bool> graceful_teardown_seen{false};
        const auto teardown = [&resets, &graceful_teardown_seen](uint64_t,
                                                                 bool g) {
            if (!g) resets.fetch_add(1);
            else graceful_teardown_seen.store(true);
        };
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));
        manager.OnStackState(conn_id, 7);

        client.non_blocking(true, ec);
        CHECK(!ec);
        bool saw_eof = false;
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (!saw_eof && std::chrono::steady_clock::now() < deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                (void)n;
            } else if (e == asio::error::eof) {
                saw_eof = true;
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } else {
                break;
            }
        }
        CHECK(saw_eof);

        // A FIN-era retransmission arriving after shutdown(SD_SEND) must be
        // dropped (counted), never written to the shut socket: doing so would
        // fail with WSAESHUTDOWN and force a RST teardown.
        std::vector<uint8_t> late(256, 0x7E);
        CHECK(manager.OnStackData(conn_id, late.data(),
                                  static_cast<uint32_t>(late.size())));
        CHECK(WaitFor(
            [&] { return manager.LateAfterFinDropped() > 0; }, 5000));
        CHECK(manager.LateAfterFinDropped() > 0);
        CHECK(resets.load() == 0);
        client.close(ec);
        CHECK(WaitFor([&] { return graceful_teardown_seen.load(); }, 5000));
        CHECK(graceful_teardown_seen.load());
        std::fprintf(stderr,
                     "[portmap] W11 late-after-FIN dropped=%llu resets=%d\n",
                     static_cast<unsigned long long>(
                         manager.LateAfterFinDropped()),
                     resets.load());

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    void TestW11CloseWaitDoesNotShutdownDuringInFlightWrite() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<bool> graceful_teardown_seen{false};
        const auto teardown = [&graceful_teardown_seen](uint64_t, bool g) {
            if (g) graceful_teardown_seen.store(true);
        };
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        CHECK(0 != conn_id);

        manager.OnStackState(conn_id, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // A large enqueue starts a composed async_write. Announce the
        // half-close while that write is outstanding, then enqueue a second
        // chunk: acting on the intent mid-write would truncate this tail.
        std::vector<uint8_t> payload(96 * 1024, 0x5A);
        CHECK(manager.OnStackData(conn_id, payload.data(),
                                  static_cast<uint32_t>(payload.size())));
        manager.OnStackState(conn_id, 7);
        std::vector<uint8_t> tail(64 * 1024, 0x3C);
        CHECK(manager.OnStackData(conn_id, tail.data(),
                                  static_cast<uint32_t>(tail.size())));
        const size_t total = payload.size() + tail.size();

        std::vector<uint8_t> received;
        client.non_blocking(true, ec);
        CHECK(!ec);
        bool saw_eof = false;
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(10);
        while (!saw_eof && std::chrono::steady_clock::now() < deadline) {
            std::array<uint8_t, 65536> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (!e && n > 0) {
                received.insert(received.end(), buf.begin(), buf.begin() + n);
            } else if (e == asio::error::eof) {
                saw_eof = true;
            } else if (e == asio::error::would_block ||
                       e == asio::error::try_again) {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
            } else {
                break;
            }
        }
        CHECK(saw_eof);
        CHECK(received.size() == total);
        client.close(ec);
        CHECK(WaitFor([&] { return graceful_teardown_seen.load(); }, 5000));
        CHECK(graceful_teardown_seen.load());
        std::fprintf(stderr,
                     "[portmap] W11 in-flight closewait recvd=%llu eof=%d\n",
                     static_cast<unsigned long long>(received.size()),
                     saw_eof ? 1 : 0);

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    void TestW11WanResetIsNotGraceful() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        vgww::web::RuleStore::Instance().AddPortMap(
            {"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<int> resets{0};
        const auto teardown = [&resets](uint64_t, bool graceful) {
            if (!graceful) resets.fetch_add(1);
        };
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));

        manager.OnStackState(manager.LastRelayConnId(), 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));

        // A hard RST from the WAN side is NOT a clean EOF: teardown must be
        // non-graceful, not the D1 graceful path.
        struct linger lo{};
        lo.l_onoff = 1;
        lo.l_linger = 0;
        setsockopt(client.native_handle(), SOL_SOCKET, SO_LINGER,
                   reinterpret_cast<const char*>(&lo), sizeof(lo));
        client.close(ec);
        CHECK(WaitFor([&] { return resets.load() > 0; }, 5000));
        CHECK(resets.load() > 0);

        manager.Stop();
        vgww::web::RuleStore::Instance().RemovePortMap(0);
    }

    /// P147 P1-7: a WAN peer that never sends FIN and a LAN service that never
    /// closes used to pin the relay (and its xtcp connection) for the life of
    /// the process - ArmWanRead only ever ended on `err || 0 == n`, and Relay
    /// had no timestamp at all. The idle sweep must reclaim such a relay, and
    /// it must do so GRACEFULLY (a RST would look like a spurious reset to a
    /// client that still considers the connection fine).
    void TestP147IdleSweepClosesSilentRelay() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};
        // Short idle threshold: the production default is 300 s.
        config.portmap.idle_timeout_s = 2;

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        auto& store = vgww::web::RuleStore::Instance();
        store.Clear();
        store.AddPortMap({"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        std::atomic<int> graceful{0};
        std::atomic<int> resets{0};
        const auto teardown = [&graceful, &resets](uint64_t, bool g) {
            if (g) graceful.fetch_add(1);
            else resets.fetch_add(1);
        };
        const uint64_t reaped_before = manager.GetStats().idle_reaped.load();
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        manager.OnStackState(conn_id, 4);   // established, then total silence
        CHECK(WaitFor([&] { return manager.RelayCountForTest() >= 1; }, 5000));

        // The relay is silent: it must be reaped within a small multiple of
        // the threshold (sweep cadence is every 20 RunLoop passes).
        const bool reaped = WaitFor([&] {
            return manager.GetStats().idle_reaped.load() >= reaped_before + 1 &&
                   manager.RelayCountForTest() == 0;
        }, 20000);
        std::printf("P147 idle sweep: reaped=%llu live=%zu graceful=%d "
                    "resets=%d\n",
                    static_cast<unsigned long long>(
                        manager.GetStats().idle_reaped.load() - reaped_before),
                    manager.RelayCountForTest(), graceful.load(),
                    resets.load());
        CHECK(reaped);
        CHECK(1 == graceful.load());   // graceful, not a RST
        CHECK(0 == resets.load());

        // The WAN peer must observe the close (it was a real socket).
        client.non_blocking(true, ec);
        bool saw_end = false;
        const auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(5);
        while (!saw_end && std::chrono::steady_clock::now() < deadline) {
            std::array<uint8_t, 256> buf{};
            std::error_code e;
            const size_t n = client.read_some(asio::buffer(buf), e);
            if (0 == n || e == asio::error::eof ||
                e == asio::error::connection_reset) {
                saw_end = true;
            } else if (e && e != asio::error::would_block &&
                       e != asio::error::try_again) {
                saw_end = true;
            } else {
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
            }
        }
        CHECK(saw_end);
        client.close(ec);

        manager.Stop();
        store.Clear();
    }

    /// P147 P1-7 (the other half): the sweep must NOT reap a relay that is
    /// actively carrying traffic. The stamp is refreshed by a WAN read that
    /// delivered bytes, so a connection used more often than the threshold
    /// must survive arbitrarily long.
    void TestP147IdleSweepKeepsActiveRelay() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};
        config.portmap.idle_timeout_s = 2;

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        auto& store = vgww::web::RuleStore::Instance();
        store.Clear();
        store.AddPortMap({"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        std::atomic<uint64_t> lan_bytes{0};
        auto send_to_lan = [&lan_bytes](uint64_t, const uint8_t*, uint32_t len) {
            lan_bytes.fetch_add(len, std::memory_order_relaxed);
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};
        const uint64_t reaped_before = manager.GetStats().idle_reaped.load();
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        manager.OnStackState(conn_id, 4);
        CHECK(WaitFor([&] { return manager.RelayCountForTest() >= 1; }, 5000));

        // Keep the WAN->LAN direction busy for ~2.5 thresholds.
        const auto until =
            std::chrono::steady_clock::now() + std::chrono::seconds(5);
        while (std::chrono::steady_clock::now() < until) {
            const char ping[] = "keepalive";
            std::error_code we;
            asio::write(client, asio::buffer(ping, sizeof(ping) - 1), we);
            if (we) break;
            std::this_thread::sleep_for(std::chrono::milliseconds(300));
        }
        std::printf("P147 idle keeps active: reaped_delta=%llu live=%zu "
                    "lan_bytes=%llu\n",
                    static_cast<unsigned long long>(
                        manager.GetStats().idle_reaped.load() - reaped_before),
                    manager.RelayCountForTest(),
                    static_cast<unsigned long long>(lan_bytes.load()));
        CHECK(0 == manager.GetStats().idle_reaped.load() - reaped_before);
        CHECK(1 == manager.RelayCountForTest());
        CHECK(lan_bytes.load() > 0);   // the traffic really reached the LAN hook
        client.close(ec);

        manager.Stop();
        store.Clear();
    }

    /// P147 P1-8: `relays_` had NO cap of its own; the only backstop was
    /// xtcp's GLOBAL max_conns counter, which portmap shares with every
    /// normal outbound NAT flow. One flooded WAN port could therefore starve
    /// the whole gateway. The accept path must refuse (and count) new relays
    /// once the total cap is reached - before dialing, so no xtcp slot is
    /// consumed.
    void TestP147RelayCapRefusesFlood() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};
        config.portmap.max_relays = 2;
        config.portmap.max_relays_per_rule = 2;   // per-rule cap out of the way
        config.portmap.idle_timeout_s = 0;        // no sweep during the flood

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        auto& store = vgww::web::RuleStore::Instance();
        store.Clear();
        store.AddPortMap({"tcp", wan_port, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        const uint64_t accepted_before = manager.GetStats().accepted.load();
        const uint64_t refused_before =
            manager.GetStats().relay_cap_refused.load();
        // Declaration order matters: locals die in REVERSE order, so the
        // io_context must be declared FIRST to outlive every socket below.
        // (Destroying the io_context before a socket makes ~socket() touch
        // freed win_iocp service state - a heap-use-after-free.)
        asio::io_context io;
        std::vector<std::unique_ptr<asio::ip::tcp::socket>> clients;
        for (int i = 0; i < 5; ++i) {
            auto sock = std::make_unique<asio::ip::tcp::socket>(io);
            std::error_code ec;
            sock->connect(asio::ip::tcp::endpoint(
                              asio::ip::make_address("127.0.0.1"), wan_port),
                          ec);
            if (!ec) {
                clients.push_back(std::move(sock));
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(120));
        }
        CHECK(WaitFor([&] {
            return manager.GetStats().relay_cap_refused.load() >
                   refused_before;
        }, 8000));
        std::printf("P147 relay cap: accepted_delta=%llu refused_delta=%llu "
                    "live=%zu cap=%u\n",
                    static_cast<unsigned long long>(
                        manager.GetStats().accepted.load() - accepted_before),
                    static_cast<unsigned long long>(
                        manager.GetStats().relay_cap_refused.load() -
                        refused_before),
                    manager.RelayCountForTest(),
                    static_cast<unsigned>(config.portmap.max_relays));
        // Exactly the cap was admitted; every extra connection was refused.
        CHECK(2 == manager.GetStats().accepted.load() - accepted_before);
        CHECK(manager.GetStats().relay_cap_refused.load() - refused_before >= 1);
        CHECK(manager.RelayCountForTest() <= 2);

        for (auto& sock : clients) {
            std::error_code ec;
            sock->close(ec);
        }
        manager.Stop();
        store.Clear();
    }

    /// P147 P1-8 per-rule half: one flooded WAN port must not be able to fill
    /// the TOTAL budget by itself, so the per-rule cap is enforced first and
    /// other rules keep working (the "noisy neighbour" stays contained).
    void TestP147PerRuleCapIsolatesOnePort() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};
        config.portmap.max_relays = 8;
        config.portmap.max_relays_per_rule = 1;
        config.portmap.idle_timeout_s = 0;

        const uint16_t port_a = ProbeFreePort();
        const uint16_t port_b = ProbeFreePort();
        CHECK(0 != port_a);
        CHECK(0 != port_b);
        CHECK(port_a != port_b);
        auto& store = vgww::web::RuleStore::Instance();
        store.Clear();
        store.AddPortMap({"tcp", port_a, "127.0.0.1", 45678});
        store.AddPortMap({"tcp", port_b, "127.0.0.1", 45678});

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 2; }, 5000));

        const uint64_t accepted_before = manager.GetStats().accepted.load();
        const uint64_t rule_refused_before =
            manager.GetStats().rule_cap_refused.load();
        asio::io_context io;
        auto dial = [&io](uint16_t port) {
            auto sock = std::make_unique<asio::ip::tcp::socket>(io);
            std::error_code ec;
            sock->connect(asio::ip::tcp::endpoint(
                              asio::ip::make_address("127.0.0.1"), port),
                          ec);
            return ec ? nullptr : std::move(sock);
        };
        auto a1 = dial(port_a);
        CHECK(nullptr != a1);
        CHECK(WaitFor([&] {
            return manager.GetStats().accepted.load() >= accepted_before + 1;
        }, 5000));
        auto a2 = dial(port_a);   // same rule, over its per-rule cap
        CHECK(nullptr != a2);
        CHECK(WaitFor([&] {
            return manager.GetStats().rule_cap_refused.load() >
                   rule_refused_before;
        }, 8000));
        auto b1 = dial(port_b);   // a DIFFERENT rule must still be admitted
        CHECK(nullptr != b1);
        CHECK(WaitFor([&] {
            return manager.GetStats().accepted.load() >= accepted_before + 2;
        }, 8000));
        std::printf("P147 per-rule cap: accepted_delta=%llu rule_refused=%llu "
                    "live=%zu\n",
                    static_cast<unsigned long long>(
                        manager.GetStats().accepted.load() - accepted_before),
                    static_cast<unsigned long long>(
                        manager.GetStats().rule_cap_refused.load() -
                        rule_refused_before),
                    manager.RelayCountForTest());
        CHECK(2 == manager.GetStats().accepted.load() - accepted_before);
        CHECK(manager.GetStats().rule_cap_refused.load() - rule_refused_before >=
              1);

        std::error_code ec;
        if (a1) a1->close(ec);
        if (a2) a2->close(ec);
        if (b1) b1->close(ec);
        manager.Stop();
        store.Clear();
    }

    /// P148 P2-12: deleting a port-map rule used to close only its acceptor.
    /// Every relay that rule had ALREADY dialed kept forwarding to the LAN
    /// target the user had just removed; the only reclaim path was the idle
    /// sweep (300 s by default). Here one relay is established per rule, the
    /// rule set is re-applied with the rule gone, and the deleted rule's relay
    /// must be closed GRACEFULLY (a RST would look like a spurious reset to a
    /// LAN client whose service is still healthy) while the OTHER rule's
    /// relay keeps forwarding.
    void TestP148P212RemovedRuleClosesEstablishedRelays() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};
        // The idle sweep must NOT be the path that closes the relay: with it
        // disabled, only the rule-removal branch can reclaim the connection.
        config.portmap.idle_timeout_s = 0;

        const uint16_t doomed_port = ProbeFreePort();
        const uint16_t kept_port = ProbeFreePort();
        CHECK(0 != doomed_port);
        CHECK(0 != kept_port);
        CHECK(doomed_port != kept_port);

        auto& store = vgww::web::RuleStore::Instance();
        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        store.AttachFile("");   // no persistence side effects
        store.Clear();
        const uint64_t doomed_id = store.AddPortMapTracked(
            {"tcp", doomed_port, "127.0.0.1", 45678});
        const uint64_t kept_id = store.AddPortMapTracked(
            {"tcp", kept_port, "127.0.0.1", 45678});
        CHECK(0 != doomed_id);
        CHECK(0 != kept_id);

        std::atomic<uint64_t> lan_bytes{0};
        auto send_to_lan = [&lan_bytes](uint64_t, const uint8_t*, uint32_t len) {
            lan_bytes.fetch_add(len, std::memory_order_relaxed);
            return true;
        };
        // conn_id -> graceful flag, so the assertions name WHICH relay was
        // torn down and HOW, not merely "some teardown happened".
        std::mutex torn_mutex;
        std::map<uint64_t, bool> torn;
        const auto teardown = [&torn_mutex, &torn](uint64_t conn_id, bool g) {
            std::lock_guard<std::mutex> lock(torn_mutex);
            torn[conn_id] = g;
        };
        const auto torn_count = [&torn_mutex, &torn]() {
            std::lock_guard<std::mutex> lock(torn_mutex);
            return torn.size();
        };
        const auto torn_graceful = [&torn_mutex, &torn](uint64_t conn_id) {
            std::lock_guard<std::mutex> lock(torn_mutex);
            const auto it = torn.find(conn_id);
            return torn.end() != it && it->second;
        };

        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 2; }, 5000));

        // Two DIFFERENT WAN peers, one per rule. Declaration order matters:
        // the io_context must outlive every socket below.
        asio::io_context io;
        asio::ip::tcp::socket doomed_client(io);
        asio::ip::tcp::socket kept_client(io);
        std::error_code ec;
        doomed_client.connect(asio::ip::tcp::endpoint(
                                  asio::ip::make_address("127.0.0.1"),
                                  doomed_port),
                              ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return manager.RelayCountForTest() >= 1; }, 5000));
        const uint64_t doomed_conn = manager.LastRelayConnId();
        CHECK(0 != doomed_conn);

        kept_client.connect(asio::ip::tcp::endpoint(
                                asio::ip::make_address("127.0.0.1"),
                                kept_port),
                            ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return manager.RelayCountForTest() >= 2; }, 5000));
        const uint64_t kept_conn = manager.LastRelayConnId();
        CHECK(0 != kept_conn);
        CHECK(kept_conn != doomed_conn);

        // Drive both relays to a real forwarding state, then prove the KEPT
        // one carries traffic BEFORE the rule is removed (the control that
        // makes the post-removal assertion meaningful).
        manager.OnStackState(doomed_conn, 4);
        manager.OnStackState(kept_conn, 4);
        std::this_thread::sleep_for(std::chrono::milliseconds(300));
        CHECK(2 == manager.RelayCountForTest());
        std::error_code send_ec;
        kept_client.send(asio::buffer("before", 6), 0, send_ec);
        CHECK(!send_ec);
        CHECK(WaitFor([&] { return lan_bytes.load() >= 6; }, 5000));
        const uint64_t lan_before_removal = lan_bytes.load();
        CHECK(lan_before_removal >= 6);

        // The user deletes ONE rule. The RunLoop's rule poll (RuleStore::Rev
        // moved) must close the relay that rule had already dialed; the other
        // rule's relay must survive untouched.
        CHECK(store.RemovePortMapById(doomed_id));
        CHECK(1 == store.PortMapCount());

        const bool doomed_torn = WaitFor(
            [&] { return 1 == torn_count(); }, 5000);
        std::printf(
            "P148 P2-12 rule removal: relays=%zu torn=%zu doomed=%llu "
            "doomed_graceful=%d kept_live_in_store=%d\n",
            manager.RelayCountForTest(), torn_count(),
            static_cast<unsigned long long>(doomed_conn),
            torn_graceful(doomed_conn) ? 1 : 0,
            store.PortMapCount() == 1 ? 1 : 0);

        // 1. The removed rule's established relay is gone, and gracefully.
        CHECK(doomed_torn);
        CHECK(torn_graceful(doomed_conn));
        // 2. Exactly one relay was torn down - the surviving rule's relay was
        //    NOT collateral damage (the boundary the fix must respect).
        CHECK(1 == torn_count());
        CHECK(1 == manager.RelayCountForTest());

        // 3. The kept relay still FORWARDS, which proves the survivor is a
        //    live relay and not a stale counter.
        kept_client.send(asio::buffer("after", 5), 0, send_ec);
        CHECK(!send_ec);
        CHECK(WaitFor(
            [&] { return lan_bytes.load() >= lan_before_removal + 5; }, 5000));
        CHECK(lan_bytes.load() >= lan_before_removal + 5);

        // 4. The removed rule is really gone from the data plane: its port no
        //    longer has an acceptor, so a fresh WAN dial cannot be forwarded.
        CHECK(!TryConnect(doomed_port));
        // ... while the kept rule still accepts new connections.
        CHECK(TryConnect(kept_port));

        kept_client.close(ec);
        doomed_client.close(ec);
        manager.Stop();
        store.Clear();
    }

    /// P2 (LAN target change inside one ApplyRules observation window):
    /// for the same WAN endpoint (proto:wan_port), a DELETE followed by a POST
    /// with a DIFFERENT LAN target must rebuild the acceptor so that the
    /// accept loop's frozen rule_copy carries the NEW target. The old code's
    /// key-only short-circuit (acceptors_.find(key) != end -> continue) kept
    /// the stale rule_copy and forwarded to the old LAN host forever - the
    /// UI showed the new rule while traffic still reached the old address.
    ///
    /// Deterministic seam: the manager thread is stopped, so ApplyRulesForTest
    /// drives ApplyRules synchronously. No real NIC or timing is involved -
    /// the acceptor only binds/listens on a free port, it never accepts a
    /// real connection. This pins the branch itself, not a wall-clock window.
    void TestP2TargetChangeRebuildsAcceptor() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};

        auto& manager = vgww::relay::PortMapManager::Instance();
        auto& store = vgww::web::RuleStore::Instance();
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [](uint64_t, bool) {};

        // Clean slate: a Start/Stop cycle resets have_applied_rules_ and drops
        // any acceptor a previous case left behind.
        manager.Start(&stack, config, send_to_lan, teardown);
        manager.Stop();
        store.AttachFile("");
        store.Clear();

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        const std::string key = "tcp:" + std::to_string(wan_port);

        // R1: LAN target A.
        store.AddPortMap({"tcp", wan_port, "127.0.0.1", 45678});
        manager.ApplyRulesForTest();   // builds acceptor with rule_copy = R1

        vgww::web::PortMappingRule snap;
        const bool r1_present = manager.AcceptorRuleForTest(key, snap);
        CHECK(r1_present);
        CHECK(snap.lan_ip == "127.0.0.1");
        CHECK(snap.lan_port == 45678);
        const auto loop_r1 = manager.AcceptorLoopForTest(key);
        CHECK(nullptr != loop_r1);

        // DELETE R1 then POST R2 (same proto:wan_port, different LAN target)
        // with NO ApplyRules in between - the exact window that caused the bug.
        store.RemovePortMap(0);
        store.AddPortMap({"tcp", wan_port, "127.0.0.2", 45679});
        manager.ApplyRulesForTest();   // must rebuild with rule_copy = R2

        const bool r2_present = manager.AcceptorRuleForTest(key, snap);
        CHECK(r2_present);
        CHECK(snap.proto == "tcp");
        CHECK(snap.wan_port == wan_port);
        CHECK(snap.lan_ip == "127.0.0.2");   // RED on key-only short-circuit
        CHECK(snap.lan_port == 45679);
        const auto loop_r2 = manager.AcceptorLoopForTest(key);
        CHECK(nullptr != loop_r2);
        CHECK(loop_r2 != loop_r1);   // a fresh loop captured the new target

        std::printf("P2 target change: lan_ip='%s' lan_port=%u loop_rebuilt=%d\n",
                    snap.lan_ip.c_str(),
                    static_cast<unsigned>(snap.lan_port),
                    loop_r2 != loop_r1 ? 1 : 0);

        // Cleanup: Stop() clears every acceptor and drops the loop ownership.
        manager.Stop();
        store.Clear();
    }

    /// P2 end-to-end: the user-visible symptom was "the rule list shows the
    /// new target, but established connections still forward to the old one".
    /// With the idle sweep disabled, the ONLY way an established relay for a
    /// re-targeted rule can be reclaimed is the ApplyRules content check. This
    /// drives it through the real RunLoop (no seam) and asserts the old relay
    /// is torn down GRACEFULLY while a fresh connection reaches the new rule.
    void TestP2TargetChangeClosesOldRelay() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};
        config.portmap.idle_timeout_s = 0;   // no idle-sweep reclaim path

        auto& manager = vgww::relay::PortMapManager::Instance();
        auto& store = vgww::web::RuleStore::Instance();
        manager.Stop();
        store.AttachFile("");
        store.Clear();

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        store.AddPortMap({"tcp", wan_port, "127.0.0.1", 45678});

        std::mutex torn_mutex;
        std::map<uint64_t, bool> torn;
        const auto send_to_lan = [](uint64_t, const uint8_t*, uint32_t) {
            return true;
        };
        const auto teardown = [&torn_mutex, &torn](uint64_t conn_id, bool g) {
            std::lock_guard<std::mutex> lock(torn_mutex);
            torn[conn_id] = g;
        };
        const auto was_torn_gracefully = [&torn_mutex, &torn](uint64_t id) {
            std::lock_guard<std::mutex> lock(torn_mutex);
            const auto it = torn.find(id);
            return torn.end() != it && it->second;
        };

        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));

        asio::io_context io;
        asio::ip::tcp::socket old_client(io);
        std::error_code ec;
        old_client.connect(asio::ip::tcp::endpoint(
                               asio::ip::make_address("127.0.0.1"), wan_port),
                           ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t old_conn = manager.LastRelayConnId();
        CHECK(0 != old_conn);
        manager.OnStackState(old_conn, 4);
        CHECK(WaitFor([&] { return manager.RelayCountForTest() >= 1; }, 5000));
        CHECK(1 == manager.RelayCountForTest());

        // Re-target the same WAN endpoint from LAN A to LAN B.
        store.RemovePortMap(0);
        store.AddPortMap({"tcp", wan_port, "127.0.0.2", 45679});

        // The established relay to LAN A must be closed gracefully; no idle
        // sweep exists to do it, so this is the ApplyRules re-target path.
        const bool old_closed = WaitFor(
            [&] {
                return was_torn_gracefully(old_conn) &&
                       manager.RelayCountForTest() == 0;
            },
            8000);
        std::printf("P2 end-to-end: old_closed=%d old_conn=%llu live=%zu\n",
                    old_closed ? 1 : 0,
                    static_cast<unsigned long long>(old_conn),
                    manager.RelayCountForTest());
        CHECK(old_closed);
        CHECK(was_torn_gracefully(old_conn));

        // The new rule still accepts: a fresh connection reaches a NEW relay.
        asio::ip::tcp::socket new_client(io);
        new_client.connect(asio::ip::tcp::endpoint(
                               asio::ip::make_address("127.0.0.1"), wan_port),
                           ec);
        CHECK(!ec);
        CHECK(WaitFor([&] {
            return manager.LastRelayConnId() != 0 &&
                   manager.LastRelayConnId() != old_conn;
        }, 5000));

        old_client.close(ec);
        new_client.close(ec);
        manager.Stop();
        store.Clear();
    }

    /// P148 A-7: the WAN->LAN backpressure pause leaves the WAN read ARMED, so
    /// no read completion will refresh `last_io` while the chain is paused. The
    /// idle sweep measures `last_io`, so a relay that paused late in its idle
    /// window was reclaimed as "idle" the moment the pre-pause age plus the
    /// pause crossed the threshold - even though it was alive and merely
    /// waiting on a full send queue. Stamping `last_io` at the pause makes the
    /// sweep measure from the pause itself, which is the honest reading of
    /// "no traffic in either direction".
    void TestP148A7PausedRelayIsNotReapedAsIdle() {
        xtcp::buf::InitPools();
        NullBackend backend;
        xtcp::XtcpStack stack(&backend);
        stack.SetMaxConnections(16);

        vgww::core::Config config;
        config.gateway.ipv4 = kGatewayIp;
        config.gateway.mask = (0u) | (0u << 8) | (255u << 16) | (255u << 24);
        config.gateway.mac = {0x30, 0xFC, 0x68, 0x88, 0xB4, 0xA9};
        config.portmap.idle_timeout_s = 3;

        const uint16_t wan_port = ProbeFreePort();
        CHECK(0 != wan_port);
        auto& store = vgww::web::RuleStore::Instance();
        store.Clear();
        store.AddPortMap({"tcp", wan_port, "127.0.0.1", 45678});

        std::atomic<bool> accepting{true};
        std::atomic<uint64_t> lan_calls{0};
        auto send_to_lan = [&](uint64_t, const uint8_t*, uint32_t) -> bool {
            lan_calls.fetch_add(1, std::memory_order_relaxed);
            return accepting.load(std::memory_order_relaxed);
        };
        const auto teardown = [](uint64_t, bool) {};

        auto& manager = vgww::relay::PortMapManager::Instance();
        manager.Stop();
        manager.Start(&stack, config, send_to_lan, teardown);
        CHECK(WaitFor([&] { return manager.LiveAcceptLoops() >= 1; }, 3000));
        const uint64_t reaped_before = manager.GetStats().idle_reaped.load();

        asio::io_context io;
        asio::ip::tcp::socket client(io);
        std::error_code ec;
        client.connect(asio::ip::tcp::endpoint(
                           asio::ip::make_address("127.0.0.1"), wan_port),
                       ec);
        CHECK(!ec);
        CHECK(WaitFor([&] { return 0 != manager.LastRelayConnId(); }, 5000));
        const uint64_t conn_id = manager.LastRelayConnId();
        manager.OnStackState(conn_id, 4);
        CHECK(WaitFor([&] { return manager.RelayCountForTest() >= 1; }, 5000));

        // Traffic reaches the LAN: this is the read completion that stamps
        // `last_io`.
        std::error_code send_err;
        client.send(asio::buffer("live", 4), 0, send_err);
        CHECK(!send_err);
        CHECK(WaitFor([&] { return lan_calls.load() >= 1; }, 3000));
        CHECK(1 == manager.RelayCountForTest());

        // Age the stamp to just under the threshold while the relay stays up.
        std::this_thread::sleep_for(std::chrono::milliseconds(2600));
        CHECK(0 == manager.GetStats().idle_reaped.load() - reaped_before);
        CHECK(1 == manager.RelayCountForTest());

        // The LAN queue is full now: this datagram pauses the chain. The pause
        // is short - but the pre-pause age plus this pause crosses the
        // threshold, which is exactly the window the fix closes.
        accepting.store(false, std::memory_order_relaxed);
        client.send(asio::buffer("backpressure", 12), 0, send_err);
        CHECK(!send_err);
        CHECK(WaitFor([&] { return lan_calls.load() >= 2; }, 3000));
        std::this_thread::sleep_for(std::chrono::milliseconds(900));

        const uint64_t reaped_paused =
            manager.GetStats().idle_reaped.load() - reaped_before;
        std::printf("P148 A-7 paused: live=%zu reaped_delta=%llu lan_calls=%llu\n",
                    manager.RelayCountForTest(),
                    static_cast<unsigned long long>(reaped_paused),
                    static_cast<unsigned long long>(lan_calls.load()));
        CHECK(0 == reaped_paused);
        CHECK(1 == manager.RelayCountForTest());

        // The pause is a live state, not a dead one: once the queue drains the
        // relay must still forward NEW traffic. (The datagram that triggered
        // the pause was dropped by contract, so this sends a fresh one.)
        accepting.store(true, std::memory_order_relaxed);
        manager.ResumePausedWanReads();
        CHECK(WaitFor([&] { return lan_calls.load() >= 2; }, 3000));
        const uint64_t lan_after_resume = lan_calls.load();
        client.send(asio::buffer("resumed", 7), 0, send_err);
        CHECK(!send_err);
        CHECK(WaitFor([&] { return lan_calls.load() > lan_after_resume; }, 5000));

        client.close(ec);
        manager.Stop();
        store.Clear();
    }

}  // namespace

int main() {
    TestOnStackDataBoundary();
    TestRestartAndLoopLifetime();
    TestP328StopClearsFailedPorts();
    TestSingleOutstandingWanWrite();
    TestPendingQueueIsBounded();
    TestPendingBytesDecrementOnDrain();
    TestWanReadBackpressure();
    TestB83UdpRuleNeverBindsTcpAcceptor();
    TestAcceptHandlerThrowKeepsTheRuleAlive();
    TestAcceptRearmThrowKeepsTheManagerAlive();
    TestRunLoopThrowKeepsTheManagerAlive();
    TestB86MalformedLanIpIsRefusedNotZeroDialed();
    TestW11WanEofIsGraceful();
    TestW11CloseWaitDrainsBeforeFin();
    TestW11CloseWaitDrainsQueuedDataBeforeFin();
    TestW11CloseWaitUnderFullStateQueue();
    TestW11LateDataAfterFinIsDroppedNotReset();
    TestW11CloseWaitDoesNotShutdownDuringInFlightWrite();
    TestW11WanResetIsNotGraceful();
    TestW11StateQueueIsDeduplicatedAndBounded();
    TestP147IdleSweepClosesSilentRelay();
    TestP147IdleSweepKeepsActiveRelay();
    TestP147RelayCapRefusesFlood();
    TestP147PerRuleCapIsolatesOnePort();
    TestP148P212RemovedRuleClosesEstablishedRelays();
    TestP2TargetChangeRebuildsAcceptor();
    TestP2TargetChangeClosesOldRelay();
    TestP148A7PausedRelayIsNotReapedAsIdle();
    TestP148FailedBindRetriesWithBackoff();
    TestB312ApplyRulesIsChangeDriven();   // last: it fails one bind on purpose

    if (0 == g_failures) {
        std::puts("test_portmap_manager: ALL PASS");
        return 0;
    }
    std::fprintf(stderr, "test_portmap_manager: %d FAILURES\n", g_failures);
    return 1;
}
