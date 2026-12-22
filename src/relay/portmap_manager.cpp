// ============================================================================
// portmap_manager.cpp - Port-forwarding enforcement implementation.
// ============================================================================
#include "relay/portmap_manager.h"

#include <xtcp/core/stack.h>

#include <algorithm>
#include <cstdio>

namespace vgww {
    namespace relay {

        namespace {
            // Backpressure bound for LAN->WAN data is the 64-packet queue
            // enforced in OnStackData (window 0 above it); each packet is at
            // most a link-frame worth of bytes, so memory stays bounded even
            // when the WAN socket stalls.

            int AsStateInt(xtcp::core::TcpState state) {
                return static_cast<int>(state);
            }

            std::atomic<size_t> g_live_accept_loops{0};

            /// P2: whether an acceptor's stored rule still produces the same
            /// forwarding behaviour as the rule now in the store. The accept
            /// loop captures the rule BY VALUE, so any field that changes the
            /// dialled endpoint (or which WAN endpoint it binds) makes the
            /// cached acceptor stale. `id` is deliberately ignored: a DELETE
            /// + POST of an otherwise identical rule mints a new id but dials
            /// the same LAN host, so no rebuild is needed.
            bool AcceptorRuleMatches(const web::PortMappingRule& stored,
                                     const web::PortMappingRule& current) {
                return stored.proto == current.proto &&
                       stored.wan_port == current.wan_port &&
                       stored.lan_ip == current.lan_ip &&
                       stored.lan_port == current.lan_port;
            }

            /// Factory for instrumented accept loops: the custom deleter
            /// tracks lifetime so tests can assert the chain is fully freed.
            std::shared_ptr<std::function<void()>> MakeAcceptLoop() {
                std::function<void()>* loop = new std::function<void()>();
                g_live_accept_loops.fetch_add(1, std::memory_order_relaxed);
                return std::shared_ptr<std::function<void()>>(
                    loop,
                    [](std::function<void()>* fn) noexcept {
                        g_live_accept_loops.fetch_sub(
                            1, std::memory_order_relaxed);
                        delete fn;
                    });
            }
        }  // namespace

        PortMapManager& PortMapManager::Instance() noexcept {
            static PortMapManager manager;
            return manager;
        }

        size_t PortMapManager::LiveAcceptLoops() noexcept {
            return g_live_accept_loops.load(std::memory_order_relaxed);
        }

        void PortMapManager::Start(xtcp::XtcpStack* stack,
                                   const core::Config& config,
                                   LanSender send_to_lan,
                                   RelayTeardown teardown) {
            stack_ = stack;
            send_to_lan_ = std::move(send_to_lan);
            teardown_ = std::move(teardown);
            // Dotted quad of the virtual gateway (inet_addr numeric order).
            const uint32_t ip = config.gateway.ipv4;
            gateway_ip_text_ = std::to_string(ip & 0xFF) + "." +
                               std::to_string((ip >> 8) & 0xFF) + "." +
                               std::to_string((ip >> 16) & 0xFF) + "." +
                               std::to_string((ip >> 24) & 0xFF);

            // A restart must rebuild the acceptors even when the rule set
            // did not change: Stop() dropped them all (batch312).
            have_applied_rules_ = false;
            // P147 P1-7/P1-8: the accept-side bounds are dynamic configuration;
            // they are read here so a saved `portmap` section takes effect on
            // the next Start (the same restart that re-reads every other knob).
            idle_timeout_ = std::chrono::seconds(config.portmap.idle_timeout_s);
            max_relays_ = config.portmap.max_relays;
            max_relays_per_rule_ = config.portmap.max_relays_per_rule;
            work_ = std::make_unique<WorkGuard>(io_.get_executor());
            running_.store(true);
            thread_ = std::thread([this] { RunLoop(); });
        }

        void PortMapManager::Stop() noexcept {
            if (!running_.exchange(false)) {
                return;
            }
            work_.reset();
            io_.stop();
            if (thread_.joinable()) {
                thread_.join();
            }
            // Cancel/close every WAN acceptor explicitly (pending
            // async_accept ops complete as aborted), then drop the relays.
            // Runs after the manager thread joined - no asio handler is
            // concurrent with this thread.
            for (auto& entry : acceptors_) {
                if (entry.second.acceptor) {
                    std::error_code ignored;
                    entry.second.acceptor->close(ignored);
                }
            }
            acceptors_.clear();
            relays_.clear();
            relay_count_.store(0, std::memory_order_relaxed);
            last_relay_conn_id_.store(0, std::memory_order_relaxed);
            {
                // Residual worker callbacks from the previous run must not
                // leak into the next one.
                std::lock_guard<std::mutex> lock(queue_mutex_);
                data_queue_.clear();
                state_queue_.clear();
                last_state_.clear();
                half_close_ids_.clear();
            }
            // P328: the failed-port state describes what THIS run is currently
            // trying to open. Stop() dropped every acceptor, so reporting a
            // port here would name a rule the manager is not even attempting -
            // `FailedPorts()` feeds the port-map page, which then lists dead
            // ports as "in use".
            //
            // Only the reported list is cleared. `failed_port_retry_` is
            // deliberately left to the next pass: Start() clears
            // have_applied_rules_, so that pass counts as a rule change and
            // wipes the schedule itself (apply_rules, the `rules_changed`
            // branch). Clearing it here too would be dead code - a mutation
            // that removes this line changes nothing observable.
            {
                std::lock_guard<std::mutex> lock(failed_ports_mutex_);
                failed_ports_.clear();
            }
            // H4: io_context::stop() latches a terminated state; without
            // restart() every poll()/run_for() after the next Start returns
            // immediately and no completion is ever dispatched.
            io_.restart();
        }

        bool PortMapManager::OnStackData(uint64_t conn_id, const uint8_t* data,
                                         uint32_t len) {
            std::lock_guard<std::mutex> lock(queue_mutex_);
            // The queue bound is a HARD cap: over the limit the packet is
            // dropped (and counted) instead of being enqueued and only
            // REPORTED as overflow - a caller that ignored the return value
            // could otherwise grow the queue without bound.
            static constexpr size_t kMaxQueuedPackets = 64;
            // C6: check BEFORE enqueue. The old enqueue-then-test made the
            // 64th packet (already queued, queue now full) report false: the
            // stack applied window 0 and retransmitted a packet that WAS
            // accepted. Now the return value is the truth: true iff queued.
            if (data_queue_.size() >= kMaxQueuedPackets) {
                ++dropped_packets_;
                return false;   // window 0: the stack retransmits later
            }
            data_queue_.emplace_back(
                conn_id, core::PoolVector<uint8_t>(data, data + len));
            return true;
        }

        void PortMapManager::OnStackState(uint64_t conn_id, int state) {
            std::lock_guard<std::mutex> lock(queue_mutex_);
            // W11 D2: record a LAN half-close intent BEFORE the state-queue
            // bound/dedup below. Those guards are lossy by design (cap 64,
            // collapse repeats), so routing the FIN intent through
            // state_queue_ would let a busy flow silently swallow it: the
            // manager would never shut the WAN send direction and a peer that
            // waits for EOF would hang. half_close_ids_ is a separate,
            // non-lossy intent registry drained by RunLoop.
            if (7 == state) {
                half_close_ids_.insert(conn_id);
            }
            // W11 D3: the stack calls the state handler for EVERY routed
            // packet, not only on a transition. Mirror data_queue_'s hard
            // bound and drop repeated (conn_id, state) pairs so a busy flow
            // cannot grow the queue (and the manager's critical section)
            // without limit. last_state_ is erased on terminal states in
            // RunLoop and cleared in Stop(), so a fresh relay always sees
            // its first state of each kind.
            static constexpr size_t kMaxQueuedStates = 64;
            if (state_queue_.size() >= kMaxQueuedStates) {
                return;
            }
            const auto it = last_state_.find(conn_id);
            if (it != last_state_.end() && it->second == state) {
                return;
            }
            last_state_[conn_id] = state;
            state_queue_.emplace_back(conn_id, state);
        }

        void PortMapManager::RunLoop() {
            uint64_t tick = 0;
            while (running_.load()) {
                // One iteration that fails (an allocation while rebuilding
                // the acceptors, a queue element that cannot be moved) costs
                // that iteration, not the manager thread: the body is
                // firewalled and the next pass retries the same work. An
                // escape here would unwind a std::thread body and terminate
                // the process, leaving every rule listed but dead.
                core::InvokeHandlerGuarded(stats_.loop_errors, [&] {
                    if (loop_probe_) {
                        loop_probe_();
                    }
                    // 1. Poll the rule version. ApplyRules returns immediately
                    //    unless the store version moved (or a failed bind is
                    //    retried), so the poll frequency is not a cost
                    //    multiplier (batch312).
                    if (tick % 20 == 0) {
                        ApplyRules();
                    }
                    // P147 P1-7: reclaim relays whose WAN peer never sent FIN
                    // and whose LAN service never closed. Same cadence as the
                    // rule poll; the pass is a single map walk, so an idle
                    // manager pays one cheap scan every ~2 s, not a timer.
                    if (tick % kIdleSweepTicks == 0) {
                        SweepIdleRelays();
                    }
                    ++tick;

                    // 2. Drain xtcp callbacks queued by workers.
                    {
                        std::lock_guard<std::mutex> lock(queue_mutex_);
                        while (!state_queue_.empty()) {
                            auto [conn_id, state] = state_queue_.front();
                            state_queue_.pop_front();
                            if (state == 0 || state == 10) {
                                last_state_.erase(conn_id);
                                half_close_ids_.erase(conn_id);
                            }
                            const auto it = relays_.find(conn_id);
                            if (relays_.end() == it) continue;
                            // xtcp TcpState: kEstablished = 4; terminal states
                            // (kClosed = 0, kTimeWait = 10) tear the relay down.
                            if (state == 4) {
                                it->second.established = true;
                                PumpOne(conn_id, it->second);
                                ArmWanRead(conn_id, it->second);
                            } else if (state == 7) {
                                // kCloseWait: the LAN peer half-closed. Do NOT
                                // shut the WAN send direction here: data and
                                // FIN can arrive in different RunLoop passes,
                                // so a queue that is transiently empty is not
                                // proof that the stream ended. An early
                                // shutdown(SD_SEND) makes the next
                                // async_write fail (WSAESHUTDOWN), truncates
                                // the tail and forces a RST teardown. The
                                // half-close is completed by the normal
                                // ArmWanRead EOF path (CloseRelay graceful).
                            } else if (state == 0 || state == 10) {
                                CloseRelay(conn_id, it->second, false);
                            }
                        }
                        while (!data_queue_.empty()) {
                            auto [conn_id, payload] =
                                std::move(data_queue_.front());
                            data_queue_.pop_front();
                            const auto it = relays_.find(conn_id);
                            if (relays_.end() == it ||
                                !it->second.established) {
                                continue;
                            }
                            // P1: the 64-packet `data_queue_` bound is
                            // transient (this loop empties it every pass), so
                            // it never applied to the per-relay queue that
                            // actually backs up behind a stalled WAN write.
                            // Enforce the byte bound HERE, at the hand-off:
                            // over it the packet is dropped and counted, so a
                            // remote peer that simply stops reading can no
                            // longer drive an unbounded allocation.
                            Relay& relay = it->second;
                            // W11 D2: after shutdown(SD_SEND) the WAN socket
                            // must never see another async_write (it would
                            // fail with WSAESHUTDOWN and force a RST teardown).
                            // FIN-era bytes that arrive now are retransmissions
                            // of already-delivered data; count and drop them
                            // instead of writing or closing the relay.
                            if (relay.wan_send_shutdown) {
                                late_after_fin_dropped_.fetch_add(
                                    1, std::memory_order_relaxed);
                                continue;
                            }
                            if (relay.pending_bytes + payload.size() >
                                kMaxPendingBytes) {
                                pending_dropped_.fetch_add(
                                    1, std::memory_order_relaxed);
                                continue;
                            }
                            relay.pending_bytes += payload.size();
                            // P147 P1-7: LAN->WAN traffic proves the relay is
                            // alive in that direction too.
                            relay.last_io = std::chrono::steady_clock::now();
                            const size_t depth = relay.pending_bytes;
                            relay.pending.emplace_back(std::move(payload));
                            uint64_t peak = peak_pending_bytes_.load(
                                std::memory_order_relaxed);
                            while (peak < depth &&
                                   !peak_pending_bytes_.compare_exchange_weak(
                                       peak, depth,
                                       std::memory_order_relaxed)) {
                            }
                            PumpOne(conn_id, relay);
                        }
                        // W11 D2: drain LAN half-close intents AFTER this
                        // pass's data has been moved into relay.pending and
                        // pumped. A FIN intent is only actionable when the
                        // relay has no queued bytes, no write in flight and
                        // has not already been shut down; otherwise leave it
                        // registered for a later pass (the write completion
                        // clears write_in_flight, so this converges).
                        for (auto hit = half_close_ids_.begin();
                             hit != half_close_ids_.end();) {
                            const uint64_t id = *hit;
                            const auto it = relays_.find(id);
                            if (relays_.end() == it) {
                                hit = half_close_ids_.erase(hit);
                                continue;
                            }
                            Relay& relay = it->second;
                            if (relay.wan_send_shutdown) {
                                hit = half_close_ids_.erase(hit);
                                continue;
                            }
                            if (relay.wan && relay.wan->is_open() &&
                                relay.pending.empty() &&
                                !relay.write_in_flight) {
                                std::error_code ignored;
                                relay.wan->shutdown(
                                    asio::socket_base::shutdown_send, ignored);
                                relay.wan_send_shutdown = true;
                                hit = half_close_ids_.erase(hit);
                                continue;
                            }
                            ++hit;
                        }
                    }

                    // 3. Drive WAN-side async operations. Every completion
                    // body is guarded, so a throw reaching here means the
                    // firewall leaked: unwinding through asio's dispatch
                    // frame is undefined behaviour, so count it rather than
                    // retry.
                    try {
                        io_.poll();
                        io_.run_for(std::chrono::milliseconds(5));
                    } catch (...) {
                        stats_.escaped_handler_errors.fetch_add(
                            1, std::memory_order_relaxed);
                    }
                });
                std::this_thread::sleep_for(std::chrono::microseconds(200));
            }
        }

        std::vector<uint16_t> PortMapManager::FailedPorts() const {
            std::lock_guard<std::mutex> lock(failed_ports_mutex_);
            return failed_ports_;
        }

        void PortMapManager::ApplyRules() {
            // batch312: the header contract is "rule changes are picked up by
            // polling the RuleStore version", but the body rebuilt the wanted
            // set, cleared failed_ports_ and re-scanned the acceptors on
            // EVERY RunLoop pass (~10/s) - allocating in proportion to the
            // rule count for the life of the process, exactly the pattern
            // batch146 removed from the data plane. Rev() is the store's
            // monotonic mutation anchor (bumped under the same lock that
            // publishes each snapshot), so "rev unchanged" proves "rules
            // unchanged".
            const uint64_t rev = web::RuleStore::Instance().Rev();
            const bool rules_changed =
                !have_applied_rules_ || (rev != applied_rule_rev_);
            const auto now = std::chrono::steady_clock::now();
            if (!rules_changed) {
                // A failed bind IS retried without a rule change: the WAN
                // port may have been released by another process. P148 P2-9:
                // a retry is only due once that port's backoff has elapsed;
                // without this gate the 250 Hz ApplyRules poll re-bound a
                // held port 250 times per second (each attempt one failing
                // open/bind/listen, one stderr line, and +1 bind_failed).
                bool any_due = false;
                {
                    std::lock_guard<std::mutex> lock(failed_ports_mutex_);
                    for (const auto& entry : failed_port_retry_) {
                        if (now >= entry.second.next_attempt) {
                            any_due = true;
                            break;
                        }
                    }
                }
                if (!any_due) {
                    return;
                }
            }
            have_applied_rules_ = true;
            applied_rule_rev_ = rev;
            ++stats_.apply_passes;
            // batch34e: recompute each pass so a port that became free (or a
            // removed rule) stops being reported. P148 P2-9: a changed rule
            // set is new information - every port gets one immediate attempt
            // and its backoff restarts from 1 s. A retry-only pass keeps the
            // schedule intact, otherwise each attempt would reset its own
            // backoff and the delay could never grow past 1 s.
            {
                std::lock_guard<std::mutex> lock(failed_ports_mutex_);
                if (rules_changed) {
                    failed_port_retry_.clear();
                }
                failed_ports_.clear();
            }
            const auto rules = web::RuleStore::Instance().PortMaps();
            std::map<std::string, bool> wanted;
            for (const auto& rule : rules) {
                // UDP port-forwarding is NOT implemented yet (full-cone state
                // for the return path is a separate project). Silently binding
                // a TCP acceptor for a "udp" rule would both fake a feature
                // and squat the WAN port - skip it and let the mismatch be
                // visible rather than plausible-but-broken.
                if ("tcp" != rule.proto) {
                    continue;
                }
                const std::string key = rule.proto + ":" + std::to_string(rule.wan_port);
                wanted[key] = true;
                const auto existing = acceptors_.find(key);
                if (existing != acceptors_.end()) {
                    // P2 (target change inside one ApplyRules window): keying
                    // only on "proto:wan_port" meant a DELETE+POST that swapped
                    // the LAN target while no ApplyRules pass ran in between
                    // kept the OLD acceptor. Its accept loop captured the old
                    // rule_copy by value, so every WAN connection still dialed
                    // the old LAN host - the UI showed the new rule while
                    // traffic went to the old address, permanently (the orphan
                    // sweep keys on rule_key, which did not change).
                    //
                    // The stored rule is the dead field that is exactly the
                    // comparison anchor needed here. If the target-bearing
                    // content changed, tear the old acceptor down the same way
                    // the "rule removed" path does below (close acceptor + drop
                    // its established relays), then fall through to rebuild a
                    // fresh acceptor whose loop captures the NEW rule_copy.
                    // H4: erasing the entry drops the strong loop ref, so the
                    // stale accept chain ends before the new one is armed.
                    if (AcceptorRuleMatches(existing->second.rule, rule)) {
                        continue;
                    }
                    std::error_code ignored;
                    existing->second.acceptor->close(ignored);
                    acceptors_.erase(existing);
                    CloseRelaysForKey(key);
                }
                // Create a new acceptor for this rule.
                auto acceptor = std::make_shared<asio::ip::tcp::acceptor>(io_);
                asio::ip::tcp::endpoint endpoint(
                    asio::ip::make_address("0.0.0.0"), rule.wan_port);
                std::error_code err;
                acceptor->open(endpoint.protocol(), err);
                if (!err) {
                    acceptor->set_option(asio::socket_base::reuse_address(true), err);
                }
                if (!err) acceptor->bind(endpoint, err);
                // batch34l P0: an acceptor that is only open()+bind()ed is
                // NOT listening - accept(2) is refused and every WAN
                // connection is dropped. asio's async_accept does not
                // listen for you (start_accept_op goes straight to
                // AcceptEx), so the listen() call is mandatory here.
                if (!err) {
                    acceptor->listen(asio::socket_base::max_listen_connections,
                                      err);
                }
                if (err) {
                    // batch34e: the rule stays in RuleStore (the UI keeps
                    // showing it) but NO acceptor exists, so nothing is ever
                    // forwarded. Count it, log it, and remember the port so
                    // the surface can name it instead of failing silently.
                    // P148 P2-9: schedule the next attempt exponentially
                    // (1 s, 2 s, 4 s, ... capped at 60 s). The counter and the
                    // log line now advance once per attempt, not 250x/s.
                    ++stats_.bind_failed;
                    {
                        std::lock_guard<std::mutex> lock(failed_ports_mutex_);
                        failed_ports_.push_back(rule.wan_port);
                        constexpr size_t kMaxFailedPorts = 32;
                        if (failed_ports_.size() > kMaxFailedPorts) {
                            failed_ports_.erase(failed_ports_.begin());
                        }
                        auto& retry = failed_port_retry_[rule.wan_port];
                        const auto attempt_at = std::chrono::steady_clock::now();
                        retry.next_attempt = attempt_at + retry.backoff;
                        retry.backoff = std::min(
                            retry.backoff * 2, std::chrono::milliseconds(60000));
                    }
                    std::fprintf(stderr,
                                 "[portmap] WAN port %u could not be opened "
                                 "(%s) - rule inactive\n",
                                 static_cast<unsigned>(rule.wan_port),
                                 err.message().c_str());
                    acceptor->close(err);
                    continue;
                }
                // Accept loop for this rule. H4: the loop lambda captures
                // only a WEAK ref to itself; the strong owner is
                // acceptors_[key].loop (erased with the rule), so the chain
                // can never form a reference cycle. A transient accept error
                // re-arms while the acceptor is open and running_.
                auto rule_copy = rule;
                std::weak_ptr<asio::ip::tcp::acceptor> weak = acceptor;
                auto loop = MakeAcceptLoop();
                std::weak_ptr<std::function<void()>> weak_loop = loop;
                *loop = [this, weak, rule_copy, weak_loop]() {
                    auto accepted =
                        std::make_shared<asio::ip::tcp::socket>(io_);
                    auto strong = weak.lock();
                    if (!strong || !running_.load()) {
                        return;
                    }
                    strong->async_accept(
                        *accepted,
                        [this, weak, rule_copy, accepted,
                         weak_loop](const std::error_code& err) {
                            // One accepted connection that cannot be served costs that
                            // connection, never the manager thread and never the accept chain.
                            const bool body_ok = core::InvokeHandlerGuarded(
                                stats_.handler_errors, [&] {
                                    if (accept_probe_) {
                                        accept_probe_();
                                    }
                                    if (err || !running_.load()) {
                                        if (err) {
                                            ++stats_.accept_errors;
                                        }
                                        return;
                                    }
                                    if (auto live = weak.lock()) {
                                        // P147 P1-8: the xtcp connection
                                        // budget is shared with every normal
                                        // outbound NAT flow, so an unbounded
                                        // accept side turns one flooded WAN
                                        // port into a whole-gateway outage.
                                        // Refuse BEFORE dialing: checking after
                                        // Connect would already have consumed
                                        // a slot from that shared budget.
                                        const std::string rule_key =
                                            rule_copy.proto + ":" +
                                            std::to_string(rule_copy.wan_port);
                                        if (relays_.size() >= max_relays_) {
                                            ++stats_.relay_cap_refused;
                                            std::error_code ignored;
                                            accepted->close(ignored);
                                            return;
                                        }
                                        if (RelayCountForKey(rule_key) >=
                                            max_relays_per_rule_) {
                                            ++stats_.rule_cap_refused;
                                            std::error_code ignored;
                                            accepted->close(ignored);
                                            return;
                                        }
                                        // Dial the LAN client through the xtcp stack:
                                        // local = gateway virtual IP : ephemeral port.
                                        xtcp::core::Endpoint local{};
                                        local.family = 4;
                                        local.port = 0;  // ephemeral
                                        local.addr[0] = 0;  // filled below
                                        // batch86: sscanf_s reports how many fields it actually
                                        // converted, and ignoring that return let a short parse dial
                                        // 0.0.0.0 - a plausible-but-broken endpoint. Every current
                                        // producer runs ParseIpv4 first; this check keeps a future
                                        // producer from inheriting the failure silently.
                                        {
                                            unsigned a[4] = {0, 0, 0, 0};
                                            const int got = sscanf_s(
                                                gateway_ip_text_.c_str(),
                                                "%u.%u.%u.%u", &a[0], &a[1], &a[2], &a[3]);
                                            if (4 != got) {
                                                std::error_code ignored;
                                                accepted->close(ignored);
                                                ++stats_.dial_failed;
                                                return;
                                            }
                                            local.addr[0] = (a[0] << 24) | (a[1] << 16) |
                                                            (a[2] << 8) | a[3];
                                        }
                                        xtcp::core::Endpoint remote{};
                                        remote.family = 4;
                                        {
                                            unsigned a[4] = {0, 0, 0, 0};
                                            const int got = sscanf_s(
                                                rule_copy.lan_ip.c_str(),
                                                "%u.%u.%u.%u", &a[0], &a[1], &a[2], &a[3]);
                                            if (4 != got) {
                                                std::error_code ignored;
                                                accepted->close(ignored);
                                                ++stats_.dial_failed;
                                                return;
                                            }
                                            remote.addr[0] = (a[0] << 24) | (a[1] << 16) |
                                                             (a[2] << 8) | a[3];
                                        }
                                        remote.port = rule_copy.lan_port;
                                        const uint64_t conn_id = stack_->Connect(local, remote);
                                        if (0 != conn_id) {
                                            Relay relay;
                                            relay.wan = accepted;
                                            // P147 P1-7/P1-8: the idle clock starts
                                            // at acceptance (a peer that connects
                                            // and then says nothing is exactly the
                                            // case the sweep exists for), and the
                                            // rule key lets the per-rule cap and
                                            // the rule-removal path find siblings.
                                            relay.last_io =
                                                std::chrono::steady_clock::now();
                                            relay.rule_key = rule_key;
                                            relays_[conn_id] = std::move(relay);
                                            relay_count_.store(relays_.size(),
                                                               std::memory_order_relaxed);
                                            last_relay_conn_id_.store(conn_id,
                                                                      std::memory_order_relaxed);
                                            ++stats_.accepted;
                                        } else {
                                            // Stack refused the reverse-NAT dial (cap reached / bad
                                            // endpoint): do not leak the accepted WAN socket.
                                            std::error_code ignored;
                                            accepted->close(ignored);
                                            ++stats_.dial_failed;
                                        }
                                    }
                                });
                            if (!body_ok) {
                                // The body died before taking ownership of the WAN socket.
                                std::error_code ignored;
                                accepted->close(ignored);
                            }
                            // Re-arm OUTSIDE the body guard: a throwing body must never skip it, or
                            // the rule stops accepting for good while the UI still lists it.
                            // The re-arm allocates (socket + accept op), so IT is firewalled
                            // too: an escape would be caught by the loop's poll guard and
                            // mis-attributed as an "escaped handler", while the rule silently
                            // stops accepting.
                            if (running_.load()) {
                                auto live = weak.lock();
                                if (live && live->is_open()) {
                                    if (auto retry = weak_loop.lock()) {
                                        core::InvokeHandlerGuarded(
                                            stats_.rearm_errors, [&] {
                                                if (accept_rearm_probe_) {
                                                    accept_rearm_probe_();
                                                }
                                                (*retry)();
                                            });
                                    }
                                }
                            }
                        });
                };
                (*loop)();
                acceptors_[key] = {acceptor, rule, loop};
                // P148 P2-9: the port is ours now - drop any retry schedule
                // left from an earlier failed attempt so a later removal or
                // re-add starts from the 1 s step, not a stale 60 s cap.
                {
                    std::lock_guard<std::mutex> lock(failed_ports_mutex_);
                    failed_port_retry_.erase(rule.wan_port);
                }
            }

            // Remove acceptors whose rules disappeared.
            for (auto it = acceptors_.begin(); it != acceptors_.end();) {
                if (wanted.find(it->first) == wanted.end()) {
                    std::error_code ignored;
                    it->second.acceptor->close(ignored);
                    it = acceptors_.erase(it);
                } else {
                    ++it;
                }
            }

            // P148 P2-12: a removed rule must also drop the connections it
            // already dialed. Closing only the acceptor left every established
            // relay forwarding to a LAN target the user had just deleted, and
            // the only reclaim path was the idle sweep (`idle_timeout_s`,
            // 300 s by default). Collect first: CloseRelay erases from
            // `relays_` and the teardown hook may re-enter the manager maps.
            std::vector<uint64_t> orphaned;
            for (const auto& kv : relays_) {
                if (wanted.find(kv.second.rule_key) == wanted.end()) {
                    orphaned.push_back(kv.first);
                }
            }
            for (const uint64_t orphan_id : orphaned) {
                const auto orphan_it = relays_.find(orphan_id);
                if (relays_.end() == orphan_it) {
                    continue;
                }
                // Graceful: the rule was deleted by the user, not because the
                // flow failed. A RST here would look like a spurious reset to
                // a LAN client whose service is still healthy.
                CloseRelay(orphan_id, orphan_it->second, true);
            }
        }

        void PortMapManager::PumpOne(uint64_t conn_id, Relay& relay) {
            if (relay.closed || relay.pending.empty() || relay.write_in_flight) {
                return;
            }
            if (!relay.wan || !relay.wan->is_open()) {
                CloseRelay(conn_id, relay, false);
                return;
            }
            auto& chunk = relay.pending.front();
            // P1: read the size BEFORE the move - a moved-from vector's size()
            // is unspecified, and the byte accounting must mirror the enqueue
            // exactly or `pending_bytes` only ever grows and the cap above
            // permanently refuses every later packet on this relay.
            const size_t chunk_bytes = chunk.size();
            auto buffer = std::make_shared<core::PoolVector<uint8_t>>(std::move(chunk));
            relay.pending.pop_front();
            relay.pending_bytes -= chunk_bytes;
            // C1: one composed async_write at a time per socket (asio forbids
            // concurrent composed ops on the same socket). While a write is
            // in flight the rest of the queue waits in `pending`; the write
            // completion pumps the next chunk, preserving FIFO order.
            relay.write_in_flight = true;
            const uint64_t inflight =
                stats_.wan_writes_outstanding.fetch_add(
                    1, std::memory_order_relaxed) + 1;
            uint64_t peak = stats_.wan_write_peak.load(std::memory_order_relaxed);
            while (peak < inflight &&
                   !stats_.wan_write_peak.compare_exchange_weak(
                       peak, inflight, std::memory_order_relaxed)) {
            }
            // Strong ref for asio: the callback reads through *relay.wan, and
            // a CloseRelay (state teardown or LAN RST) may erase relays_ while
            // this op is pending - without the capture, the socket dies under
            // the outstanding async_write and asio touches freed memory.
            auto socket = relay.wan;
            asio::async_write(
                *relay.wan, asio::buffer(*buffer),
                [this, conn_id, buffer, socket](const std::error_code& err,
                                                size_t) {
                    const bool body_ok = core::InvokeHandlerGuarded(
                        stats_.handler_errors, [&] {
                            buffer->clear();
                            stats_.wan_writes_outstanding.fetch_sub(
                                1, std::memory_order_relaxed);
                            const auto it = relays_.find(conn_id);
                            if (relays_.end() == it) return;
                            it->second.write_in_flight = false;
                            if (err) {
                                CloseRelay(conn_id, it->second, false);
                                return;
                            }
                            PumpOne(conn_id, it->second);  // drain remaining queue
                        });
                    if (!body_ok) {
                        // Half-updated relay after a failed body: drop it instead of
                        // leaving a write gate that is stuck closed forever.
                        const auto it = relays_.find(conn_id);
                        if (relays_.end() != it) {
                            CloseRelay(conn_id, it->second, false);
                        }
                    }
                });
        }

        void PortMapManager::ArmWanRead(uint64_t conn_id, Relay& relay) {
            if (relay.wan_read_armed || !relay.wan || !relay.wan->is_open()) {
                return;
            }
            relay.wan_read_armed = true;
            auto buffer = std::make_shared<core::PoolVector<uint8_t>>(16384);
            // Strong ref for asio (same lifetime argument as PumpOne): the
            // read completion touches the socket object, and CloseRelay can
            // erase relays_ while this op is pending.
            auto socket = relay.wan;
            relay.wan->async_read_some(
                asio::buffer(*buffer),
                [this, conn_id, buffer, socket](const std::error_code& err,
                                                size_t n) {
                    const bool body_ok = core::InvokeHandlerGuarded(
                        stats_.handler_errors, [&] {
                            if (err || 0 == n) {
                                // WAN peer closed: tear the whole relay down.
                                // A clean EOF must reach the LAN client as a
                                // graceful FIN, not an abrupt RST; only a real
                                // error is non-graceful.
                                const auto it = relays_.find(conn_id);
                                if (relays_.end() != it) {
                                    CloseRelay(conn_id, it->second,
                                               asio::error::eof == err);
                                }
                                return;
                            }
                            // Forward toward the LAN client through the injected hook (the
                            // manager thread cannot call the stack directly - no worker
                            // context on the emit path). C5: a FALSE return means the
                            // WAN->LAN queue is full (data plane side) - PAUSE the receive
                            // chain hard: the read stays "armed" (so nothing re-arms)
                            // until the queue drains and the data plane signals
                            // ResumePausedWanReads(). A fast WAN can therefore never fill
                            // the send queue without bound.
                            if (send_to_lan_ &&
                                !send_to_lan_(conn_id, buffer->data(),
                                              static_cast<uint32_t>(n))) {
                                const auto it = relays_.find(conn_id);
                                if (relays_.end() == it) {
                                    return;
                                }
                                it->second.wan_read_paused = true;
                                // P148 A-7: a paused relay is NOT an idle one.
                                // The read stays armed, so no completion will
                                // ever refresh last_io until the data plane
                                // drains and calls ResumePausedWanReads - and
                                // the idle sweep would then reclaim a live
                                // connection that is merely waiting on
                                // backpressure. Stamping here keeps the sweep's
                                // meaning ("no traffic in either direction for
                                // idle_timeout_") true for the paused state too.
                                it->second.last_io =
                                    std::chrono::steady_clock::now();
                                return;  // wan_read_armed stays true: hard pause
                            }
                            const auto it = relays_.find(conn_id);
                            if (relays_.end() == it || it->second.closed) {
                                return;
                            }
                            if (!socket->is_open()) return;
                            it->second.wan_read_armed = false;
                            it->second.wan_read_paused = false;
                            // P147 P1-7: bytes actually arrived, so this relay
                            // is alive. Without the stamp the idle sweep could
                            // only measure "time since accepted" and would tear
                            // down a long-lived, actively used connection.
                            it->second.last_io = std::chrono::steady_clock::now();
                            ArmWanRead(conn_id, it->second);  // continuous read loop
                        });
                    if (!body_ok) {
                        // The delivery path died: drop the relay instead of leaving a
                        // receive chain that never re-arms.
                        const auto it = relays_.find(conn_id);
                        if (relays_.end() != it) {
                            CloseRelay(conn_id, it->second, false);
                        }
                    }
                });
        }

        void PortMapManager::ResumePausedWanReads() noexcept {
            if (!running_.load()) {
                return;
            }
            asio::post(io_, [this] {
                for (auto& kv : relays_) {
                    Relay& r = kv.second;
                    if (r.wan_read_paused) {
                        r.wan_read_paused = false;
                        r.wan_read_armed = false;
                        ArmWanRead(kv.first, r);
                    }
                }
            });
        }

        void PortMapManager::CloseRelay(uint64_t conn_id, Relay& relay,
                                        bool graceful) {
            relay.closed = true;
            if (relay.wan) {
                std::error_code ignored;
                relay.wan->close(ignored);
            }
            // Signal the LAN client side. Must NOT call stack_->Abort here: the
            // manager thread has no TX ring, so the emitted reset would be
            // dropped (kNoRing) and the client would hang forever waiting for
            // a WAN-side close. Route it through the owning worker instead:
            // graceful -> FIN (clean EOF), otherwise -> RST (real error).
            if (teardown_) {
                teardown_(conn_id, graceful);
            }
            relays_.erase(conn_id);
            relay_count_.store(relays_.size(), std::memory_order_relaxed);
        }

        size_t PortMapManager::RelayCountForKey(const std::string& key) const {
            size_t count = 0;
            for (const auto& kv : relays_) {
                if (kv.second.rule_key == key) {
                    ++count;
                }
            }
            return count;
        }

        void PortMapManager::CloseRelaysForKey(const std::string& key) {
            // Collect first: CloseRelay erases from relays_ and the teardown
            // hook may re-enter the manager maps, so erasing while iterating
            // is not safe (same shape as the rule-removal orphan path).
            std::vector<uint64_t> victims;
            for (const auto& kv : relays_) {
                if (kv.second.rule_key == key) {
                    victims.push_back(kv.first);
                }
            }
            for (const uint64_t id : victims) {
                const auto it = relays_.find(id);
                if (relays_.end() == it) {
                    continue;
                }
                // Graceful: the target changed because the user reconfigured
                // the rule, not because the flow failed. A RST here would look
                // like a spurious reset to a healthy LAN client.
                CloseRelay(id, it->second, true);
            }
        }

        void PortMapManager::SweepIdleRelays() {
            if (idle_timeout_.count() <= 0) {
                return;   // 0 = sweep disabled by configuration
            }
            const auto now = std::chrono::steady_clock::now();
            // Collect first: CloseRelay erases from relays_ (and the teardown
            // hook may re-enter the manager maps indirectly via the data
            // plane), so iterating while closing is not safe.
            std::vector<std::pair<uint64_t, std::string>> victims;
            for (const auto& kv : relays_) {
                if (kv.second.closed) {
                    continue;
                }
                if (now - kv.second.last_io > idle_timeout_) {
                    victims.emplace_back(kv.first, kv.second.rule_key);
                }
            }
            for (const auto& victim : victims) {
                const auto it = relays_.find(victim.first);
                if (relays_.end() == it) {
                    continue;
                }
                // Graceful: an idle relay is being reclaimed, not aborted. A
                // RST here would look to the LAN client like a spurious reset
                // on a connection it still considers fine.
                stats_.idle_reaped.fetch_add(1, std::memory_order_relaxed);
                CloseRelay(victim.first, it->second, true);
            }
        }

    }  // namespace relay
}  // namespace vgww
