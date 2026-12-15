# Building and releasing CLASP 0.4.0

This guide covers the Windows x64 desktop installer and the optional Clasped ZIP. See [installation and upgrade notes](../RELEASE.md) for the user workflow. Publication instructions are for authorized release maintainers under the [project license](../LICENSE).

## Desktop requirements

- Windows 10 or 11 x64, Windows PowerShell, Git, npm and Node.js 22.3 or later. Use a supported Node release that satisfies the lockfile. The offline blind review script uses the built-in CRC32 implementation.
- The x64 .NET Framework C# compiler, WPF and UI Automation assemblies. The helper build looks for `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. It reports missing prerequisites without installing them.
- A clean, writable checkout. Keep release work separate from the installed application and personal workspaces. Dependency and first-time packaging downloads require network access unless the build cache has been prepared.

## Compile and package

Run these commands from the repository root in PowerShell.

```powershell
npm ci
npm run build
```

The build compiles TypeScript, builds the Windows desktop and MCP process helpers, and writes `dist/build-provenance.json`. Check the package version, source hashes and provider hashes. A checkout with Git metadata also records the current commit. A generated source archive may report an unavailable revision.

| Command | Result |
| --- | --- |
| `npm run pack` | Rebuilds and produces an unpacked Electron app for inspection. |
| `npm run dist` | Rebuilds and packages the Windows installer and unpacked app. |
| `npm run sync:installed` | Explicit developer operation that writes to an installed development copy and can refresh shortcuts. |
| `npm run shortcut` or `npm run install:shell` | Explicit operations that change shell integration. |

**Packaging leaves the installed app and shell alone.** Both packaging commands use `--publish never`. Running the installer is a separate action that can register shortcuts, folder menus and the CLI for the current Windows user.

```powershell
npm run dist
Get-ChildItem -LiteralPath .\release
```

Expect `release\CLASP Setup 0.4.0.exe`, an accompanying blockmap where generated and `release\win-unpacked\CLASP.exe`. Use the dotted asset name below for the GitHub installer. Preserve the generated executable bytes. Only the installer and the optional runtime ZIP are needed for the user workflows documented here.

## Test the tagged inputs

After compiling, run focused regression checks from the repository root. The following are standalone entry points. Some other modules in `dist/scripts` only export functions, so launching every JavaScript file and counting clean exits can overstate coverage.

```powershell
$checks = @(
  'check-local-stream-recovery', 'checks-native-prefix', 'checks-mcp-routing',
  'check-active-recall', 'check-receiver-fingerprint', 'checks-git-baseline',
  'checks-design-transfer', 'check-blind-review'
)
foreach ($check in $checks) {
  node ".\dist\scripts\$check.js"
  if ($LASTEXITCODE -ne 0) { throw "Failed $check" }
}
& .\node_modules\electron\dist\electron.exe .\scripts\check-settings.cjs
if ($LASTEXITCODE -ne 0) { throw 'Settings checks failed' }
```

The settings check drives the renderer using simulated RPC responses and writes a disposable profile and report under `tmp`. The Git baseline check needs Git for local fixtures. Use `npm run check:contracts` and `npm run check:ingest` for broader coverage. Record failures and prerequisites separately from live model tests. A protocol fixture cannot establish provider availability or model quality.

For a paired visual benchmark, run the following against two compatible prepared trials. The output folder must be new.

```powershell
node .\dist\scripts\blind-review.js --left .\trial-a --right .\trial-b --out .\review-output
```

Keep `private/key.json` with the operator. Inspect screenshots for sensitive content before sharing `review.html`. The tool removes ancillary image metadata but cannot remove private text visible in a screenshot.

For a local headless smoke test, use a disposable project and the normal approval flow.

```powershell
npm run sidecar -- --root .\sample-project --host 127.0.0.1 --port 8765
```

Leave `--trusted` off when testing approvals. The sidecar is independent of the Clasped inference worker.

## Check the installer in an isolated Windows account

1. Record the current user PATH, existing CLASP registration and shortcut targets. Build the installer and confirm that packaging did not change them.
2. Exercise a fresh install and an in-place update from 0.3.0. Check a path containing spaces, an unrelated file in the install directory and a customized design-source JSON. Open Chat, IDE, Image Studio and Preview. Check `clasp --help` in a new terminal.
3. Inspect `.clasp-installed.json` and the timestamped recovery directory under `.clasp-upgrades`. Verify that a custom design-source file remains active and that the incoming default is available for comparison. Check interrupted installation and locked-file behavior before publishing.
4. Uninstall the test installation and verify that unrelated files, changed user files, projects and user configuration remain. Confirm removal of the installer-owned CLI entry and shell registration. Preserve recovery copies until the update has been checked.

## Build the optional Clasped ZIP

The desktop package does not compile or install the Qwen4 native workers. Start from the same commit, in a clean source tree. Use Windows x64, Python 3.12 x64, Visual Studio 2022 C++ Build Tools, a Windows SDK and Git. Follow the [native build guide](../clasped/build/README.md) for pinned QWEngine sources, wheel hashes and the optional offline inputs.

```powershell
Set-Location .\clasped
.\build\build.ps1 -Jobs 4
python -I -B .\CLASP-Runtime\get_models.py list
python -I -B .\package_runtime.py . ..\Clasped-0.4.0-windows-x64.zip
```

The native build targets Ada SM89. The reference launcher requires an RTX 4090 for inference. Rebuilding the workers does not download the models. For numerical image tests, use the [encoder test](../clasped/Clasped-Vision/encoder/test_encode.py) with the matching checkpoint and local Python dependencies. Set `CLASP_TEST_QWEN4` to the checkpoint directory.

Stage a clean distribution with the launcher scripts, model installer and lock, native hosts and workers, matching worker integrity record, encoder and required notices. Preserve the sibling layout of `CLASP-Runtime` and `Clasped-Vision`. The archive must extract with `Setup.cmd` and `Clasped.cmd` together at the runtime root. Check the [third-party notices](../clasped/build/THIRD_PARTY_NOTICES.md) and [model guide](../clasped/CLASP-Runtime/MODELS.md).

Start with an empty `profiles.json` object. Exclude live profiles, the `.configured` marker, virtual environments, compiler tools, local CUDA DLLs, model files, working trees, logs and benchmark prompts. Setup obtains the selected dependencies separately. Verify a fresh extraction with a normal user account and test the desktop picker after registration. Test the short-to-long transition, image input after a long turn, a tool call and release back to the saved provider. Capture the prompt length and cold or warm state with any speed result.

## Publish the GitHub release

Use the repository’s reviewed release commit and the tag **`v0.4.0`**. Confirm that `package.json`, the lockfile, the changelog heading, the installer metadata and the runtime setup agree. Exclude local paths, private prompts, credentials, workspaces, compiled outputs, models and installer binaries from the source commit.

Prepare a draft release in [the CLASP repository](https://github.com/theonetwoone/CLASP/releases). Copy the installer under its exact public name and inspect the checksums in a clean release staging directory. In this example the runtime ZIP is already staged under `release` and PowerShell is back at the repository root.

```powershell
Copy-Item -LiteralPath '.\release\CLASP Setup 0.4.0.exe' -Destination '.\release\CLASP.Setup.0.4.0.exe'
$assets = @('.\release\CLASP.Setup.0.4.0.exe', '.\release\Clasped-0.4.0-windows-x64.zip')
Get-FileHash -LiteralPath $assets -Algorithm SHA256
```

Attach both files to the release. Use the 0.4.0 section of [CHANGELOG.md](../CHANGELOG.md) as release notes. The updater expects the exact name `CLASP.Setup.0.4.0.exe`, the matching tag in its GitHub download URL, a positive size up to 1 GiB and GitHub’s SHA-256 asset digest. A separate checksum file alone cannot satisfy that check.

Compare uploaded sizes and digests against the local artifacts. Publish the release as a stable release after the checks pass. Confirm that GitHub exposes it through the latest-release endpoint and test update discovery from an older installed build. Keep the release assets separate from GitHub’s generated source archives.

