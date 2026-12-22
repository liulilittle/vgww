// ============================================================================
// http_server.cpp - Embedded HTTP server implementation.
// ============================================================================
#include "web/http_server.h"
#include "core/config.h"
#include "core/limits.h"

#include <chrono>
#include <cctype>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <set>
#include <sstream>

namespace vgww {
    namespace web {

        namespace {
            inline constexpr size_t kMaxHeaderBytes = 16 * 1024;
            inline constexpr size_t kMaxBodyBytes = ::vgww::core::limits::kMaxConfigBytes;
            /// Per-connection total deadline and single-IO socket timeout.
            inline constexpr DWORD kIoTimeoutMs = 5000;

            /// P278: true when the request's Accept-Encoding lists gzip with a
            /// q-value above zero. RFC 9110 section 12.5.3: coding names are
            /// case-insensitive, parameters may carry optional whitespace
            /// around ';', and only q=0 (or 0.000) disables a coding - q=0.5
            /// still allows it. When gzip is absent, or explicitly disabled, the
            /// caller falls back to the uncompressed body rather than sending
            /// bytes the client cannot decode. Multiple gzip tokens are scanned:
            /// any gzip token with q=0 disables the coding, even after an earlier
            /// token advertised a positive q.
            inline bool ClientAcceptsGzip(const Request& request) {
                const auto it = request.headers.find("accept-encoding");
                if (it == request.headers.end()) {
                    return false;
                }
                const std::string& value = it->second;
                bool saw_gzip = false;
                size_t at = 0;
                while (at < value.size()) {
                    size_t comma = value.find(',', at);
                    if (std::string::npos == comma) {
                        comma = value.size();
                    }
                    std::string token = value.substr(at, comma - at);
                    at = comma + 1;
                    // trim surrounding whitespace
                    size_t b = token.find_first_not_of(" \t");
                    size_t e = token.find_last_not_of(" \t");
                    if (std::string::npos == b) {
                        continue;
                    }
                    token = token.substr(b, e - b + 1);
                    // Coding name is everything before the first ';' (the
                    // parameters that follow). Compare case-insensitively.
                    const size_t semi = token.find(';');
                    std::string coding =
                        token.substr(0, std::string::npos == semi ? token.size()
                                                                  : semi);
                    // trim trailing space between the name and ';'
                    const size_t ce = coding.find_last_not_of(" \t");
                    if (std::string::npos == ce) {
                        continue;
                    }
                    coding = coding.substr(0, ce + 1);
                    if (4 != coding.size()) {
                        continue;
                    }
                    bool is_gzip = true;
                    const char* want = "gzip";
                    for (size_t i = 0; i < 4; ++i) {
                        if (std::tolower(static_cast<unsigned char>(coding[i])) !=
                            want[i]) {
                            is_gzip = false;
                            break;
                        }
                    }
                    if (!is_gzip) {
                        continue;
                    }
                    // Parse q=<digits> among the parameters. Absent q means 1.
                    // Only an explicit numeric zero disables the coding.
                    // Parameters are split on ';' and each is trimmed, so
                    // `gzip ; q=0` (whitespace around the separator) is read
                    // exactly like `gzip;q=0`.
                    double q = 1.0;
                    if (std::string::npos != semi) {
                        const std::string params = token.substr(semi + 1);
                        size_t pstart = 0;
                        while (pstart <= params.size()) {
                            size_t semi2 = params.find(';', pstart);
                            if (std::string::npos == semi2) {
                                semi2 = params.size();
                            }
                            std::string param =
                                params.substr(pstart, semi2 - pstart);
                            pstart = semi2 + 1;
                            // trim the parameter
                            const size_t pb = param.find_first_not_of(" \t");
                            const size_t pe = param.find_last_not_of(" \t");
                            if (std::string::npos == pb) {
                                continue;
                            }
                            param = param.substr(pb, pe - pb + 1);
                            if (param.empty() ||
                                'q' != std::tolower(
                                             static_cast<unsigned char>(param[0]))) {
                                continue;
                            }
                            // a q parameter is exactly `q=<weight>`
                            if (param.size() < 2 || '=' != param[1]) {
                                continue;
                            }
                            const std::string num = param.substr(2);
                            char* endp = nullptr;
                            const double parsed = std::strtod(num.c_str(), &endp);
                            if (endp != num.c_str()) {
                                q = parsed;
                            }
                            break;
                        }
                    }
                    // An explicit q=0 on any gzip token disables the coding,
                    // taking priority over any earlier/later positive token.
                    if (q <= 0.0) {
                        return false;
                    }
                    saw_gzip = true;
                }
                return saw_gzip;
            }

            /// Milliseconds left until `deadline`, clamped to >= 1 so a
            /// blocking socket call always receives a usable timeout.
            inline int64_t RemainingMs(
                std::chrono::steady_clock::time_point deadline) noexcept {
                const auto now = std::chrono::steady_clock::now();
                if (now >= deadline) {
                    return 1;
                }
                const int64_t ms =
                    std::chrono::duration_cast<std::chrono::milliseconds>(
                        deadline - now).count();
                return ms < 1 ? 1 : ms;
            }

            /// Applies a remaining-time budget to both socket directions, so
            /// a single recv/send can never outlive the connection deadline
            /// (pre-9b each call could consume a fresh kIoTimeoutMs).
            inline void SetIoTimeout(asio::ip::tcp::socket& socket,
                                     int64_t remaining_ms) noexcept {
                const DWORD timeout =
                    static_cast<DWORD>(remaining_ms < 1 ? 1 : remaining_ms);
                ::setsockopt(socket.native_handle(), SOL_SOCKET, SO_RCVTIMEO,
                             reinterpret_cast<const char*>(&timeout),
                             sizeof(timeout));
                ::setsockopt(socket.native_handle(), SOL_SOCKET, SO_SNDTIMEO,
                             reinterpret_cast<const char*>(&timeout),
                             sizeof(timeout));
            }

            std::string StatusText(int status) {
                switch (status) {
                    case 200: return "OK";
                    case 400: return "Bad Request";
                    case 401: return "Unauthorized";
                    case 403: return "Forbidden";
                    case 404: return "Not Found";
                    case 405: return "Method Not Allowed";
                    // P346: the API layer answers 409 for a request already in
                    // flight and 503 for a capability this build does not have.
                    // Both fell through to "Unknown", so the wire carried
                    // "409 Unknown" / "503 Unknown". Clients key on the number,
                    // which is why nothing failed; the phrase is what a human
                    // reads in a proxy log or `curl -v`, and RFC 9110 15.5.10
                    // and 15.6.4 define both.
                    case 409: return "Conflict";
                    case 503: return "Service Unavailable";
                    case 500: return "Internal Server Error";
                    default:  return "Unknown";
                }
            }

            std::string ContentTypeFor(const std::string& path) {
                static const std::map<std::string, std::string> table = {
                    {".html", "text/html; charset=utf-8"},
                    {".css", "text/css; charset=utf-8"},
                    {".js", "application/javascript; charset=utf-8"},
                    {".json", "application/json"},
                    {".png", "image/png"},
                    {".svg", "image/svg+xml"},
                    {".ico", "image/x-icon"},
                };
                const size_t dot = path.rfind('.');
                if (std::string::npos == dot) {
                    return "application/octet-stream";
                }
                const auto it = table.find(path.substr(dot));
                return (table.end() == it) ? "application/octet-stream"
                                           : it->second;
            }

            /// Hex digit value, or -1 when `c` is not a hex digit.
            int HexValue(char c) {
                if (c >= '0' && c <= '9') return c - '0';
                if (c >= 'a' && c <= 'f') return c - 'a' + 10;
                if (c >= 'A' && c <= 'F') return c - 'A' + 10;
                return -1;
            }

            /// Percent-decodes a URL component. Returns false on malformed
            /// input (truncated or non-hex escape) so the caller can reject
            /// the request instead of crashing.
            /// When `plus_as_space` is true, '+' is decoded as ' '
            /// (query strings); for path components it stays literal.
            bool UrlDecode(const std::string& in,
                           std::string& out,
                           bool plus_as_space = true) {
                out.clear();
                out.reserve(in.size());

                for (size_t i = 0; i < in.size(); ++i) {
                    if ('%' == in[i]) {
                        if (i + 2 >= in.size()) {
                            return false;  // truncated escape
                        }

                        const int hi = HexValue(in[i + 1]);
                        const int lo = HexValue(in[i + 2]);
                        if (hi < 0 || lo < 0) {
                            return false;  // non-hex escape
                        }

                        out.push_back(static_cast<char>((hi << 4) | lo));
                        i += 2;
                    } else if (plus_as_space && '+' == in[i]) {
                        out.push_back(' ');
                    } else {
                        out.push_back(in[i]);
                    }
                }

                return true;
            }
            /// True when `s` contains a byte that percent-decoding can
            /// re-create but that may never appear in a decoded path or query
            /// component: a C0 control (including NUL and bare CR/LF) or DEL.
            /// RFC 3986 2.2 keeps those behind an escape precisely so they are
            /// never transmitted raw; a recipient that decodes FIRST and
            /// validates never sees the difference, so the validation has to
            /// run on the DECODED text as well.
            bool HasDecodedControlByte(const std::string& s) noexcept {
                for (const char c : s) {
                    const unsigned char u = static_cast<unsigned char>(c);
                    if (u < 0x20 || 0x7f == u) {
                        return true;
                    }
                }
                return false;
            }

            /// True when `host` matches the RFC 9110 7.2 Host grammar
            /// (uri-host [ ":" port ]): a reg-name of unreserved / pct-encoded
            /// / sub-delims characters, or a bracketed IP-literal, followed by
            /// an optional all-digit port. RFC 9112 3.2 requires a 400 for a
            /// present Host with an invalid value; the empty case is checked
            /// by the caller.
            bool IsValidHostHeaderValue(const std::string& host) noexcept {
                if (host.empty()) {
                    return false;
                }
                if ('[' == host[0]) {
                    const size_t close = host.find(']');
                    if (std::string::npos == close || 1 == close) {
                        return false;
                    }
                    for (size_t i = 1; i < close; ++i) {
                        const unsigned char c =
                            static_cast<unsigned char>(host[i]);
                        const bool ok =
                            (c >= '0' && c <= '9') ||
                            (c >= 'a' && c <= 'f') ||
                            (c >= 'A' && c <= 'F') || ':' == c || '.' == c ||
                            'v' == c || 'V' == c || '%' == c;
                        if (!ok) {
                            return false;
                        }
                    }
                    if (close + 1 == host.size()) {
                        return true;
                    }
                    if (':' != host[close + 1]) {
                        return false;
                    }
                    for (size_t i = close + 2; i < host.size(); ++i) {
                        const unsigned char c =
                            static_cast<unsigned char>(host[i]);
                        if (c < '0' || c > '9') {
                            return false;
                        }
                    }
                    return true;
                }
                const size_t colon = host.find(':');
                const std::string uri_host =
                    (std::string::npos == colon) ? host : host.substr(0, colon);
                if (std::string::npos != colon) {
                    for (size_t i = colon + 1; i < host.size(); ++i) {
                        const unsigned char c =
                            static_cast<unsigned char>(host[i]);
                        if (c < '0' || c > '9') {
                            return false;
                        }
                    }
                }
                if (uri_host.empty()) {
                    return false;
                }
                const auto hex = [](unsigned char h) {
                    return (h >= '0' && h <= '9') ||
                           (h >= 'a' && h <= 'f') ||
                           (h >= 'A' && h <= 'F');
                };
                for (size_t i = 0; i < uri_host.size(); ++i) {
                    const unsigned char c =
                        static_cast<unsigned char>(uri_host[i]);
                    const bool unreserved =
                        (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || '-' == c || '.' == c ||
                        '_' == c || '~' == c;
                    const bool sub_delims =
                        0x21 == c || '$' == c || '&' == c || 0x27 == c ||
                        '(' == c || ')' == c || '*' == c || '+' == c ||
                        ',' == c || ';' == c || '=' == c;
                    if (unreserved || sub_delims) {
                        continue;
                    }
                    if ('%' == c) {
                        if (i + 2 >= uri_host.size() ||
                            !hex(static_cast<unsigned char>(uri_host[i + 1])) ||
                            !hex(static_cast<unsigned char>(uri_host[i + 2]))) {
                            return false;
                        }
                        i += 2;
                        continue;
                    }
                    return false;
                }
                return true;
            }
        }  // namespace

        Response Response::Json(const std::string& json, int status) {
            Response r;
            r.status = status;
            r.content_type = "application/json";
            r.body = json;
            return r;
        }

        Response Response::Text(const std::string& text, int status) {
            Response r;
            r.status = status;
            r.content_type = "text/plain; charset=utf-8";
            r.body = text;
            return r;
        }

        Response Response::Error(int status, const std::string& message) {
            return Json("{\"error\":\"" + JsonEscaped(message) + "\"}", status);
        }

        HttpServer::HttpServer() = default;

        HttpServer::~HttpServer() {
            Stop();
        }

        void HttpServer::Route(const std::string& method,
                               const std::string& path, Handler handler) {
            routes_[{method, path}] = std::move(handler);
        }

        void HttpServer::SetWriteGuard(
            std::function<Response(const Request&)> guard) {
            write_guard_ = std::move(guard);
        }

        void HttpServer::SetReadGuard(
            std::function<Response(const Request&)> guard) {
            read_guard_ = std::move(guard);
        }

        void HttpServer::ServeStatic(const std::string& root) {
            static_root_ = root;
        }

        void HttpServer::ServeEmbedded(const std::string& path,
                                       const std::string& body,
                                       const std::string& content_type,
                                       const std::string& gzip_body) {
            EmbeddedAsset asset;
            asset.content_type = content_type;
            asset.body = body;
            asset.gzip_body = gzip_body;
            embedded_[path] = std::move(asset);
        }

        bool HttpServer::Start(const std::string& address, uint16_t port,
                               std::string& error) {
            // batch208: a second Start() on a LIVE instance used to replace
            // io_/acceptor_ while the accept thread was still inside
            // io_->run() on the OLD context - a use-after-free. Refuse
            // instead of tearing the running server down; the caller's
            // contract is Stop() then Start().
            if (running_.load()) {
                // "busy" is an existing localized token (err.busy); a new
                // token would render as the raw key in the WebUI toast.
                error = "busy";
                return false;
            }
            std::error_code err;
            const asio::ip::tcp::endpoint endpoint(
                asio::ip::make_address(address, err), port);
            if (err) {
                error = "bad address: " + address;
                return false;
            }
            // P2: fresh per-run async machinery. Stop() tears these down
            // after joining the accept thread, so a later Start() builds a
            // brand-new io_context/acceptor with no cross-run state.
            io_ = std::make_unique<asio::io_context>();
            acceptor_ = std::make_unique<asio::ip::tcp::acceptor>(*io_);
            acceptor_->open(endpoint.protocol(), err);
            if (!err) {
                acceptor_->set_option(asio::socket_base::reuse_address(true),
                                      err);
            }
            if (!err) {
                acceptor_->bind(endpoint, err);
            }
            if (err) {
                error = "bind failed: " + err.message();
                acceptor_.reset();
                io_.reset();
                return false;
            }
            acceptor_->listen(asio::socket_base::max_listen_connections, err);
            if (err) {
                error = "listen failed: " + err.message();
                acceptor_.reset();
                io_.reset();
                return false;
            }
            // P148 P2-5: the read guard is only meaningful when this listener
            // can be reached from another host. Ask the socket itself (not the
            // caller's string) so "localhost", a hostname or a wildcard bind
            // are all classified by what was actually bound. Set per Start(),
            // so a live re-apply that moves the listener off loopback arms it.
            {
                std::error_code local_err;
                const auto local = acceptor_->local_endpoint(local_err);
                bind_is_loopback_.store(
                    !local_err && local.address().is_loopback());
            }
            port_ = port;
            running_.store(true);
            // batch208: the accept thread captures the context it must run,
            // so it can never observe a REPLACED io_ member (the old code
            // read `io_` inside the thread, which is the UAF root cause).
            asio::io_context* const ctx = io_.get();
            accept_thread_ = std::thread([this, ctx] { AcceptLoop(ctx); });
            // Two connection workers: one stalled client can no longer pin
            // the only handler (the acceptor keeps accepting).
            static constexpr size_t kConnectionWorkers = 2;
            workers_.reserve(kConnectionWorkers);
            for (size_t i = 0; i < kConnectionWorkers; ++i) {
                workers_.emplace_back([this] { WorkerLoop(); });
            }
            return true;
        }

        void HttpServer::Stop() noexcept {
            if (!running_.exchange(false)) {
                return;
            }
            // P2: the outstanding async_accept is interrupted from the accept
            // thread's own io_context. Closing the acceptor from this foreign
            // thread is not guaranteed to unblock a pending accept (and asio
            // objects are not thread-safe), so the close plus stop is posted
            // and runs on the accept thread; run() then returns and the thread
            // joins - it can never hang on an un-interrupted accept.
            if (io_) {
                try {
                    asio::post(*io_, [this] {
                        std::error_code ignored;
                        if (acceptor_) {
                            acceptor_->close(ignored);
                        }
                        // Park the context: run() returns after this handler
                        // even if the aborted accept completion is pending.
                        io_->stop();
                    });
                } catch (...) {
                    // Allocation failure while queuing the wake-up: stop the
                    // context directly (thread-safe). The acceptor is closed
                    // after the accept thread is joined below.
                    io_->stop();
                }
            }
            conn_cv_.notify_all();
            if (accept_thread_.joinable()) {
                accept_thread_.join();
            }
            // The accept thread is gone: the acceptor can now be closed with
            // no concurrent operation, whatever path stopped the context.
            if (acceptor_) {
                std::error_code ignored;
                acceptor_->close(ignored);
            }
            for (std::thread& worker : workers_) {
                if (worker.joinable()) {
                    worker.join();
                }
            }
            workers_.clear();
            {
                // No thread can enqueue past this point (acceptor and workers
                // joined): close every connection that never started being
                // served instead of leaving stale sockets for a later Start.
                std::lock_guard<std::mutex> lock(conn_mutex_);
                conn_queue_.clear();
            }
            acceptor_.reset();
            io_.reset();
        }

        void HttpServer::AcceptLoop(asio::io_context* ctx) {
            StartAccept();
            // The accept handler guards its own body and re-arms itself, so
            // run() returns only when Stop() parks the context. An exception
            // reaching here means the firewall leaked; unwinding through
            // asio's dispatch frame is undefined behaviour, so it is counted
            // separately rather than retried.
            try {
                ctx->run();
            } catch (...) {
                escaped_errors_.fetch_add(1, std::memory_order_relaxed);
            }
        }

        void HttpServer::StartAccept() {
            // One outstanding async_accept at a time. The socket is kept alive
            // by the handler's shared_ptr until it is moved into the queue.
            auto socket = std::make_shared<asio::ip::tcp::socket>(*io_);
            acceptor_->async_accept(
                *socket,
                [this, socket](const std::error_code& err) {
                    // One connection that cannot be queued costs that
                    // connection, not the accept chain.
                    core::InvokeHandlerGuarded(handler_errors_, [&] {
                        if (accept_probe_) {
                            accept_probe_();
                        }
                        if (err) {
                            return;  // transient: the re-arm below retries
                        }
                        std::lock_guard<std::mutex> lock(conn_mutex_);
                        static constexpr size_t kMaxQueuedConnections = 64;
                        if (conn_queue_.size() >= kMaxQueuedConnections) {
                            std::error_code ignored;
                            socket->close(ignored);  // shed load, bounded
                        } else {
                            conn_queue_.push_back(QueuedConnection{
                                std::move(*socket),
                                std::chrono::steady_clock::now()});
                        }
                    });
                    // Outside the body guard on purpose: a throwing body must
                    // never skip the re-arm, or the server goes deaf. The
                    // re-arm itself allocates, so IT is firewalled too: an
                    // escaping throw would unwind run() and end the accept
                    // thread (AcceptLoop counts that as "escaped"), while the
                    // listener goes deaf either way - this counter keeps the
                    // failure attributable and the thread alive.
                    conn_cv_.notify_one();
                    if (running_.load()) {
                        core::InvokeHandlerGuarded(rearm_errors_, [&] {
                            if (accept_rearm_probe_) {
                                accept_rearm_probe_();
                            }
                            StartAccept();
                        });
                    }
                });
        }

        void HttpServer::WorkerLoop() {
            for (;;) {
                asio::ip::tcp::socket socket(*io_);
                std::chrono::steady_clock::time_point accepted_at;
                {
                    std::unique_lock<std::mutex> lock(conn_mutex_);
                    conn_cv_.wait(lock, [this] {
                        return !conn_queue_.empty() || !running_.load();
                    });
                    // Bounded stop: once Stop() clears running_ a worker must
                    // never drain the queue - it exits immediately and Stop()
                    // closes whatever is left (pre-9b up to 64 queued sockets
                    // were still served, stretching shutdown by minutes).
                    if (!running_.load()) {
                        return;
                    }
                    socket = std::move(conn_queue_.front().socket);
                    accepted_at = conn_queue_.front().accepted_at;
                    conn_queue_.pop_front();
                }
                // One request that cannot be answered costs that request,
                // not the worker thread (and with it half the WebUI's
                // capacity).
                core::InvokeHandlerGuarded(
                    handler_errors_,
                    [this, &socket, accepted_at] {
                        HandleConnection(std::move(socket), accepted_at);
                    });
            }
        }

        void HttpServer::HandleConnection(
            asio::ip::tcp::socket socket,
            std::chrono::steady_clock::time_point accepted_at) {
            // Slowloris guard: every blocking read/write below is clamped to
            // the time left in this connection's budget, so one idle client
            // can pin a worker for at most ~kIoTimeoutMs in total.
            //
            // P279 D3: the budget starts at ACCEPT, not here. A socket that
            // waited in the queue behind two slow clients used to start a
            // fresh 5 s clock on dequeue, so the queue had no time bound at
            // all: two half-open requests could hold both workers and every
            // request behind them waited indefinitely. Now a connection that
            // already spent its whole budget in the queue is shed with 503.
            const auto deadline =
                accepted_at + std::chrono::milliseconds(kIoTimeoutMs);
            if (std::chrono::steady_clock::now() >= deadline) {
                // This branch runs BEFORE ReadRequest, so no request bytes have
                // been consumed yet. Two consequences:
                //  1. Closing a socket whose receive buffer still holds the
                //     request makes Winsock issue an RST, discarding the 503 we
                //     just wrote (the client sees WSAECONNRESET, not our reply).
                //  2. We cannot know the method, so a HEAD request would get a
                //     body, violating RFC 9110 9.3.2.
                // Drain/parse the already-buffered request with a short, fixed
                // window (the bytes are already here, so this is prompt; the
                // window only bounds a peer that sent nothing). Do NOT extend
                // the original deadline - that would restore the slowloris
                // hole P279 D3 just closed.
                Request shed_request;
                std::string shed_error;
                const auto shed_deadline =
                    std::chrono::steady_clock::now() +
                    std::chrono::milliseconds(100);
                (void)ReadRequest(socket, shed_request, shed_error,
                                  shed_deadline);
                const bool head_request = "HEAD" == shed_request.method;
                const Response busy = Response::Error(
                    503, "server busy");
                std::string out =
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Type: " +
                    busy.content_type + "\r\nContent-Length: " +
                    std::to_string(busy.body.size()) +
                    "\r\nConnection: close\r\n"
                    "Retry-After: 1\r\n"
                    "X-Frame-Options: DENY\r\n"
                    "X-Content-Type-Options: nosniff\r\n"
                    "Cache-Control: no-store\r\n\r\n";
                // HEAD advertises the entity length (Content-Length above) but
                // RFC 9110 9.3.2 forbids writing the entity itself.
                if (!head_request) {
                    out += busy.body;
                }
                std::error_code ignored_error;
                SetIoTimeout(socket, 100);
                asio::write(socket, asio::buffer(out), ignored_error);
                return;
            }
            SetIoTimeout(socket, RemainingMs(deadline));

            Request request;
            std::string error;
            if (!ReadRequest(socket, request, error, deadline)) {
                const Response bad = Response::Error(400, error);
                std::string out = "HTTP/1.1 400 Bad Request\r\nContent-Type: " +
                                  bad.content_type + "\r\nContent-Length: " +
                                  std::to_string(bad.body.size()) +
                                  "\r\nConnection: close\r\n"
                                  "X-Frame-Options: DENY\r\n"
                                  "X-Content-Type-Options: nosniff\r\n"
                                  "Cache-Control: no-store\r\n\r\n";
                // A HEAD request that fails before Dispatch (bad query
                // encoding, oversized path, ...) still must not get a body.
                if ("HEAD" != request.method) {
                    out += bad.body;
                }
                SetIoTimeout(socket, RemainingMs(deadline));
                // P279: a write error on a best-effort response is discarded,
                // so the sink must be a local - the member was shared by both
                // connection workers (a data race on one error_code).
                std::error_code ignored_error;
                asio::write(socket, asio::buffer(out), ignored_error);
                return;
            }
            const Response response = Dispatch(request);
            // HEAD (RFC 9110 9.3.2) advertises the entity of the equivalent
            // GET - headers and Content-Length included - but never writes the
            // entity itself. One flag, applied at the single response choke
            // point below (routes / embedded asset / static file / errors).
            const bool head_request = "HEAD" == request.method;
            // P278: when the response carries a build-time pre-compressed copy
            // and the client advertises gzip, send that instead of the raw
            // body. Content-Length must describe the bytes actually written.
            const bool accept_gzip =
                !response.gzip_body.empty() && ClientAcceptsGzip(request);
            const std::string& send_body =
                accept_gzip ? response.gzip_body : response.body;
            std::ostringstream out;
            out << "HTTP/1.1 " << response.status << ' '
                << StatusText(response.status) << "\r\n"
                << "Content-Type: " << response.content_type << "\r\n"
                << "Content-Length: " << send_body.size() << "\r\n"
                << "Connection: close\r\n";
            if (accept_gzip) {
                out << "Content-Encoding: gzip\r\n";
            }
            // Vary whenever the body has an alternate encoding, so a cache
            // never replays one form to a client that asked for the other.
            if (!response.gzip_body.empty()) {
                out << "Vary: Accept-Encoding\r\n";
            }
            // Hardening defaults for a LAN-facing admin surface (single
            // choke point, written before extra_headers so a handler can
            // still override): never frame the UI (clickjacking), never
            // MIME-sniff bodies, and never let heuristic caching serve
            // stale polled state (/api/status is fetched every 2 s).
            out << "X-Frame-Options: DENY\r\n";
            out << "X-Content-Type-Options: nosniff\r\n";
            out << "Cache-Control: no-store\r\n";
            // Content-Security-Policy: the WebUI is a single inlined-code SPA
            // served from this same origin, so scripts/styles must stay
            // inline-capable ('unsafe-inline'), but everything else is locked
            // to 'self' - no third-party scripts, images, frames or objects.
            out << "Content-Security-Policy: default-src 'self'; "
                   "script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                   "img-src 'self' data:; font-src 'self'; "
                   "connect-src 'self'; frame-ancestors 'none'; "
                   "object-src 'none'; base-uri 'self'; form-action 'self'\r\n";
            for (const auto& [key, value] : response.extra_headers) {
                out << key << ": " << value << "\r\n";
            }
            out << "\r\n";
            if (!head_request) {
                out << send_body;
            }
            SetIoTimeout(socket, RemainingMs(deadline));
            std::error_code ignored_error;
            asio::write(socket, asio::buffer(out.str()), ignored_error);
        }

        bool HttpServer::ReadRequest(asio::ip::tcp::socket& socket,
                                     Request& out, std::string& error,
                                     std::chrono::steady_clock::time_point deadline) {
            // Read until CRLFCRLF, then Content-Length body bytes. Every
            // blocking read is clamped to the remaining budget (SetIoTimeout)
            // so a trickle or stalled peer cannot extend the connection past
            // the deadline.
            std::string raw;
            char chunk[4096];
            size_t header_end = std::string::npos;
            while (raw.size() < kMaxHeaderBytes) {
                if (std::chrono::steady_clock::now() >= deadline) {
                    error = "request timeout";
                    return false;
                }
                SetIoTimeout(socket, RemainingMs(deadline));
                std::error_code err;
                const size_t n = socket.read_some(asio::buffer(chunk), err);
                if (err || 0 == n) {
                    error = "read failed";
                    return false;
                }
                raw.append(chunk, n);
                header_end = raw.find("\r\n\r\n");
                if (std::string::npos != header_end) {
                    break;
                }
            }
            if (std::string::npos == header_end) {
                error = "headers too large";
                return false;
            }

            std::istringstream head(raw.substr(0, header_end));
            std::string line;
            std::getline(head, line);
            if (!line.empty() && line.back() == '\r') {
                line.pop_back();
            }
            std::istringstream request_line(line);
            request_line >> out.method >> out.path;
            if (out.method.empty() || out.path.empty()) {
                error = "malformed request line";
                return false;
            }
            // batch97: RFC 9112 section 3 - the request-line is
            //   method SP request-target SP HTTP-version CRLF
            // `>>` stopped after two tokens and DISCARDED the rest, so the
            // HTTP-version was never looked at: "GET /x" (no version),
            // "GET /x GARBAGE" and "GET /x HTTP/9.9" were all dispatched as
            // normal requests. Read the version token and require the exact
            // "HTTP/1." form, and require that nothing follows it. A client
            // that omits or mangles the version disagrees with the server about
            // the message structure - the framing class batch85 fixed for
            // Content-Length.
            std::string http_version;
            request_line >> http_version;
            {
                const bool ok = 8 == http_version.size() &&
                                http_version.compare(0, 7, "HTTP/1.") == 0 &&
                                http_version[7] >= '0' &&
                                http_version[7] <= '9';
                if (!ok) {
                    error = "invalid http version";
                    return false;
                }
                // Nothing may follow the version on the request line.
                std::string trailing;
                if (request_line >> trailing) {
                    error = "malformed request line";
                    return false;
                }
            }
            // Super-large guard: cap path and query growth.
            if (out.path.size() > ::vgww::core::limits::kMaxHttpPathBytes) {
                error = "path too long";
                return false;
            }
            // Split the query string first, then decode the path part
            // unconditionally (U9): with or without a query, "/foo%20bar"
            // must resolve to the same decoded path.
            const size_t qmark = out.path.find('?');
            const std::string query_raw =
                (std::string::npos != qmark) ? out.path.substr(qmark + 1)
                                             : std::string();
            std::string decoded_path;
            if (!UrlDecode(out.path.substr(0, qmark), decoded_path, false)) {
                error = "malformed percent-encoding in path";
                return false;
            }
            // %00 / %0A / %7F decode back into bytes the raw-request scan
            // cannot see. Reject them on the DECODED text too, before the path
            // reaches ServeFile's substr() or a route lookup.
            if (HasDecodedControlByte(decoded_path)) {
                error = "control byte in path";
                return false;
            }
            out.path = decoded_path;
            // P162: origin-form requires the target to start with "/"
            // (RFC 9112 section 3.2.1). A query-only target ("/?x=1") decodes
            // to an EMPTY path, which ReadRequest then hands to Dispatch as a
            // well-formed request: Dispatch falls through to ServeFile, whose
            // `relative.substr(1)` throws std::out_of_range, and because only
            // the route handlers are wrapped, the throw reaches the worker
            // firewall - the client gets no response at all and the exception
            // is counted as a handler error. Reject it at the framing layer,
            // where the request line itself is still being validated. The
            // token is the existing "malformed request line": this is the same
            // class of error (the request line does not describe a servable
            // origin-form target), so no new i18n key is introduced.
            if (out.path.empty() || '/' != out.path.front()) {
                error = "malformed request line";
                return false;
            }
            if (std::string::npos != qmark) {
                std::istringstream query(query_raw);
                std::string pair;
                size_t query_pairs = 0;
                while (std::getline(query, pair, '&')) {
                    if (++query_pairs > ::vgww::core::limits::kMaxHttpQueryPairs) {
                        error = "query too many parameters";
                        return false;
                    }
                    const size_t eq = pair.find('=');
                    if (std::string::npos != eq) {
                        std::string key, value;
                        if (!UrlDecode(pair.substr(0, eq), key) ||
                            !UrlDecode(pair.substr(eq + 1), value)) {
                            error = "malformed percent-encoding in query";
                            return false;
                        }
                        // Same rule as the path: an escaped control byte must
                        // not survive decoding into a key or value a handler
                        // then logs, compares or embeds in JSON.
                        if (HasDecodedControlByte(key) ||
                            HasDecodedControlByte(value)) {
                            error = "control byte in query";
                            return false;
                        }
                        if (key.size() > 256 || value.size() > 1024) {
                            error = "query param too long";
                            return false;
                        }
                        // P403: a repeated query key is refused like a
                        // repeated JSON key (P381) and a repeated header field
                        // (batch98): last-wins would let a proxy and this
                        // server pick different DELETE targets. Presence is
                        // checked on the DECODED key, so ?id=1&%69d=2 collides
                        // with ?id=1&id=2.
                        if (out.query.end() != out.query.find(key)) {
                            error = "duplicate query parameter";
                            return false;
                        }
                        out.query[key] = value;
                    }
                }
            }
            while (std::getline(head, line)) {
                if (!line.empty() && line.back() == '\r') {
                    line.pop_back();
                }
                // batch99: the header block had no structural validation. A line
                // with no ':' was silently DROPPED (framing as if that field had
                // never been sent), whitespace before ':' turned "Content-Length"
                // into "content-length " (the lookup missed, so the body framed
                // as 0), and an obs-fold continuation line was folded into
                // nothing. Each let a peer send a field this server refuses to
                // understand yet still have the request dispatched - the same
                // smuggling class batch85 closed for a malformed Content-Length
                // value. RFC 9112 5.1 forbids whitespace between the field name
                // and the colon (MUST 400) and 5.2 obsoletes obs-fold in
                // requests (MUST 400 or replace with SP).
                //
                // Obs-fold needs no separate branch: a continuation line starts
                // with SP or HTAB, which is not a token character, so it fails
                // the field-name check below exactly like " Name: value" does.
                const size_t colon = line.find(':');
                if (std::string::npos == colon) {
                    error = "malformed header field";
                    return false;
                }
                // field-name = 1*tchar (RFC 9110 5.6.2): one or more token
                // characters. An empty name, a space, or a control byte is not
                // a field name, and accepting one would make the value below
                // unreachable through any normal lookup.
                {
                    bool name_ok = colon > 0;
                    for (size_t i = 0; name_ok && i < colon; ++i) {
                        const char c = line[i];
                        name_ok = (c >= 'a' && c <= 'z') ||
                                  (c >= 'A' && c <= 'Z') ||
                                  (c >= '0' && c <= '9') ||
                                  std::string::npos !=
                                      std::string("!#$%&'*+-.^_`|~").find(c);
                    }
                    if (!name_ok) {
                        error = "malformed header field name";
                        return false;
                    }
                }
                {
                    // Header names are case-insensitive (RFC 9110 5.1):
                    // normalize to lowercase so lookups are reliable.
                    std::string key = line.substr(0, colon);
                    for (char& c : key) {
                        c = static_cast<char>(std::tolower(
                            static_cast<unsigned char>(c)));
                    }
                    // There is no chunked decoder in this server, so a transfer
                    // coding that is not identity must not be silently ignored:
                    // RFC 9112 6.1 says a recipient that does not understand the
                    // coding answers 501, and TE together with Content-Length is
                    // the pair 6.3 forbids accepting. Rejecting at the framing
                    // layer is the conservative choice because no route can
                    // serve a chunked body at all.
                    if ("transfer-encoding" == key) {
                        error = "unsupported transfer-encoding";
                        return false;
                    }
                    // Field values may be preceded/followed by optional
                    // whitespace (RFC 9110 5.1); it is not part of the value.
                    std::string value = line.substr(colon + 1);
                    const size_t first = value.find_first_not_of(" \t");
                    const size_t last = value.find_last_not_of(" \t");
                    value = (std::string::npos == first)
                                ? std::string()
                                : value.substr(first, last - first + 1);
                    // RFC 9110 5.5: a field value is *field-content, whose
                    // atoms are VCHAR, SP/HTAB and obs-text (%x80-FF). Every
                    // OTHER control byte is outside the grammar; RFC 9112 2.2
                    // singles out a bare CR as making the element invalid and
                    // tells the recipient to reject it or replace it with SP.
                    // The trim above only removed the surrounding OWS, so a NUL
                    // or BEL in the middle travelled into the header map and
                    // on to whatever consumes it (a log line, a JSON value, a
                    // comparison key). Reject at the framing layer, where the
                    // request line is still being validated.
                    for (const char c : value) {
                        const unsigned char u = static_cast<unsigned char>(c);
                        if (u < 0x20 && '\t' != c) {
                            error = "control byte in header value";
                            return false;
                        }
                        if (0x7f == u) {  // DEL is a control byte too
                            error = "control byte in header value";
                            return false;
                        }
                    }
                    // batch98: a repeated field must not silently overwrite the
                    // earlier one. For Content-Length that is the classic
                    // request-smuggling shape (RFC 9112 section 6.3: differing
                    // values MUST be 400; even identical duplicates are only
                    // tolerated by some recipients, so this server refuses both
                    // rather than guessing which one the proxy used).
                    if (out.headers.end() != out.headers.find(key)) {
                        error = "duplicate header field";
                        return false;
                    }
                    out.headers[key] = value;
                }
            }

            size_t content_length = 0;
            const auto cl = out.headers.find("content-length");
            if (out.headers.end() != cl) {
                // batch85: RFC 9112 section 6.3 - a Content-Length that does not
                // match the ABNF (1*DIGIT) makes the framing invalid and the
                // recipient MUST treat it as an unrecoverable error, answering
                // 400 and closing. The bare strtoull() this replaced ignored
                // endptr, so "abc" framed as 0 (the request was DISPATCHED with
                // its real body silently discarded) and "12abc" framed as 12.
                // Overflow is also invalid rather than "body too large" - the
                // value is not a length at all.
                const std::string& raw_cl = cl->second;
                bool digits_only = !raw_cl.empty();
                for (const char c : raw_cl) {
                    if (c < '0' || c > '9') {
                        digits_only = false;
                        break;
                    }
                }
                if (!digits_only) {
                    error = "invalid content-length";
                    return false;
                }
                errno = 0;
                char* cl_end = nullptr;
                const unsigned long long parsed =
                    strtoull(raw_cl.c_str(), &cl_end, 10);
                if (ERANGE == errno || cl_end == raw_cl.c_str() ||
                    static_cast<size_t>(cl_end - raw_cl.c_str()) !=
                        raw_cl.size() ||
                    parsed > static_cast<unsigned long long>(SIZE_MAX)) {
                    error = "invalid content-length";
                    return false;
                }
                content_length = static_cast<size_t>(parsed);
            }
            if (content_length > kMaxBodyBytes) {
                error = "body too large";
                return false;
            }
            // RFC 9112 3.2: a server MUST answer 400 to any HTTP/1.1 request
            // that lacks a Host header field, and to any request carrying more
            // than one Host field line or a Host with an invalid value. The
            // "more than one" half is already covered above - the parser
            // rejects ANY duplicate field name ("duplicate header field"), so
            // the two-Host case never reaches this point with a good status.
            // What was missing is the absent/empty case: a request no
            // conformant client sends was served normally. Host is what a
            // cache or proxy keys the target resource on; a server that never
            // looks at it answers for names it does not own.
            //
            // HTTP/1.0 has no Host requirement, so the rule is scoped to 1.1.
            if ("HTTP/1.1" == http_version) {
                const auto host_it = out.headers.find("host");
                if (out.headers.end() == host_it || host_it->second.empty()) {
                    error = "missing host header";
                    return false;
                }
                // P409: RFC 9112 3.2 also requires 400 for a present Host with
                // an INVALID value; the empty check alone accepted values no
                // uri-host grammar can produce ("a b", "a/b", "::1" without
                // brackets, a non-digit port).
                if (!IsValidHostHeaderValue(host_it->second)) {
                    error = "invalid host header";
                    return false;
                }
            }
            // RFC 9110 10.1.1: an HTTP/1.1 request whose method, target URI and
            // complete header section carry a 100-continue expectation and a
            // body indication MUST get either an immediate final status code
            // or an immediate 100 (Continue); the server MUST NOT wait for the
            // content before answering. Waiting in the body loop below (the
            // pre-P374 shape) blocks a conformant client indefinitely: it is
            // entitled to withhold the body until it sees 100, so neither side
            // ever moves and the request dies at the deadline.
            //
            // The interim answer is written here, before the body is read.
            // A request that carries no body, or an HTTP/1.0 request, must
            // ignore the expectation - the RFC says so for 1.0, and with no
            // content there is nothing for the client to wait on.
            const auto expect_it = out.headers.find("expect");
            if (out.headers.end() != expect_it &&
                0 != content_length &&
                "HTTP/1.1" == http_version) {
                // The field is a case-insensitive comma list. The only
                // expectation this server defines is 100-continue; scanning
                // for it (rather than comparing the whole field) keeps a list
                // that names both it and some extension working. An
                // expectation this server cannot meet simply gets no interim
                // response, which 10.1.1 permits.
                std::string lowered = expect_it->second;
                for (char& c : lowered) {
                    c = static_cast<char>(std::tolower(
                        static_cast<unsigned char>(c)));
                }
                std::istringstream members(lowered);
                std::string member;
                bool wants_continue = false;
                while (std::getline(members, member, ',')) {
                    const size_t b = member.find_first_not_of(" \t");
                    const size_t e = member.find_last_not_of(" \t");
                    if (std::string::npos != b &&
                        "100-continue" == member.substr(b, e - b + 1)) {
                        wants_continue = true;
                    }
                }
                if (wants_continue) {
                    static const char kContinue[] =
                        "HTTP/1.1 100 Continue\r\n\r\n";
                    SetIoTimeout(socket, RemainingMs(deadline));
                    std::error_code write_err;
                    asio::write(socket,
                                asio::buffer(kContinue, sizeof(kContinue) - 1),
                                write_err);
                    // A dead peer is not a framing error: the client may have
                    // given up after a 100 it never read. Fall through and let
                    // the body read below report it.
                }
            }
            out.body = raw.substr(header_end + 4);
            while (out.body.size() < content_length) {
                if (std::chrono::steady_clock::now() >= deadline) {
                    error = "request timeout";
                    return false;
                }
                SetIoTimeout(socket, RemainingMs(deadline));
                std::error_code err;
                const size_t n = socket.read_some(asio::buffer(chunk), err);
                if (err || 0 == n) {
                    // Client promised more bytes than it sent: reject the
                    // request instead of padding the body with NULs.
                    error = "short body";
                    return false;
                }
                out.body.append(chunk, n);
            }
            out.body.resize(content_length);
            return true;
        }

        Response HttpServer::Dispatch(const Request& request) {
            // Mutating requests pass the write guard first (token auth).
            // HEAD is safe like GET (read-only); do not require a token.
            if ("GET" != request.method && "HEAD" != request.method &&
                write_guard_) {
                Response denied = write_guard_(request);
                if (denied.status != 200) {
                    return denied;
                }
            }
            // P148 P2-5: reads are normally open (a loopback-bound listener is
            // only reachable from the operator's own machine), but a bind the
            // operator pointed at the LAN must not hand the whole topology,
            // the console ring and the configuration to any neighbour. The
            // guard is supplied by the API layer and is consulted only while
            // the CURRENT listener is bound off-loopback, so the everyday
            // deployment is untouched.
            if (("GET" == request.method || "HEAD" == request.method) &&
                read_guard_ && !bind_is_loopback_.load()) {
                Response denied = read_guard_(request);
                if (denied.status != 200) {
                    return denied;
                }
            }
            const auto it = routes_.find({request.method, request.path});
            if (routes_.end() != it) {
                try {
                    return it->second(request);
                } catch (const std::exception& ex) {
                    // batch34r: never echo the exception text. `what()` for a
                    // JSON parser carries byte offsets, token names and library
                    // version strings, and for a parse failure the text is
                    // attacker-influenced - returning it is both an information
                    // leak and an injection surface. Log locally, answer
                    // generically.
                    std::fprintf(stderr, "[vgww] handler error on %s %s: %s\n",
                                 request.method.c_str(), request.path.c_str(),
                                 ex.what());
                    return Response::Error(500, "internal error");
                }
            }
            // HEAD is GET without the body (RFC 9110 9.3.2): serve the GET
            // handler's response when no explicit HEAD route exists and let
            // HandleConnection drop the entity. Without this, HEAD /api/status
            // would fall through to the static fallback and 404 instead of
            // advertising the JSON length with an empty body.
            //
            // batch34r: this must run BEFORE the 405 sweep. HEAD is implicitly
            // allowed wherever GET is, so treating it as a wrong method would
            // break every HEAD probe against a GET-only route.
            if ("HEAD" == request.method) {
                const auto git = routes_.find({"GET", request.path});
                if (routes_.end() != git) {
                    try {
                        return git->second(request);
                    } catch (const std::exception& ex) {
                        std::fprintf(
                            stderr, "[vgww] handler error on HEAD %s: %s\n",
                            request.path.c_str(), ex.what());
                        return Response::Error(500, "internal error");
                    }
                }
            }
            // batch34r: a path that IS registered under another method must
            // answer 405 with an Allow header (RFC 9110 15.5.6). Answering 404
            // claims the path does not exist, which hides a write handler from
            // legitimate clients and from security tooling.
            //
            // Only non-GET/HEAD requests reach this point (GET/HEAD fall
            // through to the embedded/static asset path below), so the scan
            // never sits on the hot read path.
            if ("GET" != request.method && "HEAD" != request.method) {
                std::set<std::string> allow_set;
                for (const auto& entry : routes_) {
                    if (entry.first.second != request.path) {
                        continue;
                    }
                    allow_set.insert(entry.first.first);
                }
                // RFC 9110 9.3.2: HEAD is supported wherever GET is, so a 405
                // for a GET route must advertise it too (15.5.6 requires the
                // Allow list to name every supported method). Advertising
                // "Allow: GET" alone under-reports the resource: a client that
                // trusts it concludes HEAD is unavailable on a path that
                // answers HEAD with 200.
                if (0 != allow_set.count("GET")) {
                    allow_set.insert("HEAD");
                }
                if (!allow_set.empty()) {
                    std::string allow;
                    for (const std::string& method : allow_set) {
                        if (!allow.empty()) {
                            allow += ", ";
                        }
                        allow += method;
                    }
                    Response not_allowed =
                        Response::Error(405, "method not allowed");
                    not_allowed.extra_headers.emplace_back("Allow", allow);
                    return not_allowed;
                }
            }
            // Single-file distribution: serve the in-memory asset (the
            // embedded WebUI) before touching the disk fallback.
            if ("GET" == request.method || "HEAD" == request.method) {
                std::string rel = request.path;
                if ("/" == rel) {
                    rel = "/index.html";
                }
                const auto eit = embedded_.find(rel);
                if (embedded_.end() != eit) {
                    Response response;
                    response.status = 200;
                    response.content_type = eit->second.content_type;
                    response.body = eit->second.body;
                    // P278: a pre-compressed copy lets the writer answer gzip
                    // clients without linking a compression library.
                    response.gzip_body = eit->second.gzip_body;
                    return response;
                }
            }
            if (("GET" == request.method || "HEAD" == request.method) &&
                !static_root_.empty()) {
                return ServeFile(request.path);
            }
            return Response::Error(404, "no such route");
        }

        Response HttpServer::ServeFile(const std::string& url_path) {
            std::string relative = url_path;
            if ("/" == relative) {
                relative = "/index.html";
            }
            // Path traversal guard: reject any ".." path component.
            // Substring ".." would also block legitimate names like
            // "a..b.txt" - only a full component is traversal.
            // Normalise backslashes so Windows-style "..\ " is also caught.
            {
                std::string norm = relative;
                for (char& ch : norm) {
                    if ('\\' == ch) {
                        ch = '/';
                    }
                }

                std::istringstream segs(norm);
                std::string seg;
                while (std::getline(segs, seg, '/')) {
                    if (".." == seg) {
                        return Response::Error(403, "forbidden");
                    }
                }
            }

            const std::filesystem::path root(static_root_);
            const std::filesystem::path full = root / relative.substr(1);
            // batch100: containment must be decided on canonical paths compared
            // COMPONENT BY COMPONENT. The guard this replaced compared
            // root_name() and is_absolute() for EQUALITY, which a same-drive
            // absolute request path satisfies by construction - so
            // "GET /F:/Windows/win.ini" (no ".." anywhere) passed the check and
            // operator/ REPLACED the root, serving any file on that drive. A
            // string prefix test would be no better: it accepts "/srv/www-evil"
            // for root "/srv/www". Comparing whole components cannot.
            // weakly_canonical resolves "..", ".", Windows short names and
            // symlinks for the existing prefix, while still working for paths
            // that do not exist yet; any error is treated as an escape.
            {
                std::error_code cec;
                const std::filesystem::path canon_root =
                    std::filesystem::weakly_canonical(root, cec);
                const std::filesystem::path canon_full =
                    std::filesystem::weakly_canonical(full, cec);
                if (cec ||
                    std::distance(canon_root.begin(), canon_root.end()) >
                        std::distance(canon_full.begin(), canon_full.end()) ||
                    !std::equal(canon_root.begin(), canon_root.end(),
                                canon_full.begin())) {
                    return Response::Error(403, "forbidden");
                }
            }
            std::error_code ec;
            if (!std::filesystem::exists(full, ec) ||
                !std::filesystem::is_regular_file(full, ec)) {
                return Response::Error(404, "not found");
            }
            static constexpr uintmax_t kMaxFileBytes = 5u * 1024 * 1024;
            if (std::filesystem::file_size(full, ec) > kMaxFileBytes) {
                return Response::Error(404, "not found");
            }
            std::ifstream file(full, std::ios::binary);
            if (!file) {
                return Response::Error(404, "not found");
            }
            std::ostringstream body;
            body << file.rdbuf();
            Response response;
            response.status = 200;
            response.content_type = ContentTypeFor(full.string());
            response.body = body.str();
            return response;
        }

    }  // namespace web
}  // namespace vgww
