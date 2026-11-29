# Performance

This page documents where VGWW spends time, which knobs actually matter, and how
to measure changes instead of guessing. Every number below was measured on the
development machine (Windows 11, 8-core x64, Release, MSVC 14.44); treat them as
orders of magnitude, not as a benchmark contract.

## Data path

```
driver (WinpkFilter) ──► RX thread ──classifier──► SPSC ring[worker]  (wait-free)
                                                     │
                                     worker i ───────┘
                                       ├─ UDP  → per-flow socket NAT (UdpFlowTable)
                                       ├─ ICMP → tag NAT (IcmpRelay) on a raw socket
                                       └─ TCP  → xtcp shard i, then TcpRelay pumps
                                                     │
                                     TX ring[worker] ──► RX/TX thread ──► driver
```

Two rules dominate the cost model:

1. **One thread per shard, no locks on the packet path.** A flow's inbound frame,
   protocol handling and asio completions all run on the worker that owns its
   shard. Steady-state forwarding performs no mutex acquisition.
2. **Never block the RX thread.** A full ring drops and counts; TCP recovers by
   retransmission, UDP is lossy. Growing queues instead of dropping
   would move the latency spike to every other flow.

## Measured baselines

| What | Result | Where |
|---|---|---|
| UDP flow hash spread, 4096 flows to one server | worst bucket **6–7** entries (was 4096 before the avalanche fix) | `tests/test_udp_relay.cpp` (`TestFlowHashSpreadsBuckets`) |
| Neighbour table tick, 4096 entries | **156.6 µs** per tick at 10 Hz ≈ 0.16 % of one core | batch 319 measurement |
| Full unit/integration suite | **57 tests in ~470 s** (`ctest -C Release`) | local + CI |
| CI job (configure + build + tests + 18 gates) | **~7 min** on `windows-latest` | GitHub Actions |
| Per-packet allocation on the UDP reply path | **1** `std::vector` (ownership hand-off to the TX ring) | `HandleUdp` reply lambda |
| RX ingest, synthetic ARP/UDP churn (`--mode=churn`) | **≈31.4 k fps** at `--pps=48000 --workers=2` (the injector paces the plane; working set flat, `rx_dropped` stays 0) | `tools/soak.cpp` |
| Closed-loop relay throughput (`--mode=echo`, per client→upstream datagram) | **≈26.2 k rx/s, 13.1 k tx/s** at `--pps=20000 --workers=2`; working set/handle rise once in the first seconds then hold constant, `rx_dropped` stays 0 | `tools/soak.cpp` |

The closed-loop number is the one that exercises forwarding rather than
ingest: every frame travels the full path (RX → classification → per-flow UDP
relay socket → in-process echo → reply rebuild → TX ring) and each reply is fed
back as a fresh inbound frame. The injected rate is not the ceiling here — the
injector paces the plane, so read it as "the plane sustains this with a flat
memory/handle curve", not "the plane tops out here".

The hash result is the one that matters most: MSVC's `unordered_map` derives the
bucket from the **low bits** of the hash, so a hash that only mixes the
destination address degenerates to one bucket for every flow of a busy client.
That was a real 4096-entry linear scan per packet; the avalanche (Murmur3
`fmix64`) fixed it, and the test pins `max_bucket <= 64`.


### What `rx_dropped` means under load: attribution, not a defect signal

`rx_dropped` climbs for three different reasons, and they need opposite
responses. The table below is measured, not assumed: every row comes from
`vgww_soak` on the same machine, varying one knob at a time.

| Condition | `workers` | `ring_capacity` | rx | tx | `rx_dropped` | Attribution |
|---|---|---|---|---|---|---|
| churn 200 k pps | 1 | 1024 | 940 000 | 0 | 177 778 | RX ring too small |
| churn 200 k pps | 1 | 2048 | 940 000 | 0 | 39 700 | same, shrinking |
| churn 200 k pps | 1 | 4096 | 942 000 | 0 | **0** | ring fix alone is enough |
| churn 320 k pps | 1 | 4096 | 1 494 400 | 0 | 231 801 | worker cannot drain |
| churn 320 k pps | 2 | 4096 | 1 500 800 | 0 | 16 691 | more drain capacity |
| churn 320 k pps | 4 | 4096 | 1 478 400 | 0 | **0** | workers fix is enough |
| echo 320 k pps | 1 | 4096 | 1 991 019 | 504 884 | 1 460 322 | **harness** TX loop, not the plane |
| echo 320 k pps | 1 | 262 144 | 1 959 505 | 475 867 | 1 454 807 | ring does nothing here |
| echo 320 k pps | 4 | 4096 | 1 882 820 | 395 885 | 44 726 | drain capacity |
| echo 320 k pps | 8 | 4096 | 1 797 949 | 314 967 | **0** | workers fix is enough |

Three facts follow, and they are the reason the knob advice is ordered the way
it is:

1. **In the ring subset, `ring_capacity` is decisive and cheap.** At
   200 k pps with one worker, 1024 -> 4096 removed every drop. Raise the ring
   first; it costs memory, not context switches.
2. **Beyond what one worker can drain, only `workers` helps.** At 320 k pps the
   ring is irrelevant: 4096 -> 262 144 moved nothing (1 460 322 -> 1 454 807),
   while 1 -> 4 -> 8 workers went 1 460 322 -> 44 726 -> 0.
3. **The echo harness saturates before the plane does.** In `--mode=echo`, `tx`
   pins at roughly 0.3-0.5 M/s regardless of `--pps` (235 k at 640 k pps vs
   230 k at 50 k pps) because every reply has to be re-queued through the fake
   driver's bounded inbound deque (`tools/soak.cpp`, cap 8192). **Do not read an
   echo-mode drop curve as a product limit**; use `--mode=churn` for ingest
   capacity and read echo only as "the closed loop sustains this with flat
   memory".

Only the ring/pool subset responds to capacity at all. A climb driven by
`policy_dropped` (bans, foreign VLANs, bridge refusals) is the gateway working
as configured, and no `ring_capacity` or `workers` change will move it.
## Knobs that matter

All of them live under `perf` in the configuration file.

| Key | Default | Effect |
|---|---|---|
| `perf.workers` | 8 | Worker threads; **worker *i* owns xtcp shard *i***. More workers than shards only adds idle threads. |
| `perf.ring_capacity` | 4096 | Per-worker SPSC ring depth. Larger absorbs bursts, costs memory and (slightly) cache pressure. |
| `perf.rx_batch` | 64 | Frames popped per batch. Larger amortises the index loads, increases per-iteration latency. |
| `perf.max_conns` | 4096 | Live TCP relays. Also pre-sizes the per-worker relay registry and its `conn_id` index (see below). |
| `perf.udp_flow_cap` | 8192 | Live UDP flows per worker table (LRU eviction at the cap). |
| `perf.dial_timeout_ms` | 10000 | Upstream connect deadline. A timed-out dial closes the socket, aborting the connect and RST-ing the client. |

Rules of thumb:

* Keep `workers` at the xtcp shard count (8). Extra workers steal cache lines
  without owning work.
* Raise `ring_capacity` before raising `workers` when you see `rx_dropped`
  climbing under burst traffic — dropping is cheaper than context switching.
  This rule covers the ring/pool subset only: a climb driven by `policy_dropped`
  (bans, foreign VLANs, bridge refusals) is a working rule, not a capacity
  shortfall, and no amount of `ring_capacity` will move it.
* Keep `rx_batch` at or below `ring_capacity`: a full read batch larger
  than the ring can never drain, and ValidateConfig rejects it. Both settings
  pages refuse that combination inline.
* `max_conns` is a hard bound, not a target: every per-worker container is
  reserved up front from it (`runtime::PerWorkerReserve`), so a large value
  wastes a few hundred kilobytes at startup and nothing per packet.

## Where the remaining time goes

Per forwarded packet the worker executes, in order:

1. one acquire load to pop from the ring (batched);
2. classification (already done by the RX thread — the class rides in `RxItem`);
3. a hash lookup (`UdpFlowTable::GetOrCreate`) plus one LRU splice;
4. a `shared_ptr` snapshot load for the neighbour entry (one atomic, no copy);
5. frame build into a `TxFrame` (one allocation, moved into the TX ring);
6. one release store to push.

Steps 3–4 are O(1) and lock-free. Step 5 is the only heap allocation on the
steady-state path; removing it needs a fixed-slot TX ring (pooled frames) and is
tracked as future work rather than pretended to be free.

## Idle behaviour

An empty poll parks the worker for 200 µs (`SleepFor`), so an idle gateway
costs essentially nothing (measured: < 0.5 % of one core with the UI and WebUI
running). The trade-off is up to 200 µs of added latency for the first packet
after an idle period. Under load the rings are rarely empty and the sleep is
never reached.

## Measuring a change

```bat
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DVGWW_JEMALLOC=OFF
cmake --build build --parallel
ctest --test-dir build --output-on-failure
```

* Micro-benchmarks live inside the unit tests and print their numbers
  (`[b316] ... buckets=...`, `B229 ...`), so `ctest -V` is a usable harness.
* The soak harness (`tools/soak.cpp`, target `vgww_soak`) drives the data plane
  with synthetic load and reports throughput/latency. `--mode=churn` (default)
  measures RX ingest; `--mode=echo` binds a local UDP echo server, aims the
  corpus at it and feeds every emitted frame back into RX, giving a closed
  RX→relay→TX loop. Both modes cap the re-injected queue, so a sustained run
  cannot grow memory from the load generator itself.
* `vgww.exe --version` reports the allocator backend; jemalloc is enabled by
  default on developer builds and disabled in CI (`-DVGWW_JEMALLOC=OFF`).

## Diagnostics you can watch

| Counter | Meaning | Action |
|---|---|---|
| `rx_dropped` | Inbound frame the gateway could not serve: ring full, buffer pool exhausted, or malformed/truncated | Raise `ring_capacity`, check `workers`. Only the ring/pool subset responds to capacity |
| `policy_dropped` | Inbound frame refused by a rule: ban hit, foreign 802.1Q VLAN, bridge refusal | Expected while a ban is active. Capacity knobs cannot help - check the rule, the VLAN id, or the bridge wiring |
| `portmap_send_dropped` | WAN→LAN queue at its 1024 cap | Client is not reading; the manager pauses its own reads |
| `mac_misses` | Neighbour entry aged out; an ARP probe was sent | Normal on idle clients, pathological if constant |
| `udp` evictions | `udp_flow_cap` reached, LRU evicted | Raise the cap or investigate a flow leak |
| `tcp_accepted` | Flows queued for dialling | Paired with upstream dial failures in the log |

## Known limits

* MSVC AddressSanitizer is supported (`-DVGWW_ASAN=ON`); **leak detection
  (LSan) is not available on Windows**, so leak-freedom is argued by ownership
  discipline, not by a runtime checker.
* The numbers above come from a single machine with one NIC; multi-queue RSS
  behaviour depends on the WinpkFilter driver configuration and is not measured
  here.
* `perf.workers` above 8 is accepted but has no shard to own.
