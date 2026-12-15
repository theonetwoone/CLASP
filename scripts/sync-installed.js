/**
 * Keep the DESKTOP app equal to this checkout.
 *
 * The user launches CLASP from the Desktop/Start-Menu shortcut, which points at
 * the installed app under %LOCALAPPDATA%\Programs\CLASP. That copy must contain
 * the CURRENT build or the shortcut silently opens an old version (exactly the
 * "no IDE mode" confusion this script exists to prevent).
 *
 * What it does:
 *   1. verifies an installed Electron runtime exists (else prints how to install);
 *   2. copies dist/, src/, assets/, package.json from this checkout into it;
 *   3. refreshes the Desktop/Start-Menu shortcuts via install-shortcuts.ps1;
 *   4. reports the versions it left behind.
 *
 * Run: npm run sync:installed   (also chained after `npm run pack`)
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const installed =
  process.env.CLASP_INSTALLED_DIR ||
  path.join(process.env.LOCALAPPDATA || "", "Programs", "CLASP");
const electron = path.join(installed, "node_modules", "electron", "dist", "electron.exe");

function log(line) {
  console.log(`[sync-installed] ${line}`);
}

// In-place source installs share the same directory. Deleting a sync
// destination here would also delete the only source tree.
if (fs.existsSync(installed) &&
    fs.realpathSync.native(root).toLowerCase() === fs.realpathSync.native(installed).toLowerCase()) {
  log("source and installed directories are identical, skipping directory sync. The packaged runtime uses resources/app.asar.");
  process.exit(0);
}

if (!electron || !fs.existsSync(electron)) {
  log(`no installed app runtime at ${installed}`);
  log("Install the packaged app first (npm run dist, or run the installer), then re-run this.");
  process.exit(0);
}

const entries = ["dist", "src", "assets"];
for (const name of entries) {
  const from = path.join(root, name);
  const to = path.join(installed, name);
  if (!fs.existsSync(from)) {
    log(`skip missing ${name}`);
    continue;
  }
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true, force: true, dereference: true });
  log(`synced ${name}`);
}
for (const name of ["package.json"]) {
  const from = path.join(root, name);
  if (!fs.existsSync(from)) continue;
  fs.copyFileSync(from, path.join(installed, name));
  log(`synced ${name}`);
}

// Shortcut refresh uses the installed path now (proven launcher + real icon).
const ps = spawnSync(
  process.env.ComSpec || "cmd.exe",
  [
    "/d",
    "/c",
    "powershell",
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join(root, "scripts", "install-shortcuts.ps1"),
  ],
  { cwd: root, stdio: "inherit", windowsHide: true },
);
if (ps.status !== 0) {
  log(`shortcut refresh failed (exit ${ps.status}) — run: npm run shortcut`);
  process.exitCode = ps.status || 1;
  return;
}

// Report the installed build so a stale copy is visible, not guessed.
let hasIde = false;
try {
  const preload = fs.readFileSync(path.join(installed, "dist", "main", "preload.js"), "utf8");
  hasIde =
    preload.includes("clasp:ide") &&
    preload.includes("ideRpc") &&
    fs.existsSync(path.join(installed, "src", "renderer", "ide", "main.js"));
} catch {
  hasIde = false;
}
log(`IDE build in installed app: ${hasIde ? "YES" : "NO"}`);
const exe = path.join(installed, "node_modules", "electron", "dist", "electron.exe");
log(`installed runtime: ${exe}`);
log(`desktop shortcut:  ${path.join(require("os").homedir(), "Desktop", "CLASP.lnk")}`);
log("done — close old CLASP windows and launch from the Desktop icon");
