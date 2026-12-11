// Foreground Electron start with soft memory/IO ceilings (no RAM pre-reserve).

const { spawn } = require("child_process");
const path = require("path");
const {
  applyLaunchEnv,
  electronExtraArgs,
  softMaxOldSpaceMb,
} = require("./process-budget");

const root = path.resolve(__dirname, "..");
applyLaunchEnv();
const mcpDevFullControl = process.argv.includes("--mcp-dev-full-control");
if (mcpDevFullControl) {
  // Explicit command-line opt-in for supervised local benchmarking. The main
  // process consumes this runtime-only flag; it is never written to config.
  process.env.CLASP_DEV_MCP_FULL_CONTROL = "1";
  console.error("[clasp] DEV MCP launch: localhost bridge + ephemeral project control");
}
const electronBin = require(path.join(root, "node_modules", "electron"));
// Forward app-owned arguments such as --project while consuming the launcher's
// own capability flag. Without this, benchmark/calibration commands appeared
// to select a project but Electron silently reopened the persisted folder.
const appArgs = process.argv
  .slice(2)
  .filter((value) => value !== "--mcp-dev-full-control");
const args = [".", ...appArgs, ...electronExtraArgs()];
if (process.env.CLASP_LAUNCH_LOG) {
  console.error("[clasp] soft heap Mb=", softMaxOldSpaceMb(), args.join(" "));
}
const child = spawn(electronBin, args, {
  cwd: root,
  stdio: "inherit",
  env: process.env,
});
child.on("error", (error) => {
  console.error("[clasp] Electron failed to launch:", error.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) console.error("[clasp] Electron terminated by", signal);
  process.exit(code === null ? 1 : code);
});
