# CLASP 0.2.0 release

Curated source + documentation repository for the Windows build.

- `README.md` — product overview and actual build screenshots
- `CHANGELOG.md` — what changed in 0.2.0
- `docs/METHOD-AND-FEATURES.md` — method and implemented capabilities
- `docs/ARCHITECTURE.md` — component architecture
- `docs/MODEL-MANAGER.md` — local model manager and portable profile
- `docs/BUILD-AND-RELEASE.md` — build and publication
- `docs/SECURITY-AND-LIMITATIONS.md` — guardrails and limits
- `LICENSE` — proprietary, non-commercial evaluation license

Installer: `CLASP Setup 0.2.0.exe`, GitHub Release asset.

Build: `npm ci && npm run build && npm run dist`.

0.2.0 adds the NInfer local provider, NInfer quick start and auto-start, live
NInfer telemetry, durable run scratchpads, stronger context recovery, and
actionable finish-evidence rejections. llama.cpp remains the default local
runtime on port 8080; NInfer uses port 8090 and requires user-provided NInfer
engine and `.ninfer` packs.

License is proprietary/source-available. No commercial use, resale,
redistribution, rebranding or passing the harness off as your own.
