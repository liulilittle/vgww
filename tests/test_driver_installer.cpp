// ============================================================================
// test_driver_installer.cpp - headless tests for the ndisrd driver installer
// (batch 16). Hosts the installer tests migrated out of test_web.cpp (S5.7 /
// S5.9 / R1 blocks) plus the batch-16 anchors:
//   RA-1 FaultClassify, RA-2 ParsePlural, RA-3 DiffNewOems, RA-5
//   InstallReportIO, RA-6 component fake matrix, RA-7 rollback
//   asserted, RA-8 rollback failure variants, RA-9 oem-missing cleanup,
//   (RA-4 the boot-task command test was REMOVED in batch23: the installer
//   no longer creates a boot task; it removes any legacy one instead),
//   RA-10 uninstall failure variants; RB-1 payload triple location, RB-2
//   install success full headless, RB-3 uninstall clean recorder, RB-4
//   grant-only entry. Everything here must run without touching the real
//   driver store / SCM / schtasks / System32 (the hooks and fake sessions
//   record calls instead).
// ============================================================================
#include "driver/error_class.h"
#include "driver/installer.h"

#include <windows.h>

#include <cstdio>
#include <filesystem>
#include <fstream>
#include <io.h>
#include <memory>
#include <string>
#include <vector>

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

#define RUN(fn)                                                            \
    do {                                                                   \
        std::printf("[ RUN  ] %s\n", #fn);                                 \
        fn();                                                              \
        std::printf("[ DONE ] %s\n", #fn);                                 \
    } while (0)

    /// Unique scratch directory for payload fixtures; removed on exit.
    class TempDir {
    public:
        TempDir() {
            std::error_code ec;
            m_path = std::filesystem::temp_directory_path(ec) /
                     ("vgww_b16_" +
                      std::to_string(static_cast<unsigned long long>(
                          ::GetCurrentProcessId())) +
                      "_" +
                      std::to_string(reinterpret_cast<uintptr_t>(this)));
            std::filesystem::create_directories(m_path, ec);
        }
        ~TempDir() {
            std::error_code ec;
            std::filesystem::remove_all(m_path, ec);
        }
        TempDir(const TempDir&) = delete;
        TempDir& operator=(const TempDir&) = delete;
        const std::filesystem::path& path() const { return m_path; }

    private:
        std::filesystem::path m_path;
    };

    void WriteSizedFile(const std::filesystem::path& p, size_t bytes) {
        std::ofstream f(p, std::ios::binary);
        for (size_t i = 0; i < bytes; ++i) {
            f.put('x');
        }
    }

    std::filesystem::path ExeDir() {
        wchar_t buf[MAX_PATH] = {0};
        const DWORD got = ::GetModuleFileNameW(nullptr, buf, MAX_PATH);
        if (0 == got || got >= MAX_PATH) {
            return {};
        }
        return std::filesystem::path(std::wstring(buf, got)).parent_path();
    }

    /// True when the complete payload triple ships next to the test binary
    /// (Release deployments do; bare diagnostic builds may not).
    bool PayloadTripleNextToExe() {
        const std::filesystem::path dir = ExeDir();
        if (dir.empty()) {
            return false;
        }
        std::error_code ec;
        return std::filesystem::exists(dir / L"ndisrd_lwf.inf", ec) &&
               std::filesystem::exists(dir / L"ndisrd.sys", ec) &&
               std::filesystem::exists(dir / L"ndisrd.cat", ec);
    }

    /// Scriptable pnputil runner: records every call in order and returns a
    /// per-call result (transcript + exit code + spawn flag). Once the
    /// scripted calls are exhausted the fallback entry answers every
    /// remaining call.
    struct RunnerScript {
        struct Call {
            std::string out;
            DWORD code = 0;
            bool spawn_ok = true;
        };
        std::vector<Call> script;
        Call fallback;
        std::vector<std::vector<std::wstring>> all_args;
        size_t calls = 0;

        vgww::driver::PnputilRunner runner() {
            return [this](const std::vector<std::wstring>& args,
                          std::string& out, DWORD& exit_code) {
                all_args.push_back(args);
                const Call& c =
                    calls < script.size() ? script[calls] : fallback;
                ++calls;
                out = c.out;
                exit_code = c.code;
                return c.spawn_ok;
            };
        }

        std::vector<std::wstring> last_args() const {
            return all_args.empty() ? std::vector<std::wstring>{}
                                    : all_args.back();
        }
    };

    /// Fake INetCfg session (migrated from test_web.cpp): records the call
    /// order and lets each step fail on demand. `shared_log`/`shared_close`
    /// let the factory hand out fresh copies that report into one log.
    struct FakeSession : vgww::driver::InetCfgSession {
        std::vector<std::string> calls;
        bool install_fail = false;
        bool lock_fail = false;
        bool enum_fail = false;
        bool bind_fail = false;
        bool unbind_fail = false;
        bool deinstall_fail = false;
        bool apply_fail = false;
        bool close_called = false;
        // Batch16 RA-6 extensions: the remaining uncovered branches.
        bool open_fail = false;
        bool find_fail = false;
        bool no_adapters = false;
        std::shared_ptr<std::vector<std::string>> shared_log;
        std::shared_ptr<bool> shared_close;

        void Log(const std::string& e) {
            calls.push_back(e);
            if (shared_log) {
                shared_log->push_back(e);
            }
        }

        std::string Open() override {
            Log("Open");
            return open_fail ? "Open failed" : "";
        }
        std::string AcquireWriteLock() override {
            Log("AcquireWriteLock");
            return lock_fail ? "write lock busy (by OtherApp)" : "";
        }
        std::string Find(const std::wstring&, bool& found) override {
            Log("Find");
            found = false;
            return find_fail ? "Find failed" : "";
        }
        std::string Install(const std::wstring&, bool& installed) override {
            Log("Install");
            installed = !install_fail;
            return install_fail ? "Install() failed (NETCFG_E_...)" : "";
        }
        std::string EnumerateAdapters(
            std::vector<std::wstring>& device_ids) override {
            Log("EnumerateAdapters");
            if (enum_fail) {
                return "EnumerateAdapters failed";
            }
            if (no_adapters) {
                device_ids.clear();
                return "";
            }
            device_ids = {L"\\DEVICE\\{AAAA}", L"\\DEVICE\\{BBBB}"};
            return "";
        }
        std::string BindToAdapter(const std::wstring&, const std::wstring&,
                                  bool& bound) override {
            Log("BindToAdapter");
            bound = !bind_fail;
            return bind_fail ? "BindTo failed" : "";
        }
        std::string UnbindFromAdapter(const std::wstring&,
                                      const std::wstring&,
                                      bool& unbound) override {
            Log("UnbindFromAdapter");
            unbound = !unbind_fail;
            return unbind_fail ? "UnbindFrom failed" : "";
        }
        std::string DeInstall(const std::wstring&, bool& removed) override {
            Log("DeInstall");
            removed = !deinstall_fail;
            return deinstall_fail ? "DeInstall failed" : "";
        }
        std::string Apply() override {
            Log("Apply");
            return apply_fail ? "Apply failed" : "";
        }
        void Close() override {
            Log("Close");
            close_called = true;
            if (shared_close) {
                *shared_close = true;
            }
        }
    };

    /// Factory harness handing out FakeSession copies that share a call log
    /// (migrated from test_web.cpp R1 wiring tests).
    struct WiringHarness {
        FakeSession session;
        bool factory_fail = false;
        bool session_fail = false;
        std::shared_ptr<std::vector<std::string>> shared_log =
            std::make_shared<std::vector<std::string>>();
        std::shared_ptr<bool> shared_close = std::make_shared<bool>(false);
        vgww::driver::InetCfgSessionFactory factory() {
            return [this]() -> std::unique_ptr<vgww::driver::InetCfgSession> {
                if (factory_fail) {
                    return nullptr;
                }
                auto s = std::unique_ptr<FakeSession>(new FakeSession(session));
                s->shared_log = shared_log;
                s->shared_close = shared_close;
                if (session_fail) {
                    s->lock_fail = true;
                }
                return s;
            };
        }
    };

    const char* kOemTranscript =
        "Published Name :         oem25.inf\n"
        "Original Name   :        ndisrd_lwf.inf\n"
        "Provider Name   :        Ntkr\n"
        "Class Name      :        Net\n"
        "Class GUID      :        {4d36e974-e325-11ce-bfc1-08002be10318}\n";

    /// All four uninstall channels recorded (and never touching the real
    /// machine); failures can be scripted per channel.
    struct CleanupRecorder {
        int scm = 0;
        int task = 0;
        int mirror = 0;
        int sys32 = 0;
        vgww::driver::UninstallHooks hooks() {
            vgww::driver::UninstallHooks h;
            h.cleanup_legacy_service = [this](std::wstring&) { ++scm; return true; };
            h.remove_boot_task = [this](std::wstring&) {
                ++task;
                return true;
            };
            h.remove_mirror_copy = [this](std::wstring&) {
                ++mirror;
                return true;
            };
            h.remove_system32_copy = [this](std::wstring&) {
                ++sys32;
                return true;
            };
            return h;
        }
    };

    /// Isolation convenience for tests that do not inspect the per-channel
    /// counters: all four channels no-op via a process-lifetime recorder.
    vgww::driver::UninstallHooks SafeUninstallHooks() {
        static CleanupRecorder rec;
        return rec.hooks();
    }

    /// Isolation convenience for the install path (V-1, audit B): the
    /// install runs CleanupLegacyServiceRegistration BEFORE add-driver, so
    /// any test that lets the install proceed past the payload gate would
    /// otherwise touch the real SCM (DeleteService on a host with a stale
    /// non-running ndisrd registration). All three channels are stubbed
    /// defensively; the assertions of the calling tests are unaffected
    /// (they drive failure/rollback paths).
    vgww::driver::InstallHooks SafeInstallHooks() {
        vgww::driver::InstallHooks h;
        h.ensure_device_access = [] { return true; };
        h.remove_boot_task = [](std::wstring&) { return true; };
        h.cleanup_legacy_service = [](std::wstring&) { return true; };
        return h;
    }

    /// Two published ndisrd entries (version upgrade scenario): oem25 is the
    /// pre-existing baseline entry, oem99 appeared during this install.
    const char* kOemTwoTranscript =
        "Published Name :         oem25.inf\n"
        "Original Name   :        ndisrd_lwf.inf\n"
        "Provider Name   :        Ntkr\n"
        "Class Name      :        Net\n"
        "Class GUID      :        {4d36e974-e325-11ce-bfc1-08002be10318}\n"
        "\n"
        "Published Name :         oem99.inf\n"
        "Original Name   :        ndisrd_lwf.inf\n"
        "Provider Name   :        Ntkr\n"
        "Class Name      :        Net\n"
        "Class GUID      :        {4d36e974-e325-11ce-bfc1-08002be10318}\n";



    // ------------------------------------------------------------------
    // RA-1: driver fault classification (batch16 F1). The classifier is
    // the single home of the driver-error literals produced by
    // ndisrd_client.cpp and dataplane.cpp; main.cpp and ui/app.cpp must
    // consume it instead of matching substrings themselves.
    // ------------------------------------------------------------------
    void TestFaultClassify() {
        using vgww::driver::ClassifyDriverFault;
        using vgww::driver::DriverFault;

        // Boundary: an empty text has no fault to classify.
        CHECK(ClassifyDriverFault("") == DriverFault::None);

        // Driver missing: both literals the device-open path can emit.
        CHECK(ClassifyDriverFault("ndisrd driver not installed (WinpkFilter missing?)") ==
              DriverFault::DriverMissing);
        CHECK(ClassifyDriverFault("some prefix: WinpkFilter missing") ==
              DriverFault::DriverMissing);

        // Access denied: the device-open literal (tightened anchor; a bare
        // "access denied" from an unrelated path must NOT trigger the
        // elevation recovery).
        CHECK(ClassifyDriverFault(
                  "access denied opening \\\\.\\Ndisrd - run as Administrator") ==
              DriverFault::AccessDenied);
        CHECK(ClassifyDriverFault("access denied") == DriverFault::Other);

        // Adapter missing: the dataplane no-match literal.
        CHECK(ClassifyDriverFault(
                  "no adapter matches: \"Ethernet\". Available adapters: ...") ==
              DriverFault::AdapterMissing);

        // P323: the dataplane emits a SECOND resolution failure, and it is the
        // one that needs the "choose another adapter" sentence MOST - the hint
        // matched more than one NIC. Classifying it as Other showed the operator
        // "Dataplane error, see details" with no mention of the adapter.
        CHECK(ClassifyDriverFault(
                  "adapter matching is ambiguous: \"eth\". 2 candidates") ==
              DriverFault::AdapterMissing);
        // Same shape, different case: the wizard's own helper already treats
        // the phrases case-insensitively, so the banner must agree with it.
        CHECK(ClassifyDriverFault("NO ADAPTER MATCHES the hint") ==
              DriverFault::AdapterMissing);
        CHECK(ClassifyDriverFault("Adapter Matching Is Ambiguous") ==
              DriverFault::AdapterMissing);

        // Anything else stays opaque (never guessed).
        CHECK(ClassifyDriverFault("open \\\\.\\Ndisrd failed: 1234") ==
              DriverFault::Other);
        CHECK(ClassifyDriverFault("dataplane start refused") ==
              DriverFault::Other);
    }

    // ------------------------------------------------------------------
    // RB-1: payload triple location (batch16 F3). pnputil requires the
    // .sys/.cat files next to the INF (INF SourceDisksFiles), so a full
    // triple in ONE directory is accepted; cross-directory pairings and
    // truncated files must be rejected with a diagnostic naming the
    // missing file and the tried directories.
    // ------------------------------------------------------------------
    void TestLocatePayload() {
        using vgww::driver::DriverPayload;
        using vgww::driver::LocateDriverPayload;

        // (a) nothing anywhere: all three names + all candidate dirs.
        {
            TempDir t;
            DriverPayload p;
            std::wstring err;
            CHECK(!LocateDriverPayload(t.path(), p, err));
            CHECK(err.find(L"ndisrd_lwf.inf") != std::wstring::npos);
            CHECK(err.find(L"ndisrd.sys") != std::wstring::npos);
            CHECK(err.find(L"ndisrd.cat") != std::wstring::npos);
            CHECK(err.find(t.path().wstring()) != std::wstring::npos);
            CHECK(err.find((t.path() / L"drivers").wstring()) !=
                  std::wstring::npos);
            CHECK(err.find((t.path() / L"win10").wstring()) !=
                  std::wstring::npos);
        }

        // (b) inf+sys present, cat absent: only the cat is reported.
        {
            TempDir t;
            WriteSizedFile(t.path() / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"ndisrd.sys", 8192);
            DriverPayload p;
            std::wstring err;
            CHECK(!LocateDriverPayload(t.path(), p, err));
            CHECK(err.find(L"ndisrd.cat") != std::wstring::npos);
        }

        // (c) sys+cat present, inf absent.
        {
            TempDir t;
            WriteSizedFile(t.path() / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"ndisrd.cat", 128);
            DriverPayload p;
            std::wstring err;
            CHECK(!LocateDriverPayload(t.path(), p, err));
            CHECK(err.find(L"ndisrd_lwf.inf") != std::wstring::npos);
        }

        // (d) complete, valid triple: accepted, all three from one dir.
        {
            TempDir t;
            WriteSizedFile(t.path() / L"ndisrd_lwf.inf", 1024);
            WriteSizedFile(t.path() / L"ndisrd.sys", 4096);
            WriteSizedFile(t.path() / L"ndisrd.cat", 1);
            DriverPayload p;
            std::wstring err;
            CHECK(LocateDriverPayload(t.path(), p, err));
            CHECK(err.empty());
            CHECK(p.inf.parent_path() == t.path());
            CHECK(p.sys.parent_path() == t.path());
            CHECK(p.cat.parent_path() == t.path());
        }

        // (e) truncated inf (< 1 KiB) is rejected by name.
        {
            TempDir t;
            WriteSizedFile(t.path() / L"ndisrd_lwf.inf", 1023);
            WriteSizedFile(t.path() / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"ndisrd.cat", 128);
            DriverPayload p;
            std::wstring err;
            CHECK(!LocateDriverPayload(t.path(), p, err));
            CHECK(err.find(L"ndisrd_lwf.inf") != std::wstring::npos);
        }

        // (f) truncated sys (< 4 KiB) is rejected by name.
        {
            TempDir t;
            WriteSizedFile(t.path() / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"ndisrd.sys", 4095);
            WriteSizedFile(t.path() / L"ndisrd.cat", 128);
            DriverPayload p;
            std::wstring err;
            CHECK(!LocateDriverPayload(t.path(), p, err));
            CHECK(err.find(L"ndisrd.sys") != std::wstring::npos);
        }

        // (g) zero-byte cat is rejected (cat must exist AND be non-empty).
        {
            TempDir t;
            WriteSizedFile(t.path() / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"ndisrd.cat", 0);
            DriverPayload p;
            std::wstring err;
            CHECK(!LocateDriverPayload(t.path(), p, err));
            CHECK(err.find(L"ndisrd.cat") != std::wstring::npos);
        }

        // (h) drivers/ subdirectory triple is accepted.
        {
            TempDir t;
            std::error_code ec;
            std::filesystem::create_directories(t.path() / L"drivers", ec);
            WriteSizedFile(t.path() / L"drivers" / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"drivers" / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"drivers" / L"ndisrd.cat", 128);
            DriverPayload p;
            std::wstring err;
            CHECK(LocateDriverPayload(t.path(), p, err));
            CHECK(p.inf.parent_path() == t.path() / L"drivers");
        }

        // (i) win10/ subdirectory triple is accepted (the official unpacked
        // layout used to be a false negative with the split finders).
        {
            TempDir t;
            std::error_code ec;
            std::filesystem::create_directories(t.path() / L"win10", ec);
            WriteSizedFile(t.path() / L"win10" / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"win10" / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"win10" / L"ndisrd.cat", 128);
            DriverPayload p;
            std::wstring err;
            CHECK(LocateDriverPayload(t.path(), p, err));
            CHECK(p.inf.parent_path() == t.path() / L"win10");
        }

        // (j) cross-directory pairing (inf+sys in root, cat under drivers/)
        // is NOT a triple: rejected, naming the first incomplete directory.
        {
            TempDir t;
            std::error_code ec;
            std::filesystem::create_directories(t.path() / L"drivers", ec);
            WriteSizedFile(t.path() / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"drivers" / L"ndisrd.cat", 128);
            DriverPayload p;
            std::wstring err;
            CHECK(!LocateDriverPayload(t.path(), p, err));
            CHECK(err.find(t.path().wstring()) != std::wstring::npos);
            CHECK(err.find(L"ndisrd.cat") != std::wstring::npos);
        }

        // (k) candidate order: a complete root triple wins over a complete
        // win10 triple.
        {
            TempDir t;
            std::error_code ec;
            std::filesystem::create_directories(t.path() / L"win10", ec);
            WriteSizedFile(t.path() / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"ndisrd.cat", 128);
            WriteSizedFile(t.path() / L"win10" / L"ndisrd_lwf.inf", 2048);
            WriteSizedFile(t.path() / L"win10" / L"ndisrd.sys", 8192);
            WriteSizedFile(t.path() / L"win10" / L"ndisrd.cat", 128);
            DriverPayload p;
            std::wstring err;
            CHECK(LocateDriverPayload(t.path(), p, err));
            CHECK(p.inf.parent_path() == t.path());
        }

        // (l) default base_dir ({}): resolves the shipped layout next to the
        // test binary. A Release deployment ships the triple; a bare build
        // (no payload) must fail with the diagnostic.
        {
            const std::filesystem::path exe_dir = ExeDir();
            bool triple_next_to_exe = false;
            if (!exe_dir.empty()) {
                std::error_code ec;
                triple_next_to_exe =
                    std::filesystem::exists(exe_dir / L"ndisrd_lwf.inf", ec) &&
                    std::filesystem::exists(exe_dir / L"ndisrd.sys", ec) &&
                    std::filesystem::exists(exe_dir / L"ndisrd.cat", ec);
            }
            DriverPayload p;
            std::wstring err;
            const bool ok = LocateDriverPayload({}, p, err);
            CHECK(ok == triple_next_to_exe);
            if (ok) {
                CHECK(p.inf.parent_path() == exe_dir);
            }
        }
    }

    // ------------------------------------------------------------------
    // Migrated from test_web.cpp (S5.7): pnputil transcript parsing and the
    // argv builders.
    // ------------------------------------------------------------------
    void TestParsePnputilOem() {
        // finds the ndisrd oem inf, none otherwise.
        const std::string transcript =
            "Published Name : oem25.inf\n"
            "Original Name   : ndisrd_lwf.inf\n"
            "Provider Name   : Ntkr\n"
            "Class Name      : Net\n"
            "Class GUID      : {4d36e974-e325-11ce-bfc1-08002be10318}\n"
            "Driver Version  : 05/17/2025 3.6.2.1\n"
            "Signer Name     : Microsoft Windows Hardware Compatibility\n"
            "Publisher\n"
            "Driver Verifier  : none\n"
            "Date/Version    : 05/17/2025 3.6.2.1\n"
            "\n"
            "Published Name : oem42.inf\n"
            "Original Name   : netother.inf\n";
        CHECK(vgww::driver::ParsePnputilNdisrdOem(transcript) == "oem25.inf");
        CHECK(vgww::driver::ParsePnputilNdisrdOem(transcript + "\n") ==
              "oem25.inf");
        CHECK(vgww::driver::ParsePnputilNdisrdOem("unrelated text") == "");
        // Provider-only variant (no "Original Name" trailer) must not crash.
        CHECK(vgww::driver::ParsePnputilNdisrdOem(
                  "Published Name : oem9.inf\nProvider Name : Other\n") == "");

        // Localized (non-English) keys with the ndisrd entry NOT in first
        // position: the oem-value tracker must follow each oem##.inf label
        // even when the English "published name" key is absent, so a later
        // ndisrd hit returns THIS entry's oem (never an unrelated one).
        {
            const std::string zh_multi =
                "发布名称 : oem11.inf\n"
                "原始名称   : amd_gpio2.sys.inf\n"
                "\n"
                "发布名称 : oem12.inf\n"
                "原始名称   : someother.inf\n"
                "\n"
                "发布名称 : oem42.inf\n"
                "原始名称   : ndisrd_lwf.inf\n";
            CHECK(vgww::driver::ParsePnputilNdisrdOem(zh_multi) == "oem42.inf");
        }
        {
            // Chinese keys, ndisrd LAST among several unpublished entries.
            const std::string zh_last =
                "发布名称 : oem1.inf\n"
                "原始名称   : a.inf\n"
                "\n"
                "发布名称 : oem2.inf\n"
                "原始名称   : b.inf\n"
                "\n"
                "发布名称 : oem3.inf\n"
                "原始名称   : ndisrd_lwf.inf\n";
            CHECK(vgww::driver::ParsePnputilNdisrdOem(zh_last) == "oem3.inf");
        }
    }

    void TestBuildDriverArgs() {
        const auto add = vgww::driver::BuildAddDriverArgs(
            L"C:\\dir with space\\ndisrd_lwf.inf");
        CHECK(add.size() == 3);
        CHECK(add[0] == L"/add-driver");
        CHECK(add[1] == L"C:\\dir with space\\ndisrd_lwf.inf");
        CHECK(add[2] == L"/install");

        const auto del = vgww::driver::BuildDeleteDriverArgs(L"oem25.inf");
        CHECK(del.size() == 3);
        CHECK(del[0] == L"/delete-driver");
        CHECK(del[1] == L"oem25.inf");
        CHECK(del[2] == L"/uninstall");
    }

    // ------------------------------------------------------------------
    // Migrated from test_web.cpp (S5.9): INetCfg LWF component
    // install/bind/unbind orchestration, exercised through FakeSession.
    // ------------------------------------------------------------------
    void TestComponentMatrix() {
        // (1) Success path: Open -> AcquireWriteLock -> Install ->
        //     EnumerateAdapters -> BindToAdapter x2 -> Apply -> Close.
        {
            FakeSession fake;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.empty());
            CHECK(fake.close_called);
            CHECK(fake.calls.size() == 8);
            CHECK(fake.calls[0] == "Open");
            CHECK(fake.calls[1] == "AcquireWriteLock");
            CHECK(fake.calls[2] == "Install");
            CHECK(fake.calls[3] == "EnumerateAdapters");
            CHECK(fake.calls[4] == "BindToAdapter");
            CHECK(fake.calls[5] == "BindToAdapter");
            CHECK(fake.calls[6] == "Apply");
            CHECK(fake.calls.back() == "Close");
        }

        // (2) Write-lock held elsewhere: stop before any install, surface
        //     the error, still close (every Open pairs with a Close).
        {
            FakeSession fake;
            fake.lock_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.find("write lock") != std::string::npos);
            CHECK(fake.close_called);
            CHECK(fake.calls.size() == 3);  // Open, AcquireWriteLock, Close
        }

        // (3) Install failure keeps Close on the error path.
        {
            FakeSession fake;
            fake.install_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.find("Install") != std::string::npos);
            CHECK(fake.close_called);
            CHECK(fake.calls[2] == "Install");
            CHECK(fake.calls.back() == "Close");
        }

        // (4) Bind failure stops before Apply but still closes.
        {
            FakeSession fake;
            fake.bind_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.find("BindTo") != std::string::npos);
            CHECK(fake.close_called);
            CHECK(fake.calls.back() == "Close");
            CHECK(fake.calls.size() == 6);  // ...Install, Enum, Bind x1, Close
        }

        // (5) Apply failure surfaces and closes.
        {
            FakeSession fake;
            fake.apply_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.find("Apply") != std::string::npos);
            CHECK(fake.close_called);
        }

        // (6) Uninstall order: Find -> EnumerateAdapters -> UnbindFromAdapter
        //     x2 -> DeInstall -> Apply -> Close.
        {
            FakeSession fake;
            const std::string err =
                vgww::driver::UninstallNdisrdLwfComponent(fake);
            CHECK(err.empty());
            CHECK(fake.close_called);
            CHECK(fake.calls.size() == 9);
            CHECK(fake.calls[0] == "Open");
            CHECK(fake.calls[1] == "AcquireWriteLock");
            CHECK(fake.calls[2] == "Find");
            CHECK(fake.calls[3] == "EnumerateAdapters");
            CHECK(fake.calls[4] == "UnbindFromAdapter");
            CHECK(fake.calls[5] == "UnbindFromAdapter");
            CHECK(fake.calls[6] == "DeInstall");
            CHECK(fake.calls[7] == "Apply");
            CHECK(fake.calls[8] == "Close");
        }

        // (7) DeInstall failure surfaces; Close still runs.
        {
            FakeSession fake;
            fake.deinstall_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdLwfComponent(fake);
            CHECK(err.find("DeInstall") != std::string::npos);
            CHECK(fake.close_called);
        }
    }

    // ------------------------------------------------------------------
    // Migrated from test_web.cpp: production wiring (pnputil stage hands
    // over to the INetCfg stage in order) + the install payload gate.
    // ------------------------------------------------------------------
    void TestInstallPayloadGate() {
        // The install path must stop at the payload check with a friendly
        // diagnosis and never consult pnputil when the triple is missing.
        // Builds that ship the payload next to the test binary exercise the
        // pnputil-failure path instead (add-driver is the first runner call,
        // and the INetCfg factory is never consulted).
        RunnerScript rs;
        WiringHarness h;
        if (!PayloadTripleNextToExe()) {
            const std::string err = vgww::driver::InstallNdisrdDriver(
                rs.runner(), h.factory());
            CHECK(err.find("driver payload") != std::string::npos);
            CHECK(rs.calls == 0);
            CHECK(!*h.shared_close);
        } else {
            rs.fallback.code = 1;
            rs.fallback.out = "add failed";
            const std::string err = vgww::driver::InstallNdisrdDriver(
                rs.runner(), h.factory(), SafeInstallHooks());
            CHECK(err.find("pnputil") != std::string::npos);
            // Baseline enum runs first, then the failing add-driver.
            CHECK(rs.calls >= 2);
            CHECK(rs.all_args.size() >= 2);
            if (rs.all_args.size() >= 2) {
                CHECK(rs.all_args[0].size() == 1 &&
                      rs.all_args[0][0] == L"/enum-drivers");
                CHECK(rs.all_args[1][0] == L"/add-driver");
            }
            CHECK(!*h.shared_close);
        }
    }

    void TestUninstallWiring() {
        // (a) Uninstall wiring: INetCfg unbind runs BEFORE the pnputil
        //     delete-driver, and the session sees the full unbind order.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.fallback.out = kOemTranscript;
            rs.fallback.code = 0;
            const std::string err =
                vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                    SafeUninstallHooks());
            CHECK(err.empty());
            CHECK(*h.shared_close);
            CHECK(h.shared_log->size() == 9);
            CHECK((*h.shared_log)[0] == "Open");
            CHECK((*h.shared_log)[1] == "AcquireWriteLock");
            CHECK((*h.shared_log)[2] == "Find");
            CHECK((*h.shared_log)[3] == "EnumerateAdapters");
            CHECK((*h.shared_log)[4] == "UnbindFromAdapter");
            CHECK((*h.shared_log)[5] == "UnbindFromAdapter");
            CHECK((*h.shared_log)[6] == "DeInstall");
            CHECK((*h.shared_log)[7] == "Apply");
            CHECK((*h.shared_log)[8] == "Close");
            // enum-drivers first, then delete-driver (INetCfg sat in between).
            CHECK(rs.calls == 2);
            CHECK(rs.all_args.size() == 2);
            if (rs.all_args.size() == 2) {
                CHECK(rs.all_args[0].size() == 1);
                CHECK(rs.all_args[0][0] == L"/enum-drivers");
                CHECK(rs.all_args[1].size() == 3);
                CHECK(rs.all_args[1][0] == L"/delete-driver");
                CHECK(rs.all_args[1][1] == L"oem25.inf");
                CHECK(rs.all_args[1][2] == L"/uninstall");
            }
        }

        // (b) Uninstall stops at the INetCfg stage when the session fails:
        //     no pnputil delete is attempted (the driver-store entry stays).
        {
            WiringHarness h;
            RunnerScript rs;
            rs.fallback.out = kOemTranscript;
            rs.fallback.code = 0;
            h.session.unbind_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                    SafeUninstallHooks());
            CHECK(err.find("UnbindFrom") != std::string::npos);
            CHECK(*h.shared_close);
            CHECK(rs.calls == 1);
            if (!rs.all_args.empty()) {
                CHECK(rs.all_args[0][0] == L"/enum-drivers");
            }
        }

        // (c) A factory that cannot create a session surfaces a clear
        //     error; the pnputil delete-driver must NOT run.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.fallback.out = kOemTranscript;
            rs.fallback.code = 0;
            h.factory_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                    SafeUninstallHooks());
            CHECK(err.find("INetCfg") != std::string::npos);
            CHECK(rs.calls == 1);
            if (!rs.all_args.empty()) {
                CHECK(rs.all_args[0][0] == L"/enum-drivers");
            }
        }
    }

    void TestUninstallDeleteArgs() {
        // Uninstall with /enum-drivers reporting the ndisrd driver: the
        // delete-driver argv must be exactly built.
        WiringHarness h;
        RunnerScript rs;
        rs.fallback.out = kOemTranscript;
        rs.fallback.code = 0;
        const std::string un_out =
            vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                SafeUninstallHooks());
        CHECK(un_out.empty());
        const std::vector<std::wstring> del_args = rs.last_args();
        CHECK(del_args.size() == 3);
        if (del_args.size() == 3) {
            CHECK(del_args[0] == L"/delete-driver");
            CHECK(del_args[1] == L"oem25.inf");
            CHECK(del_args[2] == L"/uninstall");
        }
    }

    void TestInstallWiringPnputilFirst() {
        // Install wiring: with the payload triple present next to the test
        // binary the pnputil /add-driver must succeed BEFORE the INetCfg
        // factory is consulted; an INetCfg-stage failure then surfaces the
        // driver diagnosis and runs the best-effort driver-store rollback
        // (enum-drivers -> delete-driver). Builds without the shipped
        // payload take the missing-payload path instead (runner never
        // consulted).
        if (!PayloadTripleNextToExe()) {
            RunnerScript rs;
            WiringHarness h;
            const std::string err = vgww::driver::InstallNdisrdDriver(
                rs.runner(), h.factory());
            CHECK(err.find("driver payload") != std::string::npos);
            CHECK(rs.calls == 0);
            return;
        }

        WiringHarness h;
        RunnerScript rs;
        // Baseline sees only oem25; the rollback enum sees that oem99 was
        // published by this install, so only oem99 is deleted.
        rs.script.push_back({kOemTranscript, 0, true});     // baseline enum
        rs.script.push_back({"", 0, true});                 // add-driver ok
        rs.script.push_back({kOemTwoTranscript, 0, true});  // rollback enum
        rs.script.push_back({"", 0, true});                 // delete oem99
        h.session.install_fail = true;  // INetCfg-stage failure

        const std::string err =
            vgww::driver::InstallNdisrdDriver(rs.runner(), h.factory(),
                                              SafeInstallHooks());
        // The INetCfg diagnosis must surface (the factory WAS consulted).
        CHECK(err.find("INetCfg") != std::string::npos);
        // Every Open pairs with a Close (4 calls on this failure path).
        CHECK(*h.shared_close);
        CHECK(h.shared_log->size() == 4);
        CHECK((*h.shared_log)[0] == "Open");
        CHECK((*h.shared_log)[1] == "AcquireWriteLock");
        CHECK((*h.shared_log)[2] == "Install");
        CHECK((*h.shared_log)[3] == "Close");
        // Sequence: baseline enum, add-driver, rollback enum, delete new.
        CHECK(rs.calls == 4);
        CHECK(rs.all_args.size() == 4);
        if (rs.all_args.size() == 4) {
            CHECK(rs.all_args[0][0] == L"/enum-drivers");
            CHECK(rs.all_args[1][0] == L"/add-driver");
            CHECK(rs.all_args[2][0] == L"/enum-drivers");
            CHECK(rs.last_args()[0] == L"/delete-driver");
            CHECK(rs.last_args()[1] == L"oem99.inf");
        }
    }

    // ------------------------------------------------------------------
    // RA-6: the remaining component-level branches (batch16). Fake flags
    // added above: open_fail / find_fail / no_adapters (+ the previously
    // dead enum_fail).
    // ------------------------------------------------------------------
    void TestComponentMatrixExtended() {
        // Install: EnumerateAdapters failure -> err surfaces, Close still
        // runs (D9 pairing).
        {
            FakeSession fake;
            fake.enum_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.find("EnumerateAdapters failed") != std::string::npos);
            CHECK(fake.close_called);
            CHECK(fake.calls.size() == 5);
            CHECK(fake.calls[0] == "Open");
            CHECK(fake.calls[1] == "AcquireWriteLock");
            CHECK(fake.calls[2] == "Install");
            CHECK(fake.calls[3] == "EnumerateAdapters");
            CHECK(fake.calls[4] == "Close");
        }

        // Install: zero physical adapters is NOT an install failure (nothing
        // to bind); Apply still commits and Close pairs.
        {
            FakeSession fake;
            fake.no_adapters = true;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.empty());
            CHECK(fake.close_called);
            CHECK(fake.calls.size() == 6);
            CHECK(fake.calls[3] == "EnumerateAdapters");
            CHECK(fake.calls[4] == "Apply");
            CHECK(fake.calls[5] == "Close");
        }

        // Uninstall: EnumerateAdapters failure -> err surfaces + Close.
        {
            FakeSession fake;
            fake.enum_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdLwfComponent(fake);
            CHECK(err.find("EnumerateAdapters failed") != std::string::npos);
            CHECK(fake.close_called);
            CHECK(fake.calls.size() == 5);  // Open, Acq, Find, Enum, Close
        }

        // Uninstall: Apply failure surfaces + Close.
        {
            FakeSession fake;
            fake.apply_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdLwfComponent(fake);
            CHECK(err.find("Apply failed") != std::string::npos);
            CHECK(fake.close_called);
            CHECK(fake.calls.back() == "Close");
        }

        // Open failure: the error is the session's own diagnosis and Close
        // is NOT called (the Open contract: a failed Open self-cleans; Close
        // only pairs with a successful Open).
        {
            FakeSession fake;
            fake.open_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdLwfComponent(fake);
            CHECK(err.find("Open failed") != std::string::npos);
            CHECK(!fake.close_called);
            CHECK(fake.calls.size() == 1);
            CHECK(fake.calls[0] == "Open");
        }
        {
            FakeSession fake;
            fake.open_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdLwfComponent(fake);
            CHECK(err.find("Open failed") != std::string::npos);
            CHECK(!fake.close_called);
        }

        // Uninstall: Find failure surfaces + Close.
        {
            FakeSession fake;
            fake.find_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdLwfComponent(fake);
            CHECK(err.find("Find failed") != std::string::npos);
            CHECK(fake.close_called);
            CHECK(fake.calls.size() == 4);  // Open, Acq, Find, Close
        }
    }

    // ------------------------------------------------------------------
    // RA-7: the INetCfg-stage failure rolls back ONLY the entry published
    // by this install (baseline diff): runner order must be
    // [enum(baseline), add-driver, enum(now), delete(new oem)] and the
    // message must state the entry was rolled back.
    // ------------------------------------------------------------------
    void TestInstallRollbackAsserted() {
        if (!PayloadTripleNextToExe()) {
            std::printf("  (payload not shipped next to the test binary; "
                        "install-level assertions skipped in this build)\n");
            return;
        }
        WiringHarness h;
        RunnerScript rs;
        rs.script.push_back({kOemTranscript, 0, true});     // baseline enum
        rs.script.push_back({"", 0, true});                 // add-driver ok
        rs.script.push_back({kOemTwoTranscript, 0, true});  // rollback enum
        rs.script.push_back({"", 0, true});                 // delete oem99
        h.session.install_fail = true;

        const std::string err =
            vgww::driver::InstallNdisrdDriver(rs.runner(), h.factory(),
                                              SafeInstallHooks());
        CHECK(err.find("INetCfg") != std::string::npos);
        CHECK(err.find("rolled back") != std::string::npos);
        CHECK(rs.calls == 4);
        CHECK(rs.all_args.size() == 4);
        if (rs.all_args.size() == 4) {
            CHECK(rs.all_args[0].size() == 1 &&
                  rs.all_args[0][0] == L"/enum-drivers");
            CHECK(rs.all_args[1][0] == L"/add-driver");
            CHECK(rs.all_args[2].size() == 1 &&
                  rs.all_args[2][0] == L"/enum-drivers");
            CHECK(rs.all_args[3][0] == L"/delete-driver");
            // ONLY the new entry may be deleted; oem25 predates this install.
            CHECK(rs.all_args[3][1] == L"oem99.inf");
        }
    }

    // ------------------------------------------------------------------
    // RA-8: rollback failure variants + factory-null symmetry (B-10) +
    // baseline-unavailable skip (data-loss guard, V2 section 0.4-1).
    // ------------------------------------------------------------------
    void TestRollbackFailVariants() {
        if (!PayloadTripleNextToExe()) {
            std::printf("  (payload not shipped next to the test binary; "
                        "install-level assertions skipped in this build)\n");
            return;
        }

        // (a) baseline unavailable (baseline enum cannot spawn): the
        // rollback must SKIP every delete (never delete pre-existing
        // entries) and say so; no further runner calls happen.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({"", 1, false});  // baseline enum spawn fail
            rs.script.push_back({"", 0, true});   // add-driver ok
            h.session.install_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdDriver(rs.runner(), h.factory(),
                                                  SafeInstallHooks());
            CHECK(err.find("INetCfg") != std::string::npos);
            CHECK(err.find("baseline") != std::string::npos);
            CHECK(rs.calls == 2);  // no rollback enum, no delete
        }

        // (b) rollback enum fails (spawn ok, exit != 0): explicit rollback
        // failure carrying the enum exit code.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});  // baseline
            rs.script.push_back({"", 0, true});              // add ok
            rs.script.push_back({"garbage", 5, true});       // rollback enum fails
            h.session.install_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdDriver(rs.runner(), h.factory(),
                                                  SafeInstallHooks());
            CHECK(err.find("rollback failed") != std::string::npos);
            CHECK(err.find("5") != std::string::npos);
            CHECK(rs.calls == 3);
        }

        // (c) rollback delete fails: the message names the oem and exit
        // code (plus pnputil output), not just "see pnputil above".
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});    // baseline
            rs.script.push_back({"", 0, true});                // add ok
            rs.script.push_back({kOemTwoTranscript, 0, true}); // enum: new found
            rs.script.push_back({"denied", 5, true});          // delete fails
            h.session.install_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdDriver(rs.runner(), h.factory(),
                                                  SafeInstallHooks());
            CHECK(err.find("rollback failed") != std::string::npos);
            CHECK(err.find("oem99.inf") != std::string::npos);
            CHECK(err.find("5") != std::string::npos);
            CHECK(err.find("denied") != std::string::npos);
            CHECK(rs.calls == 4);
        }

        // (d) B-10: a factory that cannot create the session must roll the
        // published entry back exactly like a component failure.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});    // baseline
            rs.script.push_back({"", 0, true});                // add ok
            rs.script.push_back({kOemTwoTranscript, 0, true}); // enum: new found
            rs.script.push_back({"", 0, true});                // delete oem99
            h.factory_fail = true;
            const std::string err =
                vgww::driver::InstallNdisrdDriver(rs.runner(), h.factory(),
                                                  SafeInstallHooks());
            CHECK(err.find("INetCfg") != std::string::npos);
            CHECK(err.find("rolled back") != std::string::npos);
            CHECK(rs.calls == 4);
            CHECK(rs.all_args.size() == 4);
            if (rs.all_args.size() == 4) {
                CHECK(rs.all_args[3][0] == L"/delete-driver");
                CHECK(rs.all_args[3][1] == L"oem99.inf");
            }
        }
    }

    // ------------------------------------------------------------------
    // RA-10: uninstall failure variants (U3 enum exit code, U6 delete
    // spawn failure, U7 delete exit code) + DeInstall E2E (A13).
    // ------------------------------------------------------------------
    void TestUninstallFailureVariants() {
        // U3: enum exit != 0 with nothing parseable -> the tool failed;
        // must NOT be misdiagnosed as "driver not published".
        {
            WiringHarness h;
            RunnerScript rs;
            rs.fallback = {"boom", 5, true};
            const std::string err =
                vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                    SafeUninstallHooks());
            CHECK(err.find("enum-drivers") != std::string::npos);
            CHECK(err.find("5") != std::string::npos);
            CHECK(err.find("no published ndisrd driver") == std::string::npos);
            CHECK(rs.calls == 1);
        }

        // U6: delete-driver cannot spawn -> explicit diagnosis, no cleanup
        // claims.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});  // enum ok
            rs.script.push_back({"", 0, false});             // delete spawn fail
            const std::string err =
                vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                    SafeUninstallHooks());
            CHECK(err.find("pnputil") != std::string::npos);
            CHECK(rs.calls == 2);
        }

        // U7: delete-driver exit != 0 -> names the oem and exit code.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});  // enum ok
            rs.script.push_back({"denied", 5, true});        // delete code 5
            const std::string err =
                vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                    SafeUninstallHooks());
            CHECK(err.find("delete-driver") != std::string::npos);
            CHECK(err.find("oem25.inf") != std::string::npos);
            CHECK(err.find("5") != std::string::npos);
            CHECK(err.find("denied") != std::string::npos);
            CHECK(rs.calls == 2);
        }

        // A13: DeInstall failure E2E -> the pnputil delete is never
        // attempted.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.fallback = {kOemTranscript, 0, true};
            h.session.deinstall_fail = true;
            const std::string err =
                vgww::driver::UninstallNdisrdDriver(rs.runner(), h.factory(),
                                                    SafeUninstallHooks());
            CHECK(err.find("DeInstall") != std::string::npos);
            CHECK(rs.calls == 1);  // enum only
        }
    }

    // ------------------------------------------------------------------
    // RA-2: plural oem parsing (batch16 B-9). Every published ndisrd entry
    // is found, in transcript order; the singular helper stays a thin
    // wrapper returning the first one.
    // ------------------------------------------------------------------
    void TestParsePlural() {
        using vgww::driver::ParsePnputilNdisrdOem;
        using vgww::driver::ParsePnputilNdisrdOems;
        using Vec = std::vector<std::string>;

        // English multi, ndisrd NOT first.
        const std::string en_not_first =
            "Published Name : oem11.inf\n"
            "Original Name   : amd_gpio2.sys.inf\n"
            "\n"
            "Published Name : oem25.inf\n"
            "Original Name   : ndisrd_lwf.inf\n";
        CHECK(ParsePnputilNdisrdOems(en_not_first) == Vec{"oem25.inf"});
        CHECK(ParsePnputilNdisrdOem(en_not_first) == "oem25.inf");

        // Plural: two ndisrd entries, order preserved.
        const std::string en_plural =
            "Published Name : oem25.inf\n"
            "Original Name   : ndisrd_lwf.inf\n"
            "\n"
            "Published Name : oem99.inf\n"
            "Original Name   : ndisrd_lwf.inf\n";
        CHECK(ParsePnputilNdisrdOems(en_plural) ==
              (Vec{"oem25.inf", "oem99.inf"}));
        CHECK(ParsePnputilNdisrdOem(en_plural) == "oem25.inf");

        // Uppercase published name.
        CHECK(ParsePnputilNdisrdOems(
                  "Published Name : OEM25.INF\n"
                  "Original Name   : ndisrd_lwf.inf\n") == Vec{"OEM25.INF"});

        // Multi-digit oem number.
        CHECK(ParsePnputilNdisrdOems(
                  "Published Name : oem123.inf\n"
                  "Original Name   : ndisrd_lwf.inf\n") == Vec{"oem123.inf"});

        // Chinese keys with ndisrd last.
        const std::string zh_last =
            "发布名称 : oem1.inf\n"
            "原始名称   : a.inf\n"
            "\n"
            "发布名称 : oem3.inf\n"
            "原始名称   : ndisrd_lwf.inf\n";
        CHECK(ParsePnputilNdisrdOems(zh_last) == Vec{"oem3.inf"});

        // Empty transcript / no match.
        CHECK(ParsePnputilNdisrdOems("") == Vec{});
        CHECK(ParsePnputilNdisrdOems("unrelated text") == Vec{});

        // CRLF line endings parse the same.
        CHECK(ParsePnputilNdisrdOems(
                  "Published Name : oem25.inf\r\n"
                  "Original Name   : ndisrd_lwf.inf\r\n") == Vec{"oem25.inf"});

        // A bare "ndisrd" line without a preceding published-oem tracker
        // stays empty (never return an unrelated value).
        CHECK(ParsePnputilNdisrdOems("Original Name   : ndisrd_lwf.inf\n") ==
              Vec{});

        // Duplicate hits for one entry are de-duplicated.
        CHECK(ParsePnputilNdisrdOems(
                  "Published Name : oem25.inf\n"
                  "Original Name   : ndisrd_lwf.inf\n"
                  "Provider Name   : Ntkr ndisrd\n") == Vec{"oem25.inf"});
    }

    // ------------------------------------------------------------------
    // RA-3: baseline diff for the rollback (pure function).
    // ------------------------------------------------------------------
    void TestDiffNewOems() {
        using vgww::driver::DiffNewOems;
        using Vec = std::vector<std::string>;

        CHECK(DiffNewOems({}, {}) == Vec{});
        // Empty baseline: every "after" entry is technically new (the CALLER
        // must skip rollback entirely when the baseline could not be
        // captured; this function only computes the set difference).
        CHECK(DiffNewOems({}, {"oem1.inf"}) == Vec{"oem1.inf"});
        CHECK(DiffNewOems({"oem1.inf"}, {}) == Vec{});
        CHECK(DiffNewOems({"oem25.inf"}, {"oem25.inf"}) == Vec{});
        CHECK(DiffNewOems({"oem25.inf"}, {"oem25.inf", "oem99.inf"}) ==
              Vec{"oem99.inf"});
        // Order follows `after`.
        CHECK(DiffNewOems({"oem25.inf"}, {"oem99.inf", "oem25.inf"}) ==
              Vec{"oem99.inf"});
        CHECK(DiffNewOems({"a.inf", "b.inf"}, {"a.inf", "b.inf", "c.inf",
                                              "d.inf"}) ==
              (Vec{"c.inf", "d.inf"}));
    }

    // ------------------------------------------------------------------
    // RA-5: install-report IO (F2). The child publishes running/ok/fail;
    // the parent only trusts a complete status line (missing/bad -> "").
    // ------------------------------------------------------------------
    void TestInstallReportIO() {
        using vgww::driver::DefaultInstallReportPath;
        using vgww::driver::ReadInstallReport;
        using vgww::driver::WriteInstallReport;

        TempDir t;
        const std::filesystem::path p =
            t.path() / L"sub" / L"install-report.txt";

        CHECK(WriteInstallReport(p, "running", 0, ""));
        auto r = ReadInstallReport(p);
        CHECK(r.status == "running");
        CHECK(r.exit_code == 0);
        CHECK(r.detail.empty());

        CHECK(WriteInstallReport(p, "fail", 7, "boom\ndetail"));
        r = ReadInstallReport(p);
        CHECK(r.status == "fail");
        CHECK(r.exit_code == 7);
        CHECK(r.detail.find("boom") != std::string::npos);

        CHECK(WriteInstallReport(p, "ok", 0, ""));
        r = ReadInstallReport(p);
        CHECK(r.status == "ok");
        CHECK(r.exit_code == 0);

        // Missing file -> no report (status ""); the default exit code is
        // not clobbered into something misleading.
        r = ReadInstallReport(t.path() / L"nope.txt");
        CHECK(r.status.empty());

        // Malformed file -> no report.
        {
            std::ofstream bad(t.path() / L"bad.txt", std::ios::binary);
            bad << "hello\nworld\n";
        }
        r = ReadInstallReport(t.path() / L"bad.txt");
        CHECK(r.status.empty());
        {
            std::ofstream bad2(t.path() / L"bad2.txt", std::ios::binary);
            bad2 << "status=bogus\nexit=0\n---\n";
        }
        r = ReadInstallReport(t.path() / L"bad2.txt");
        CHECK(r.status.empty());

        // Default path shape: <ProgramData>\VGWW\install-report.txt.
        const std::filesystem::path dp = DefaultInstallReportPath();
        CHECK(!dp.empty());
        CHECK(dp.filename() == L"install-report.txt");
        CHECK(dp.parent_path().filename() == L"VGWW");
    }

    // ------------------------------------------------------------------
    // RA-9: the oem-missing early exit still removes our own self-heal
    // artifacts (task + mirror) best-effort and reports cleanly.
    // ------------------------------------------------------------------
    void TestUninstallOemMissingCleans() {
        const std::string no_ndisrd =
            "Published Name : oem7.inf\n"
            "Original Name   : something_else.inf\n";

        // Success variant.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.fallback = {no_ndisrd, 0, true};
            int scm = 0, task = 0, mirror = 0, sys32 = 0;
            vgww::driver::UninstallHooks hooks;
            hooks.cleanup_legacy_service = [&](std::wstring&) { ++scm; return true; };
            hooks.remove_boot_task = [&](std::wstring&) {
                ++task;
                return true;
            };
            hooks.remove_mirror_copy = [&](std::wstring&) {
                ++mirror;
                return true;
            };
            hooks.remove_system32_copy = [&](std::wstring&) {
                ++sys32;
                return true;
            };
            const std::string err = vgww::driver::UninstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(!err.empty());  // explicit intent: "not installed" still reports
            CHECK(err.find("no published ndisrd driver") != std::string::npos);
            CHECK(task == 1);
            CHECK(mirror == 1);
            // The driver was never removed: no SCM/System32 audit noise.
            CHECK(scm == 0);
            CHECK(sys32 == 0);
            CHECK(rs.calls == 1);
        }

        // Task-removal failure in the early path is surfaced (warning
        // semantics) without changing the "not found" nature of the result.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.fallback = {no_ndisrd, 0, true};
            vgww::driver::UninstallHooks hooks;
            hooks.remove_boot_task = [](std::wstring& e) {
                e = L"schtasks /delete failed";
                return false;
            };
            hooks.remove_mirror_copy = [](std::wstring&) { return true; };
            const std::string err = vgww::driver::UninstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(!err.empty());
            CHECK(err.find("schtasks /delete failed") != std::string::npos);
        }
    }

    // ------------------------------------------------------------------
    // RB-2: full install success path, headless. All real-machine channels
    // (device DACL, SCM legacy cleanup, legacy-task removal + ProgramData
    // mirror) are injected recorders; pnputil is a scripted runner.
    // ------------------------------------------------------------------
    void TestInstallSuccessFullHeadless() {
        if (!PayloadTripleNextToExe()) {
            std::printf("  (payload not shipped next to the test binary; "
                        "install-level assertions skipped in this build)\n");
            return;
        }
        WiringHarness h;
        RunnerScript rs;
        rs.script.push_back({"", 0, true});  // baseline enum: empty store
        rs.script.push_back({"", 0, true});  // add-driver ok
        int grant = 0, task = 0, scm = 0;
        vgww::driver::InstallHooks hooks;
        hooks.cleanup_legacy_service = [&](std::wstring&) { ++scm; return true; };
        hooks.ensure_device_access = [&] {
            ++grant;
            return true;
        };
        // batch23: the install removes any LEGACY task (idempotent) instead of
        // registering one; the hook must be consulted exactly once.
        hooks.remove_boot_task = [&](std::wstring&) {
            ++task;
            return true;
        };

        const std::string err =
            vgww::driver::InstallNdisrdDriver(rs.runner(), h.factory(), hooks);
        CHECK(err.empty());
        CHECK(grant == 1);
        CHECK(task == 1);
        CHECK(scm == 1);
        // Runner sequence: baseline enum then the one add-driver.
        CHECK(rs.calls == 2);
        if (rs.all_args.size() == 2) {
            CHECK(rs.all_args[0].size() == 1 &&
                  rs.all_args[0][0] == L"/enum-drivers");
            CHECK(rs.all_args[1][0] == L"/add-driver");
        }
        // The full INetCfg walk ran and paired Close.
        CHECK(*h.shared_close);
        CHECK(h.shared_log->size() == 8);
    }

    // ------------------------------------------------------------------
    // RB-3: full uninstall success path with the four real-machine
    // channels recorded; System32 and task failures are reported as
    // residuals (F7); plural oem entries are all deleted (B-9).
    // ------------------------------------------------------------------
    void TestUninstallFullCleanRecorder() {
        // (a) success: four hooks called once, result clean.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});
            rs.script.push_back({"", 0, true});
            int scm = 0, task = 0, mirror = 0, sys32 = 0;
            vgww::driver::UninstallHooks hooks;
            hooks.cleanup_legacy_service = [&](std::wstring&) { ++scm; return true; };
            hooks.remove_boot_task = [&](std::wstring&) {
                ++task;
                return true;
            };
            hooks.remove_mirror_copy = [&](std::wstring&) {
                ++mirror;
                return true;
            };
            hooks.remove_system32_copy = [&](std::wstring&) {
                ++sys32;
                return true;
            };
            const std::string err = vgww::driver::UninstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(err.empty());
            CHECK(scm == 1);
            CHECK(task == 1);
            CHECK(mirror == 1);
            CHECK(sys32 == 1);
        }

        // (b) System32 removal failure is reported with the file/reason and
        // flips the result to a residual warning.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});
            rs.script.push_back({"", 0, true});
            vgww::driver::UninstallHooks hooks;
            hooks.cleanup_legacy_service = [](std::wstring&) { return true; };
            hooks.remove_boot_task = [](std::wstring&) { return true; };
            hooks.remove_mirror_copy = [](std::wstring&) { return true; };
            hooks.remove_system32_copy = [](std::wstring& e) {
                e = L"C:\\Windows\\System32\\drivers\\ndisrd.sys 删除失败";
                return false;
            };
            const std::string err = vgww::driver::UninstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(err.find("leftovers") != std::string::npos);
            CHECK(err.find("ndisrd.sys") != std::string::npos);
        }

        // (c) boot-task removal failure is reported too.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});
            rs.script.push_back({"", 0, true});
            vgww::driver::UninstallHooks hooks;
            hooks.cleanup_legacy_service = [](std::wstring&) { return true; };
            hooks.remove_boot_task = [](std::wstring& e) {
                e = L"schtasks /delete failed";
                return false;
            };
            hooks.remove_mirror_copy = [](std::wstring&) { return true; };
            hooks.remove_system32_copy = [](std::wstring&) { return true; };
            const std::string err = vgww::driver::UninstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(err.find("leftovers") != std::string::npos);
            CHECK(err.find("schtasks /delete failed") != std::string::npos);
        }

        // (d) B-9: every published ndisrd entry is deleted, each with its
        // own delete-driver call (old+new version coexist scenario).
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTwoTranscript, 0, true});
            rs.script.push_back({"", 0, true});
            rs.script.push_back({"", 0, true});
            vgww::driver::UninstallHooks hooks;
            hooks.cleanup_legacy_service = [](std::wstring&) { return true; };
            hooks.remove_boot_task = [](std::wstring&) { return true; };
            hooks.remove_mirror_copy = [](std::wstring&) { return true; };
            hooks.remove_system32_copy = [](std::wstring&) { return true; };
            const std::string err = vgww::driver::UninstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(err.empty());
            CHECK(rs.calls == 3);
            if (rs.all_args.size() == 3) {
                CHECK(rs.all_args[1][0] == L"/delete-driver");
                CHECK(rs.all_args[1][1] == L"oem25.inf");
                CHECK(rs.all_args[2][0] == L"/delete-driver");
                CHECK(rs.all_args[2][1] == L"oem99.inf");
            }
        }
    }

    // ------------------------------------------------------------------
    // RB-4: the grant-only entry point. It must stay install-free by
    // construction (no runner, no task registration) and its retry loop is
    // separately pinned.
    // ------------------------------------------------------------------
    void TestGrantOnlyNoPnputil() {
        using vgww::driver::GrantDeviceAccessOnly;
        using vgww::driver::GrantDeviceAccessWithRetries;

        // Retry loop semantics.
        {
            int n = 0;
            CHECK(GrantDeviceAccessWithRetries(
                [&] {
                    ++n;
                    return n >= 3;
                },
                5, 0));
            CHECK(n == 3);
        }
        {
            int n = 0;
            CHECK(!GrantDeviceAccessWithRetries([&] {
                ++n;
                return false;
            }, 4, 0));
            CHECK(n == 4);
        }
        // First-try success stops immediately.
        {
            int n = 0;
            CHECK(GrantDeviceAccessWithRetries(
                [&] {
                    ++n;
                    return true;
                },
                60, 0));
            CHECK(n == 1);
        }
        // No attempt function: fail closed, no crash.
        CHECK(!GrantDeviceAccessWithRetries(nullptr, 5, 100));

        // Grant-only success: exactly one injected attempt, empty result.
        {
            int calls = 0;
            const std::string err = GrantDeviceAccessOnly([&] {
                ++calls;
                return true;
            });
            CHECK(err.empty());
            CHECK(calls == 1);
        }
    }

    // ------------------------------------------------------------------
    // batch119: enforce the project rule "code and comments are English
    // only; translations live in the UI tables". The driver layer used to
    // emit Chinese diagnostics, but those strings travel through
    // install-report.txt (read by ReadInstallReport) and end up in the
    // settings banner, so a non-Chinese operator saw text that could never
    // be translated for them. A source scan is the only assertion that
    // covers all 76 messages at once; a per-message test would rot the
    // moment someone adds the 77th.
    //
    // Scope of the scan is "text that needs translating", not "any byte
    // above 0x7F": shared typographic symbols such as U+00B7 (used as a
    // separator between two data values) are language neutral and must
    // keep their typography. The forbidden blocks are the CJK / kana /
    // hangul scripts and the full-width forms.
    // ------------------------------------------------------------------
    static bool IsCjkOrFullWidth(std::uint32_t cp) {
        return (cp >= 0x2E80 && cp <= 0x2FDF) ||   // CJK radicals
               (cp >= 0x3040 && cp <= 0x30FF) ||   // hiragana / katakana
               (cp >= 0x3400 && cp <= 0x4DBF) ||   // CJK ext A
               (cp >= 0x4E00 && cp <= 0x9FFF) ||   // CJK unified
               (cp >= 0xAC00 && cp <= 0xD7AF) ||   // hangul syllables
               (cp >= 0x3000 && cp <= 0x303F) ||   // CJK punctuation
               (cp >= 0xFF00 && cp <= 0xFFEF);     // full-width forms
    }

    /// Decodes the next UTF-8 code point. Returns false on a malformed
    /// sequence (which is itself a defect in a source file).
    static bool NextCodePoint(const std::string& s, std::size_t& i,
                              std::uint32_t& cp) {
        const unsigned char b0 = static_cast<unsigned char>(s[i]);
        std::size_t extra = 0;
        if (b0 < 0x80) {
            cp = b0;
            ++i;
            return true;
        }
        if ((b0 & 0xE0) == 0xC0) {
            cp = b0 & 0x1Fu;
            extra = 1;
        } else if ((b0 & 0xF0) == 0xE0) {
            cp = b0 & 0x0Fu;
            extra = 2;
        } else if ((b0 & 0xF8) == 0xF0) {
            cp = b0 & 0x07u;
            extra = 3;
        } else {
            return false;
        }
        if (i + extra >= s.size()) {
            return false;
        }
        for (std::size_t k = 1; k <= extra; ++k) {
            const unsigned char b = static_cast<unsigned char>(s[i + k]);
            if ((b & 0xC0) != 0x80) {
                return false;
            }
            cp = (cp << 6) | (b & 0x3Fu);
        }
        i += extra + 1;
        return true;
    }

    void TestB119SourcesAreEnglishOnly() {
        namespace fs = std::filesystem;
        // __FILE__ is the absolute path this file was compiled from, e.g.
        // <repo>\tests\test_driver_installer.cpp.
        const fs::path self = fs::path(__FILE__);
        const fs::path repo = self.parent_path().parent_path();
        const fs::path src = repo / "src";
        if (!fs::is_directory(src)) {
            // Cannot locate the tree (unusual build setup): do not pretend
            // the invariant holds, but do not fail the suite either.
            std::puts("  (skip) src tree not found next to __FILE__");
            return;
        }
        std::size_t scanned = 0;
        std::vector<fs::path> offenders;
        std::error_code ec;
        for (fs::recursive_directory_iterator it(src, ec), end; it != end;
             it.increment(ec)) {
            if (ec) {
                break;
            }
            if (!it->is_regular_file(ec)) {
                continue;
            }
            const fs::path& p = it->path();
            const std::string ext = p.extension().string();
            if (ext != ".cpp" && ext != ".h" && ext != ".inc") {
                continue;
            }
            // Two files legitimately carry localized data:
            //   ui/i18n.cpp             - the zh/en string tables
            //   ui/i18n_languages.inc   - catalog names such as native
            //                             language labels ("Nihongo")
            const std::string name = p.filename().string();
            if (name == "i18n.cpp" || name == "i18n_languages.inc") {
                continue;
            }
            std::ifstream in(p, std::ios::binary);
            if (!in.good()) {
                continue;
            }
            ++scanned;
            const std::string data((std::istreambuf_iterator<char>(in)),
                                   std::istreambuf_iterator<char>());
            bool bad = false;
            for (std::size_t i = 0; i < data.size();) {
                std::uint32_t cp = 0;
                if (!NextCodePoint(data, i, cp)) {
                    bad = true;  // malformed UTF-8 in a source file
                    break;
                }
                if (IsCjkOrFullWidth(cp)) {
                    bad = true;
                    break;
                }
            }
            if (bad) {
                offenders.push_back(p);
            }
        }
        for (const fs::path& p : offenders) {
            std::fprintf(stderr, "CJK/full-width source text: %s\n",
                         p.string().c_str());
        }
        CHECK(scanned > 50);  // the walk really ran over the tree
        CHECK(offenders.empty());
    }

    // ------------------------------------------------------------------
    // batch331 P2: RemoveBootTask must distinguish "the query ran and said
    // no such task" from "the query never completed". The old code treated
    // every non-zero exit -- including the forced code of a TIMED OUT
    // capture -- as "task absent", so a hung schtasks silently kept a
    // legacy VGWW-GrantAccess task alive. RunProcessCapture now reports a
    // terminated child as a failure (exited=false), and the query helper
    // must propagate that.
    // ------------------------------------------------------------------
    void TestRemoveBootTaskTimeoutIsFailure() {
        using vgww::driver::ProcessCaptureRunner;
        using Args = std::vector<std::wstring>;
        struct Fake {
            std::size_t calls = 0;
            bool query_ok = true;
            DWORD query_code = 0;
            bool delete_ok = true;
            DWORD delete_code = 0;
            ProcessCaptureRunner runner() {
                return [this](const std::wstring&, const Args&, std::string&,
                              DWORD& code) {
                    ++calls;
                    if (calls == 1) {
                        code = query_code;
                        return query_ok;
                    }
                    code = delete_code;
                    return delete_ok;
                };
            }
        };

        // The query times out (spawned but never exited): NOT "absent".
        {
            Fake f;
            f.query_ok = false;
            std::wstring err;
            CHECK(!vgww::driver::RemoveBootTask(err, f.runner()));
            CHECK(!err.empty());
            CHECK(f.calls == 1);  // no delete after a failed query
        }

        // The query ran and reported a non-zero exit: genuinely absent.
        {
            Fake f;
            f.query_code = 1;
            std::wstring err;
            CHECK(vgww::driver::RemoveBootTask(err, f.runner()));
            CHECK(err.empty());
            CHECK(f.calls == 1);
        }

        // Query ok, delete times out: the task survived -> failure + reason.
        {
            Fake f;
            f.delete_ok = false;
            std::wstring err;
            CHECK(!vgww::driver::RemoveBootTask(err, f.runner()));
            CHECK(!err.empty());
            CHECK(f.calls == 2);
        }

        // Query ok, delete exits non-zero: failure naming the exit code.
        {
            Fake f;
            f.delete_code = 5;
            std::wstring err;
            CHECK(!vgww::driver::RemoveBootTask(err, f.runner()));
            CHECK(err.find(L"5") != std::wstring::npos);
            CHECK(f.calls == 2);
        }

        // Happy path: both calls run, task removed.
        {
            Fake f;
            std::wstring err;
            CHECK(vgww::driver::RemoveBootTask(err, f.runner()));
            CHECK(err.empty());
            CHECK(f.calls == 2);
        }
    }

    // ------------------------------------------------------------------
    // batch268: RunProcessCapture must hand every argument to the child
    // VERBATIM. The Windows argv splitter (CommandLineToArgvW and the
    // MSVC runtime) treats a run of backslashes as literal ONLY until a
    // quote follows it: 2N backslashes + a quote become N backslashes and
    // a real quote, 2N+1 become N backslashes and a literal quote, and a
    // run at the END of the argument is doubled. A naive "escape every
    // quote with one backslash" escaper therefore corrupts `C:\dir\`
    // (delivers `C:\dir"`) and `a\\"b` (delivers `a\"b`).
    //
    // The assertion is a real round trip: the test binary re-executes
    // itself with --argv-echo and compares the child's own argv.
    // ------------------------------------------------------------------
    void TestRunProcessCaptureArgvRoundTrip() {
        wchar_t self[MAX_PATH] = {0};
        const DWORD got = ::GetModuleFileNameW(nullptr, self, MAX_PATH);
        CHECK(0 != got && got < MAX_PATH);
        if (0 == got || got >= MAX_PATH) {
            return;
        }
        const std::wstring exe(self, got);

        struct Case {
            std::wstring arg;
            const char* label;
        };
        const Case cases[] = {
            {L"plain", "plain"},
            {L"C:\\dir with space\\x.inf", "path with spaces"},
            {L"C:\\dir\\", "trailing backslash"},
            {L"C:\\dir\\\\", "two trailing backslashes"},
            {L"a\"b", "embedded quote"},
            {L"a\"b\\", "quote then trailing backslash"},
            {L"a\\\\\"b", "backslashes then quote"},
            {L"a\\\\\\\"b", "three backslashes then quote"},
            {L"", "empty argument"},
            {L"\u4e2d\u6587 path\\", "unicode then trailing backslash"},
        };
        for (const Case& c : cases) {
            std::string out;
            DWORD code = 1;
            const bool ok = vgww::driver::RunProcessCapture(
                exe, {L"--argv-echo", c.arg}, out, code, 20000);
            CHECK(ok);
            CHECK(code == 0);

            const int need = ::WideCharToMultiByte(
                CP_UTF8, 0, c.arg.c_str(), static_cast<int>(c.arg.size()),
                nullptr, 0, nullptr, nullptr);
            std::string utf8(static_cast<size_t>(need > 0 ? need : 0), '\0');
            if (need > 0) {
                ::WideCharToMultiByte(CP_UTF8, 0, c.arg.c_str(),
                                      static_cast<int>(c.arg.size()),
                                      utf8.data(), need, nullptr, nullptr);
            }
            const std::string want = "[2]" + utf8 + "\r\n";
            if (out != want) {
                std::fprintf(stderr,
                             "argv round-trip (%s): want [%s] got [%s]\n",
                             c.label, want.c_str(), out.c_str());
            }
            CHECK(out == want);
        }
    }

    // ------------------------------------------------------------------
    // batch268: the remaining RunProcessCapture contract that had no test:
    // exit-code propagation, stderr capture into the same buffer, the
    // timeout terminating a silent child, and the failure path leaving
    // exit_code untouched while clearing `output`.
    // ------------------------------------------------------------------
    void TestRunProcessCaptureContract() {
        wchar_t self[MAX_PATH] = {0};
        const DWORD got = ::GetModuleFileNameW(nullptr, self, MAX_PATH);
        CHECK(0 != got && got < MAX_PATH);
        if (0 == got || got >= MAX_PATH) {
            return;
        }
        const std::wstring exe(self, got);

        // Exit code reaches the caller.
        {
            std::string out;
            DWORD code = 0;
            CHECK(vgww::driver::RunProcessCapture(
                exe, {L"--exit", L"42"}, out, code, 20000));
            CHECK(code == 42);
            CHECK(out.empty());
        }

        // A non-zero code is still a successful capture (spawned=true).
        {
            std::string out;
            DWORD code = 0;
            CHECK(vgww::driver::RunProcessCapture(
                exe, {L"--exit", L"3"}, out, code, 20000));
            CHECK(code == 3);
        }

        // stderr lands in the same capture buffer as stdout.
        {
            std::string out;
            DWORD code = 0;
            CHECK(vgww::driver::RunProcessCapture(
                exe, {L"--stderr"}, out, code, 20000));
            CHECK(code == 0);
            CHECK(out.find("STDERR-BODY") != std::string::npos);
        }

        // A child that never exits is terminated at the deadline. The
        // observable side effect is the process itself: the child reports
        // its pid on stdout first, and after the call returns that pid must
        // already be dead. (Without TerminateProcess the child keeps
        // sleeping; merely returning early is not proof it was killed.)
        {
            std::string out;
            DWORD code = 0;
            const ULONGLONG t0 = ::GetTickCount64();
            const bool ok = vgww::driver::RunProcessCapture(
                exe, {L"--sleep-pid", L"20000"}, out, code, 1200);
            const ULONGLONG elapsed = ::GetTickCount64() - t0;
            // batch331 P2: a capture the deadline had to terminate is NOT a
            // clean exit; reporting true would let a caller read the forced
            // exit code as a real result (the RemoveBootTask "task absent"
            // misdiagnosis).
            CHECK(!ok);
            CHECK(code != 0);
            CHECK(elapsed < 8000);

            const size_t pid_pos = out.find("PID=");
            CHECK(pid_pos != std::string::npos);
            if (pid_pos != std::string::npos) {
                const DWORD pid = static_cast<DWORD>(
                    std::strtoul(out.c_str() + pid_pos + 4, nullptr, 10));
                CHECK(pid != 0);
                // batch309: the child is dead and RunProcessCapture already
                // closed its handle, so the kernel may have reclaimed the
                // process object by now - OpenProcess then fails with
                // ERROR_INVALID_PARAMETER. That is the STRONGEST proof the
                // child is gone, not a failure; only an unexpected error
                // means the probe itself could not conclude. (The old
                // CHECK(nullptr != child) passed only while the object was
                // still alive; the ASan build's slower parent exposed it.)
                HANDLE child = ::OpenProcess(SYNCHRONIZE, FALSE, pid);
                if (nullptr == child) {
                    CHECK(ERROR_INVALID_PARAMETER == ::GetLastError());
                } else {
                    const DWORD alive = ::WaitForSingleObject(child, 2000);
                    ::CloseHandle(child);
                    CHECK(WAIT_OBJECT_0 == alive);  // already gone
                }
            }
        }

        // The TerminateProcess failure diagnostic is written to THIS
        // process's stderr (installer.cpp:598), not into the child pipe, so
        // `output` can never contain it. Capture the process stderr across a
        // deadline-terminated child and assert the marker is ABSENT on the
        // healthy path (TerminateProcess succeeded, so the branch did not
        // run). The failure branch itself cannot be induced from inside this
        // test: RunProcessCapture's handle is always valid and this process
        // always holds PROCESS_TERMINATE, so TerminateProcess cannot be made
        // to fail here (W5 - the branch is pinned by the SOURCE assertion
        // below, which reads the production file and kills the mutation).
        {
            std::fflush(stderr);
            const int saved_stderr = ::_dup(::_fileno(stderr));
            CHECK(saved_stderr >= 0);
            wchar_t tmp[MAX_PATH] = {0};
            const DWORD tmp_len = ::GetTempPathW(MAX_PATH, tmp);
            CHECK(tmp_len > 0 && tmp_len < MAX_PATH);
            if (saved_stderr >= 0 && tmp_len > 0 && tmp_len < MAX_PATH) {
                const std::wstring path =
                    std::wstring(tmp, tmp_len) + L"vgww-stderr-" +
                    std::to_wstring(::GetCurrentProcessId()) + L".log";
                FILE* capture = nullptr;
                if (0 == ::_wfopen_s(&capture, path.c_str(), L"w")) {
                    ::_dup2(::_fileno(capture), ::_fileno(stderr));
                    std::string out;
                    DWORD code = 0;
                    const bool ok = vgww::driver::RunProcessCapture(
                        exe, {L"--sleep-pid", L"20000"}, out, code, 1200);
                    CHECK(!ok);
                    std::fflush(stderr);
                    ::_dup2(saved_stderr, ::_fileno(stderr));
                    ::_close(saved_stderr);
                    std::fclose(capture);

                    FILE* read = nullptr;
                    CHECK(0 == ::_wfopen_s(&read, path.c_str(), L"rb"));
                    if (read) {
                        std::string text;
                        char buf[4096];
                        size_t got_bytes = 0;
                        while ((got_bytes =
                                    std::fread(buf, 1, sizeof(buf), read)) > 0) {
                            text.append(buf, got_bytes);
                        }
                        std::fclose(read);
                        CHECK(text.find("[vgww] TerminateProcess failed:") ==
                              std::string::npos);
                    }
                    ::DeleteFileW(path.c_str());
                } else if (saved_stderr >= 0) {
                    ::_close(saved_stderr);
                }
            } else if (saved_stderr >= 0) {
                ::_close(saved_stderr);
            }
        }

        // Source anchor (the red/green discriminator): the production
        // TerminateProcess site must report its failure on stderr. This is
        // read from src/driver/installer.cpp (the repo root is the parent of
        // the ctest build directory). It fails before the fix and passes
        // after, and it kills the mutation (removing the fprintf line).
        {
            wchar_t exe_path[MAX_PATH * 2] = {0};
            const DWORD exe_len =
                ::GetModuleFileNameW(nullptr, exe_path, MAX_PATH * 2);
            CHECK(exe_len > 0 && exe_len < MAX_PATH * 2);
            if (exe_len > 0 && exe_len < MAX_PATH * 2) {
                namespace fs = std::filesystem;
                // W11 P137: probe up from the executable for the repository
                // root instead of assuming a fixed build-directory name
                // (CI builds into `build`, not `build_s4`).
                fs::path dir =
                    fs::path(std::wstring(exe_path, exe_len)).parent_path();
                fs::path root;
                for (int i = 0; i < 8 && !dir.empty(); ++i) {
                    const fs::path marker =
                        dir / "scripts" / "native-i18n-t2" / "ar.json";
                    std::error_code mec;
                    if (fs::exists(marker, mec)) {
                        root = dir;
                        break;
                    }
                    if (!dir.has_parent_path()) break;
                    dir = dir.parent_path();
                }
                CHECK(!root.empty());
                const fs::path src =
                    root / "src" / "driver" / "installer.cpp";
                std::error_code ec;
                CHECK(fs::exists(src, ec));
                std::ifstream in(src, std::ios::binary);
                CHECK(in.good());
                std::string text((std::istreambuf_iterator<char>(in)),
                                 std::istreambuf_iterator<char>());
                const size_t pos = text.find("TerminateProcess failed:");
                CHECK(pos != std::string::npos);
                // The diagnostic must be a fprintf to stderr at the
                // TerminateProcess call site (not a comment or a string in
                // some unrelated helper).
                const size_t tp = text.find("::TerminateProcess(");
                CHECK(tp != std::string::npos);
                if (pos != std::string::npos && tp != std::string::npos) {
                    CHECK(pos > tp);
                    CHECK(text.find("GetLastError", pos) != std::string::npos);
                }
            }
        }

        // Spawn failure: returns false, clears `output`, and leaves
        // `exit_code` at whatever the caller had (never fabricates a 0).
        {
            std::string out = "stale";
            DWORD code = 7;
            const bool ok = vgww::driver::RunProcessCapture(
                L"C:\\definitely\\missing\\vgww-tool.exe", {L"x"}, out, code,
                3000);
            CHECK(!ok);
            CHECK(out.empty());
            CHECK(code == 7);
        }
    }

    // ------------------------------------------------------------------
    // Defect A (P3): a failed GetWindowsDirectoryW used to leave the buffer
    // empty and the join degraded into the RELATIVE path
    // "System32/drivers", so the System32 cleanup probed/removed a
    // same-named file under the current working directory. The fix makes the
    // path builder return an EMPTY path for an empty Windows directory and
    // makes the remover REPORT the unresolved directory instead of touching
    // the filesystem.
    // ------------------------------------------------------------------
    void TestSystemDriversDirResolution() {
        using vgww::driver::MakeSystemDriversDir;
        using vgww::driver::RemoveSystem32CopyReal;

        // Empty Windows directory -> empty path (never a relative path).
        const std::filesystem::path unresolved = MakeSystemDriversDir(L"");
        CHECK(unresolved.empty());
        CHECK(!unresolved.is_absolute());

        // A resolved directory keeps the exact Windows\System32\drivers shape.
        const std::filesystem::path win = MakeSystemDriversDir(L"C:\\Windows");
        CHECK(win == std::filesystem::path(L"C:\\Windows\\System32\\drivers"));
        CHECK(win.is_absolute());

        // The remover must NOT probe the filesystem for an unresolved
        // directory: it reports the failure and claims nothing was removed.
        {
            const std::wstring empty_windir = L"";
            std::wstring err;
            const bool ok = RemoveSystem32CopyReal(err, &empty_windir);
            CHECK(!ok);
            CHECK(err.find(L"NOT removed") != std::wstring::npos);
            // The diagnosis must name the real cause (the Windows-directory
            // query), not a silent success.
            CHECK(err.find(L"GetWindowsDirectoryW") != std::wstring::npos);
        }

        // A correctly resolved directory still removes the manual copy.
        {
            TempDir t;
            std::error_code ec;
            const std::filesystem::path drivers = t.path() / L"System32" /
                                                  L"drivers";
            std::filesystem::create_directories(drivers, ec);
            WriteSizedFile(drivers / L"ndisrd.sys", 64);
            const std::wstring windir = t.path().wstring();
            std::wstring err;
            const bool ok = RemoveSystem32CopyReal(err, &windir);
            CHECK(ok);
            CHECK(err.empty());
            CHECK(!std::filesystem::exists(drivers / L"ndisrd.sys", ec));
        }

        // Nothing to remove is the clean state.
        {
            TempDir t;
            std::error_code ec;
            std::filesystem::create_directories(t.path() / L"System32" /
                                                    L"drivers",
                                                ec);
            const std::wstring windir = t.path().wstring();
            std::wstring err;
            CHECK(RemoveSystem32CopyReal(err, &windir));
            CHECK(err.empty());
        }

        // The empty-CWD trap: with an unresolved directory the remover must
        // not delete a same-named file that happens to sit in a relative
        // "System32\drivers" under the current working directory.
        {
            TempDir t;
            std::error_code ec;
            const std::filesystem::path rel = t.path() / L"System32" /
                                             L"drivers";
            std::filesystem::create_directories(rel, ec);
            WriteSizedFile(rel / L"ndisrd.sys", 32);
            const std::filesystem::path saved =
                std::filesystem::current_path(ec);
            CHECK(!ec);
            std::filesystem::current_path(t.path(), ec);
            CHECK(!ec);
            const std::wstring empty_windir = L"";
            std::wstring err;
            const bool ok = RemoveSystem32CopyReal(err, &empty_windir);
            const bool survivor = std::filesystem::exists(rel / L"ndisrd.sys", ec);
            std::filesystem::current_path(saved, ec);
            CHECK(!ok);
            CHECK(survivor);  // the CWD-relative file was NOT deleted
        }
    }

    // ------------------------------------------------------------------
    // Defect C (P3): GetEnvironmentVariableW returns the REQUIRED length when
    // the buffer is too small and leaves the buffer contents undefined. Both
    // 0 (not defined) and >= MAX_PATH must count as failure; the old code
    // only checked 0 and could build a path from partial text.
    // ------------------------------------------------------------------
    void TestEnvValueFitsBuffer() {
        using vgww::driver::EnvValueFitsBuffer;
        using vgww::driver::MakeProgramDataPath;

        CHECK(!EnvValueFitsBuffer(0));          // not defined
        CHECK(!EnvValueFitsBuffer(MAX_PATH));   // buffer too small (needs NUL)
        CHECK(!EnvValueFitsBuffer(MAX_PATH + 1));
        CHECK(EnvValueFitsBuffer(1));
        CHECK(EnvValueFitsBuffer(MAX_PATH - 1));

        // An unresolved ProgramData yields an EMPTY path, so no relative
        // "%ProgramData%\VGWW" mirror path can ever be built.
        CHECK(MakeProgramDataPath(L"").empty());
        CHECK(MakeProgramDataPath(L"C:\\ProgramData") ==
              std::filesystem::path(L"C:\\ProgramData\\VGWW"));
    }

    // ------------------------------------------------------------------
    // Defect B (P3): a failing DeleteService was swallowed. The install path
    // must stop with a diagnosis naming the legacy service (a dead
    // SERVICE_KERNEL_DRIVER cannot coexist with the NDIS-bound LWF), and the
    // uninstall path must report it as a residual.
    // ------------------------------------------------------------------
    void TestLegacyServiceFailureReported() {
        // Install: the failing cleanup hook aborts the install with a clear
        // diagnosis instead of letting pnputil/INetCfg fail later.
        if (PayloadTripleNextToExe()) {
            WiringHarness h;
            RunnerScript rs;
            vgww::driver::InstallHooks hooks;
            hooks.cleanup_legacy_service = [](std::wstring& e) {
                e = L"DeleteService(ndisrd) failed (error 5)";
                return false;
            };
            hooks.ensure_device_access = [] { return true; };
            hooks.remove_boot_task = [](std::wstring&) { return true; };
            const std::string err = vgww::driver::InstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(!err.empty());
            CHECK(err.find("legacy service") != std::string::npos);
            CHECK(err.find("error 5") != std::string::npos);
            // Nothing was published and no session was opened.
            CHECK(rs.calls == 0);
            CHECK(!*h.shared_close);
        } else {
            std::puts("  (payload not shipped next to the test binary; the "
                      "install-side paragraph is skipped in this build)");
        }

        // Uninstall: the same failure becomes a reported residual, not a
        // silent success.
        {
            WiringHarness h;
            RunnerScript rs;
            rs.script.push_back({kOemTranscript, 0, true});  // enum
            rs.script.push_back({"", 0, true});              // delete ok
            vgww::driver::UninstallHooks hooks;
            hooks.cleanup_legacy_service = [](std::wstring& e) {
                e = L"DeleteService(ndisrd) failed (error 5)";
                return false;
            };
            hooks.remove_boot_task = [](std::wstring&) { return true; };
            hooks.remove_mirror_copy = [](std::wstring&) { return true; };
            hooks.remove_system32_copy = [](std::wstring&) { return true; };
            const std::string err = vgww::driver::UninstallNdisrdDriver(
                rs.runner(), h.factory(), hooks);
            CHECK(err.find("leftovers") != std::string::npos);
            CHECK(err.find("DeleteService(ndisrd) failed") !=
                  std::string::npos);
        }
    }

    // ------------------------------------------------------------------
    // Defect D (P3): the uninstall used to delete every oem entry in which
    // ANY labeled field mentioned "ndisrd", so a third-party INF with that
    // substring in an unrelated field was deleted with
    // /delete-driver /uninstall. The parser now only accepts the STRONG
    // feature: the package's own INF name (Original Name / the localized
    // equivalent) is ndisrd_lwf.inf.
    // ------------------------------------------------------------------
    void TestParseOnlyStrongFeature() {
        using vgww::driver::ParsePnputilNdisrdOem;
        using vgww::driver::ParsePnputilNdisrdOems;
        using Vec = std::vector<std::string>;

        // A third-party package mentioning "ndisrd" in an unrelated field is
        // NOT our driver: Original Name says otherwise.
        const std::string third_party =
            "Published Name : oem7.inf\n"
            "Original Name   : acme_tap.inf\n"
            "Provider Name   : ACME Networks\n"
            "Signer Name     : ndisrd compliance lab\n";
        CHECK(ParsePnputilNdisrdOems(third_party) == Vec{});
        CHECK(ParsePnputilNdisrdOem(third_party) == "");

        // The comment/description field of a foreign package.
        const std::string third_party_desc =
            "Published Name : oem8.inf\n"
            "Original Name   : vendor_filter.inf\n"
            "Class Name      : Net\n"
            "Description     : interoperates with ndisrd-compatible stacks\n";
        CHECK(ParsePnputilNdisrdOems(third_party_desc) == Vec{});

        // A description that literally names our INF file must still be
        // rejected: the value is a sentence that merely ENDS in our INF name,
        // not a bare file name. (A pure suffix+substring check accepts this.)
        const std::string third_party_sentence =
            "Published Name : oem9.inf\n"
            "Original Name   : vendor_filter.inf\n"
            "Description     : compat layer ndisrd_lwf.inf\n";
        CHECK(ParsePnputilNdisrdOems(third_party_sentence) == Vec{});

        // A path-shaped value must be rejected too, even though it ends in
        // ".inf" and contains the stem.
        CHECK(ParsePnputilNdisrdOems(
                  "Published Name : oem10.inf\n"
                  "Original Name   : vendor.inf\n"
                  "Description     : C:\\drivers\\ndisrd_lwf.inf\n") == Vec{});

        // Mixed transcript: only the real package is returned, in order.
        const std::string mixed =
            "Published Name : oem7.inf\n"
            "Original Name   : acme_tap.inf\n"
            "Provider Name   : ACME ndisrd partner\n"
            "\n"
            "Published Name : oem25.inf\n"
            "Original Name   : ndisrd_lwf.inf\n"
            "Provider Name   : Ntkr\n";
        CHECK(ParsePnputilNdisrdOems(mixed) == Vec{"oem25.inf"});

        // A localized label still matches: the VALUE is locale independent.
        CHECK(ParsePnputilNdisrdOems(
                  "Published Name : oem3.inf\n"
                  "Original Name   : NDISRD_LWF.INF\n") == Vec{"oem3.inf"});

        // A bare hit with no tracked oem stays empty.
        CHECK(ParsePnputilNdisrdOems("Signer Name : ndisrd\n") == Vec{});
    }

    // A child that spawns a grandchild inheriting the pipe write end and then
    // exits must NOT make RunProcessCapture hang in its final drain past
    // `timeout_ms`. The grandchild sleeps 12000ms; with timeout=1500ms the
    // call must return near the deadline, not after the grandchild.
    void TestRunProcessCaptureFinalDrainBounded() {
        wchar_t self[MAX_PATH] = {0};
        const DWORD got = ::GetModuleFileNameW(nullptr, self, MAX_PATH);
        CHECK(0 != got && got < MAX_PATH);
        if (0 == got || got >= MAX_PATH) {
            return;
        }
        const std::wstring exe(self, got);

        std::string out;
        DWORD code = 0;
        const ULONGLONG t0 = ::GetTickCount64();
        const bool ok = vgww::driver::RunProcessCapture(
            exe, {L"--spawn-hold", L"12000"}, out, code, 1500);
        const ULONGLONG elapsed = ::GetTickCount64() - t0;
        // The child exited on its own, so the call reports success. The
        // critical assertion: bounded by the deadline, not the 12s grandchild.
        CHECK(ok);
        CHECK(code == 0);
        CHECK(elapsed < 8000);
    }

    // A child that spawns a silent grandchild holding the pipe write end must
    // not spin a CPU core in the final drain. The grandchild keeps the pipe
    // open (PeekNamedPipe reports avail==0) but emits nothing, so the drain
    // loop must throttle rather than poll at zero delay. We measure the
    // process CPU time consumed during the call and compare it to wall time:
    // a busy loop burns ~100% of one core (cpu/elapsed ~= 1), a throttled
    // loop consumes almost none (cpu/elapsed ~= 0). This is a same-process
    // ratio, immune to absolute-timing jitter on a shared CI machine.
    void TestRunProcessCaptureFinalDrainNoBusyWait() {
        wchar_t self[MAX_PATH] = {0};
        const DWORD got = ::GetModuleFileNameW(nullptr, self, MAX_PATH);
        CHECK(0 != got && got < MAX_PATH);
        if (0 == got || got >= MAX_PATH) {
            return;
        }
        const std::wstring exe(self, got);

        auto cpuTicks = []() -> ULONGLONG {
            FILETIME create{}, exit{}, kernel{}, user{};
            if (!::GetProcessTimes(::GetCurrentProcess(), &create, &exit,
                                   &kernel, &user)) {
                return 0ULL;
            }
            const ULONGLONG k =
                (static_cast<ULONGLONG>(kernel.dwHighDateTime) << 32) |
                kernel.dwLowDateTime;
            const ULONGLONG u =
                (static_cast<ULONGLONG>(user.dwHighDateTime) << 32) |
                user.dwLowDateTime;
            return k + u;  // 100ns units
        };

        std::string out;
        DWORD code = 0;
        const ULONGLONG cpu_before = cpuTicks();
        const ULONGLONG t0 = ::GetTickCount64();
        const bool ok = vgww::driver::RunProcessCapture(
            exe, {L"--spawn-hold", L"12000"}, out, code, 1500);
        const ULONGLONG elapsed = ::GetTickCount64() - t0;
        const ULONGLONG cpu_after = cpuTicks();

        CHECK(ok);
        CHECK(code == 0);
        CHECK(cpu_before > 0);
        CHECK(cpu_after >= cpu_before);
        CHECK(elapsed > 0);

        // FILETIME ticks are 100ns; convert to ms for a readable ratio.
        const ULONGLONG cpu_ms = (cpu_after - cpu_before) / 10000ULL;
        const ULONGLONG wall_ms = elapsed;
        std::printf("  [drain] cpu_ms=%llu wall_ms=%llu\n",
                    static_cast<unsigned long long>(cpu_ms),
                    static_cast<unsigned long long>(wall_ms));
        // A throttled drain keeps CPU well below half a core; a busy loop
        // (cpu ~= wall) fails this. Multiplication avoids a divide-by-zero.
        CHECK(cpu_ms * 2 < wall_ms);
    }

}  // namespace

int main(int argc, char** argv) {
    // batch268 child mode: re-executed by TestRunProcessCapture* so the
    // test can observe the argv the kernel actually delivered. Kept ahead
    // of every test so a child run never recurses into the suite.
    if (argc > 1) {
        const std::string mode(argv[1]);
        if (mode == "--argv-echo") {
            // Re-split the REAL command line with CommandLineToArgvW: the
            // MSVC CRT converts argv through the ANSI code page, which
            // cannot round-trip non-ASCII paths. CommandLineToArgvW returns
            // UTF-16, so the UTF-8 comparison in the parent is exact.
            int wide_argc = 0;
            LPWSTR* wide_argv =
                ::CommandLineToArgvW(::GetCommandLineW(), &wide_argc);
            if (nullptr == wide_argv) {
                return 1;
            }
            for (int i = 2; i < wide_argc; ++i) {
                const std::wstring a(wide_argv[i]);
                const int need = ::WideCharToMultiByte(
                    CP_UTF8, 0, a.c_str(), static_cast<int>(a.size()),
                    nullptr, 0, nullptr, nullptr);
                std::string u(static_cast<size_t>(need > 0 ? need : 0), '\0');
                if (need > 0) {
                    ::WideCharToMultiByte(CP_UTF8, 0, a.c_str(),
                                          static_cast<int>(a.size()),
                                          u.data(), need, nullptr, nullptr);
                }
                std::printf("[%d]%s\n", i, u.c_str());
            }
            ::LocalFree(wide_argv);
            return 0;
        }
        if (mode == "--exit" && argc > 2) {
            return std::atoi(argv[2]);
        }
        if (mode == "--stderr") {
            std::fputs("STDERR-BODY\n", stderr);
            return 0;
        }
        if (mode == "--sleep" && argc > 2) {
            ::Sleep(static_cast<DWORD>(std::atoi(argv[2])));
            return 0;
        }
        if (mode == "--sleep-pid" && argc > 2) {
            // Report the pid BEFORE sleeping so the parent can prove the
            // process is dead after a timed-out capture returns.
            std::printf("PID=%lu\n",
                        static_cast<unsigned long>(::GetCurrentProcessId()));
            std::fflush(stdout);
            ::Sleep(static_cast<DWORD>(std::atoi(argv[2])));
            return 0;
        }
        if (mode == "--spawn-hold" && argc > 2) {
            // Spawn a grandchild that inherits our stdout/stderr (the pipe
            // write end handed to us by RunProcessCapture) and sleeps. We
            // exit immediately, so the pipe write end stays held by the
            // grandchild until its sleep finishes. This is the exact shape
            // that made the final drain block past timeout_ms.
            wchar_t path[MAX_PATH] = {0};
            const DWORD n = ::GetModuleFileNameW(nullptr, path, MAX_PATH);
            if (0 == n || n >= MAX_PATH) {
                return 1;
            }
            std::wstring cmdline = L"\"" + std::wstring(path, n);
            cmdline += L"\" --sleep ";
            cmdline += std::to_wstring(std::atoi(argv[2]));
            STARTUPINFOW si{};
            si.cb = sizeof(si);
            PROCESS_INFORMATION pi{};
            if (!::CreateProcessW(nullptr, cmdline.data(), nullptr, nullptr,
                                  TRUE, CREATE_NO_WINDOW, nullptr, nullptr,
                                  &si, &pi)) {
                return 1;
            }
            ::CloseHandle(pi.hThread);
            ::CloseHandle(pi.hProcess);
            return 0;
        }
    }

    RUN(TestFaultClassify);
    RUN(TestLocatePayload);
    RUN(TestParsePnputilOem);
    RUN(TestBuildDriverArgs);
    RUN(TestComponentMatrix);
    RUN(TestInstallPayloadGate);
    RUN(TestUninstallWiring);
    RUN(TestUninstallDeleteArgs);
    RUN(TestInstallWiringPnputilFirst);
    RUN(TestComponentMatrixExtended);
    RUN(TestInstallRollbackAsserted);
    RUN(TestRollbackFailVariants);
    RUN(TestUninstallFailureVariants);
    RUN(TestParsePlural);
    RUN(TestDiffNewOems);
    RUN(TestInstallReportIO);
    RUN(TestUninstallOemMissingCleans);
    RUN(TestInstallSuccessFullHeadless);
    RUN(TestUninstallFullCleanRecorder);
    RUN(TestGrantOnlyNoPnputil);
    RUN(TestB119SourcesAreEnglishOnly);
    RUN(TestRunProcessCaptureArgvRoundTrip);
    RUN(TestRunProcessCaptureContract);
    RUN(TestRunProcessCaptureFinalDrainBounded);
    RUN(TestRunProcessCaptureFinalDrainNoBusyWait);
    RUN(TestSystemDriversDirResolution);
    RUN(TestEnvValueFitsBuffer);
    RUN(TestLegacyServiceFailureReported);
    RUN(TestParseOnlyStrongFeature);

    if (0 == g_failures) {
        std::puts("test_driver_installer: ALL PASS");
        return 0;
    }
    std::fprintf(stderr, "test_driver_installer: %d FAILURES\n", g_failures);
    return 1;
}
