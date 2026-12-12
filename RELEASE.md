# CLASP 0.3.0 release

Curated source + documentation repository for the Windows build.

- `README.md` — product overview and actual build screenshots
- `CHANGELOG.md` — what changed in 0.3.0
- `docs/METHOD-AND-FEATURES.md` — method and implemented capabilities
- `docs/ARCHITECTURE.md` — component architecture
- `docs/MODEL-MANAGER.md` — local model manager, embeddings, and portable profile
- `docs/BUILD-AND-RELEASE.md` — build and publication
- `docs/SECURITY-AND-LIMITATIONS.md` — guardrails and limits
- `LICENSE` — proprietary, non-commercial evaluation license (includes capsule /
  abstraction protection)

Installer: `CLASP Setup 0.3.0.exe`, GitHub Release asset. The NSIS installer
detects an existing CLASP installation and updates it in place; fresh installs
get the normal directory/optional-components flow.

Build: `npm ci && npm run build && npm run dist`.

0.3.0 adds automatic update-vs-fresh installer detection, a user-toggleable
GitHub Releases update checker with an in-app notice and easy update path, a
simpler Essentials settings mode, the Model Manager download center, encrypted
Hugging Face token handling, local embedding detection/selection, a refreshed
2026-12 model catalog, and expanded license protection for CLASP's capsule and
abstraction architecture.

License is proprietary/source-available. No commercial use, resale,
redistribution, rebranding, or passing the harness off as your own. The license
also prohibits extracting the capsule/abstraction architecture and prohibits
using CLASP or its outputs for model training/distillation.