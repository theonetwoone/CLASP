# Build the Windows RTX 4090 worker

Use this source build to produce the QWEngine text backend, the Clasped Vision worker and their native hosts for Windows x64, CUDA architecture 89. It runs from the `clasped` directory of a source checkout. Keep `build`, `CLASP-Runtime` and `Clasped-Vision` together.

The build downloads the pinned QWEngine source and a private Windows compiler toolchain. It leaves the host CUDA installation unchanged. Model files, the inference Python environment and GPU measurements are separate from this build.

## Prerequisites

- Windows x64 with 64-bit PowerShell, Git for Windows and a 64-bit Python 3.11 or newer with `venv` and pip. Python 3.12 is the reference version.
- [Visual Studio 2022 Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022) with Desktop development with C++, MSVC v143 x64 and a Windows SDK. The reference MSVC compiler reported 19.44.35222.0.
- A short writable source path and several GB of temporary space. The ten [pinned wheels](toolchain.txt) total 618,568,447 bytes before unpacking. The CUDA compiler is 13.4.92, cuBLAS is 13.8.0.4, CMake is 4.4.4 and Ninja is 1.13.2.
- For inference, an RTX 4090, a compatible NVIDIA driver, the [Microsoft x64 Visual C++ runtime](https://aka.ms/vs/17/release/vc_redist.x64.exe), the encoder environment and a configured model. The mapped vision worker targets Qwen4 35B A3B NVFP4 with DFlash2, FP8 dense weights, K8V8 and a single pass.

## Build and install

Use a fresh source copy or stop workers using it. The build writes into the checkout and replaces the locally built workers and desktop pin. Run the following in a new 64-bit PowerShell process from `clasped`.

```powershell
.\build\build.ps1 -Jobs 4
```

If several Python versions are installed, point `-Python` to a specific interpreter. The script finds Visual Studio 2022 through vswhere. It creates a private virtual environment under `CLASP-Runtime\engines\qwengine\.toolchain` and installs hash-checked binary wheels. It derives cuBLAS import libraries from the local DLL exports. The generated engine folder also contains the three local CUDA dependencies used by the workers. Keep those dependencies out of redistributable archives.

The build installs these files relative to `clasped`.

| Path | Purpose |
|---|---|
| `CLASP-Runtime/native/clasp-host.exe` | Native dispatcher for the text worker |
| `CLASP-Runtime/engines/qwengine/build/apps/clasp-qwengine.dll` | Loopback text backend |
| `Clasped-Vision/local/clasp-vision.exe` and `clasp-vision.dll` | Standalone vision host and elastic worker |
| `Clasped-Vision/local/desktop.json` | SHA-256 integrity record for the vision host, DLL and encoder |

The final step calls `clasp_vision.write_pin()` in the runtime directory, reads back the pin and verifies all three hashes. It does not start a server or run inference. Confirm the application sees the resulting files after adding a model and the separate runtime dependencies.

## Source verification and offline builds

The following check fetches [QWEngine c1a62a3](https://github.com/satellitedown/qwengine/tree/c1a62a3a3608133bd67b91aabde4379273b08288), verifies its Git tree, checks the included notices, applies the three [mapped-worker patches](mapped) and exercises the vision and elastic transformations in a temporary directory. This check needs Git and Python only.

```powershell
python -B -X utf8 .\build\prepare.py check
```

For offline use, prepare a Git checkout containing that exact commit and a Windows x64 wheel directory on an online machine. The following commands run from `clasped`. Transfer both directories intact, including the hidden Git metadata.

```powershell
git init .\qw-source
git -C .\qw-source fetch --no-tags --depth=1 https://github.com/satellitedown/qwengine.git c1a62a3a3608133bd67b91aabde4379273b08288
git -C .\qw-source checkout --detach FETCH_HEAD
python -m pip download --only-binary=:all: --require-hashes --dest .\wheels -r .\build\toolchain.txt
```

Then run the offline check and build on the target machine.

```powershell
python -B -X utf8 .\build\prepare.py check --source .\qw-source
.\build\build.ps1 -QwSource .\qw-source -Wheelhouse .\wheels -Jobs 4
```

## Source and build integrity

- `prepare.py source` fetches only the pinned Git object in a temporary checkout. It writes the upstream source with consistent Windows line endings to `CLASP-Runtime/engines/qwengine`. Locally changed source files cause an error. Preserve those edits and rebuild in a fresh source copy.
- The [CMake overlay](clasp-native/overlay.cmake) adds the [CLASP ABI](clasp-native/entry.cpp) to the original static libraries. The three mapped patches produce separately hashed C++ sources under `Clasped-Lab/offload/local`. A separate Lab project is unnecessary.
- `prepare.py inputs` records SHA-256 hashes of the 26 local build inputs. The visual rotary objects compile from `Clasped-Vision/rope`. The `--elastic` linker verifies the recorded inputs and uses the patched engine, runtime, weights, state, frontend and rotary paths.
- Compiler output may vary with SDK, compiler revision and build path. Source pins establish the upstream version. The local hashes detect unexpected changes between steps and cannot authenticate a downloaded archive.
- If the build runs out of memory, retry with `-Jobs 2`. If files are locked, close workers using that checkout. After moving a compiled checkout, rebuild from a fresh source directory because CMake and Python virtual environments record absolute paths.

Read [third-party notices](THIRD_PARTY_NOTICES.md) alongside the [retained licenses](licenses/qwengine).

## Windows desktop payload

From the CLASP repository root on Windows, use Python 3.12 x64 and a clean native worker build. The output path must be new.

```powershell
py -3.12 clasped/package_runtime.py C:\Build\Clasped C:\Build\clasped-runtime.zip --desktop
```

The build obtains the [CPython 3.12.10 NuGet package](https://www.nuget.org/packages/python/3.12.10) and the [pinned controller wheels](wheels.lock.txt). For a cached build pass `--python-package C:\Cache\python.3.12.10.nupkg --wheels C:\Cache\wheels`. The Windows desktop builder accepts the same paths through CLASPED_PYTHON_PACKAGE and CLASPED_WHEELS. Set CLASPED_WORKER_ROOT to the native build root containing CLASP-Runtime and Clasped-Vision. Both build paths verify SHA-256 digests and exclude weights, registered profiles and private virtual environments.

With the desktop archive extracted to an isolated directory, run the following there to check the private interpreter and controller with no global Python, network access, model or GPU required.

```powershell
.\python\python.exe -I -u -B setup_runtime.py bootstrap
Push-Location CLASP-Runtime
'not-installed' | .\.venv\Scripts\python.exe -I -u desktop_bridge.py
Pop-Location
```

The controller should request an installed profile and exit on EOF. This test needs loopback port 18084 free. The bootstrap creates no profile. The GUI runs `setup_runtime.py register` or `setup_runtime.py install` with exactly one model key, an absolute `--directory` and explicit `--yes` after review. Progress lines beginning with `CLASP_PROGRESS ` contain a JSON phase, file and optional byte counts. Only a successful process exit confirms completion. Never move an extracted virtual environment between machines or installation paths.

Omit `--desktop` for the standalone ZIP with Tk launchers. That separate build expects a system installation of Python 3.12 with Tk.
