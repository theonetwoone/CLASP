# Windows installer

Download the Windows setup executable and SHA-256 checksum from the [CLASP releases page](https://github.com/theonetwoone/CLASP/releases). Save your work and close CLASP before updating. Keep the existing installation folder selected. If a file is busy, setup stops and asks you to retry.

## What survives an update

- CLASP keeps your profile, optional component choices, local models, projects, development files and other files outside the packaged application intact. The helper works from an inventory of incoming files and never copies or scans a model directory to install an update.
- When a packaged file has changed, setup stores the previous version under `.clasp-upgrades\<timestamp-id>\previous` inside the installation directory. That includes custom changes to `resources\app.asar`. The updated app runs the new archive. Port any custom code from the saved copy before deleting it.
- Locally edited Design DNA JSON settings stay active. New defaults appear under `.clasp-upgrades\<timestamp-id>\incoming` for comparison. An edited command shim is backed up beside `%LOCALAPPDATA%\CLASP\bin\clasp.cmd`.
- A standard uninstall removes unchanged application files recorded in `.clasp-installed.json`. Edits, recovery copies and other files remain. Keep the receipt until you uninstall. Back up important work independently.

## Release checks

`build/installer.nsh` is the canonical electron-builder include. `installer/installer.nsh` forwards to it. The installer embeds `installer/upgrade.ps1` and uses Windows PowerShell 5.1 on a local drive. Keep `nsis.preCompressedFileExtensions` set to `null` so all application assets enter the same staging directory. Review the file allowlist when adding resources or upgrading Electron.

Before changing electron-builder, check both NSIS passes and the generated instructions. The previous-version lookup must use the private overlay key. The new registration must use the real uninstall key. Test a fresh install and an in-place update with the previous release, a locked archive, a modified resource and an extra model in a disposable Windows environment. Check launch, Explorer, command-line access and removal there. The setup executable belongs in the release assets.
