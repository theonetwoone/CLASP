// Shared soft Electron launch budget (no RAM pre-reservation).
// Used by ensure-and-launch.js / launch-clasp.cmd helpers.

const os = require("os");

const CAP_MB = 4096;
const FLOOR_MB = 2048;

function softMaxOldSpaceMb() {
  const env = Number(process.env.CLASP_MAX_OLD_SPACE_MB);
  if (Number.isFinite(env) && env > 0) {
    return Math.max(512, Math.min(CAP_MB, Math.floor(env)));
  }
  const totalMb = Math.max(1, Math.floor(os.totalmem() / (1024 * 1024)));
  const quarter = Math.floor(totalMb / 4);
  return Math.max(FLOOR_MB, Math.min(CAP_MB, quarter));
}

function softUvThreadpoolSize() {
  const env = Number(process.env.CLASP_UV_THREADPOOL_SIZE);
  if (Number.isFinite(env) && env >= 4) return Math.min(64, Math.floor(env));
  const cpus = Math.max(1, (os.cpus() || []).length || 4);
  return Math.min(32, Math.max(8, cpus * 2));
}

function applyLaunchEnv() {
  if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = String(softUvThreadpoolSize());
  }
}

function electronExtraArgs() {
  const heap = softMaxOldSpaceMb();
  return [
    `--js-flags=--max-old-space-size=${heap}`,
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ];
}

module.exports = {
  softMaxOldSpaceMb,
  softUvThreadpoolSize,
  applyLaunchEnv,
  electronExtraArgs,
  CAP_MB,
  FLOOR_MB,
};
