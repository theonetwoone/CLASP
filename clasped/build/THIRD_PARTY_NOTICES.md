# Clasped Windows worker notices

The CLASP application and its original build tooling are separate from the third-party components identified below. Each upstream component retains its own terms. Keep this file and the adjacent `licenses` directory together in both the source distribution and Windows worker archives.

## QWEngine

The text worker `clasp-qwengine.dll` and the modified `clasp-vision.dll` use [QWEngine at c1a62a3a3608133bd67b91aabde4379273b08288](https://github.com/satellitedown/qwengine/tree/c1a62a3a3608133bd67b91aabde4379273b08288). The source is available under the [Apache License 2.0](licenses/qwengine/LICENSE). Its [original NOTICE](licenses/qwengine/NOTICE) credits QWEngine, fngine, ingine, Cinference and NInfer.

Clasped changes to that revision include a loopback-only Windows ABI and host, aligned prefix snapshots, mapped expert layers, request-dependent KV and expert placement, vision-token handling, feature injection and per-image rotary positions. The text DLL links the upstream engine with the CLASP ABI. The vision DLL links replacement translation units ahead of the stock static libraries. The generated engine, weights, runtime and state sources identify changes, and the original source headers remain present.

## Dependencies inside QWEngine

| Component | Attribution and included terms |
|---|---|
| cpp-httplib | Copyright (c) 2017 yhirose. [MIT license](licenses/qwengine/third_party/cpp-httplib/LICENSE) |
| llama-jinja | Copyright (c) 2023–2026 The ggml authors. [MIT license](licenses/qwengine/third_party/llama-jinja/LICENSE) and [Unicode License v3](licenses/qwengine/third_party/llama-jinja/UNICODE-LICENSE) |
| nlohmann/json | Copyright (c) 2013–2025 Niels Lohmann. [MIT license](licenses/qwengine/third_party/nlohmann/LICENSE.MIT) |
| spdlog | Copyright (c) 2016–present Gabi Melman and spdlog contributors. [MIT license](licenses/qwengine/third_party/spdlog/LICENSE) |
| fmt | Copyright (c) 2012–present Victor Zverovich. [License and optional exception](licenses/qwengine/third_party/spdlog/fmt-LICENSE.txt) from the bundled formatting header |
| utf8proc | Public Software Group, Steven G. Johnson, Jiahao Chen, Tony Kelman, Jonas Fonseca, other contributors and Unicode data providers. [License and Unicode notices](licenses/qwengine/third_party/utf8proc/LICENSE.md) |

## Desktop controller

The CLASP desktop payload redistributes [CPython 3.12.10 x64](https://www.nuget.org/packages/python/3.12.10) from the Python Software Foundation, retaining the third-party terms in `python/LICENSE.txt` and pip's included license. [Pinned Windows wheels](wheels.lock.txt) under `wheels/` carry their own metadata and upstream licenses. The [Apache 2.0 license for safetensors](licenses/safetensors.LICENSE) accompanies the safetensors wheel. Source and release information are available from the corresponding projects on [PyPI](https://pypi.org/). The separate standalone build uses a user-installed Python.

## Components installed separately

The local build obtains NVIDIA CUDA and cuBLAS components from their Windows wheels. The [CUDA Toolkit agreement](https://docs.nvidia.com/cuda/eula/index.html) and license files inside the installed packages describe their terms. Microsoft Visual Studio Build Tools, its SDK and the [Visual C++ runtime](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist) come from Microsoft. Git, Python, CMake and Ninja are build tools. Model checkpoints, tokenizers, optional adapters, the DFlash2 drafter and separate Python runtime packages are obtained independently and retain their own licenses. The source build does not download model data.
