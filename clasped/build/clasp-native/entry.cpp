// CLASP ABI for the unmodified qwengine native libraries. No process signal handlers.
// argv follows qwengine-serve including an ignored element 0. Keep the module loaded
// until every invocation of qwengine_run has returned and all callers have joined.
#include "serve/app_support.h"
#include "serve/generation_service.h"
#include "serve/http_server.h"
#include "serve/serve_options.h"

#include <cstdio>
#include <exception>
#include <mutex>
#include <stdexcept>

#define CLASP_ABI extern "C" __declspec(dllexport)

namespace {
using namespace qwengine::serve;
thread_local char failure[2048]{};
std::mutex gate;
bool active = false;
bool cancelled = false;
HttpServer* current = nullptr;  // borrowed only while gate is held

int fail(const char* msg, int code = 1) noexcept {
    std::snprintf(failure, sizeof(failure), "%s", msg);
    return code;
}

ServeOptions options_for(int argc, char** argv) {
    if (!argv || argc < 1 || argc > 512) throw std::invalid_argument("invalid argv");
    for (int i = 0; i < argc; ++i) {
        if (!argv[i]) throw std::invalid_argument("null argument");
    }
    auto opts = parse_serve_options(argc, argv);
    if (opts.help_requested) throw std::invalid_argument("use qwengine-serve --help for CLI flags");
    if (opts.host != "127.0.0.1" || opts.enable_cors)
        throw std::invalid_argument("CLASP requires 127.0.0.1 with CORS disabled");
    return opts;
}

struct RunLease {
    RunLease() {
        std::lock_guard lock(gate);
        if (!active) {
            active = acquired = true;
            cancelled = false;
        }
    }
    ~RunLease() {
        if (acquired) {
            std::lock_guard lock(gate);
            active = false;
        }
    }
    bool acquired = false;
};

struct BoundSocket {
    HttpServer& server;
    ~BoundSocket() {
        std::lock_guard lock(gate);
        current = nullptr;
        server.stop(); // also closes the bound socket if loading or warmup failed
    }
    bool stopped() const {
        std::lock_guard lock(gate);
        return cancelled;
    }
};
}

CLASP_ABI const char* qwengine_error() noexcept { return failure; }

CLASP_ABI int qwengine_running() noexcept {
    std::lock_guard lock(gate);
    return active ? 1 : 0;
}

CLASP_ABI int qwengine_stop() noexcept {
    std::lock_guard lock(gate);
    if (!active) return 0;
    cancelled = true;
    if (current) current->stop();
    return 1;
}

CLASP_ABI int qwengine_check(int argc, char** argv) noexcept {
    failure[0] = 0;
    try {
        (void)options_for(argc, argv);
        return 0;
    } catch (const std::exception& e) { return fail(e.what()); }
    catch (...) { return fail("unknown option error"); }
}

CLASP_ABI int qwengine_run(int argc, char** argv) noexcept {
    failure[0] = 0;
    try {
        RunLease run;
        if (!run.acquired) return fail("qwengine is already running", 3);
        auto opts = options_for(argc, argv);
        auto logger = make_logger("clasp-qwengine", opts.log_level);
        HttpServer server(opts, logger);
        {
            std::lock_guard lock(gate);
            if (cancelled) return 0;
            if (!server.bind()) return fail("cannot bind requested CLASP loopback port");
            current = &server;
        }
        BoundSocket socket{server};
        if (socket.stopped()) return 0;
        GenerationService service(opts);
        if (socket.stopped()) return 0;
        service.warmup();
        if (socket.stopped()) return 0;
        server.attach(service);
        if (!server.listen() && !socket.stopped()) return fail("qwengine listener stopped unexpectedly");
        return 0;
    } catch (const qwengine::StartupError& e) { return fail(e.what(), 2); }
    catch (const std::exception& e) { return fail(e.what()); }
    catch (...) { return fail("unknown native qwengine failure"); }
}
