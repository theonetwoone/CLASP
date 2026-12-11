// Ensure dist is built, then launch Electron via Windows `start` (reliable detach).
// Prefer scripts/launch-clasp.cmd from Desktop shortcuts; this is for `npm run launch`.

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
  applyLaunchEnv,
  electronExtraArgs,
  softMaxOldSpaceMb,
} = require("./process-budget");

const root = path.resolve(__dirname, "..");
const mainJs = path.join(root, "dist", "main", "index.js");
const electronPath = path.join(root, "node_modules", "electron", "dist", "electron.exe");
const tscCmd = path.join(root, "node_modules", ".bin", "tsc.cmd");
const logFile = path.join(os.tmpdir(), "clasp-launch.log");

function log(line) {
  try {
    fs.appendFileSync(logFile, line + "\n");
  } catch {
    /* ignore */
  }
}

function needsBuild() {
  return !fs.existsSync(mainJs);
}

function build() {
  log("building via tsc.cmd");
  if (!fs.existsSync(tscCmd)) {
    log("tsc missing");
    process.exit(1);
  }
  const r = spawnSync(tscCmd, ["-p", "tsconfig.json"], {
    cwd: root,
    stdio: "ignore",
    windowsHide: true,
  });
  if (r.status !== 0) {
    log("build failed status=" + r.status);
    process.exit(r.status || 1);
  }
}

function main() {
  fs.writeFileSync(logFile, "CLASP npm-launch " + new Date().toISOString() + "\n");
  process.chdir(root);
  applyLaunchEnv();
  const extra = electronExtraArgs();
  log("soft heap ceiling Mb=" + softMaxOldSpaceMb() + " args=" + extra.join(" "));
  if (needsBuild()) build();
  if (!fs.existsSync(mainJs)) {
    log("missing " + mainJs);
    process.exit(1);
  }
  if (process.platform === "win32") {
    if (!fs.existsSync(electronPath)) {
      log("missing " + electronPath);
      process.exit(1);
    }
    // `start` is the reliable Windows detach — Node spawn+unref often dies with the parent.
    const r = spawnSync(
      process.env.ComSpec || "cmd.exe",
      ["/c", "start", "CLASP", "/D", root, electronPath, ".", ...extra],
      { cwd: root, windowsHide: true, stdio: "ignore", env: process.env },
    );
    log("start status=" + r.status);
    process.exit(r.status || 0);
  }
  const electronBin = require(path.join(root, "node_modules", "electron"));
  const child = require("child_process").spawn(electronBin, [".", ...extra], {
    cwd: root,
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}

main();
