/**
 * CLASP renderer long-run memory probe (throwaway, tmp/ only).
 *
 * Loads the REAL renderer in a hidden offscreen Electron window, drives the
 * classic RUN log (and, with `mode=ide`, the IDE agent pane through the same
 * run controller) with N synthetic tool events carrying large tool outputs and
 * diffs, and samples renderer heap / DOM size / retained log stats.
 *
 * Usage (run via electron, after `npm run build`):
 *   npx electron tmp/ui-memory-probe.cjs [events=1200] [payloadKB=50] [mode=run|ide]
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const EVENTS = Number(process.argv[2] || 1200);
const PAYLOAD_KB = Number(process.argv[3] || 50);
const MODE = String(process.argv[4] || "run");

// IMPORTANT: keep every scratch dir inside the repo. This machine's Electron
// main process cannot create directories under %TEMP% (EPERM from the dropped
// Chromium token), and an uncaught throw pre-ready pops a modal error dialog.
const SCRATCH = path.join(ROOT, "test-artifacts", "ui-memory-tmp");
function scratchDir(name) {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const dir = path.join(SCRATCH, `${name}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
process.on("uncaughtException", (error) => {
  console.error("[ui-memory] uncaught:", error);
  try { app.exit(1); } catch { process.exit(1); }
});

process.env.CLASP_HOME = scratchDir("home");

const { app, BrowserWindow } = require("electron");
const { EngineHost } = require(path.join(DIST, "main", "engine-host.js"));

const USERDATA = scratchDir("userdata");
app.setPath("userData", USERDATA);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

app.whenReady().then(async () => {
  const home = scratchDir("project");
  fs.writeFileSync(path.join(home, "big.txt"), "x".repeat(PAYLOAD_KB * 1024));
  const host = new EngineHost();
  host.registerIpc();
  host.openAtProject(home);

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    backgroundColor: "#0c0d0e",
    webPreferences: {
      preload: path.join(DIST, "main", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: true,
    },
  });
  host.attachWindow(win);

  await new Promise((resolve, reject) => {
    win.webContents.once("did-finish-load", resolve);
    win.webContents.once("did-fail-load", (_e, code, desc) => reject(new Error(`load failed ${code}: ${desc}`)));
    win.loadFile(path.join(ROOT, "src", "renderer", "index.html")).catch(reject);
  });
  await sleep(1800);

  if (MODE === "ide") {
    await win.webContents.executeJavaScript("window.ClaspIDE.api.enable()", true);
    await sleep(2500);
  }

  const snap = async (label) => {
    const mainMem = process.memoryUsage();
    const ui = await win.webContents.executeJavaScript(
      `(() => ({
        heap: performance.memory ? performance.memory.usedJSHeapSize : null,
        dom: document.getElementsByTagName('*').length,
        stats: window.ClaspApp && window.ClaspApp.uiStats ? window.ClaspApp.uiStats() : null,
        logRows: document.querySelectorAll('#screen .ev, #ideAgentPane .ag-').length,
      }))()`,
      true,
    );
    const stats = ui.stats || {};
    console.log(JSON.stringify({
      label,
      events: label === "boot" ? 0 : Number(String(label).replace(/[^0-9]/g, "")) || 0,
      rendererHeapMb: ui.heap ? mb(ui.heap) : "n/a",
      rendererDomNodes: ui.dom,
      logRows: ui.logRows,
      retainedLog: stats.log || null,
      mainHeapMb: mb(mainMem.heapUsed),
      mainRssMb: mb(mainMem.rss),
    }));
    return ui;
  };

  await snap("boot");

  const big = "X".repeat(PAYLOAD_KB * 1024);
  const diff = `--- a/big.txt\n+++ b/big.txt\n@@ -1 +1 @@\n-${"a".repeat(4000)}\n+${"b".repeat(4000)}\n`;
  const send = (event) => win.webContents.send("clasp:event", event);

  send({
    type: "run",
    timestamp: Date.now(),
    data: { task: "synthetic long-run probe", provider: "mock", model: "probe", attachmentMeta: [] },
    mascotActivity: "planning",
    mascotStatus: "probe",
  });
  let lastResult = null;
  for (let index = 1; index <= EVENTS; index += 1) {
    const id = `probe_${index}`;
    send({
      type: "tool_call",
      timestamp: Date.now(),
      data: { id, tool: "read_file", args: { path: `payload/file-${index}.txt`, offset: 1 } },
      mascotActivity: "tooling",
      mascotStatus: "probe",
    });
    send({
      type: "tool_result",
      timestamp: Date.now(),
      data: {
        id,
        tool: "read_file",
        ok: true,
        output: `payload/file-${index}.txt\n${big}`,
        diff: index % 3 === 0 ? diff : undefined,
        path: `payload/file-${index}.txt`,
      },
      mascotActivity: "tooling",
      mascotStatus: "probe",
    });
    if (index % 100 === 0) {
      await sleep(30);
      await snap(`e${index}`);
    }
  }
  if (MODE === "ide") {
    // Feed the same run controller a result so the agent pane renders its card.
    send({
      type: "result",
      timestamp: Date.now(),
      data: {
        stopReason: "finished",
        summary: "synthetic long-run probe complete",
        assessment: "probe",
        verified: "probe",
        artifacts: [],
      },
      mascotActivity: "success",
      mascotStatus: "probe",
    });
  }
  await sleep(1200);
  const final = await snap("final");
  const result = {
    events: EVENTS,
    payloadKB: PAYLOAD_KB,
    mode: MODE,
    finalStats: final.stats,
    main: process.memoryUsage(),
    rendererHeapBytes: final.heap,
  };
  fs.writeFileSync(path.join(ROOT, "test-artifacts", `ui-memory-${MODE}-${EVENTS}.json`), JSON.stringify(result, null, 2));
  console.log("[ui-memory] done", JSON.stringify({ events: EVENTS, payloadKB: PAYLOAD_KB, mode: MODE }));
  win.destroy();
  host.emergencyStop();
  app.exit(0);
}).catch((error) => {
  console.error("[ui-memory] FAILED:", error);
  app.exit(1);
});
