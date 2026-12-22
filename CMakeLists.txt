# VGWW - Virtual Gateway for Windows.
# Root build script. Consumes xtcp (userspace TCP stack) as an embedded
# dependency and nlohmann/json for configuration parsing.
#
# Prerequisites:
#   * Visual Studio 2022 (or any C++17 toolchain)
#   * CMake >= 3.20
#   * Network access on first configure (FetchContent downloads deps)
cmake_minimum_required(VERSION 3.20)

project(vgww VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Static CRT everywhere (user mandate: no dynamic runtime, matches the
# x64-windows-static vcpkg triplet): /MT for release, /MTd for debug.
cmake_policy(SET CMP0091 NEW)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

if(MSVC)
    # /W4: high warning level. /utf-8: sources are UTF-8 (bilingual docs quote them).
    # /Zi + /DEBUG: keep PDBs so crash dumps map to source lines.
    add_compile_options(/W4 /permissive- /utf-8 /Zi)
    # NOMINMAX: the Windows SDK min/max macros would otherwise rewrite
    # std::min/std::max calls and break compilation.
    add_compile_definitions(NOMINMAX)
    add_link_options(/DEBUG)
    # batch309/CI: test_ui.cpp grew past the COFF object-file section limit
    # (fatal C1128) under a plain build; /bigobj was previously only enabled
    # for the ASan build, so the release CI job failed on every push. It is
    # harmless for every other target and is now unconditional on MSVC.
    add_compile_options(/bigobj)
else()
    add_compile_options(-Wall -Wextra)
endif()

# ---------------------------------------------------------------------------
# AddressSanitizer (diagnostic builds only; never part of a delivery).
# /MT is supported by the MSVC ASan runtime (verified against
# learn.microsoft.com/cpp/sanitizers/asan-building): since VS 2022 17.7 the
# runtime ships as clang_rt.asan_dynamic-x86_64.dll and must be on PATH when
# running. /RTC1 (CMake's Debug default) and incremental linking are
# incompatible and are disabled here.
# ---------------------------------------------------------------------------
option(VGWW_ASAN "Build with MSVC AddressSanitizer (diagnostic use only)" OFF)
if(VGWW_ASAN)
    if(NOT MSVC OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
        message(FATAL_ERROR "VGWW_ASAN requires the MSVC x64 toolchain")
    endif()
    add_compile_options(/fsanitize=address)
    # batch309: ASan instrumentation multiplies the section count; /bigobj is
    # now enabled unconditionally above, so the diagnostic build keeps working
    # with no extra option.
    # The ASan runtime libraries are linked automatically (link.exe's
    # /INFERASANLIBS is ON by default; verified by dumpbin: the exes depend
    # on clang_rt.asan_dynamic-x86_64.dll). Passing /fsanitize=address to
    # link.exe directly only emits LNK4044 (the option is a cl-driver
    # option), so only the incremental-link incompatibility is set here.
    add_link_options(/INCREMENTAL:NO)
    string(REPLACE "/RTC1" "" CMAKE_CXX_FLAGS_DEBUG "${CMAKE_CXX_FLAGS_DEBUG}")
    message(STATUS "AddressSanitizer enabled (diagnostic build)")
endif()

option(VGWW_BUILD_TESTS "Build VGWW unit tests" ON)
option(VGWW_JEMALLOC "Use jemalloc as the process-wide memory backend" ON)
set(VGWW_XTCP_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/xtcp" CACHE PATH
    "Path to the xtcp stack checkout (git submodule; see README)")

# jemalloc backend: statically linked from the x64-windows-static vcpkg
# triplet (jemalloc_s.lib, same install the sibling openppp2 project uses).
# No runtime DLL is involved; when the library is missing the build degrades
# to the CRT backend with a warning - never a hard error.
if(VGWW_JEMALLOC)
    set(VGWW_JEMALLOC_HINT "$ENV{VCPKG_ROOT}/installed/x64-windows-static")
    find_path(VGWW_JEMALLOC_INCLUDE_DIR
              NAMES jemalloc/jemalloc.h
              HINTS ${VGWW_JEMALLOC_HINT}/include)
    find_library(VGWW_JEMALLOC_LIB
                 NAMES jemalloc_s
                 HINTS ${VGWW_JEMALLOC_HINT}/lib)
    if(VGWW_JEMALLOC_INCLUDE_DIR AND VGWW_JEMALLOC_LIB)
        # Derive the debug vcpkg static lib from wherever the release lib was
        # found (the triplet keeps it at <root>/debug/lib), so lookup does not
        # depend on $ENV{VCPKG_ROOT} being set at configure time. This derive
        # must stay inside the found-guard: with no vcpkg install present the
        # release lib is empty and get_filename_component on it aborts the
        # configure pass, breaking the documented fallback.
        get_filename_component(VGWW_JEMALLOC_LIB_DIR
                               ${VGWW_JEMALLOC_LIB} DIRECTORY)
        get_filename_component(VGWW_JEMALLOC_ROOT
                               ${VGWW_JEMALLOC_LIB_DIR} DIRECTORY)
        find_library(VGWW_JEMALLOC_LIB_DEBUG
                     NAMES jemalloc_s
                     HINTS ${VGWW_JEMALLOC_ROOT}/debug/lib)
        message(STATUS "jemalloc backend enabled (static): ${VGWW_JEMALLOC_LIB}")
        add_compile_definitions(VGWW_JEMALLOC)
    else()
        message(WARNING "VGWW_JEMALLOC=ON but static jemalloc was not found "
                        "under ${VGWW_JEMALLOC_HINT}; falling back to the CRT backend")
    endif()
endif()

# ---------------------------------------------------------------------------
# Dependencies
# ---------------------------------------------------------------------------
include(FetchContent)

FetchContent_Declare(
    nlohmann_json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG        v3.11.3
    GIT_SHALLOW    TRUE
)
FetchContent_MakeAvailable(nlohmann_json)

# Standalone Asio (no Boost) for upstream sockets / UDP relays / timers.
FetchContent_Declare(
    asio
    URL https://github.com/chriskohlhoff/asio/archive/refs/tags/asio-1-30-2.tar.gz
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
)
FetchContent_MakeAvailable(asio)
add_library(asio_headers INTERFACE)
target_include_directories(asio_headers INTERFACE ${asio_SOURCE_DIR}/asio/include)
target_compile_definitions(asio_headers INTERFACE ASIO_STANDALONE ASIO_NO_DEPRECATED)
target_link_libraries(asio_headers INTERFACE ws2_32 mswsock)

# xtcp: userspace TCP/IP stack (our own project). Tests/bench are off - VGWW
# carries its own test suite.
set(XTCP_BUILD_TESTS      OFF CACHE BOOL "" FORCE)
set(XTCP_BUILD_BENCH      OFF CACHE BOOL "" FORCE)
set(XTCP_BUILD_PLUGINS    OFF CACHE BOOL "" FORCE)
set(XTCP_CHECKSUM_VALIDATE ON  CACHE BOOL "" FORCE)
add_subdirectory(${VGWW_XTCP_DIR} xtcp_build EXCLUDE_FROM_ALL)

# ---------------------------------------------------------------------------
# VGWW library + executable
# ---------------------------------------------------------------------------
add_library(vgww_core STATIC
    src/bridge/bridge.cpp
    src/core/config.cpp
    src/core/random.cpp
    src/driver/idriver_client.h
    src/driver/error_class.cpp
    src/driver/installer.cpp
    src/driver/ndisrd_client.cpp
    src/dsp/classifier.cpp
    src/proto/arp.cpp
    src/proto/dhcp.cpp
    src/proto/dhcp6.cpp
    src/proto/icmp.cpp
    src/proto/ndp.cpp
    src/relay/icmp_relay.cpp
    src/relay/portmap_manager.cpp
    src/relay/tcp_relay.cpp
    src/relay/udp_relay.cpp
    src/runtime/dataplane.cpp
    src/startup_options.cpp
    src/tables/neighbors.cpp
    src/tables/rate_limiter.cpp
    src/web/http_server.cpp
    src/web/web_api.cpp
)
target_include_directories(vgww_core PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}/src
    ${CMAKE_CURRENT_SOURCE_DIR}/third_party
    ${VGWW_XTCP_DIR}/include
)
target_link_libraries(vgww_core PUBLIC nlohmann_json::nlohmann_json asio_headers ws2_32 Iphlpapi bcrypt uuid ole32 shell32 winmm)

if(VGWW_JEMALLOC_INCLUDE_DIR AND VGWW_JEMALLOC_LIB)
    target_include_directories(vgww_core PUBLIC ${VGWW_JEMALLOC_INCLUDE_DIR})
    if(MSVC AND VGWW_JEMALLOC_LIB_DEBUG)
        # Link the vcpkg debug static lib in Debug so its CRT (LIBCMTD)
        # matches the target; a Release lib would trigger LNK4098.
        target_link_libraries(vgww_core PUBLIC
            "$<$<CONFIG:Debug>:${VGWW_JEMALLOC_LIB_DEBUG}>"
            "$<$<NOT:$<CONFIG:Debug>>:${VGWW_JEMALLOC_LIB}>")
    else()
        target_link_libraries(vgww_core PUBLIC ${VGWW_JEMALLOC_LIB})
    endif()
endif()

# ---------------------------------------------------------------------------
# Native UI (S4.2). vgww_ui carries the UI; the headless-testable parts
# (theme/format/i18n here; element tree, layout, snapshots, pages later) run
# under test_ui/test_sync without ever creating a window. vgww itself does not
# link vgww_ui yet (no consumer until a later S4 task).
# ---------------------------------------------------------------------------
add_library(vgww_ui STATIC
    src/ui/theme.cpp
    src/ui/format.cpp
    src/ui/i18n.cpp
    src/ui/element.cpp
    src/ui/controls.cpp
    src/ui/snapshot.cpp
    src/ui/controller.cpp
    src/ui/renderer.cpp
    src/ui/window.cpp
    src/ui/tray.cpp
    src/ui/ui_state.cpp
    src/ui/router.cpp
    src/ui/console_log.cpp
    src/ui/pages/page.cpp
    src/ui/pages/page_util.cpp
    src/ui/pages/dashboard.cpp
    src/ui/pages/leases.cpp
    src/ui/pages/portmap.cpp
    src/ui/pages/firewall.cpp
    src/ui/pages/ratelimit.cpp
    src/ui/pages/bridge_page.cpp
    src/ui/pages/settings.cpp
    src/ui/pages/about.cpp
    src/ui/pages/console.cpp
    src/ui/app.cpp
    src/ui/debug/ui_debug_serialize.cpp
    src/ui/debug/ui_debug_controller.cpp
    src/ui/debug/ui_debug_server.cpp
)
target_link_libraries(vgww_ui PUBLIC vgww_core d2d1 dwrite dwmapi shell32 ole32 comctl32 advapi32 imm32)
    # M5: xtcp_static is a private implementation link of vgww_ui
    # (controller.cpp calls runtime::Dataplane, whose object code references
    # the xtcp stack); consumers declare the dependency themselves.
    target_link_libraries(vgww_ui PRIVATE xtcp_static)

add_executable(vgww src/main.cpp src/vgww.rc)
target_link_libraries(vgww PRIVATE vgww_core vgww_ui xtcp_static advapi32)

# Single-file distribution: embed www/index.html into the executable as an
# RCDATA resource so the WebUI ships inside vgww.exe (no www/ folder next to
# the binary). http_server serves the embedded copy first and only falls back
# to the filesystem www/ in dev runs.
#
# P278: the page is ~2.3 MB because it carries 184 language dictionaries, so a
# plain transfer is ~5x larger than necessary. Compress it at BUILD time with
# the Node toolchain the gates already require (scripts/gen-webui-gz.mjs writes
# a reproducible gzip) and embed that as a second RCDATA. The server then picks
# the gzip body for clients that advertise Accept-Encoding: gzip. Runtime links
# no compression library: the bytes are precomputed here.
set(VGWW_WEBUI_GZ ${CMAKE_CURRENT_BINARY_DIR}/vgww_webui_html.gz)
find_program(VGWW_NODE_EXECUTABLE_FOR_GZ NAMES node)
if(NOT VGWW_NODE_EXECUTABLE_FOR_GZ)
    message(WARNING
        "node not found: skipping the gzip WebUI resource; clients get the "
        "uncompressed page (correct, just larger)")
    set(VGWW_WEBUI_HAS_GZ FALSE)
else()
    add_custom_command(
        OUTPUT ${VGWW_WEBUI_GZ}
        COMMAND ${VGWW_NODE_EXECUTABLE_FOR_GZ}
                ${CMAKE_CURRENT_SOURCE_DIR}/scripts/gen-webui-gz.mjs
                ${CMAKE_CURRENT_SOURCE_DIR}/www/index.html
                ${VGWW_WEBUI_GZ}
        DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/www/index.html
                ${CMAKE_CURRENT_SOURCE_DIR}/scripts/gen-webui-gz.mjs
        COMMENT "Pre-compressing the embedded WebUI for gzip delivery")
    set(VGWW_WEBUI_HAS_GZ TRUE)
endif()

file(WRITE ${CMAKE_CURRENT_BINARY_DIR}/vgww_webui.rc
    "24001 RCDATA \"${CMAKE_CURRENT_SOURCE_DIR}/www/index.html\"\n")
if(VGWW_WEBUI_HAS_GZ)
    file(APPEND ${CMAKE_CURRENT_BINARY_DIR}/vgww_webui.rc
        "24003 RCDATA \"${VGWW_WEBUI_GZ}\"\n")
    # The .rc references the gzip bytes, so the gzip must exist before the
    # resource compiler reads it. Mark it GENERATED and pin the object
    # dependency so a clean build orders them correctly.
    set_source_files_properties(${VGWW_WEBUI_GZ} PROPERTIES GENERATED TRUE)
endif()
target_sources(vgww PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/vgww_webui.rc)
if(VGWW_WEBUI_HAS_GZ)
    set_property(SOURCE ${CMAKE_CURRENT_BINARY_DIR}/vgww_webui.rc
        APPEND PROPERTY OBJECT_DEPENDS ${VGWW_WEBUI_GZ})
endif()

# Batch19 R4-P0: embed the generated M1 native language resource (compact
# UTF-8; catalog + per-language blocks). The file is produced by
# scripts/gen-native-i18n.mjs and checked in; i18n.cpp loads one language
# block lazily via FindResource(24002). test_ui embeds the same rc so the
# lazy-loader path is exercised there.
if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/src/ui/i18n_gen.bin")
    message(FATAL_ERROR
        "src/ui/i18n_gen.bin is missing. It is a checked-in generated "
        "resource; regenerate it with: node scripts/gen-native-i18n.mjs .")
endif()
file(WRITE ${CMAKE_CURRENT_BINARY_DIR}/vgww_i18n.rc
    "24002 RCDATA \"${CMAKE_CURRENT_SOURCE_DIR}/src/ui/i18n_gen.bin\"\n")
target_sources(vgww PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/vgww_i18n.rc)

# Embed the application manifest (requireAdministrator: the process always
# starts elevated - the in-process driver DACL grant, install and uninstall
# need it, and the runas recovery paths then raise no UAC). The linker's
# auto-generated snippet would conflict on the <requestedExecutionLevel> tag,
# so suppress it and inject ours with mt.exe after the link.
if(MSVC)
    target_link_options(vgww PRIVATE /MANIFEST:NO)
    add_custom_command(TARGET vgww POST_BUILD
        COMMAND mt.exe -nologo -manifest
                ${CMAKE_CURRENT_SOURCE_DIR}/src/vgww.manifest
                -outputresource:$<TARGET_FILE:vgww>;#1
        COMMENT "Embedding elevated (requireAdministrator) application manifest")
endif()

# GUI-subsystem executable with an optional HTTP management backend (--web /
# --web-only). Batch19 R3-锟? vgww now starts with the native window and no
# console window (the old CONSOLE subsystem flashed a console on every
# double-click and made tools/ui-shot.ps1 skip a ConsoleWindowClass window).
# main.cpp keeps both entry points: MSVC picks wWinMainCRTStartup for a
# WINDOWS-subsystem link automatically (verified: no explicit /ENTRY needed).
# The one-shot CLI flags attach to the parent console on demand (attach only,
# never AllocConsole), and pipes/redirection keep working.
if(MSVC)
    set_target_properties(vgww PROPERTIES WIN32_EXECUTABLE TRUE)
endif()

# Ship the ndisrd driver payload next to vgww.exe. The built-in installer
# (src/driver/installer.cpp) resolves ndisrd.sys / ndisrd_lwf.inf / ndisrd.cat
# from the executable directory, so a build that omits them makes
# --install-driver fail with "driver payload not found" on every machine.
# win10/11 is the supported target, so the win10 variants are used; win7/win8
# payloads under extract/.../win7|win8 are deliberately not copied.
set(VGWW_DRIVER_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/winpkfilter")
add_custom_command(TARGET vgww POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
            "${VGWW_DRIVER_DIR}/ndisrd.sys"
            "${VGWW_DRIVER_DIR}/ndisrd_lwf.inf"
            "${VGWW_DRIVER_DIR}/extract/PFiles64/Windows Packet Filter/drivers/win10/ndisrd.cat"
            "$<TARGET_FILE_DIR:vgww>"
    COMMENT "Copying ndisrd driver payload next to vgww.exe")

# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------
# Long-running soak/load harness (manual diagnostic: NOT registered with
# ctest). Build: cmake --build <dir> --config Release --target vgww_soak
add_executable(vgww_soak tools/soak.cpp)
target_link_libraries(vgww_soak PRIVATE vgww_core xtcp_static)

if(VGWW_BUILD_TESTS)
    enable_testing()
    add_executable(test_spsc_ring tests/test_spsc_ring.cpp)
    target_link_libraries(test_spsc_ring PRIVATE vgww_core)
    add_test(NAME spsc_ring COMMAND test_spsc_ring)

    add_executable(test_rate_limiter tests/test_rate_limiter.cpp)
    target_link_libraries(test_rate_limiter PRIVATE vgww_core)
    add_test(NAME rate_limiter COMMAND test_rate_limiter)

    add_executable(test_config tests/test_config.cpp)
    target_link_libraries(test_config PRIVATE vgww_core)
    add_test(NAME config COMMAND test_config)
    # S3-Task4-F1: run from the exe directory so the
    # "../../config.example.json" probe resolves to the repository sample
    # (<build>\Release -> <repo root>). The directory always exists at
    # test time (it holds the just-built exe); no MAKE_DIRECTORY needed.
    set_tests_properties(config PROPERTIES
        WORKING_DIRECTORY "$<TARGET_FILE_DIR:test_config>")

    add_executable(test_random tests/test_random.cpp)
    target_link_libraries(test_random PRIVATE vgww_core)
    add_test(NAME random COMMAND test_random)

    add_executable(test_neighbors tests/test_neighbors.cpp)
    target_link_libraries(test_neighbors PRIVATE vgww_core)
    add_test(NAME neighbors COMMAND test_neighbors)

    add_executable(test_memory tests/test_memory.cpp)
    target_link_libraries(test_memory PRIVATE vgww_core)
    add_test(NAME memory COMMAND test_memory)

    add_executable(test_udp_relay tests/test_udp_relay.cpp)
    target_link_libraries(test_udp_relay PRIVATE vgww_core)
    add_test(NAME udp_relay COMMAND test_udp_relay)

    add_executable(test_icmp tests/test_icmp.cpp)
    target_link_libraries(test_icmp PRIVATE vgww_core)
    add_test(NAME icmp COMMAND test_icmp)
    add_executable(test_eth tests/test_eth.cpp)
    target_link_libraries(test_eth PRIVATE vgww_core)
    add_test(NAME eth COMMAND test_eth)
    add_executable(test_ip_addr tests/test_ip_addr.cpp)
    target_link_libraries(test_ip_addr PRIVATE vgww_core)
    add_test(NAME ip_addr COMMAND test_ip_addr)
    add_executable(test_text tests/test_text.cpp)
    target_link_libraries(test_text PRIVATE vgww_core)
    add_test(NAME text COMMAND test_text)
    add_executable(test_checksum tests/test_checksum.cpp)
    target_link_libraries(test_checksum PRIVATE vgww_core)
    add_test(NAME checksum COMMAND test_checksum)
    add_executable(test_tcp_relay tests/test_tcp_relay.cpp)
    target_link_libraries(test_tcp_relay PRIVATE vgww_core xtcp_static)
    add_test(NAME tcp_relay COMMAND test_tcp_relay)
    add_executable(test_medium_fixes tests/test_medium_fixes.cpp)
    target_link_libraries(test_medium_fixes PRIVATE vgww_core xtcp_static)
    add_test(NAME medium_fixes COMMAND test_medium_fixes)

    add_executable(test_fuzz_parsers tests/test_fuzz_parsers.cpp)
    target_link_libraries(test_fuzz_parsers PRIVATE vgww_core)
    add_test(NAME fuzz_parsers COMMAND test_fuzz_parsers)

    add_executable(test_icmp_relay tests/test_icmp_relay.cpp)
    target_link_libraries(test_icmp_relay PRIVATE vgww_core)
    add_test(NAME icmp_relay COMMAND test_icmp_relay)

    add_executable(test_ndp tests/test_ndp.cpp)
    target_link_libraries(test_ndp PRIVATE vgww_core)
    add_test(NAME ndp COMMAND test_ndp)

    add_executable(test_classifier tests/test_classifier.cpp)
    target_link_libraries(test_classifier PRIVATE vgww_core)
    add_test(NAME classifier COMMAND test_classifier)

    add_executable(test_dhcp tests/test_dhcp.cpp)
    target_link_libraries(test_dhcp PRIVATE vgww_core)
    add_test(NAME dhcp COMMAND test_dhcp)

    add_executable(test_dhcp6 tests/test_dhcp6.cpp)
    target_link_libraries(test_dhcp6 PRIVATE vgww_core)
    add_test(NAME dhcp6 COMMAND test_dhcp6)

    add_executable(test_bridge tests/test_bridge.cpp)
    # xtcp_static: the Task 3 bridge tests drive Dataplane (dataplane.o
    # references the xtcp stack); no new target, link-only change.
    target_link_libraries(test_bridge PRIVATE vgww_core xtcp_static)
    add_test(NAME bridge COMMAND test_bridge)

    add_executable(test_arp_icmp tests/test_arp_icmp.cpp)
    target_link_libraries(test_arp_icmp PRIVATE vgww_core)
    add_test(NAME arp_icmp COMMAND test_arp_icmp)

    add_executable(test_web tests/test_web.cpp)
    target_link_libraries(test_web PRIVATE vgww_core xtcp_static)
    file(MAKE_DIRECTORY ${CMAKE_BINARY_DIR}/web-test-cwd)
    add_test(NAME web COMMAND test_web WORKING_DIRECTORY ${CMAKE_BINARY_DIR}/web-test-cwd)

    # Batch 16: installer tests live in their own target so they never share
    # a directory/payload with the web suite (the old in-test_web installer
    # block synthesized payloads next to the test binary, interfering with
    # the driver_payload ctest).
    add_executable(test_driver_installer tests/test_driver_installer.cpp)
    target_link_libraries(test_driver_installer PRIVATE vgww_core)
    add_test(NAME driver_installer COMMAND test_driver_installer)

    add_executable(test_dataplane tests/test_dataplane.cpp)
    target_link_libraries(test_dataplane PRIVATE vgww_core xtcp_static)
    add_test(NAME dataplane COMMAND test_dataplane)

    add_executable(test_dataplane_lifecycle tests/test_dataplane_lifecycle.cpp)
    target_link_libraries(test_dataplane_lifecycle PRIVATE vgww_core xtcp_static vgww_ui)
    add_test(NAME dataplane_lifecycle COMMAND test_dataplane_lifecycle)

    add_executable(test_portmap_manager tests/test_portmap_manager.cpp)
    target_link_libraries(test_portmap_manager PRIVATE vgww_core xtcp_static)
    add_test(NAME portmap_manager COMMAND test_portmap_manager)

    # Live-driver probe (manual diagnostic, NOT registered with ctest:
    # it touches the real ndisrd adapter and would disturb the host).
    add_executable(test_udp_proto tests/test_udp_proto.cpp)
    target_link_libraries(test_udp_proto PRIVATE vgww_core)
    add_test(NAME udp_proto COMMAND test_udp_proto)

    add_executable(test_ui_state tests/test_ui_state.cpp)
    target_link_libraries(test_ui_state PRIVATE vgww_ui xtcp_static)
    add_test(NAME ui_state COMMAND test_ui_state)

    add_executable(test_ndisrd_client tests/test_ndisrd_client.cpp)
    target_link_libraries(test_ndisrd_client PRIVATE vgww_core)
    add_test(NAME ndisrd_client COMMAND test_ndisrd_client)

    add_executable(test_ndisrd_live tests/test_ndisrd_live.cpp)
    target_link_libraries(test_ndisrd_live PRIVATE vgww_core)

    add_executable(test_main tests/test_main.cpp)
    target_link_libraries(test_main PRIVATE vgww_core)
    target_include_directories(test_main PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
    add_test(NAME main COMMAND test_main)

    # batch23: the single-instance kernel-event gate lives in a header-only
    # module (src/ui/single_instance.h); this target exercises it headless
    # (no window). user32 is only needed by ActivateRunningInstance, which the
    # tests do not call, but linking it keeps the header self-contained.
    # batch247: page_util (MakeAdapterLabel / BuildAdapterChoices / Narrow /
    # ShortDeviceLabel / FirstIpv4) had zero direct coverage; only end-to-end
    # page tests touched it. Link vgww_ui like test_ui does.
    # batch248: ui_debug_serialize (SerializeElement / ElementPath / the three
    # finders) had zero coverage although three product call sites consume
    # ElementPath's indices as positions into SerializeElement's children[].
    # batch249: debug_state.h (Utf16ToUtf8 + the DebugWrite overload set) had
    # zero direct coverage although 18 product call sites depend on it for
    # every string the UI debug channel emits. Header-only: no vgww_ui link.
    # batch252: the tray icon geometry + colour seams (PackIconPixel,
    # FillAppIconPixels) had almost no direct coverage: 21 mutations killed 2.
    add_executable(test_tray tests/test_tray.cpp)
    target_link_libraries(test_tray PRIVATE vgww_ui xtcp_static)
    target_sources(test_tray PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/vgww_i18n.rc)
    add_test(NAME tray COMMAND test_tray)
    add_executable(test_debug_state tests/test_debug_state.cpp)
    target_include_directories(test_debug_state PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
    add_test(NAME debug_state COMMAND test_debug_state)
    add_executable(test_ui_debug_serialize tests/test_ui_debug_serialize.cpp)
    target_link_libraries(test_ui_debug_serialize PRIVATE vgww_ui xtcp_static)
    add_test(NAME ui_debug_serialize COMMAND test_ui_debug_serialize)
    add_executable(test_page_util tests/test_page_util.cpp)
    target_link_libraries(test_page_util PRIVATE vgww_ui xtcp_static)
    target_sources(test_page_util PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/vgww_i18n.rc)
    add_test(NAME page_util COMMAND test_page_util)
    add_executable(test_single_instance tests/test_single_instance.cpp)
    target_link_libraries(test_single_instance PRIVATE user32)
    target_include_directories(test_single_instance PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
    add_test(NAME single_instance COMMAND test_single_instance)

    add_executable(test_ui tests/test_ui.cpp)
    # M5: vgww_ui links xtcp_static privately; its lib pulls Dataplane -> xtcp
    # symbols, so the consuming test declares the dependency to link.
    target_link_libraries(test_ui PRIVATE vgww_ui xtcp_static)
    # Batch19 R4-P0: same M1 resource so I18n::SetLangCode can lazily decode
    # a language block in the test process.
    target_sources(test_ui PRIVATE ${CMAKE_CURRENT_BINARY_DIR}/vgww_i18n.rc)
    add_test(NAME ui COMMAND test_ui)

    add_executable(test_sync tests/test_sync.cpp)
    target_link_libraries(test_sync PRIVATE vgww_ui xtcp_static)
    add_test(NAME sync COMMAND test_sync)

    # ---- web quality gates (S4.6-W0/W7): node scripts under scripts/ ----
    # Each gate takes the repo root as argv[1] and exits 0/1, so ctest
    # reports them like any other test. Node is only required when tests
    # are enabled.
    find_program(VGWW_NODE_EXECUTABLE NAMES node node.exe)
    if(NOT VGWW_NODE_EXECUTABLE)
        message(FATAL_ERROR
            "VGWW_BUILD_TESTS=ON requires node/node.exe on PATH for the web quality gates (scripts/check-*.mjs)")
    endif()
    add_test(NAME web_js_syntax COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-js-syntax.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    add_test(NAME web_i18n COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-i18n.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    add_test(NAME web_api_contract COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-api-contract.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # Batch19 R4-P0: native (non-web) i18n resource gate.
    add_test(NAME native_i18n COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-native-i18n.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    add_test(NAME web_html_safety COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-html-safety.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # batch147: the only gate that EXECUTES the inline console script (the
    # others are static). It drives the rate-limit editor through a minimal DOM
    # stub and asserts the JSON body the page posts, so a state-machine
    # regression is a red test instead of a rule silently deleted in production.
    add_test(NAME web_logic COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-logic.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # Q-gate: the P278 mutation matrix actually EXECUTES the console script under
    # nine mutations and requires each to be killed by a named FAIL case. It was
    # previously only runnable by hand, so a frozen expectedFailures set drifting
    # from the product's case names left CI green while the matrix failed. The
    # flag drives the SAME check-web-logic.mjs entry point, so this registration
    # is deliberately not named check-<gate>.mjs and ci-gate-coverage still
    # validates web_logic itself. RUN_SERIAL: the matrix copies the product into
    # its own OS temp tree and restores it in a finally block, so serializing it
    # avoids overlapping concurrent matrix runs while leaving the rest parallel.
    add_test(NAME web_logic_p278_mutations COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-logic.mjs ${CMAKE_CURRENT_SOURCE_DIR} --p278-mutations)
    set_tests_properties(web_logic_p278_mutations PROPERTIES RUN_SERIAL TRUE TIMEOUT 600)
    # P278: behavior guards exercise the mutation worker contract and temp-root containment.
    add_test(NAME web_logic_runner_guards COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-logic-runner-guards.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # batch153: every class name the page puts on an element must have a rule in
    # its own <style>. `.cl-out` (the console box) and `.spd` (the live-traffic
    # cue) both shipped as dead names: the markup promised a style nobody wrote,
    # so the console had no scroll box and the traffic highlight never showed.
    add_test(NAME web_css COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-css.mjs ${CMAKE_CURRENT_SOURCE_DIR})
  add_test(NAME web_animation_composited COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-animation-composited.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P346: the status line carries a code AND a reason phrase. The API layer
    # chooses the code; one switch in http_server.cpp supplies the phrase, and
    # it stopped at 500 while the API already emitted 409 (busy) and 503
    # (unavailable). The wire therefore said "409 Unknown". Nothing failed,
    # because clients key on the number - the phrase is what a human reads in a
    # proxy log or `curl -v`, and RFC 9110 defines both.
    add_test(NAME web_status_text COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-status-text.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # batch160: every visible form control needs an accessible name from an
    # explicit source, and no two may share one. The page shipped with fourteen
    # unnamed controls and three selects all named "Devices" (filter / sort key
    # / sort direction), which a screen reader cannot tell apart.
    add_test(NAME web_a11y COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-a11y.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # batch226: every static tool that reads this tree (gates, greps, AST
    # scrapers) answers with whatever files are here. An editor backup sitting
    # in src/ui/pages/ made `OnIntent` look like it had 11 sites instead of 8,
    # and its OLDER LeasesPage::OnIntent read as a second dispatcher. It was
    # never compiled (this list is explicit) so no test could see it.
    add_test(NAME source_hygiene COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-source-hygiene.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # batch207: the gate over the gates. Every check-*.mjs is a rule that can
    # silently stop policing, and six consecutive audits found exactly that by
    # hand (method ignored, empty CSS rule counted, injection APIs unknown,
    # dangling aria target accepted, empty translation passed, placeholder order
    # unchecked). This test runs each gate twice - once on clean input (must
    # pass) and once on input carrying the defect that gate exists to reject
    # (must fail FOR THAT REASON) - so weakening a gate now fails the build
    # instead of waiting for the next manual mutation.
    add_test(NAME gates_selftest COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-gates-selftest.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    add_test(NAME web_contrast COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-contrast.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P250: the CI Gates step keeps its own list of gate names, and nothing
    # compared it with these add_test() registrations. web_contrast was
    # registered here but never appended to the CI array, so a colour
    # regression passed the merge gate while ctest caught it locally.
    add_test(NAME ci_gate_coverage COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-ci-gate-coverage.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P251: every UiSnapshot member is written by the controller on each
    # publish tick. A member nobody reads still costs its getter (DhcpActive
    # takes a shared_mutex) four times a second, and the operator sees
    # nothing - dead code by C12.
    add_test(NAME snapshot_consumption COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-snapshot-consumption.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P252: /api/status publishes a stats object; a key no console renders is
    # invisible work (arp_replies/icmp_replies were counted, published and
    # displayed nowhere).
    add_test(NAME stats_surface_coverage COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-stats-surface-coverage.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P254: the native dashboard and the Web console drifted three times on
    # what a tile counts (P219/P224/P241). Both expressions are now compared
    # key-for-key.
    add_test(NAME dashboard_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-dashboard-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P354: dashboard_parity compares which COUNTER each tile reads; it cannot
    # see that the two formatters label the same magnitude differently. The Web
    # rate ladder stopped at MiB while the native one ran to TiB, so a 10GbE
    # link read "1024.0 MiB/s" on one console and "1.0 GiB/s" on the other.
    add_test(NAME unit_ladder_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-unit-ladder-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P356: a page's localized VALUE written only in Build() keeps the language
    # the page was built in after a language switch. The existing tests could
    # not see it (they compared against I18n::T in the SAME language).
    add_test(NAME localized_value_refresh COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-localized-value-refresh.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P360: a user who turns off system animations must not get motion. Each
    # animator collapses to its settled value at the start path; this gate
    # fails when one forgets to consult the preference.
    add_test(NAME reduced_motion_coverage COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-reduced-motion-coverage.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P369: every numeric setting is bounded twice - ValidateConfig decides,
    # the Web form's min/max gives the field-level error. Drift makes a legal
    # value unenterable (or accepted-then-rejected as a generic save failure).
    add_test(NAME config_bounds_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-config-bounds-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P371: two different settings fields must not ship the same help sentence -
    # the autostart hint once carried the theme hint verbatim and told the
    # operator the checkbox was "appearance only".
    add_test(NAME desc_copy_paste COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-desc-copy-paste.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P373: RFC 9110 15.5.6 wants every supported method in a 405's Allow header,
# and 9.3.2 makes HEAD implicit wherever GET is served - the list cannot be the
# raw route table.
    add_test(NAME allow_header_completeness COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-allow-header-completeness.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P374: RFC 9110 10.1.1 requires the interim 100 (Continue) BEFORE the server
# waits for the body - a client that withholds its body until it sees 100
# otherwise deadlocks against the body-read loop until the request deadline.
    add_test(NAME expect_continue COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-expect-continue.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P375: RFC 9112 3.2 requires a 400 for any HTTP/1.1 request with no Host (or an
# empty one); HTTP/1.0 has no such requirement.
    add_test(NAME host_header_required COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-host-header-required.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME delete_key_validation COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-delete-key-validation.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME ime_preedit_replaces_value COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-ime-preedit-replaces-value.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME toast_label_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-toast-label-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME context_menu_label_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-context-menu-label-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME web_rtl_mirrored_edges COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-rtl-mirrored-edges.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME web_toast_overflow COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-web-toast-overflow.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME badge_label_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-badge-label-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME link_label_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-link-label-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME button_label_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-button-label-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME empty_state_label_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-empty-state-label-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME table_header_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-table-header-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME row_action_label_ellipsized COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-row-action-label-ellipsized.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME ipv6_prefix_bound COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-ipv6-prefix-bound.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME gateway_zero_address COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-gateway-zero-address.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME dhcp_pool_zero_address COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-dhcp-pool-zero-address.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME toast_hover_pauses_expiry COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-toast-hover-pauses-expiry.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME segmented_rtl_arrows COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-segmented-rtl-arrows.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME segmented_rtl_seams COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-segmented-rtl-seams.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME rdnss_field_validation COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-rdnss-field-validation.mjs ${CMAKE_CURRENT_SOURCE_DIR})
add_test(NAME dhcp_pool_semantics COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-dhcp-pool-semantics.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P437: DHCPv4 lease restore must refuse the subnet network/broadcast address.
add_test(NAME dhcp4_reserved_lease COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-dhcp4-reserved-lease.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P433: the DHCPv6 gateway ULA (prefix + EUI-64 of its MAC) must never be leased.
add_test(NAME dhcp6_gateway_exclusion COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-dhcp6-gateway-exclusion.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P376: RFC 9110 5.5 - a header value may carry VCHAR/SP/HTAB/obs-text only;
# a NUL, BEL or DEL in the middle used to travel into the header map.
    add_test(NAME header_value_controls COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-header-value-controls.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P377: %00/%0A/%7F decode back into bytes the RAW scan cannot see; the decoded
# path and query components must be validated too.
    add_test(NAME decoded_component_controls COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-decoded-component-controls.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P378: RFC 8259 7 - an unescaped JSON string character may only be %x20+; a raw
# C0 control byte must arrive as an escape, and UTF-8 must stay accepted.
    add_test(NAME json_string_controls COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-json-string-controls.mjs ${CMAKE_CURRENT_SOURCE_DIR})
# P379: the JSON key lookup searched string VALUES, so a decoy key embedded
# in another field's text was read instead of the real field.
    add_test(NAME json_key_scanner COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-json-key-scanner.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P256: .opencode/ is not under git, so nothing but this gate can notice
    # when the memory files rot. A PowerShell here-string silently expands
    # backslash escapes and eats the following letter.
    add_test(NAME memory_integrity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-memory-integrity.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P259: every Config leaf that round-trips through the config file must be
    # reachable from GET /api/config, the Web form AND the native page, or carry
    # a written exemption. Found by hand twice (P147 P2-4, P258) and the second
    # hand pass still missed web.enabled.
    add_test(NAME config_surface_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-config-surface-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})
    # P262: limits.h calls itself the single source for every compiled-in
    # budget. kMaxStatusEntries sat there from the initial snapshot and nothing
    # ever read it - a "budget" no code enforces, which also makes the header's
    # premise quietly false. Every constant must have at least one reader.
    add_test(NAME limits_liveness COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-limits-liveness.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P312: a three-part contract (load / save / dirty) must mention every field
    # in all three parts. P310 found a lease table that DISPLAYED iaid and used
    # it as the row key but excluded it from its rebuild comparison; P311 found a
    # receiver that skipped the normalisation its two siblings do. SettingsDraft
    # has the same shape with 41 fields (FromConfig / ToConfig / Equals) and the
    # coverage was only ever verified by hand.
    add_test(NAME settings_draft_coverage COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-settings-draft-coverage.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P313: the row struct's every field must take part in the rebuild decision.
    # P310 was this exact gap in SameLease6Rows: iaid was the row key and a
    # displayed column, but not compared, so a re-keyed lease kept the old value.
    add_test(NAME row_compare_coverage COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-row-compare-coverage.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P320: a native i18n key that no product source reads still occupies a slot
    # in every language table and keeps a sentence alive that nothing can
    # correct. WizardSaved was the P319 case: still "Settings saved. Starting
    # the service..." long after batch37j deleted the restart chain. The
    # baseline only shrinks, so a new dead key fails while a revived one must be
    # removed from the list.
    add_test(NAME dead_i18n_keys COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-dead-i18n-keys.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P323: the dataplane emits TWO adapter-resolution failures, and two places
    # classify them (the banner's ClassifyDriverFault, the wizard's
    # MentionsAdapterResolutionError). They disagreed: the banner knew only the
    # first phrase and matched case-sensitively, so the "ambiguous hint" failure
    # - the one that most needs "choose another adapter" - fell through to the
    # generic "Dataplane error, see details". This gate reads the phrases out of
    # the emitter and requires both classifiers to know every one.
    add_test(NAME adapter_phrase_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-adapter-phrase-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P325: the combined stop-persist verdict must stay the OR of the two
    # per-family ones - the Web leases page names the affected table from the
    # split, and an inconsistent combined flag would misattribute the loss.
    add_test(NAME stop_persist_split_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-stop-persist-split-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})


    # P270: the native portmap status line rendered its fault breakdown ONLY
    # inside the busy-port branch, while the Web console had a dedicated
    # `else if (faults > 0)`. A relay that swallowed completion/loop/re-arm
    # failures without also failing a bind therefore said "forwarding is live"
    # on the desktop page and reported the faults in the browser. No gate
    # looked at BRANCH STRUCTURE - dashboard_parity compares the counters
    # inside a tile, not the conditions that choose a status line.
    add_test(NAME portmap_status_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-portmap-status-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P275: /api/status publishes three "the writer is PAUSED" flags
    # (dhcp.persistence_paused, dhcp6.persistence_paused, rules.persist_blocked).
    # A paused writer never attempts a write, so persist_failures stays 0 while
    # nothing on disk matches memory. The Web console read all three; the native
    # pages read only the counters, so a paused store rendered as saved.
    add_test(NAME persistence_paused_parity COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-persistence-paused-parity.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P276: /api/dhcp6/leases has published `iaid` since the endpoint existed and
    # NEITHER console rendered it, even though the DHCPv6 lease map is keyed by
    # (DUID, IAID) - one client legitimately holds one address per IAID, so the
    # lease table showed several rows that read identically.
    #
    # stats_surface_coverage only parses the /api/status handler, so every other
    # GET route published keys with no coverage gate at all. This one covers all
    # of them, with an explicit, reasoned exemption list for the keys that are
    # deliberately publish-only.
    add_test(NAME route_key_consumption COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-route-key-consumption.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # P387: the minimize state has to come from WM_SIZE/wparam, but WndProc is
    # private and a headless test cannot deliver a real WM_SIZE. The answer is
    # to extract the case body (HandleSizeMessage) and have BOTH the case and a
    # test seam call it. The seam must DELEGATE, not re-implement: measured, a
    # re-implementing seam kept the test green after the whole SIZE_MINIMIZED
    # branch was deleted from the case. Only a static gate can see the case's
    # call site.
    add_test(NAME wm_size_shared_body COMMAND ${VGWW_NODE_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-wm-size-shared-body.mjs ${CMAKE_CURRENT_SOURCE_DIR})

    # The built-in installer (src/driver/installer.cpp) resolves the ndisrd
    # payload from the vgww.exe directory; fail if the build did not place
    # ndisrd.sys / ndisrd_lwf.inf / ndisrd.cat next to the executable.
    add_test(NAME driver_payload
        COMMAND ${CMAKE_COMMAND}
            -DPAYLOAD_DIR=$<TARGET_FILE_DIR:vgww>
            -P ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-driver-payload.cmake)

    # batch210: a registered test can be deleted and nothing notices - ctest
    # then reports "34 tests, 100% passed", which is indistinguishable from a
    # healthy run. That is the same disease batch209 fixed one level down (a
    # JS gate printing a smaller case count and exiting 0), so it gets the
    # same treatment here: a FLOOR on the number of registered tests.
    #
    # CMake 3.20 exposes the directory's tests as a property, so this is a
    # configure-time check: dropping an add_test() line fails configuration
    # instead of quietly shrinking the suite. Raise the number when adding
    # tests; a deliberate removal lowers it in the same commit, which is what
    # makes the removal reviewable.
    get_property(vgww_registered_tests DIRECTORY PROPERTY TESTS)
    list(LENGTH vgww_registered_tests vgww_test_count)
    set(VGWW_MIN_TESTS 60)
    if(vgww_test_count LESS VGWW_MIN_TESTS)
        message(FATAL_ERROR
            "Only ${vgww_test_count} test(s) are registered, but at least ${VGWW_MIN_TESTS} are required. "
            "A test registration was removed (or lost during an edit). Restore it, or - if the "
            "removal is intentional - lower VGWW_MIN_TESTS in the same commit so it is reviewed.")
    endif()
endif()






