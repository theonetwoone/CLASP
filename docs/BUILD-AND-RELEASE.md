# Build and Release

## Requirements

- Windows 10/11 x64 (primary target)
- Node.js 20+
- npm
- Optional project toolchains: Rust/rustup, Python, .NET, Go, Java, Docker

## Install dependencies

```powershell
npm ci
```

## Build

```powershell
npm run build
```

This runs:

1. TypeScript compilation into `dist/`
2. Windows desktop helper build
3. build provenance generation

## Compile the installer

```powershell
npm run dist
```

Outputs:

- `release/CLASP Setup 0.2.0.exe`
- `release/CLASP Setup 0.2.0.exe.blockmap`
- `release/win-unpacked/CLASP.exe`

`npm run dist` also installs shell/context-menu integration for the current user.

## Update an installed development copy

```powershell
npm run sync:installed
```

This copies the current build into the local installed app location without
reinstalling. It is for development only.

## Verification before release

```powershell
node_modules/electron/dist/electron.exe --no-sandbox --disable-gpu dist/scripts/ide-shot.js
```

Expected harness result for this snapshot: **86 PASS Ã‚Â· 0 FAIL Ã‚Â· 0 WARN**.

Run all check suites:

```powershell
Get-ChildItem dist/scripts -Filter "checks-*.js" | ForEach-Object {
  node $_.FullName
  if ($LASTEXITCODE -ne 0) { throw "check failed: $($_.Name)" }
}
```

Expected for this snapshot: **66 suites, 0 failures**.

Capture release screenshots:

```powershell
node_modules/electron/dist/electron.exe --no-sandbox --disable-gpu dist/scripts/marketing-shots.js
node_modules/electron/dist/electron.exe --no-sandbox --disable-gpu dist/scripts/marketing-hero.js
```

Outputs go to `test-artifacts/marketing/`.

## Headless sidecar

The engine release bundle is built from the compiled engine plus production deps:

```bash
# stage with package.json/package-lock.json, then
npm install --omit=dev --ignore-scripts
mkdir -p dist
cp -r ../dist/server ../dist/core ../dist/main dist/
tar -czf clasp-sidecar-0.2.0.tar.gz .
```

The bundle is attached to the GitHub Release as `clasp-sidecar-0.2.0.tar.gz`.

Running it manually is still supported for debugging:

```bash
node dist/server/headless-server.js --root /path/to/project --port 8765
```

Omit `--trusted` to require per-tool approvals. The sidecar binds loopback only.

## Publishing to GitHub

The release repository is curated separately from the development workspace.

- Commit source, docs, screenshots and installer metadata.
- The installer (`CLASP Setup 0.2.0.exe`) is **not committed** because GitHub
  rejects files above its 100 MB per-file limit.
- Upload the installer as a GitHub Release asset.

Typical flow:

```powershell
git add .
git commit -m "CLASP 0.2.0 release"
git remote add origin https://github.com/theonetwoone/CLASP.git
git push -u origin main
gh release create v0.2.0 "installer/CLASP Setup 0.2.0.exe" `
  --title "CLASP 0.2.0" `
  --notes "Source, documentation and compiled Windows installer."
```

Do not point the development workspace at this repository. The release
repository is intentionally separate so active CLASP sessions and local state are
not reset.

## Repository curation rules

Committed:

- source under `src/`
- build/launch scripts under `scripts/`
- assets and native helper sources
- curated documentation and real screenshots
- package manifests and lockfile
- license

Not committed:

- `node_modules/`
- `dist/`, `dist-lead/`
- `release/`
- `test-artifacts/`
- `benchmark-runs/`
- `.clasp/`
- temporary/probe logs
- the large installer binary (release asset instead)

Older plans, audits and abstraction papers are intentionally not part of the
release documentation. The current method document describes the implemented
system; history belongs to development, not the product README.

