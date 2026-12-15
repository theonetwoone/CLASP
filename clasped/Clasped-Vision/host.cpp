// Modified for Clasped Lab checkpoint experiments, 2026-12-15.
// CLASP Qwen4 native execution host. Use one worker lifetime per model.
// CUDA libraries, signal handlers and ggml's global registry are process-global.
// The controller stays alive across swaps. A worker cannot access an old KV allocation.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <filesystem>
#include <string>
#include <cstdio>
#include <vector>
using Entry = int (__cdecl *)(int,char**);
using Ninfer = int (__cdecl *)(const char*,int,char**);
namespace fs = std::filesystem;
static std::string utf8(const wchar_t* s) {
    std::string out(WideCharToMultiByte(CP_UTF8,0,s,-1,nullptr,0,nullptr,nullptr),0);
    WideCharToMultiByte(CP_UTF8,0,s,-1,out.data(),int(out.size()),nullptr,nullptr);
    out.pop_back();
    return out;
}
static int fail(const char* msg) {
    fprintf(stderr,"CLASP host: %s (%lu)\n",msg,GetLastError());
    return 125;
}
int wmain(int argc, wchar_t** argv) {
    if (argc < 4) return fail("expected backend, directory and flags");
    const auto kind=utf8(argv[1]);
    const bool n=kind=="ninfer", q=kind=="qwengine";
    if (!n && !q && kind!="llama") return fail("unknown backend");
    const fs::path dir=fs::canonical(argv[2]);
    auto lib=dir/(n?L"ninfer-runtime.dll":q?L"clasp-qwengine.dll":L"llama-server-impl.dll");
    if (!q) return fail("expected QWEngine");
    lib=fs::canonical(fs::path(argv[0])).parent_path()/L"lab-qwengine.dll";
    SetErrorMode(SEM_FAILCRITICALERRORS|SEM_NOGPFAULTERRORBOX);
    if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32|LOAD_LIBRARY_SEARCH_USER_DIRS) ||
        !AddDllDirectory(dir.c_str()) || !SetCurrentDirectoryW(dir.c_str())) return fail("library directory");
    HMODULE h=LoadLibraryExW(lib.c_str(),nullptr,LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR|LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!h) return fail("load native backend");
    std::vector<std::string> opts{n?"ninfer-serve":q?"qwengine-serve":"llama-server"};
    for (int i=3;i<argc;++i) opts.push_back(utf8(argv[i]));
    std::vector<char*> args;
    for (auto& s : opts) args.push_back(s.data());
    args.push_back(nullptr);
    const auto entry=GetProcAddress(h,n?"ninfer_backend_main_v1":q?"qwengine_run":"?llama_server@@YAHHPEAPEAD@Z");
    if (!entry) return fail("incompatible backend ABI");
    if (n) return reinterpret_cast<Ninfer>(entry)("ninfer-serve",int(opts.size()),args.data());
    const int result=reinterpret_cast<Entry>(entry)(int(opts.size()),args.data());
    if (q && result) {
        auto error=GetProcAddress(h,"qwengine_error");
        if (error) fprintf(stderr,"QWEngine: %s\n",reinterpret_cast<const char* (__cdecl*)()>(error)());
    }
    return result;
}
