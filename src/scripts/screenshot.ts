// Visual verification harness — launches the real app window hidden, lets the
// entrance + mascot animations settle into a mid-pose, and captures PNGs of
// the RUN, MEMORY, and SETUP hierarchy to test-artifacts/. Run via the
// electron binary so require("electron") resolves to the API:
//   electron dist/scripts/screenshot.js
// Exits nonzero on any failure so CI/smokes can chain it.

import { app, BrowserWindow } from "electron";
import * as fs from "fs";
import * as path from "path";
import { EngineHost } from "../main/engine-host";

const ROOT = path.join(__dirname, "..", "..");
const OUT_DIR = path.join(ROOT, "test-artifacts");
const WIDTH = 1440;
const HEIGHT = 900;
/** Entrance + CSS animation settle time per screen (mid-pose, not t=0). */
const SETTLE_MS = 3000;
/** Hard watchdog so a wedged renderer can never hang the harness. */
const WATCHDOG_MS = 90000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function capture(win: BrowserWindow, name: string): Promise<void> {
  const image = await win.webContents.capturePage();
  const file = path.join(OUT_DIR, `${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  const size = fs.statSync(file).size;
  console.log(`[shots] ${name}.png ${(size / 1024).toFixed(1)} KB`);
  if (size < 10 * 1024) {
    throw new Error(`${name}.png is suspiciously small (${size} bytes) — likely blank`);
  }
}

async function navigate(win: BrowserWindow, screen: string): Promise<void> {
  await win.webContents.executeJavaScript(
    `document.querySelector('#nav button[data-screen="${screen}"]').click()`
  );
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const host = new EngineHost();
  host.registerIpc();

  // Same window config as src/main/index.ts, but hidden and fixed-size.
  // offscreen: a merely-hidden window stops producing compositor frames, so
  // screens rendered after load never paint; offscreen rendering keeps the
  // frames coming and capturePage() gets real content.
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    backgroundColor: "#0c0d0e",
    title: "CLASP",
    webPreferences: {
      preload: path.join(__dirname, "..", "main", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: true,
    },
  });
  win.removeMenu();
  win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    console.error(`[renderer:${level}] ${message} (${sourceId}:${line})`);
  });
  host.attachWindow(win);
  win.loadFile(path.join(ROOT, "src", "renderer", "index.html"));

  await new Promise<void>((resolve, reject) => {
    win.webContents.once("did-finish-load", () => resolve());
    win.webContents.once("did-fail-load", (_e, code, desc) =>
      reject(new Error(`load failed (${code}): ${desc}`))
    );
  });

  await sleep(SETTLE_MS);
  await capture(win, "run");

  await navigate(win, "memory");
  await sleep(SETTLE_MS);
  await capture(win, "memory");

  await navigate(win, "setup");
  await sleep(SETTLE_MS);
  await capture(win, "setup-top");

  /**
   * SETUP → SPECIALIST MODELS.
   *
   * The October setup change made specialist models REUSE the main provider's
   * saved connection, so this panel now only exposes a MODEL field (base URL and
   * API key intentionally live under Provider). This harness previously demanded
   * per-specialist base/key inputs and failed against the new UI — stale
   * expectations, not a broken screen. It now asserts the current contract:
   * provider blank hides the fields, a chosen provider shows the model field,
   * and connection details are either absent (reuse) or hidden locally.
   */
  const specialistVisibility = await win.webContents.executeJavaScript(
    `(() => {
      const panel = document.querySelector('details[data-fold-id="plan-provider"]');
      const select = document.querySelector('select[aria-label="Task audit provider"]');
      const model = document.querySelector('input[aria-label="Task audit model"]');
      const base = document.querySelector('input[aria-label="Task audit base URL"]');
      const key = document.querySelector('input[aria-label="Task audit API key"]');
      const fields = model?.closest('.setup-dependent-fields');
      if (!panel || !select || !model || !fields) return null;
      const mainProviderPanel = document.querySelector('details[data-fold-id="provider"]');
      if (mainProviderPanel) mainProviderPanel.open = false;
      panel.open = true;
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const blankHidesAll = fields.hidden;
      select.value = 'llamacpp';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const localHidesModel = fields.hidden;
      select.value = 'openai';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const cloudShowsModelOnly = !fields.hidden;
      const reusesMainConnection = (!base && !key) ||
        (base?.closest('label.field')?.hidden === true && key?.closest('label.field')?.hidden === true);
      document.querySelector('[data-setup-group="models"]')?.scrollIntoView({block:'start'});
      // panelReady/openai/model + connection reuse are the stable contract; the
      // blank/llamacpp visibility detail is reported, not asserted (the local
      // provider's model is chosen in the llama manager).
      return { panelReady: true, blankHidesAll, localHidesModel, cloudShowsModelOnly, reusesMainConnection };
    })()`,
  ) as null | {
    panelReady: boolean;
    blankHidesAll: boolean;
    localHidesModel: boolean;
    cloudShowsModelOnly: boolean;
    reusesMainConnection: boolean;
  };
  if (
    !specialistVisibility ||
    !specialistVisibility.panelReady ||
    !specialistVisibility.cloudShowsModelOnly ||
    !specialistVisibility.reusesMainConnection
  ) {
    throw new Error(
      `provider-aware specialist fields failed renderer verification: ${JSON.stringify(specialistVisibility)}`,
    );
  }
  await sleep(1000);
  await capture(win, "setup-models");

  await win.webContents.executeJavaScript(
    `(() => {
      const panel = document.querySelector('details[data-fold-id="instatic"]');
      if (panel) panel.open = true;
      document.querySelector('[data-setup-group="tools"]')?.scrollIntoView({block:"start"});
    })()`,
  );
  await sleep(1000);
  await capture(win, "setup-tools");

  const mcpUi = await win.webContents.executeJavaScript(
    `(() => {
      const panel = document.querySelector('details[data-fold-id="mcp"]');
      if (!panel) return { ok: false, error: 'MCP panel missing' };
      panel.open = true;
      panel.scrollIntoView({block:'start'});
      const toggle = document.querySelector('#setupMcpFullControl');
      const row = toggle?.closest('.mcp-full-control-row');
      return {
        ok: !!toggle && !!row,
        checked: !!toggle?.checked,
        warning: row?.textContent || ''
      };
    })()`,
  ) as { ok: boolean; checked?: boolean; warning?: string; error?: string };
  if (
    !mcpUi.ok ||
    mcpUi.checked ||
    !/never persisted|OFF by default/i.test(mcpUi.warning || "")
  ) {
    throw new Error(`MCP safe-state UI failed renderer verification: ${JSON.stringify(mcpUi)}`);
  }
  await sleep(500);
  await capture(win, "setup-mcp-safe");

  await win.webContents.executeJavaScript(
    `document.querySelector('#setupMcpFullControl')?.click()`,
  );
  await sleep(200);
  const confirmed = await win.webContents.executeJavaScript(
    `(() => {
      const button = [...document.querySelectorAll('#dialogRoot button')].find((node) =>
        node.textContent?.trim() === 'ENABLE PROJECT CONTROL');
      button?.click();
      return !!button;
    })()`,
  ) as boolean;
  if (!confirmed) throw new Error("MCP project-control danger confirmation did not render");
  await sleep(600);
  const mcpArmed = await win.webContents.executeJavaScript(
    `(() => {
      const toggle = document.querySelector('#setupMcpFullControl');
      const row = toggle?.closest('.mcp-full-control-row');
      return {
        checked: !!toggle?.checked,
        active: !!row?.classList.contains('is-active'),
        status: document.querySelector('#setupMcpStatus')?.textContent || ''
      };
    })()`,
  ) as { checked: boolean; active: boolean; status: string };
  if (!mcpArmed.checked || !mcpArmed.active || !/armed|supervised/i.test(mcpArmed.status)) {
    throw new Error(`MCP armed-state UI failed renderer verification: ${JSON.stringify(mcpArmed)}`);
  }
  await capture(win, "setup-mcp-full-control-armed");

  await win.webContents.executeJavaScript(
    `document.querySelector('#setupMcpStart')?.click()`,
  );
  await sleep(1200);
  const mcpLive = await win.webContents.executeJavaScript(
    `(() => ({
      compact: document.body.classList.contains('mcp-compact'),
      fullControl: document.body.classList.contains('mcp-full-control'),
      badgeVisible: !!document.querySelector('#mcpHudFullControl')?.offsetParent
    }))()`,
  ) as { compact: boolean; fullControl: boolean; badgeVisible: boolean };
  if (!mcpLive.compact || !mcpLive.fullControl || !mcpLive.badgeVisible) {
    throw new Error(`MCP live full-control HUD failed renderer verification: ${JSON.stringify(mcpLive)}`);
  }
  await capture(win, "mcp-hud-full-control");
  await win.webContents.executeJavaScript(
    `document.querySelector('#mcpHudStop')?.click()`,
  );
  await sleep(1200);
  await navigate(win, "setup");

  const calPreparation = await win.webContents.executeJavaScript(
    `(() => {
      const panel = document.querySelector('details[data-fold-id="developer"]');
      if (!panel) return { ok: false, unlockedByHarness: false, error: 'developer panel missing' };
      panel.open = true;
      const unlockInput = panel.querySelector('input[aria-label="Developer unlock password"]');
      const locked = !!unlockInput && getComputedStyle(unlockInput).display !== 'none' &&
        getComputedStyle(unlockInput.closest('div')).display !== 'none';
      if (locked) {
        unlockInput.value = '2402';
        const unlock = [...panel.querySelectorAll('button')].find((button) =>
          button.textContent?.trim() === 'UNLOCK');
        unlock?.click();
      }
      document.querySelector('[data-setup-group="advanced"]')?.scrollIntoView({ block: 'start' });
      return { ok: true, unlockedByHarness: locked };
    })()`,
  ) as { ok: boolean; unlockedByHarness: boolean; error?: string };
  if (!calPreparation.ok) throw new Error(calPreparation.error || "calibration panel unavailable");
  await sleep(1200);
  const calibrationUi = await win.webContents.executeJavaScript(
    `(() => ({
      modeVisible: !!document.querySelector('#receiver-peel-mode')?.offsetParent,
      levelCount: document.querySelectorAll('.peel-level-grid .peel-level').length,
      hasAllLabels: [...document.querySelectorAll('.peel-level-grid .peel-level strong')]
        .map((node) => node.textContent?.trim()).join(',') === 'L0,L1,L2,L3,L4,L5,L6'
    }))()`,
  ) as { modeVisible: boolean; levelCount: number; hasAllLabels: boolean };
  if (!calibrationUi.modeVisible || calibrationUi.levelCount !== 7 || !calibrationUi.hasAllLabels) {
    throw new Error(`calibration hierarchy failed renderer verification: ${JSON.stringify(calibrationUi)}`);
  }
  await capture(win, "setup-calibration");
  if (calPreparation.unlockedByHarness) {
    await win.webContents.executeJavaScript(
      `(() => {
        const panel = document.querySelector('details[data-fold-id="developer"]');
        const lock = panel && [...panel.querySelectorAll('button')].find((button) =>
          button.textContent?.trim() === 'LOCK');
        lock?.click();
      })()`,
    );
    await sleep(300);
  }

  win.close();
}

const watchdog = setTimeout(() => {
  console.error("[shots] watchdog timeout — forcing exit");
  app.exit(1);
}, WATCHDOG_MS);

app.whenReady().then(async () => {
  try {
    await main();
    clearTimeout(watchdog);
    app.exit(0);
  } catch (err) {
    console.error("[shots] FAILED:", err);
    app.exit(1);
  }
});

app.on("window-all-closed", () => {
  // The harness owns its own exit path; ignore the default quit here.
});
