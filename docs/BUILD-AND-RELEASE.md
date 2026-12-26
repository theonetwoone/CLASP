# Building and releasing CLASP 0.4.11

This guide covers the Windows x64 desktop installer and the optional Clasped ZIP. See [installation and upgrade notes](../RELEASE.md) for the user workflow. Publication instructions are for authorized release maintainers under the [project license](../LICENSE).

## Desktop requirements

- Windows 10 or 11 x64, Windows PowerShell, Git, npm and Node.js 22.3 or later. Use a supported Node release that satisfies the lockfile. The offline blind review script uses the built-in CRC32 implementation.
- The .NET 10 SDK and Windows x64 runtime packs for CLASP Link. With an empty NuGet cache, run `./phone-link/Publish.ps1 -AllowNuGet` once in PowerShell before building offline.
- The x64 .NET Framework C# compiler, WPF and UI Automation assemblies. The helper build looks for `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. It reports missing prerequisites without installing them.
- A clean, writable Git checkout with its `.git` metadata. The Clasped packer collects tracked source paths with `git ls-files`. Use a short path outside the installation and personal workspaces. GitHub’s generated source archives omit the metadata.
- For packaging, Python 3.12 x64 with the Windows launcher (`py.exe -3.12`), pip and venv. The packaged desktop app supplies Python to end users.
- For the native workers, Visual Studio 2022 Build Tools with Desktop development with C++, MSVC v143 x64, a Windows SDK and several GB of temporary space. See the [native build guide](../clasped/build/README.md) for pinned QWEngine sources, CUDA wheels, build flags and offline inputs. Inference on the reference configuration uses one RTX 4090. You can package the app without starting a GPU worker or downloading a model.

## Compile and package

Run these commands from the repository root in PowerShell.

```powershell
npm ci
npm run build
```

The build compiles TypeScript, builds the Windows desktop, updater and MCP process helpers, and writes `dist/build-provenance.json`. Check the package version, Git revision, source hashes and provider hashes.

Both Windows packaging commands require the Clasped workers. Run this once for the current release commit, in a new 64-bit PowerShell process.

```powershell
$python = py.exe -3.12 -c "import sys; print(sys.executable)"
if ($LASTEXITCODE -ne 0) { throw 'Python 3.12 is required' }
powershell.exe -NoProfile -File .\clasped\build\build.ps1 -Python $python -Jobs 4
if ($LASTEXITCODE -ne 0) { throw 'Clasped worker build failed' }
```

If you already have a verified worker build from the same commit, set `$env:CLASPED_WORKER_ROOT` to the absolute directory containing its sibling `CLASP-Runtime` and `Clasped-Vision` directories instead. The default is the checkout’s `clasped` directory. The packaging hook reads the encoder and worker hashes, fetches the pinned CPython 3.12.10 NuGet package and controller wheels, then writes `build/desktop/clasped-runtime.zip` and its catalog and digest in `dist/core/integrations/clasped-bundle.json`. For cached controller inputs, set `CLASPED_PYTHON_PACKAGE` to the verified NuGet file and `CLASPED_WHEELS` to the wheel directory. These inputs are independent of the native compiler toolchain.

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

Expect `release\CLASP Setup 0.4.11.exe`, an accompanying blockmap where generated and `release\win-unpacked\CLASP.exe`. Verify that `release\win-unpacked\resources\clasped-runtime.zip` matches the desktop bundle digest. The installer includes this kit. The standalone ZIP below has a different layout and its own launcher.

## Test the tagged inputs

After compiling, run focused regression checks from the repository root. The following are standalone entry points. Some other modules in `dist/scripts` only export functions, so launching every JavaScript file and counting clean exits can overstate coverage.

```powershell
$checks = @(
  'check-local-stream-recovery', 'checks-native-prefix', 'checks-mcp-routing',
  'check-active-recall', 'check-receiver-fingerprint', 'checks-git-baseline',
  'checks-design-transfer', 'check-blind-review', 'checks-defensive-review',
  'check-artifact-progress', 'checks-repo-modes'
)
foreach ($check in $checks) {
  node ".\dist\scripts\$check.js"
  if ($LASTEXITCODE -ne 0) { throw "Failed $check" }
}
& .\node_modules\electron\dist\electron.exe .\scripts\check-settings.cjs
if ($LASTEXITCODE -ne 0) { throw 'Settings checks failed' }
```

After packaging, check the desktop setup paths using the actual resources directory. The setup test uses a disposable home. Its missing-model test should report the missing file before the final pass.

```powershell
foreach ($check in 'check-updater','check-updater-ui','check-model-manager','check-model-selection','check-clasped-progress','check-clasped-turns','check-evolve-review') {
  node ".\scripts\$check.cjs"
  if ($LASTEXITCODE -ne 0) { throw "Failed $check" }
}
foreach ($check in 'check-release-artwork','check-clasped-tuning','check-release-install','check-release-evolve') {
  node ".\scripts\$check.cjs"
  if ($LASTEXITCODE -ne 0) { throw "Failed $check" }
}
node .\scripts\check-clasped-setup.cjs .\release\win-unpacked\resources
if ($LASTEXITCODE -ne 0) { throw 'Bundled setup failed' }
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
2. Exercise a fresh install and an in-place update from 0.3.0 and 0.4.0. Check a path containing spaces, an unrelated file in the install directory and a customized design-source JSON. Open Chat, IDE, Image Studio and Preview. Check `clasp --help` in a new terminal. Verify that opening Models starts no downloads. Test **Use files** and **Download** independently and check cancellation.
3. Inspect `.clasp-installed.json` and the timestamped recovery directory under `.clasp-upgrades`. Verify that a custom design-source file remains active and that the incoming default is available for comparison. Check interrupted installation and locked-file behavior before publishing.
4. Uninstall the test installation and verify that unrelated files, changed user files, projects and user configuration remain. Confirm removal of the installer-owned CLI entry and shell registration. Preserve recovery copies until the update has been checked.

## Build the optional Clasped ZIP

Reuse the same native workers as the desktop installer. From the repository root, create a fresh archive with the standalone launchers. The packer refuses to overwrite an existing destination. Standalone users supply Python 3.12 x64 with Tk and the Windows launcher.

```powershell
$worker = if ($env:CLASPED_WORKER_ROOT) { $env:CLASPED_WORKER_ROOT } else { (Resolve-Path .\clasped).Path }
py.exe -3.12 -I -B .\clasped\package_runtime.py $worker .\release\Clasped-0.4.11-windows-x64.zip
if ($LASTEXITCODE -ne 0) { throw 'Standalone archive failed' }
```

The native build targets Ada SM89. The reference launcher requires an RTX 4090 for inference. Rebuilding the workers does not download the models. For numerical image tests, use the [encoder test](../clasped/Clasped-Vision/encoder/test_encode.py) with the matching checkpoint and local Python dependencies. Set `CLASP_TEST_QWEN4` to the checkpoint directory.

Stage a clean distribution with the launcher scripts, model installer and lock, native hosts and workers, matching worker integrity record, encoder and required notices. Preserve the sibling layout of `CLASP-Runtime` and `Clasped-Vision`. The archive must extract with `Setup.cmd` and `Clasped.cmd` together at the runtime root. Check the [third-party notices](../clasped/build/THIRD_PARTY_NOTICES.md) and [model guide](../clasped/CLASP-Runtime/MODELS.md).

Exclude `profiles.json`, the `.configured` marker, virtual environments, compiler tools, local CUDA DLLs, model files, working trees, logs and benchmark prompts. Setup obtains the selected dependencies separately. Verify a fresh extraction with a normal user account and test the desktop picker after registration. Test the short-to-long transition, image input after a long turn, a tool call and release back to the saved provider. Capture the prompt length and cold or warm state with any speed result.

## Publish the GitHub release

Use the repository’s reviewed release commit and the tag **`v0.4.11`**. Confirm that `package.json`, the lockfile, the changelog heading, the installer metadata and the runtime setup agree. Exclude local paths, private prompts, credentials, workspaces, compiled outputs, models and installer binaries from the source commit.

Prepare a draft release in [the CLASP repository](https://github.com/theonetwoone/CLASP/releases). Copy the installer under its exact public name and inspect the checksums in a clean release staging directory. In this example the runtime ZIP is already staged under `release` and PowerShell is back at the repository root.

```powershell
Copy-Item -LiteralPath '.\release\CLASP Setup 0.4.11.exe' -Destination '.\release\CLASP.Setup.0.4.11.exe'
$assets = @('.\release\CLASP.Setup.0.4.11.exe', '.\release\Clasped-0.4.11-windows-x64.zip')
Get-FileHash -LiteralPath $assets -Algorithm SHA256 |
  ForEach-Object { $_.Hash.ToLowerInvariant() + '  ' + [IO.Path]::GetFileName($_.Path) } |
  Set-Content -LiteralPath .\release\SHA256SUMS.txt -Encoding ASCII
```

Attach both packages and `SHA256SUMS.txt` to the release. Summarize the changes since the prior public tag using [RELEASE.md](../RELEASE.md) and [CHANGELOG.md](../CHANGELOG.md). The updater expects the exact name `CLASP.Setup.0.4.11.exe`, the matching tag in its GitHub download URL, a positive size up to 1 GiB and GitHub’s SHA-256 asset digest. A separate checksum file alone cannot satisfy that check.

Compare uploaded sizes and digests against the local artifacts. Publish the release as a stable release after the checks pass. Confirm that GitHub exposes it through the latest-release endpoint and test update discovery from an older installed build. Keep the release assets separate from GitHub’s generated source archives.


## Linked PC verification

After compilation, use the commands below from the repository root. The optional TLS integration check uses .NET 10 on Windows and Python 3.12 with Pillow (set CLASP_TEST_PYTHON for a specific interpreter). It starts an isolated loopback listener with a temporary identity, a simulated named-pipe model, real Windows host logic and the Python request validator. No model or Tailscale installation is needed for the loopback test.

~~~powershell
node scripts/check-laptop-link.cjs
node scripts/check-laptop-provider.cjs
py -3.12 -I -B scripts/check-laptop-host.py
dotnet build scripts/laptop-fixture/Fixture.csproj -c Release
node scripts/check-laptop-provider.cjs scripts/laptop-fixture/bin/Release/net10.0-windows/Fixture.exe --validate
powershell.exe -NoProfile -File scripts/check-updater-locks.ps1
~~~

For an actual travel test follow [Linked PC](LAPTOP-LINK.md) with two Windows machines on separate networks. Verify that changing the host model requires refresh, that a tool writes only to the laptop, and that stopping sharing prevents new requests.
