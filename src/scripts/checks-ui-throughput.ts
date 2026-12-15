// Test that per-event work stays bounded as the conversation grows.

import * as fs from "fs";
import * as path from "path";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

function read(relative: string): string {
  return fs.readFileSync(path.resolve(__dirname, "../..", relative), "utf8");
}

export async function runUiThroughputCheck(check: CheckFn): Promise<void> {
  const host = read("src/main/engine-host.ts");
  const app = read("src/renderer/app.js");
  const screens = read("src/renderer/screens.js");
  const capsule = read("src/renderer/context-capsule.html");
  const session = read("src/main/engine-session.ts");

  // ---- 1. PER-EVENT METERS ARE USAGE-ONLY -----------------------------------
  const statusMeters = host.slice(
    host.indexOf("// Keep CTX dots alive even when capsule is closed"),
    host.indexOf("private requestPermission"),
  );
  check(
    "per-status CTX meters use the usage-only accessor, never the full snapshot",
    /getContextUsage\(\)/.test(statusMeters) &&
      !/getContextCapsule\(\)/.test(statusMeters) &&
      /getContextUsage\(\): ContextUsage/.test(session),
    statusMeters.replace(/\s+/g, " ").slice(0, 160),
  );

  // ---- 2. THE CAPSULE PUSH IS COALESCED AND CHANGE-GATED --------------------
  const broadcast = host.slice(
    host.indexOf("private broadcastContextCapsule"),
    host.indexOf("contextCapsuleClose()"),
  );
  check(
    "capsule pushes are throttled, change-gated, and immediate only for terminal events",
    /CAPSULE_PUSH_INTERVAL_MS/.test(broadcast) &&
      /signature === this\.capsulePushSignature/.test(broadcast) &&
      /reason === "result" \|\| reason === "run"/.test(broadcast) &&
      /this\.capsulePushTimer/.test(broadcast),
    broadcast.replace(/\s+/g, " ").slice(0, 200),
  );
  check(
    "the capsule pane skips repainting an unchanged snapshot",
    /snapshotSignature\(/.test(capsule) &&
      /const unchanged = signature === paintedSignature/.test(capsule) &&
      /applySnap\(res, \{ keepNotes: notesDirty, force: true \}\)/.test(capsule),
    "snapshotSignature + unchanged short-circuit + forced refresh",
  );

  // ---- 3. PER-CHUNK CHROME WORK IS ONE PASS PER FRAME -----------------------
  const outerHandler = app.slice(
    app.indexOf("function handleEngineEvent"),
    app.indexOf("// --- router"),
  );
  const controller = app.slice(
    app.indexOf("const runController = (() => {"),
    app.indexOf("// --- permission round-trip"),
  );
  const queueChromeSource = app.slice(
    app.indexOf("function queueChrome"),
    app.indexOf("function updateChromeState"),
  );
  check(
    "streamed events batch mascot/stage/chrome work to one frame",
    /queueChrome\(event\.mascotActivity/.test(outerHandler) &&
      /requestAnimationFrame/.test(queueChromeSource) &&
      // The stream tail (the switch's default arm) must queue, not paint directly.
      /default:\s*\n\s*break; \/\/ token events[\s\S]{0,260}queueChrome\(/.test(controller),
    `outer=${/queueChrome\(event\.mascotActivity/.test(outerHandler)} raf=${/requestAnimationFrame/.test(queueChromeSource)} tail=${/default:\s*\n\s*break; \/\/ token events[\s\S]{0,260}queueChrome\(/.test(controller)}`,
  );

  // ---- 4. THE LLAMA-DOWN POLL DIES WITH THE SCREEN --------------------------
  const runScreenLeave = screens.slice(
    screens.indexOf("const offEntry = run.onEntry(appendEntry);"),
    screens.indexOf("const field = (label, control)"),
  );
  check(
    "leaving RUN clears the llama-down RPC poll",
    /ctx\.onLeave\(\(\) => \{/.test(runScreenLeave) &&
      /clearLlamaDownPoll\(\)/.test(runScreenLeave),
    runScreenLeave.replace(/\s+/g, " ").slice(0, 200),
  );

  // ---- 5. INIT DOES NO PER-CALL CONFIG WORK ---------------------------------
  const ensureInit = session
    .slice(
      session.indexOf("private ensureInit(): void {"),
      session.indexOf("private buildRegistry"),
    )
    // Comments explain the history and mention loadConfig() by name; only real calls count.
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  const configLoads = ensureInit.match(/loadConfig\(\)/g) || [];
  check(
    "ensureInit reads the global config only while loading the session config",
    // Exactly one fallback load and one baseline-mirror load, both inside/before the
    // `if (!this.config)` block; nothing after it may read config.
    configLoads.length === 2 &&
      ensureInit.indexOf("if (!this.todoStore)") > ensureInit.lastIndexOf("loadConfig()") &&
      ensureInit.lastIndexOf("loadConfig()") < ensureInit.indexOf("if (!this.provider)"),
    `${configLoads.length} loadConfig() call(s) in ensureInit`,
  );
}
