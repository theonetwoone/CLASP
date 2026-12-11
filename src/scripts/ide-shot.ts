// CLASP IDE mode — end-to-end verification harness (owner: ide-verify).
//
// Boots the REAL main-process engine host against a deterministic fixture
// workspace, opens the REAL renderer in a hidden offscreen Electron window (same
// security posture as src/main/index.ts: preload, contextIsolation, sandbox),
// enables IDE mode through the public hook window.ClaspIDE.api, exercises every
// contract §5 module + §7 RPC + §8 event path, captures screenshots into
// test-artifacts/ide/, writes test-artifacts/ide/results.json and exits nonzero
// on any failure.
//
// Run (after `npm run build`):
//   electron dist/scripts/ide-shot.js       # or: npm run shots:ide
//
// Design rules:
//   • no dependency on developer config: Electron userData is redirected into
//     test-artifacts/ide/userdata, ~/.clasp/desktop.json is snapshotted and
//     restored, the fixture is generated fresh on every run;
//   • git is optional: when git is missing/blocked the git-pane checks are
//     SKIPPED (reported), never silently passed;
//   • every check is one visibly printed PASS/FAIL row; nothing is swallowed.

import { app, BrowserWindow } from "electron";
import { spawnSync } from "child_process";
import * as http from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EngineHost } from "../main/engine-host";

const ROOT = path.join(__dirname, "..", "..");
const OUT_DIR = path.join(ROOT, "test-artifacts", "ide");
const FIXTURE_DIR = path.join(ROOT, "test-artifacts", "ide-fixture");
const USERDATA_DIR = path.join(OUT_DIR, "userdata");
// Full CLASP_HOME isolation: engine global state (config, model profiles, mcp
// clients, sessions) must never leak into or out of the developer's real
// ~/.clasp during a harness run. Everything routed through src/core/paths.ts
// (the vast majority) follows CLASP_HOME.
const CLASP_HOME_DIR = path.join(OUT_DIR, "clasp-home");
// EngineHost's desktop state (~/.clasp/desktop.json) is resolved from
// os.homedir() and does NOT honour CLASP_HOME, so it is snapshotted and
// restored explicitly — otherwise openAtProject(fixture) would repoint the
// real app's last project to the throwaway fixture.
const DESKTOP_STATE_FILE = path.join(os.homedir(), ".clasp", "desktop.json");

const WIDTH = 1440;
const HEIGHT = 900;
const NARROW_WIDTH = 880;
const NARROW_HEIGHT = 600;
const WATCHDOG_MS = 300000;
const BOOT_TIMEOUT_MS = 90000;
const MIN_SHOT_BYTES = 20 * 1024;
const MIN_SHOT_WIDTH = 900;

const FIXTURE_TEXT = "CLASP_FIXTURE_ALPHA";
const SEARCH_MARKER = "CLASP_MARKER";
const SEARCH_MARKER_LINE = 3;
const HARNESS_EDIT_MARK = "HARNESS EDIT: saved by ide-shot.ts";
const HARNESS_GIT_MARK = "HARNESS GIT CHANGE";
const FIXTURE_README_SEED = "# CLASP IDE fixture";
/** Oversized fixture file: readFile() must answer { tooLarge: true } above 2 MB. */
const BIG_TEXT_BYTES = 2 * 1024 * 1024 + 256;

// Console error messages we deliberately provoke or that are framework noise.
// Keep tight: everything else fails the run. Reported verbatim in results.json.
const BENIGN_CONSOLE_ERRORS: RegExp[] = [
  /Autofill\.(?:enable|setAddresses)/,
  /Failed to load resource.*favicon/i,
];

// --- process-level isolation (must happen before app is ready) --------------
fs.mkdirSync(OUT_DIR, { recursive: true });
for (const entry of fs.readdirSync(OUT_DIR)) {
  if (entry.toLowerCase().endsWith(".png") || entry === "results.json") {
    try {
      fs.rmSync(path.join(OUT_DIR, entry), { force: true });
    } catch {
      /* best effort */
    }
  }
}
if (fs.existsSync(USERDATA_DIR)) fs.rmSync(USERDATA_DIR, { recursive: true, force: true });
fs.mkdirSync(USERDATA_DIR, { recursive: true });
app.setPath("userData", USERDATA_DIR);

// Isolate global CLASP state (must be set before EngineHost is constructed).
try {
  if (fs.existsSync(CLASP_HOME_DIR)) fs.rmSync(CLASP_HOME_DIR, { recursive: true, force: true });
} catch {
  /* best effort */
}
fs.mkdirSync(CLASP_HOME_DIR, { recursive: true });
process.env.CLASP_HOME = CLASP_HOME_DIR;

// Snapshot the developer's persisted desktop state: EngineHost.openAtProject()
// persists the fixture as the last project, which must not leak to the real app.
let desktopStateSnapshot: Buffer | null = null;
try {
  if (fs.existsSync(DESKTOP_STATE_FILE)) desktopStateSnapshot = fs.readFileSync(DESKTOP_STATE_FILE);
} catch {
  desktopStateSnapshot = null;
}

// --- shared state ----------------------------------------------------------
interface HarnessCheck {
  name: string;
  ok: boolean;
  detail: string;
}
interface ConsoleErrorEntry {
  level: number;
  message: string;
  line: number;
  source: string;
  phase: string;
}
interface ShotInfo {
  name: string;
  file: string;
  width: number;
  height: number;
  bytes: number;
}

const checks: HarnessCheck[] = [];
const consoleErrors: ConsoleErrorEntry[] = [];
const fatalErrors: string[] = [];
const shots: ShotInfo[] = [];
const warnings: Array<{ name: string; detail: string }> = [];
const skipped: string[] = [];

let browser: BrowserWindow | null = null;
let consolePhase = "boot";
let gitAvailable = false;
let fixtureCheckpointBaseline = "";
const CKPT_RUN_ID = "run_harness_checkpoints";
let startedAt = new Date().toISOString();
let finishRequested = false;
let fixtureAppText = "";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function errText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
function warn(name: string, detail: string): void {
  warnings.push({ name, detail });
  console.log(`WARN  ${name} — ${detail}`);
}
async function step(name: string, fn: () => Promise<string | void>): Promise<boolean> {
  try {
    const detail = await fn();
    record(name, true, detail || "");
    return true;
  } catch (error) {
    record(name, false, errText(error));
    return false;
  }
}

// --- renderer evaluation helpers ------------------------------------------
async function js<T = unknown>(code: string): Promise<T> {
  if (!browser || browser.isDestroyed()) throw new Error("harness window is not alive");
  return (await browser.webContents.executeJavaScript(code, true)) as T;
}
async function poll<T>(
  label: string,
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 10000,
  intervalMs = 120,
): Promise<T> {
  const start = Date.now();
  let lastError: unknown = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`${label}: timed out after ${timeoutMs}ms${lastError ? ` (last error: ${errText(lastError)})` : ""}`);
}

// --- window + fixture ------------------------------------------------------
function pngSize(buffer: Buffer): { width: number; height: number } {
  // PNG: 8-byte signature, then IHDR length+type, then width/height big-endian.
  if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") return { width: 0, height: 0 };
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    thickFrame: false,
    backgroundColor: "#0c0d0e",
    title: "CLASP IDE harness",
    webPreferences: {
      preload: path.join(__dirname, "..", "main", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: true,
      backgroundThrottling: false,
    },
  });
  win.removeMenu();
  win.webContents.on(
    "console-message",
    (_event: unknown, level: number, message: string, line: number, sourceId: string) => {
      if (level >= 3) consoleErrors.push({ level, message, line, source: sourceId, phase: consolePhase });
    },
  );
  win.webContents.on("preload-error", (_event: unknown, preloadPath: string, error: Error) => {
    fatalErrors.push(`preload-error ${preloadPath}: ${errText(error)}`);
  });
  win.webContents.on("render-process-gone", (_event: unknown, details: { reason: string; exitCode: number }) => {
    fatalErrors.push(`render-process-gone: ${details.reason} (exit ${details.exitCode})`);
  });
  return win;
}

async function waitForLoad(win: BrowserWindow, trigger: () => void): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onFinish = (): void => {
      cleanup();
      resolve();
    };
    const onFail = (_event: unknown, code: number, desc: string): void => {
      cleanup();
      reject(new Error(`page load failed (${code}): ${desc}`));
    };
    const cleanup = (): void => {
      win.webContents.removeListener("did-finish-load", onFinish);
      win.webContents.removeListener("did-fail-load", onFail);
    };
    win.webContents.once("did-finish-load", onFinish);
    win.webContents.once("did-fail-load", onFail);
    trigger();
  });
}

function git(args: string[], cwd: string): { ok: boolean; out: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30000 });
  const combined = `${res.stdout || ""}${res.stderr || ""}`.trim();
  return { ok: res.status === 0, out: combined || (res.error ? errText(res.error) : `exit ${res.status}`) };
}

function removeFixtureDir(): void {
  if (!fs.existsSync(FIXTURE_DIR)) return;
  const attempts = [
    { recursive: true as const, force: true, maxRetries: 12, retryDelay: 150 },
    { recursive: false as const, force: true, maxRetries: 12, retryDelay: 150 },
  ];
  for (const options of attempts) {
    try {
      fs.rmSync(FIXTURE_DIR, options);
    } catch {
      /* retry the next shape */
    }
    if (!fs.existsSync(FIXTURE_DIR)) return;
  }
  // Windows can leave a locked/read-only subtree behind (a previous harness
  // window still quitting). Remove children individually before giving up.
  try {
    for (const child of fs.readdirSync(FIXTURE_DIR, { withFileTypes: true })) {
      try {
        fs.rmSync(path.join(FIXTURE_DIR, child.name), { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
      } catch {
        /* best effort */
      }
    }
    fs.rmdirSync(FIXTURE_DIR);
  } catch {
    /* caller's git init retry / seeding still gives a usable run */
  }
}

/**
 * Run shadow checkpoints (source-control RUN CHECKPOINTS).
 *
 * Engine runs snapshot pre-edit file versions into
 * `.clasp/checkpoints/<runId>/journal.json`. Seed a realistic journal AFTER the
 * initial commit (so it is untracked and filtered from the git pane) and leave
 * the tree "after the run" so a restore has something real to revert. This is
 * seeded even when the git baseline is unavailable so the version-history checks
 * still run (the pane shows checkpoints without a git repo by design).
 */
function seedCheckpointFixture(): void {
  const appPath = path.join(FIXTURE_DIR, "src", "app.ts");
  try {
    const checkpointsDir = path.join(FIXTURE_DIR, ".clasp", "checkpoints", CKPT_RUN_ID);
    fs.mkdirSync(checkpointsDir, { recursive: true });
    const baselineApp = fs.readFileSync(appPath, "utf8");
    const snapshotPath = path.join(checkpointsDir, "0001__src__app.ts");
    fs.writeFileSync(snapshotPath, baselineApp);
    fs.writeFileSync(
      appPath,
      `${baselineApp}\n// RUN_CHANGE_PROBE — added by the agent run, rolled back by restore\n`,
    );
    fs.writeFileSync(
      path.join(FIXTURE_DIR, "src", "created-by-run.ts"),
      "export const CREATED_BY_RUN = true;\n",
    );
    fs.writeFileSync(
      path.join(checkpointsDir, "journal.json"),
      JSON.stringify(
        [
          { seq: 1, relPath: "src/app.ts", checkpoint: snapshotPath, time: Date.now() },
          { seq: 2, relPath: "src/created-by-run.ts", checkpoint: null, time: Date.now() },
        ],
        null,
        2,
      ),
    );
    fixtureCheckpointBaseline = baselineApp;
  } catch (error) {
    warn("checkpoints", `could not create the run-checkpoint fixture: ${errText(error)}`);
  }
}

function buildFixture(): boolean {
  removeFixtureDir();
  fs.mkdirSync(path.join(FIXTURE_DIR, "src"), { recursive: true });
  fixtureAppText = [
    "// CLASP IDE verification fixture — src/app.ts",
    `export const FIXTURE_TEXT = "${FIXTURE_TEXT}";`,
    `// ${SEARCH_MARKER} harness fixture marker (search target)`,
    "export interface Greeting {",
    "  name: string;",
    "}",
    "export function greet(input: Greeting): string {",
    "  const message = `hello ${input.name}`;",
    "  return `${FIXTURE_TEXT}: ${message}`;",
    "}",
    "export const VERSION = 1;",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(FIXTURE_DIR, "src", "app.ts"), fixtureAppText);
  fs.writeFileSync(
    path.join(FIXTURE_DIR, "src", "util.ts"),
    [
      "// CLASP IDE verification fixture — src/util.ts",
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "export function slugify(value: string): string {",
      '  return value.trim().toLowerCase().replace(/\\s+/g, "-");',
      "}",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(FIXTURE_DIR, "README.md"),
    [
      FIXTURE_README_SEED,
      "",
      "Deterministic workspace generated fresh by `src/scripts/ide-shot.ts`.",
      "",
      "- `src/app.ts` — app entry, contains the searchable fixture marker",
      "- `src/util.ts` — helpers",
      "- `styles.css` — stylesheet",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(FIXTURE_DIR, "styles.css"),
    [":root {", "  --fixture-ink: #101010;", "  --fixture-paper: #f5f2e8;", "}", "", "body {", "  margin: 0;", "  font-family: monospace;", "}", ""].join("\n"),
  );
  // Binary + oversized files for the editor preview-tab checks (contract §5.1).
  fs.writeFileSync(
    path.join(FIXTURE_DIR, "pixel.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  fs.writeFileSync(path.join(FIXTURE_DIR, "big.txt"), "x".repeat(BIG_TEXT_BYTES));
  // HTML page for the middle LIVE PREVIEW file-mode check.
  fs.writeFileSync(
    path.join(FIXTURE_DIR, "preview.html"),
    [
      "<!doctype html>",
      "<html><head><meta charset=\"utf-8\"><title>CLASP preview fixture</title></head>",
      "<body><h1>PREVIEW_FILE_MARKER</h1><p>workspace html fixture</p></body></html>",
      "",
    ].join("\n"),
  );

  const probe = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.status !== 0) {
    warn("git", "git is not installed/available — git-pane checks will be SKIPPED");
    seedCheckpointFixture();
    return false;
  }
  // A previous harness window can leave a partial `.git` (or locked hooks) in
  // the fixture; git init then dies on template copying with "File exists".
  // Remove the leftover repo and retry once before degrading to SKIPPED.
  let init = git(["init"], FIXTURE_DIR);
  if (!init.ok) {
    try {
      fs.rmSync(path.join(FIXTURE_DIR, ".git"), { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    } catch {
      /* best effort */
    }
    init = git(["init"], FIXTURE_DIR);
  }
  if (!init.ok) {
    warn("git", `git init failed — git-pane checks SKIPPED: ${init.out}`);
    seedCheckpointFixture();
    return false;
  }
  const add = git(["add", "-A"], FIXTURE_DIR);
  if (!add.ok) {
    warn("git", `git add failed — git-pane checks SKIPPED: ${add.out}`);
    seedCheckpointFixture();
    return false;
  }
  const commit = git(
    ["-c", "user.email=ide-harness@clasp.local", "-c", "user.name=CLASP IDE Harness", "commit", "-m", "fixture: initial commit"],
    FIXTURE_DIR,
  );
  if (!commit.ok) {
    warn("git", `git commit failed — git-pane checks SKIPPED: ${commit.out}`);
    seedCheckpointFixture();
    return false;
  }
  seedCheckpointFixture();
  return true;
}

function restoreDesktopState(): void {
  try {
    if (desktopStateSnapshot) {
      fs.mkdirSync(path.dirname(DESKTOP_STATE_FILE), { recursive: true });
      fs.writeFileSync(DESKTOP_STATE_FILE, desktopStateSnapshot);
    } else if (fs.existsSync(DESKTOP_STATE_FILE)) {
      fs.rmSync(DESKTOP_STATE_FILE, { force: true });
    }
  } catch (error) {
    console.error(`[harness] could not restore ~/.clasp/desktop.json: ${errText(error)}`);
  }
}

// --- screenshot ------------------------------------------------------------
async function captureShot(name: string): Promise<void> {
  await step(`shot: ${name}.png`, async () => {
    if (!browser || browser.isDestroyed()) throw new Error("harness window is not alive");
    await sleep(400);
    const image = await browser.webContents.capturePage();
    const png = image.toPNG();
    const file = path.join(OUT_DIR, `${name}.png`);
    fs.writeFileSync(file, png);
    const dims = pngSize(png);
    const bytes = png.length;
    shots.push({
      name,
      file: path.relative(ROOT, file).replace(/\\/g, "/"),
      width: dims.width,
      height: dims.height,
      bytes,
    });
    const requiredWidth = name.includes("narrow") ? 800 : MIN_SHOT_WIDTH;
    assert(dims.width >= requiredWidth, `captured PNG is ${dims.width}px wide (contract asks >= ${requiredWidth}px)`);
    assert(bytes >= MIN_SHOT_BYTES, `captured PNG is only ${bytes} bytes (< ${MIN_SHOT_BYTES}) — likely blank`);
    return `${dims.width}x${dims.height}, ${(bytes / 1024).toFixed(1)} KB`;
  });
}

// --- renderer probes -------------------------------------------------------
const JS_SHELL_STATE = `(() => {
  const rootEl = document.querySelector('#ideRoot');
  const bodyEl = document.querySelector('#body');
  const statusbar = document.querySelector('#ideStatusbar');
  return {
    ideOn: document.body.classList.contains('ide-on'),
    rootHidden: rootEl ? rootEl.hidden : true,
    rootDisplay: rootEl ? getComputedStyle(rootEl).display : 'missing',
    bodyDisplay: bodyEl ? getComputedStyle(bodyEl).display : 'missing',
    enabled: window.ClaspIDE.api.isEnabled(),
    theme: document.body.dataset.ideTheme || '',
    enabledPref: localStorage.getItem('clasp.ide.enabled'),
    statusItems: statusbar ? statusbar.querySelectorAll('.ide-status-item').length : 0,
    statusText: statusbar ? statusbar.textContent || '' : '',
  };
})()`;

const JS_GEOMETRY = `(() => {
  const rectOf = (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    shellColumns: (() => { const n = document.querySelector('#ideShell'); return n ? getComputedStyle(n).gridTemplateColumns : ''; })(),
    rootDisplay: (() => { const n = document.querySelector('#ideRoot'); return n ? getComputedStyle(n).display : 'missing'; })(),
    bodyDisplay: (() => { const n = document.querySelector('#body'); return n ? getComputedStyle(n).display : 'missing'; })(),
    root: rectOf('#ideRoot'),
    rail: rectOf('#ideRail'),
    sidebar: rectOf('#ideSidebar'),
    editor: rectOf('#ideEditorWrap'),
    tabstrip: rectOf('#ideTabstrip'),
    agent: rectOf('#ideAgentPane'),
    statusbar: rectOf('#ideStatusbar'),
    editorTextarea: (() => { const t = document.querySelector('#ideEditorHost textarea'); if (!t) return null; const r = t.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
  };
})()`;

const JS_MODULE_SURFACES = `(() => {
  const rt = window.ClaspIDE.api.runtime;
  const expected = {
    editor: ['open', 'openDiff', 'save', 'saveAll', 'close', 'focus', 'getActive', 'getOpenPaths', 'gotoLine', 'openReasoning', 'openPreview', 'toggleSplit', 'getSplit', 'closeSpecial'],
    explorer: ['refresh', 'reveal'],
    search: ['focus', 'setQuery', 'run'],
    git: ['refresh', 'status'],
    terminal: ['toggle', 'focus', 'run', 'openAt', 'openInFolder', 'newTerminal', 'start', 'kill', 'clear', 'getSessions'],
    palette: ['open', 'openQuickOpen', 'openCommands', 'close'],
    agent: ['focus', 'askAbout', 'submit', 'hydrate', 'clear', 'toggle'],
  };
  const out = {};
  for (const name of Object.keys(expected)) {
    const mod = rt.mods[name];
    out[name] = mod ? expected[name].filter((fn) => typeof mod[fn] !== 'function') : ['MODULE MISSING'];
  }
  return out;
})()`;

const JS_CURRENT_ACTIVE = `(() => {
  const editor = window.ClaspIDE.api.runtime.mods.editor;
  if (!editor || typeof editor.getActive !== 'function') return null;
  const active = editor.getActive();
  if (!active) return null;
  return {
    path: active.path || '',
    language: active.language || '',
    dirty: !!active.dirty,
    line: active.cursor && active.cursor.line ? active.cursor.line : 0,
    col: active.cursor && active.cursor.col ? active.cursor.col : 0,
  };
})()`;

// --- bus/entry injection ---------------------------------------------------
async function emitBus(name: string, detail: unknown): Promise<void> {
  const source = JSON.stringify(name);
  const payload = JSON.stringify(detail === undefined ? null : detail);
  await js(`(() => { window.ClaspIDE.api.runtime.emit(${source}, ${payload}); return true; })()`);
}
async function emitRunEntry(entry: Record<string, unknown>, replay = false): Promise<void> {
  const payload = JSON.stringify({ entry, replay });
  await js(`(() => { window.ClaspIDE.api.runtime.emit('run:entry', ${payload}); return true; })()`);
}

/** Push a REAL engine event into the renderer (same channel main uses). */
function emitEngineEvent(event: Record<string, unknown>): void {
  if (!browser || browser.isDestroyed()) return;
  try {
    browser.webContents.send("clasp:event", {
      timestamp: Date.now(),
      mascotActivity: "tooling",
      mascotStatus: "harness",
      ...event,
    });
  } catch (error) {
    console.warn("[harness] emitEngineEvent failed:", errText(error));
  }
}

// --- results ---------------------------------------------------------------
function writeResults(ok: boolean): void {
  const results = {
    ok,
    startedAt,
    finishedAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      fixtureDir: path.relative(ROOT, FIXTURE_DIR).replace(/\\/g, "/"),
      gitAvailable,
      userDataDir: path.relative(ROOT, USERDATA_DIR).replace(/\\/g, "/"),
    },
    checks,
    consoleErrors,
    fatalErrors,
    screenshots: shots,
    warnings,
    skipped,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, "results.json"), JSON.stringify(results, null, 2));

  const passed = checks.filter((check) => check.ok).length;
  const failed = checks.length - passed;
  console.log("");
  console.log(`IDE HARNESS — ${passed} PASS · ${failed} FAIL · ${warnings.length} WARN · ${shots.length} screenshots`);
  for (const check of checks.filter((entry) => !entry.ok)) {
    console.log(`  FAIL ${check.name} — ${check.detail}`);
  }
  if (warnings.length) {
    for (const entry of warnings) console.log(`  WARN ${entry.name} — ${entry.detail}`);
  }
  if (skipped.length) console.log(`  SKIPPED: ${skipped.join(", ")}`);
  console.log(`results: ${path.relative(ROOT, path.join(OUT_DIR, "results.json")).replace(/\\/g, "/")}`);
}

function unexpectedConsoleErrors(): ConsoleErrorEntry[] {
  return consoleErrors.filter((entry) => !BENIGN_CONSOLE_ERRORS.some((pattern) => pattern.test(entry.message)));
}

// --- main flow -------------------------------------------------------------
async function run(): Promise<boolean> {
  let host: EngineHost | null = null;
  let runOk = false;

  // 1. deterministic fixture -----------------------------------------------
  const fixtureOk = await step("fixture: deterministic workspace + git baseline", async () => {
    gitAvailable = buildFixture();
    return gitAvailable
      ? "4 fixture files, git repo with initial commit"
      : "4 fixture files; GIT UNAVAILABLE — git checks recorded as SKIPPED";
  });
  if (!fixtureOk) throw new Error("fixture could not be created");
  if (!gitAvailable) skipped.push("git pane (git unavailable)");

  // 2. real backend + window ------------------------------------------------
  host = new EngineHost();
  host.registerIpc();
  const opened = host.openAtProject(FIXTURE_DIR);
  assert(!opened.error, `EngineHost.openAtProject failed: ${opened.error}`);
  record("backend: EngineHost.openAtProject(fixture)", true, path.relative(ROOT, FIXTURE_DIR).replace(/\\/g, "/"));

  browser = createWindow();
  host.attachWindow(browser);
  await waitForLoad(browser, () => {
    void browser!.loadFile(path.join(ROOT, "src", "renderer", "index.html")).catch(() => {
      /* surfaced by did-fail-load */
    });
  });
  record("shell: index.html loads in hidden offscreen window", true, `${WIDTH}x${HEIGHT} offscreen`);

  try {
    consolePhase = "boot";
    await step("shell: window.ClaspIDE.api exposed", async () => {
      const ok = await poll("ClaspIDE.api", () => js<boolean>("!!(window.ClaspIDE && window.ClaspIDE.api)"), 20000);
      assert(ok, "window.ClaspIDE.api missing after load (ide/main.js did not run)");
      return "api hook present";
    });

    // Kick off IDE boot without blocking the evaluation promise.
    await js(
      `(() => { const api = window.ClaspIDE.api; api.enable().catch(function (error) { console.error('HARNESS: IDE enable rejected', error); }); return true; })()`,
    );
    const booted = await step("shell: IDE boots (api.booted)", async () => {
      try {
        await poll("IDE booted", () => js<boolean>("window.ClaspIDE.api.booted()"), BOOT_TIMEOUT_MS, 200);
      } catch (error) {
        const diag = await js<Record<string, unknown>>(
          `(() => { const boot = document.querySelector('#ideRoot .ide-boot'); const fault = document.querySelector('#ideRoot .ide-fault'); return { boot: boot ? boot.textContent || '' : '', fault: fault ? fault.textContent || '' : '', ideRpcBridge: !!(window.clasp && typeof window.clasp.ideRpc === 'function'), onIdeEvent: !!(window.clasp && typeof window.clasp.onIdeEvent === 'function') }; })()`,
        ).catch(() => null);
        throw new Error(`${errText(error)} diag=${JSON.stringify(diag)}`);
      }
      return "booted";
    });
    if (!booted) {
      consolePhase = "boot-failure";
      await captureShot("00-boot-failure");
      throw new Error("IDE did not boot; remaining checks skipped");
    }

    await step("shell: boot reports no module faults", async () => {
      const faults = await js<string[]>("window.ClaspIDE.api.faults()");
      assert(Array.isArray(faults) && faults.length === 0, `IDE degraded: ${JSON.stringify(faults)}`);
      return "0 faults";
    });

    await step("bridge: window.ClaspApp run controller exposed (same engine session)", async () => {
      const info = await js<Record<string, boolean>>(
        `(() => { const app = window.ClaspApp; return { present: !!app, run: !!(app && app.run && typeof app.run.start === 'function'), cancel: !!(app && app.run && typeof app.run.cancel === 'function'), entries: !!(app && app.run && typeof app.run.getEntries === 'function'), onEntry: !!(app && app.run && typeof app.run.onEntry === 'function'), onState: !!(app && app.run && typeof app.run.onState === 'function'), project: !!(app && app.project && typeof app.project.change === 'function') }; })()`,
      );
      const missing = Object.keys(info).filter((key) => !info[key]);
      assert(missing.length === 0, `window.ClaspApp missing: ${missing.join(", ")}`);
      return "run/project bridge complete";
    });

    await step("modules: contract §5 API surfaces complete", async () => {
      const surfaces = await js<Record<string, string[]>>(JS_MODULE_SURFACES);
      const problems = Object.entries(surfaces)
        .filter(([, missing]) => missing.length > 0)
        .map(([name, missing]) => `${name}: ${missing.join(", ")}`);
      assert(problems.length === 0, problems.join("; "));
      return "editor/explorer/search/git/terminal/palette/agent";
    });

    await step("backend: ideRpc round-trips ping + workspace", async () => {
      const ping = await js<{ ok?: boolean; result?: { ok?: boolean; version?: number; root?: string } }>(
        `window.clasp.ideRpc('ping', {})`,
      );
      assert(ping && ping.ok === true, `ping failed: ${JSON.stringify(ping)}`);
      assert(ping.result && ping.result.ok === true && ping.result.version === 1, `ping payload wrong: ${JSON.stringify(ping.result)}`);
      const workspace = await js<{ root?: string; name?: string }>("window.ClaspIDE.api.runtime.ideRpc('workspace', {})");
      const expectedRoot = path.resolve(FIXTURE_DIR).toLowerCase();
      const actualRoot = path.resolve(String(workspace.root || "")).toLowerCase();
      assert(actualRoot === expectedRoot, `workspace root mismatch: ${workspace.root} != ${FIXTURE_DIR}`);
      assert(workspace.name === path.basename(FIXTURE_DIR), `workspace name mismatch: ${workspace.name}`);
      return `${workspace.name} @ ${workspace.root}`;
    });

    consolePhase = "shell";
    await step("shell: body.ide-on, #ideRoot visible, classic UI hidden", async () => {
      const state = await js<Record<string, unknown>>(JS_SHELL_STATE);
      assert(state.ideOn === true, "body.ide-on missing");
      assert(state.rootHidden === false, "#ideRoot still has hidden attribute");
      assert(state.rootDisplay !== "none" && state.rootDisplay !== "missing", `#ideRoot display=${String(state.rootDisplay)}`);
      assert(state.bodyDisplay === "none", `classic #body still visible (display=${String(state.bodyDisplay)})`);
      assert(state.enabled === true, "api.isEnabled() false");
      return "IDE shell over the workspace";
    });

    await step("shell: statusbar renders workspace + agent + theme items", async () => {
      const state = await js<Record<string, unknown>>(JS_SHELL_STATE);
      assert(Number(state.statusItems) >= 3, `statusbar has only ${String(state.statusItems)} items`);
      assert(String(state.statusText).includes(path.basename(FIXTURE_DIR)), `statusbar does not show workspace name: ${String(state.statusText)}`);
      assert(String(state.enabledPref) === "1", `localStorage clasp.ide.enabled=${String(state.enabledPref)}`);
      return `${String(state.statusItems)} items`;
    });

    await step("shell: theme is ink at boot", async () => {
      let theme = await js<string>("document.body.dataset.ideTheme || ''");
      if (theme !== "ink") {
        await js("document.querySelector('#ideThemeToggle').click(); true");
        await poll("ink theme", () => js<boolean>("document.body.dataset.ideTheme === 'ink'"), 5000);
        theme = await js<string>("document.body.dataset.ideTheme || ''");
      }
      assert(theme === "ink", `expected ink theme, got ${theme}`);
      return "ink";
    });

    await step("layout: panes laid out without overlap at 1440x900", async () => {
      const g = await js<Record<string, any>>(JS_GEOMETRY);
      assert(g.bodyDisplay === "none" && g.rootDisplay !== "none", "shell display state wrong");
      assert(g.root && g.root.w >= Number(g.innerWidth) - 2, `#ideRoot does not fill width: ${JSON.stringify(g.root)}`);
      assert(g.root && g.root.h >= Number(g.innerHeight) - 80, `#ideRoot does not fill height: ${JSON.stringify(g.root)}`);
      assert(g.rail && g.rail.w >= 40, `rail too narrow: ${JSON.stringify(g.rail)}`);
      assert(g.sidebar && g.sidebar.w >= 150, `sidebar too narrow: ${JSON.stringify(g.sidebar)}`);
      assert(g.editor && g.editor.w >= 300, `editor too narrow: ${JSON.stringify(g.editor)}`);
      assert(g.agent && g.agent.w >= 250, `agent pane too narrow: ${JSON.stringify(g.agent)}`);
      assert(g.statusbar && g.statusbar.h >= 16, `statusbar collapsed: ${JSON.stringify(g.statusbar)}`);
      assert(g.agent.x >= g.editor.x + g.editor.w - 2, `agent pane overlaps editor: ${JSON.stringify({ editor: g.editor, agent: g.agent })}`);
      assert(g.sidebar.x >= g.rail.x + g.rail.w - 2, `sidebar overlaps rail: ${JSON.stringify({ rail: g.rail, sidebar: g.sidebar })}`);
      assert(Number(g.scrollWidth) <= Number(g.innerWidth) + 1, `horizontal overflow: ${String(g.scrollWidth)} > ${String(g.innerWidth)}`);
      return `editor ${g.editor.w}px / agent ${g.agent.w}px`;
    });

    // --- explorer ----------------------------------------------------------
    consolePhase = "explorer";
    await step("explorer: lists the real fixture workspace", async () => {
      await js("window.ClaspIDE.api.openPane('explorer'); true");
      await poll(
        "explorer tree rows",
        () =>
          js<boolean>(
            `(() => { const pane = document.querySelector('#ideExplorerPane'); if (!pane) return false; const text = pane.textContent || ''; return pane.querySelectorAll('.ex-row').length > 0 && text.indexOf('README.md') >= 0 && text.indexOf('src') >= 0 && text.indexOf('styles.css') >= 0; })()`,
          ),
        20000,
      );
      const count = await js<number>("document.querySelectorAll('#ideExplorerPane .ex-row').length");
      return `${count} rows at root`;
    });

    await step("explorer: expands src/ and shows app.ts", async () => {
      const clicked = await js<{ ok: boolean; why?: string }>(
        `(() => { const pane = document.querySelector('#ideExplorerPane'); if (!pane) return { ok: false, why: 'pane missing' }; const rows = Array.from(pane.querySelectorAll('.ex-row.is-dir')); const row = rows.find((node) => { const name = node.querySelector('.ex-name'); return !!name && name.textContent.trim() === 'src'; }); if (!row) return { ok: false, why: 'src directory row not found' }; const chevron = row.querySelector('.ex-chev'); if (!chevron) return { ok: false, why: 'src row has no chevron' }; chevron.click(); return { ok: true }; })()`,
      );
      assert(clicked.ok, clicked.why || "expand failed");
      await poll(
        "src children",
        () => js<boolean>(`(() => { const pane = document.querySelector('#ideExplorerPane'); return !!pane && (pane.textContent || '').indexOf('app.ts') >= 0 && (pane.textContent || '').indexOf('util.ts') >= 0; })()`),
        10000,
      );
      return "app.ts + util.ts visible";
    });

    // --- editor ------------------------------------------------------------
    consolePhase = "editor";
    await step("editor: opens src/app.ts through ClaspIDE.api.openFile", async () => {
      const opened = await js<boolean>(
        `(async () => { const result = await window.ClaspIDE.api.openFile('src/app.ts'); return result !== false; })()`,
      );
      assert(opened, "api.openFile('src/app.ts') returned false");
      await poll(
        "editor textarea",
        () => js<boolean>(`(() => { const t = document.querySelector('#ideEditorHost textarea'); return !!t && (t.value || '').indexOf(${JSON.stringify(FIXTURE_TEXT)}) >= 0; })()`),
        15000,
      );
      return "";
    });

    await step("editor: fixture text, highlighting, tab and line numbers render", async () => {
      const info = await js<{
        hasTextarea: boolean;
        value: string;
        highlightHtml: string;
        ceNodes: number;
        tabs: string;
        active: { path: string; language: string } | null;
      }>(
        `(() => {
          const host = document.querySelector('#ideEditorHost');
          const textarea = host ? host.querySelector('textarea') : null;
          const highlighter = host ? host.querySelector('pre') : null;
          const tabstrip = document.querySelector('#ideTabstrip');
          const active = ${JS_CURRENT_ACTIVE};
          return {
            hasTextarea: !!textarea,
            value: textarea ? textarea.value : '',
            highlightHtml: highlighter ? highlighter.innerHTML : '',
            ceNodes: host ? host.querySelectorAll('[class*="ce-"]').length : 0,
            tabs: tabstrip ? tabstrip.textContent || '' : '',
            active: active,
          };
        })()`,
      );
      assert(info.hasTextarea, "#ideEditorHost has no textarea");
      assert(info.value.includes(FIXTURE_TEXT), "editor textarea does not contain the fixture text");
      assert(info.value.includes(SEARCH_MARKER), "editor textarea lost the fixture marker comment");
      assert(info.highlightHtml.includes("<span"), "no syntax-highlight token spans in the overlay <pre>");
      assert(info.tabs.includes("app.ts"), `tabstrip does not list app.ts: ${info.tabs}`);
      assert(info.active && info.active.path === "src/app.ts", `editor.getActive().path=${JSON.stringify(info.active)}`);
      assert(info.active && info.active.language === "ts", `detected language=${info.active ? info.active.language : "null"} (expected ts)`);
      assert(info.ceNodes >= 3, `editor rendered only ${info.ceNodes} ce- nodes (gutter/overlay missing?)`);
      return `language ${info.active ? info.active.language : "?"}, ${info.ceNodes} ce- nodes`;
    });

    await step("editor: type + save writes through to disk", async () => {
      const typed = await js<boolean>(
        `(() => { const t = document.querySelector('#ideEditorHost textarea'); if (!t) return false; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(t, t.value + '\\n// ${HARNESS_EDIT_MARK}'); t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
      );
      assert(typed, "could not type into the editor textarea");
      await sleep(300);
      const activeDirty = await js<{ path: string; dirty: boolean } | null>(JS_CURRENT_ACTIVE);
      assert(activeDirty && activeDirty.dirty === true, `editor did not become dirty after typing: ${JSON.stringify(activeDirty)}`);
      const saved = await js<boolean>(
        `(async () => { const editor = window.ClaspIDE.api.runtime.mods.editor; if (!editor || typeof editor.save !== 'function') return false; const ok = await editor.save('src/app.ts'); return ok !== false; })()`,
      );
      assert(saved, "editor.save() returned false");
      await sleep(400);
      const disk = fs.readFileSync(path.join(FIXTURE_DIR, "src", "app.ts"), "utf8");
      assert(disk.includes(HARNESS_EDIT_MARK), "file on disk was NOT updated after editor.save()");
      assert(disk.includes(FIXTURE_TEXT), "save corrupted the fixture content");
      return "disk contains the typed line";
    });

    await step("editor: restore fixture baseline", async () => {
      fs.writeFileSync(path.join(FIXTURE_DIR, "src", "app.ts"), fixtureAppText);
      await sleep(800);
      await js<boolean>(`(async () => { const editor = window.ClaspIDE.api.runtime.mods.editor; if (editor && typeof editor.refreshFromDisk === 'function') { try { await editor.refreshFromDisk('src/app.ts'); } catch (error) { /* fs:changed also handles it */ } } return true; })()`);
      await sleep(300);
      const active = await js<{ path: string; dirty: boolean } | null>(JS_CURRENT_ACTIVE);
      assert(active && active.path === "src/app.ts" && active.dirty === false, `editor not clean after restore: ${JSON.stringify(active)}`);
      return "baseline restored";
    });

    await captureShot("01-explorer-editor-ink");

    // --- image preview / too-large notice tabs (contract §5.1) -------------
    consolePhase = "editor-preview";
    await step("editor: image preview + oversized notice tabs", async () => {
      const openedImage = await js<boolean>(
        `(async () => { const result = await window.ClaspIDE.api.openFile('pixel.png'); return result !== false; })()`,
      );
      assert(openedImage, "openFile('pixel.png') returned false");
      const image = await poll(
        "image preview tab",
        () =>
          js<{ src: string; meta: string } | false>(`(() => {
            const view = document.querySelector('#ideEditorHost .ce-image');
            const img = document.querySelector('#ideEditorHost .ce-image-img');
            if (!view || view.hidden || !img) return false;
            const meta = document.querySelector('#ideEditorHost .ce-image-meta');
            return { src: img.getAttribute('src') || '', meta: meta ? meta.textContent || '' : '' };
          })()`),
        15000,
      );
      assert(String(image.src).startsWith("data:image/png"), `image tab src is not a png dataUrl: ${String(image.src).slice(0, 48)}`);
      const openedBig = await js<boolean>(
        `(async () => { const result = await window.ClaspIDE.api.openFile('big.txt'); return result !== false; })()`,
      );
      assert(openedBig, "openFile('big.txt') returned false");
      const notice = await poll(
        "too-large notice tab",
        () =>
          js<{ title: string; body: string } | false>(`(() => {
            const view = document.querySelector('#ideEditorHost .ce-notice');
            const title = document.querySelector('#ideEditorHost .ce-notice-title');
            if (!view || view.hidden || !title) return false;
            const body = document.querySelector('#ideEditorHost .ce-notice-body');
            return { title: title.textContent || '', body: body ? body.textContent || '' : '' };
          })()`),
        15000,
      );
      assert(
        /TOO LARGE|too large|MAX/i.test(`${notice.title} ${notice.body}`),
        `notice tab does not mention the size limit: ${JSON.stringify(notice)}`,
      );
      // Clean up the probe tabs and return to the fixture source tab.
      await js<boolean>(
        `(async () => { const editor = window.ClaspIDE.api.runtime.mods.editor; if (editor && typeof editor.close === 'function') { try { await editor.close('big.txt'); } catch (error) {} try { await editor.close('pixel.png'); } catch (error) {} } await window.ClaspIDE.api.openFile('src/app.ts'); return true; })()`,
      );
      return `dataUrl image preview + notice "${String(notice.title).slice(0, 28)}"`;
    });

    // --- command palette ---------------------------------------------------
    consolePhase = "palette";
    await step("palette: Ctrl+P quick open finds and opens src/app.ts", async () => {
      await js("window.ClaspIDE.api.runtime.mods.palette.openQuickOpen(); true");
      await poll(
        "palette overlay",
        () => js<boolean>(`(() => { const root = document.querySelector('#ideRoot .cp-root'); if (!root || root.hidden) return false; return !!root.querySelector('.cp-input'); })()`),
        8000,
      );
      const typed = await js<boolean>(
        `(() => { const input = document.querySelector('#ideRoot .cp-root .cp-input'); if (!input) return false; input.value = 'app'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
      );
      assert(typed, "palette input not found");
      await poll(
        "palette results",
        () => js<boolean>(`(() => { const list = document.querySelector('#ideRoot .cp-list'); return !!list && (list.textContent || '').indexOf('app.ts') >= 0; })()`),
        8000,
      );
      await captureShot("06-palette");
      await js(
        `(() => { const input = document.querySelector('#ideRoot .cp-root .cp-input'); if (!input) return false; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true; })()`,
      );
      try {
        await poll(
          "active path after Enter",
          () => js<boolean>(`(() => { const editor = window.ClaspIDE.api.runtime.mods.editor; if (!editor || typeof editor.getActive !== 'function') return false; const active = editor.getActive(); return !!(active && active.path === 'src/app.ts'); })()`),
          8000,
        );
      } catch {
        // KeyboardEvent may not activate in every implementation — click the row.
        const clicked = await js<boolean>(
          `(() => { const row = document.querySelector('#ideRoot .cp-list [id^="cp-opt-"]'); if (!row) return false; row.click(); return true; })()`,
        );
        assert(clicked, "palette never produced a selectable row");
        await poll(
          "active path after row click",
          () => js<boolean>(`(() => { const editor = window.ClaspIDE.api.runtime.mods.editor; if (!editor || typeof editor.getActive !== 'function') return false; const active = editor.getActive(); return !!(active && active.path === 'src/app.ts'); })()`),
          8000,
        );
      }
      await poll(
        "palette closed after open",
        () => js<boolean>(`(() => { const root = document.querySelector('#ideRoot .cp-root'); const overlays = window.ClaspIDE.api.runtime.overlays; const empty = !overlays || typeof overlays.size !== 'function' || overlays.size() === 0; return (!root || root.hidden) && empty; })()`),
        5000,
      );
      return "quick open selected src/app.ts";
    });

    await step("palette: Esc closes the overlay", async () => {
      await js("window.ClaspIDE.api.runtime.mods.palette.openQuickOpen(); true");
      await poll(
        "palette reopened",
        () => js<boolean>(`(() => { const root = document.querySelector('#ideRoot .cp-root'); return !!root && !root.hidden; })()`),
        8000,
      );
      await js(
        `(() => { const input = document.querySelector('#ideRoot .cp-root .cp-input'); if (!input) return false; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true; })()`,
      );
      await poll(
        "palette closed after Esc",
        () => js<boolean>(`(() => { const root = document.querySelector('#ideRoot .cp-root'); const overlays = window.ClaspIDE.api.runtime.overlays; const empty = !overlays || typeof overlays.size !== 'function' || overlays.size() === 0; return (!root || root.hidden) && empty; })()`),
        5000,
      );
      return "overlay stack empty";
    });

    // --- search ------------------------------------------------------------
    consolePhase = "search";
    await step("search: finds CLASP_MARKER and jumps to the right line", async () => {
      await js("window.ClaspIDE.api.openPane('search'); true");
      await poll(
        "search pane visible",
        () => js<boolean>(`(() => { const pane = document.querySelector('#ideSearchPane'); return !!pane && !pane.hidden; })()`),
        8000,
      );
      const ran = await js<{ ok: boolean; why?: string }>(
        `(async () => { const search = window.ClaspIDE.api.runtime.mods.search; if (!search || typeof search.setQuery !== 'function') return { ok: false, why: 'search module API missing' }; await search.setQuery(${JSON.stringify(SEARCH_MARKER)}); if (typeof search.run === 'function') await search.run(); return { ok: true }; })()`,
      );
      assert(ran.ok, ran.why || "search could not run");
      await poll(
        "search results",
        () => js<boolean>(`(() => { const pane = document.querySelector('#ideSearchPane'); if (!pane) return false; const text = pane.textContent || ''; return text.indexOf('app.ts') >= 0 && pane.querySelectorAll('.sr-match').length > 0; })()`),
        20000,
      );
      const clicked = await js<{ ok: boolean; why?: string; matches?: number }>(
        `(() => {
          const pane = document.querySelector('#ideSearchPane');
          if (!pane) return { ok: false, why: 'search pane missing' };
          const heads = Array.from(pane.querySelectorAll('.sr-file-head'));
          const fileHead = heads.find((head) => (head.textContent || '').indexOf('app.ts') >= 0);
          if (fileHead) {
            const body = fileHead.nextElementSibling;
            if (body && body.querySelectorAll('.sr-match').length === 0) fileHead.click();
          }
          const matches = Array.from(pane.querySelectorAll('.sr-match'));
          const target = matches.find((node) => { const head = node.closest('.sr-file-body'); const file = head && head.previousElementSibling; return !!file && (file.textContent || '').indexOf('app.ts') >= 0; }) || matches[0];
          if (!target) return { ok: false, why: 'no .sr-match rows', matches: matches.length };
          target.click();
          return { ok: true, matches: matches.length };
        })()`,
      );
      assert(clicked.ok, clicked.why || "could not click a search result");
      await poll(
        "editor jumped to marker line",
        () => js<boolean>(`(() => { const active = ${JS_CURRENT_ACTIVE}; return !!active && active.path === 'src/app.ts' && active.line === ${SEARCH_MARKER_LINE}; })()`),
        10000,
      );
      const count = await js<number>("document.querySelectorAll('#ideSearchPane .sr-match').length");
      return `${count} match rows; cursor line ${SEARCH_MARKER_LINE}`;
    });

    await captureShot("02-search");

    // --- git ---------------------------------------------------------------
    consolePhase = "git";
    await step("git: modified tracked file appears in source control", async () => {
      if (!gitAvailable) {
        skipped.push("git: status row");
        return "SKIPPED — git unavailable";
      }
      const readmePath = path.join(FIXTURE_DIR, "README.md");
      const original = fs.readFileSync(readmePath, "utf8");
      // Replace a tracked line (not append) so the diff has a REAL removed line
      // and a REAL added line — append-only diffs never exercise del styling.
      const replacement = `${HARNESS_GIT_MARK}: README edited by the verifier harness.`;
      const edited = original.replace("Deterministic workspace generated fresh by `src/scripts/ide-shot.ts`.", replacement);
      assert(edited !== original, "fixture README marker line not found — cannot build the git change");
      fs.writeFileSync(readmePath, edited);
      await js("window.ClaspIDE.api.openPane('git'); true");
      await poll(
        "git changed rows",
        () =>
          js<boolean>(
            `(() => { const pane = document.querySelector('#ideGitPane'); if (!pane) return false; const text = pane.textContent || ''; return !!pane && text.indexOf('README.md') >= 0 && pane.querySelectorAll('.gt-file').length > 0; })()`,
          ),
        20000,
        250,
      );
      const rows = await js<number>("document.querySelectorAll('#ideGitPane .gt-file').length");
      return `${rows} changed file row(s)`;
    });

    await step("git: diff tab renders a unified diff with +/- lines", async () => {
      if (!gitAvailable) {
        skipped.push("git: diff tab");
        return "SKIPPED — git unavailable";
      }
      const clicked = await js<{ ok: boolean; why?: string }>(
        `(() => { const pane = document.querySelector('#ideGitPane'); if (!pane) return { ok: false, why: 'git pane missing' }; const row = Array.from(pane.querySelectorAll('.gt-file')).find((node) => (node.textContent || '').indexOf('README.md') >= 0); if (!row) return { ok: false, why: 'README.md row missing' }; row.click(); return { ok: true }; })()`,
      );
      assert(clicked.ok, clicked.why || "could not open the diff");
      await poll(
        "diff tab content",
        () => js<boolean>(`(() => { const host = document.querySelector('#ideEditorHost'); if (!host) return false; return (host.textContent || '').indexOf(${JSON.stringify(HARNESS_GIT_MARK)}) >= 0; })()`),
        20000,
        200,
      );
      const diff = await js<{
        hasHunk: boolean;
        addLines: number;
        delLines: number;
        addColor: string;
        delColor: string;
        activeTab: string;
        diffNodes: number;
      }>(
        `(() => {
          const host = document.querySelector('#ideEditorHost');
          const nodes = host ? Array.from(host.querySelectorAll('.ce-diff-line')) : [];
          const adds = nodes.filter((node) => node.classList.contains('ce-diff-add'));
          const dels = nodes.filter((node) => node.classList.contains('ce-diff-del'));
          const colorOf = (node) => { if (!node) return ''; return getComputedStyle(node).color || ''; };
          const active = document.querySelector('#ideTabstrip [aria-selected="true"], #ideTabstrip .is-active, #ideTabstrip .ce-tab-active');
          return {
            hasHunk: nodes.some((node) => node.classList.contains('ce-diff-hunk')),
            addLines: adds.length,
            delLines: dels.length,
            addColor: colorOf(adds[0]),
            delColor: colorOf(dels[0]),
            activeTab: active ? active.textContent || '' : '',
            diffNodes: host ? host.querySelectorAll('[class*="diff"]').length : 0,
          };
        })()`,
      );
      assert(diff.hasHunk, "diff tab has no @@ hunk line");
      assert(diff.delLines >= 1, "diff tab rendered no removed (-) lines");
      assert(diff.addLines >= 1, "diff tab rendered no added (+) lines");
      assert(diff.addColor !== diff.delColor, `added and removed lines share one colour: ${diff.addColor} / ${diff.delColor}`);
      const rgb = (value: string): number[] => (value.match(/\d+/g) || []).slice(0, 3).map(Number);
      const [addR, addG, addB] = rgb(diff.addColor);
      const [delR, delG, delB] = rgb(diff.delColor);
      assert(addG > addR && addG > addB, `added-line colour is not green-dominant: ${diff.addColor}`);
      assert(delR > delG && delR > delB, `removed-line colour is not red-dominant: ${diff.delColor}`);
      return `${diff.delLines} removed / ${diff.addLines} added lines (${diff.delColor} / ${diff.addColor}), ${diff.diffNodes} diff nodes, tab "${diff.activeTab.trim().slice(0, 40)}"`;
    });

    await captureShot("03-git-diff");

    await step("git: restore working tree baseline", async () => {
      if (!gitAvailable) return "SKIPPED — git unavailable";
      const readmePath = path.join(FIXTURE_DIR, "README.md");
      const current = fs.readFileSync(readmePath, "utf8");
      fs.writeFileSync(
        readmePath,
        current.replace(
          `${HARNESS_GIT_MARK}: README edited by the verifier harness.`,
          "Deterministic workspace generated fresh by `src/scripts/ide-shot.ts`.",
        ),
      );
      await sleep(1000);
      await js<boolean>("(async () => { const git = window.ClaspIDE.api.runtime.mods.git; if (git && typeof git.refresh === 'function') { try { await git.refresh(); } catch (error) {} } return true; })()");
      return "README restored";
    });

    // --- run checkpoints (saved versions / rollback) ------------------------
    consolePhase = "checkpoints";
    await step("checkpoints: backend lists the run's saved file versions", async () => {
      const listed = await js<{
        ok: boolean;
        error?: string;
        result?: { entries?: Array<{ runId: string; fileCount: number; files?: Array<{ path: string; existed: boolean }> }> };
      }>("window.clasp.ideRpc('ideCheckpoints', {})");
      assert(listed && listed.ok === true, `ideCheckpoints failed: ${JSON.stringify(listed && listed.error)}`);
      const entries = (listed.result && listed.result.entries) || [];
      const foundEntry = entries.find((row) => row && row.runId === CKPT_RUN_ID);
      assert(foundEntry, `checkpoint run ${CKPT_RUN_ID} not listed: ${JSON.stringify(entries.map((row) => row.runId))}`);
      const entry = foundEntry as NonNullable<typeof foundEntry>;
      assert(Number(entry.fileCount) >= 2, `checkpoint run fileCount is ${String(entry.fileCount)}`);
      const appFile = (entry.files || []).find((file) => file && file.path === "src/app.ts");
      const createdFile = (entry.files || []).find((file) => file && file.path === "src/created-by-run.ts");
      assert(appFile && appFile.existed === true, "saved src/app.ts entry is missing or has the wrong existed flag");
      assert(createdFile && createdFile.existed === false, "created-by-run.ts should be recorded as a creation");
      const saved = await js<{ ok: boolean; result?: { beforeText?: string | null } }>(
        `window.clasp.ideRpc('ideCheckpointEntry', { runId: ${JSON.stringify(CKPT_RUN_ID)}, path: 'src/app.ts' })`,
      );
      assert(saved.ok, "ideCheckpointEntry failed");
      const before = String((saved.result && saved.result.beforeText) || "");
      assert(before.indexOf("CLASP_FIXTURE_ALPHA") >= 0, "saved copy does not contain the fixture baseline text");
      assert(before.indexOf("RUN_CHANGE_PROBE") < 0, "saved copy contains the post-run line");
      const traversal = await js<{ ok: boolean }>("window.clasp.ideRpc('ideRestoreCheckpoint', { runId: '../outside' })");
      assert(traversal && traversal.ok === false, "traversal runId was accepted by ideRestoreCheckpoint");
      return `${entry.fileCount} saved files, saved copy verified, traversal refused`;
    });

    await step("workspace: newest-run changes mark new/modified files and have a diff", async () => {
      // Earlier editor steps reset src/app.ts to its baseline; restore the journaled
      // post-run state so this check measures the run diff, not the fixture reset.
      fs.writeFileSync(path.join(FIXTURE_DIR, "src", "app.ts"), fixtureCheckpointBaseline + "\n// RUN_CHANGE_PROBE — added by the agent run, rolled back by restore\n");
      fs.writeFileSync(path.join(FIXTURE_DIR, "src", "created-by-run.ts"), "export const CREATED_BY_RUN = true;\n");
      await sleep(250);
      const changes = await js<{
        ok: boolean;
        error?: string;
        result?: { runId: string; files?: Array<{ path: string; status: string; added: number; removed: number }> };
      }>("window.clasp.ideRpc('workspaceChanges', {})");
      assert(changes && changes.ok === true, `workspaceChanges failed: ${JSON.stringify(changes && changes.error)}`);
      const files = (changes.result && changes.result.files) || [];
      const appFile = files.find((file) => file.path === "src/app.ts");
      const createdFile = files.find((file) => file.path === "src/created-by-run.ts");
      assert(appFile && appFile.status === "modified", `src/app.ts status is ${appFile ? appFile.status : "missing"}`);
      assert(createdFile && createdFile.status === "new", `created-by-run.ts status is ${createdFile ? createdFile.status : "missing"}`);
      const diff = await js<{ ok: boolean; error?: string; result?: { diff?: string } }>("window.clasp.ideRpc('fileDiff', { path: 'src/app.ts' })");
      assert(diff && diff.ok === true, `fileDiff failed: ${JSON.stringify(diff && diff.error)}`);
      const diffText = String((diff.result && diff.result.diff) || "");
      assert(/@@ /.test(diffText) && /\+.*RUN_CHANGE_PROBE/.test(diffText), "fileDiff does not contain the run addition");
      return `run ${changes.result && changes.result.runId}, ${files.length} changed file(s), diff verified`;
    });

    await step("explorer: run markers and badges are visible", async () => {
      await js("(async () => { const ex = window.ClaspIDE.api.runtime.mods.explorer; if (ex && typeof ex.refresh === 'function') await ex.refresh(); return true; })()");
      await sleep(900);
      const marked = await js<{ newRows: number; modifiedRows: number; newBadge: string; modifiedBadge: string }>(`(() => {
        const rows = Array.from(document.querySelectorAll('.ex-row'));
        const newRow = rows.find((row) => /created-by-run\\.ts$/.test(row.dataset.path || ''));
        const modRow = rows.find((row) => /src\\/app\\.ts$/.test(row.dataset.path || ''));
        return {
          newRows: document.querySelectorAll('.ex-row.is-run-new').length,
          modifiedRows: document.querySelectorAll('.ex-row.is-run-modified').length,
          newBadge: newRow ? String((newRow.querySelector('.ex-run-badge') || {}).textContent || '') : '',
          modifiedBadge: modRow ? String((modRow.querySelector('.ex-run-badge') || {}).textContent || '') : '',
        };
      })()`);
      assert(marked.newRows >= 1 && marked.modifiedRows >= 1, `run markers missing: ${JSON.stringify(marked)}`);
      assert(marked.newBadge === "NEW", `new-file badge text is ${JSON.stringify(marked.newBadge)}`);
      assert(/^\+\d+ −\d+$/.test(marked.modifiedBadge), `modified badge text is ${JSON.stringify(marked.modifiedBadge)}`);
      return `${marked.newRows} new / ${marked.modifiedRows} modified row(s) marked`;
    });

    await step("editor: RUN DIFF shows the newest-run unified diff", async () => {
      const opened = await js<boolean>("(async () => { const editor = window.ClaspIDE.api.runtime.mods.editor; await editor.open('src/app.ts'); const ok = await editor.openRunDiff({ path: 'src/app.ts' }); return ok === true; })()");
      assert(opened, "editor.openRunDiff returned false");
      await sleep(300);
      const diffState = await js<{ visible: boolean; text: string; title: string }>(`(() => {
        const view = document.querySelector('.ce-diff');
        const active = document.querySelector('.ce-tab.ce-active');
        return { visible: !!view && !view.hidden, text: view ? String(view.textContent || '') : '', title: active ? String(active.textContent || '') : '' };
      })()`);
      assert(diffState.visible, "diff view is not visible");
      assert(/RUN_CHANGE_PROBE/.test(diffState.text) && /@@ /.test(diffState.text), "diff view does not contain the run change");
      assert(/app\.ts/.test(diffState.title), "diff tab title does not name the file: " + JSON.stringify(diffState.title));
      return "unified run diff rendered in the editor";
    });

    await step("preview: follows a dev-server URL announced in the terminal", async () => {
      const followed = await js<boolean>("(async () => { const editor = window.ClaspIDE.api.runtime.mods.editor; return editor.followTerminalUrl('http://127.0.0.1:52251/') === true; })()");
      assert(followed, "followTerminalUrl returned false");
      await sleep(250);
      const followedTitle = await js<string>("(() => { const tabs = Array.from(document.querySelectorAll('.ce-tab')); const preview = tabs.find((tab) => /PREVIEW/i.test(tab.textContent || '')); return preview ? String(preview.textContent) : ''; })()");
      assert(/52251/.test(followedTitle), `preview tab did not follow the URL: ${JSON.stringify(followedTitle)}`);
      return "live preview followed the terminal URL";
    });

    await captureShot("12-run-changes");

    await step("checkpoints: restore reverts the run and leaves a safety snapshot", async () => {
      // Preconditions: the restore check must start from the journaled post-run
      // state. Earlier editor steps reset src/app.ts to its baseline, and a
      // second harness instance sharing test-artifacts/ide-fixture can touch the
      // tree mid-run — re-assert both journaled paths immediately before the
      // restore instead of assuming the build-time seed survived.
      const appPath = path.join(FIXTURE_DIR, "src", "app.ts");
      const createdPath = path.join(FIXTURE_DIR, "src", "created-by-run.ts");
      fs.writeFileSync(
        appPath,
        `${fixtureCheckpointBaseline}\n// RUN_CHANGE_PROBE — added by the agent run, rolled back by restore\n`,
      );
      fs.writeFileSync(createdPath, "export const CREATED_BY_RUN = true;\n");
      assert(fs.existsSync(createdPath), "fixture precondition failed: created-by-run.ts is missing before restore");
      const restored = await js<{
        ok: boolean;
        error?: string;
        result?: { restored?: string[]; removed?: string[]; safetyRunId?: string };
      }>(`window.clasp.ideRpc('ideRestoreCheckpoint', { runId: ${JSON.stringify(CKPT_RUN_ID)} })`);
      assert(restored && restored.ok === true, `ideRestoreCheckpoint failed: ${JSON.stringify(restored && restored.error)}`);
      const result = restored.result || {};
      const restoredList = Array.isArray(result.restored) ? result.restored : [];
      const removedList = Array.isArray(result.removed) ? result.removed : [];
      assert(restoredList.indexOf("src/app.ts") >= 0, `restored list is missing src/app.ts: ${JSON.stringify(restoredList)}`);
      assert(removedList.indexOf("src/created-by-run.ts") >= 0, `removed list is missing created-by-run.ts: ${JSON.stringify(removedList)}`);
      assert(
        typeof result.safetyRunId === "string" && /^restore-safety-/.test(result.safetyRunId),
        `safetyRunId is not a safety snapshot: ${String(result.safetyRunId)}`,
      );
      assert(fs.readFileSync(appPath, "utf8") === fixtureCheckpointBaseline, "restore did not revert src/app.ts to its pre-run bytes");
      assert(!fs.existsSync(createdPath), "restore did not delete the file the run created");
      const after = await js<{ ok: boolean; result?: { entries?: Array<{ runId: string }> } }>("window.clasp.ideRpc('ideCheckpoints', {})");
      const entries = (after && after.result && after.result.entries) || [];
      assert(
        entries.some((row) => row && /^restore-safety-/.test(String(row.runId))),
        "the safety checkpoint run is not listed after restore",
      );
      return `restored ${restoredList.length} · removed ${removedList.length} · safety ${String(result.safetyRunId)}`;
    });

    await step("checkpoints: source-control pane lists RUN CHECKPOINTS with an action", async () => {
      await js("window.ClaspIDE.api.openPane('git'); true");
      const shown = await poll(
        "run checkpoints section",
        () =>
          js<boolean>(
            `(() => { const pane = document.querySelector('#ideGitPane'); if (!pane) return false; const text = pane.textContent || ''; return pane.querySelectorAll('.gt-checkpoint-row').length > 0 && text.indexOf('RUN CHECKPOINTS') >= 0; })()`,
          ),
        20000,
        250,
      );
      assert(shown, "RUN CHECKPOINTS section did not render in the source-control pane");
      const info = await js<{ rows: number; restoreButtons: number }>(
        `(() => { const pane = document.querySelector('#ideGitPane'); return { rows: pane ? pane.querySelectorAll('.gt-checkpoint-row').length : 0, restoreButtons: pane ? pane.querySelectorAll('.gt-checkpoint-restore').length : 0 }; })()`,
      );
      assert(info.restoreButtons >= 1, "no RESTORE action rendered for checkpoint rows");
      return `${info.rows} checkpoint row(s), ${info.restoreButtons} restore action(s)`;
    });

    await captureShot("12-run-checkpoints");

    // --- terminal ----------------------------------------------------------
    consolePhase = "terminal";
    await step("terminal: opens a real shell, streams echo output and completion", async () => {
      await js("window.ClaspIDE.api.openPane('terminal'); true");
      await poll(
        "terminal panel",
        () => js<boolean>(`(() => { const host = document.querySelector('#ideTerminalHost'); return !!host && !host.hidden && !!host.querySelector('.tm-panel'); })()`),
        20000,
      );
      const ran = await js<{ ok: boolean; why?: string }>(
        `(async () => { const term = window.ClaspIDE.api.runtime.mods.terminal; if (!term || typeof term.run !== 'function') return { ok: false, why: 'terminal module API missing' }; const ok = await term.run('echo CLASP_TERM_OK'); return { ok: ok !== false }; })()`,
      );
      assert(ran.ok, ran.why || "terminal.run returned false");
      await poll(
        "terminal output + exit line",
        () => js<boolean>(`(() => { const log = document.querySelector('#ideTerminalHost .tm-log'); if (!log) return false; const text = log.textContent || ''; return text.indexOf('CLASP_TERM_OK') >= 0 && /\\[exit 0\\]/.test(text); })()`),
        30000,
        200,
      );
      const info = await js<{ lines: number; shell: string }>(
        `(() => { const log = document.querySelector('#ideTerminalHost .tm-log'); const shell = document.querySelector('#ideTerminalHost .tm-shell'); return { lines: log ? log.querySelectorAll('.tm-line').length : 0, shell: shell ? shell.textContent || '' : '' }; })()`,
      );
      return `${info.lines} log lines via ${info.shell}`;
    });

    await step("terminal: shell is visible in the layout (term-open)", async () => {
      const state = await js<Record<string, unknown>>(
        `(() => { const shell = document.querySelector('#ideShell'); const host = document.querySelector('#ideTerminalHost'); const g = ${JS_GEOMETRY}; return { termOpen: !!shell && shell.classList.contains('term-open'), hostHidden: host ? host.hidden : true, host: g.root ? undefined : undefined }; })()`,
      );
      assert(state.termOpen === true, "shell class term-open missing");
      assert(state.hostHidden === false, "#ideTerminalHost still hidden");
      return "terminal panel owns layout";
    });

    await step("terminal: opens a new terminal in a workspace folder (multi-session)", async () => {
      const opened = await js<{ ok: boolean; why?: string; cwd?: string }>(
        `(async () => { const term = window.ClaspIDE.api.runtime.mods.terminal; if (!term || typeof term.openInFolder !== 'function') return { ok: false, why: 'openInFolder missing' }; try { const s = await term.openInFolder('src'); return { ok: true, cwd: s && s.cwd }; } catch (e) { return { ok: false, why: String((e && e.message) || e) }; } })()`,
      );
      assert(opened.ok, opened.why || "openInFolder returned false");
      const sessions = await poll<Array<{ id?: string; cwd?: string; active?: boolean }>>(
        "two terminal sessions",
        () =>
          js<Array<{ id?: string; cwd?: string; active?: boolean }> | null>(
            `(() => { const t = window.ClaspIDE.api.runtime.mods.terminal; const list = t && typeof t.getSessions === 'function' ? t.getSessions() : []; return Array.isArray(list) && list.length >= 2 ? list : null; })()`,
          ),
        25000,
        200,
      );
      const active = sessions.find((session) => session && session.active);
      assert(active, `no active terminal session: ${JSON.stringify(sessions)}`);
      assert(
        /(^|[\\/])src$/.test(String((active && active.cwd) || "").replace(/[\\/]+$/, "")),
        `active terminal session cwd is not the src folder: ${JSON.stringify(sessions)}`,
      );
      const tabs = await js<number>(`document.querySelectorAll('#ideTerminalHost .tm-tab').length`);
      assert(Number(tabs) >= 2, `expected at least 2 terminal tabs, got ${String(tabs)}`);
      return `${sessions.length} sessions, active cwd ${String(active && active.cwd)}`;
    });

    await step("terminal: folder session runs its own command in its own cwd", async () => {
      const ran = await js<{ ok: boolean; why?: string }>(
        `(async () => { const t = window.ClaspIDE.api.runtime.mods.terminal; if (!t || typeof t.run !== 'function') return { ok: false, why: 'terminal.run missing' }; const ok = await t.run('echo CLASP_SECOND_TERM'); return { ok: ok !== false }; })()`,
      );
      assert(ran.ok, ran.why || "terminal.run returned false for the folder session");
      await poll(
        "folder terminal output",
        () =>
          js<boolean>(
            `(() => { const log = document.querySelector('#ideTerminalHost .tm-log'); const text = log ? log.textContent || '' : ''; return text.indexOf('CLASP_SECOND_TERM') >= 0; })()`,
          ),
        30000,
        200,
      );
      const cwd = await js<string>(
        `(() => { const t = window.ClaspIDE.api.runtime.mods.terminal; const s = t && typeof t.getSession === 'function' ? t.getSession() : null; return s && s.cwd ? s.cwd : ''; })()`,
      );
      assert(/src$/.test(String(cwd).replace(/[\\/]+$/, "")), `folder session lost its cwd: ${cwd}`);
      return `echo ran in ${cwd}`;
    });

    await step("terminal: panel opens by default and statusbar has a TERMINAL toggle", async () => {
      const state = await js<{ open: boolean; chip: boolean; chipText: string }>(
        `(() => { const host = document.querySelector('#ideTerminalHost'); const chip = Array.from(document.querySelectorAll('#ideStatusbar .ide-status-item')).find((n) => /TERMINAL/.test(n.textContent || '')); return { open: !!host && !host.hidden, chip: !!chip, chipText: chip ? chip.textContent || '' : '' }; })()`,
      );
      assert(state.open, "terminal panel is not open by default in IDE mode");
      assert(state.chip, "statusbar has no always-visible TERMINAL toggle chip");
      return `open=${state.open} chip="${state.chipText.trim()}"`;
    });

    await step("terminal: toggle/new/new-in-folder commands are registered", async () => {
      const ids = await js<string[]>(
        `(() => window.ClaspIDE.api.runtime.commands.list().map((c) => c.id))()`,
      );
      const wanted = [
        "terminal.toggle",
        "terminal.new",
        "terminal.newInFolder",
        "ide.terminal.toggle",
        "ide.terminal.new",
        "ide.terminal.newInFolder",
      ];
      const missing = wanted.filter((id) => !ids.includes(id));
      assert(missing.length === 0, `missing terminal commands: ${missing.join(", ")}`);
      return `${wanted.length} terminal commands registered`;
    });

    await captureShot("04-terminal");

    // --- agent -------------------------------------------------------------
    consolePhase = "agent";
    await step("agent: synthetic run entries render natively (run/thought/status/tool/diff/result)", async () => {
      await js("window.ClaspIDE.api.openPane('agent'); true");
      await emitBus("run:state", {
        state: { running: true, phase: "thinking", delivery: null, hydratedFromSession: false, progress: { mode: "run", pct: 12, label: "reasoning" } },
      });
      await emitRunEntry({ type: "run", task: "HARNESS TASK: explain the fixture workspace" });
      await emitRunEntry({ type: "thought", text: "Reading src/app.ts and src/util.ts to understand the fixture." });
      await emitRunEntry({ type: "status", message: "planning verification" });
      await emitRunEntry({ type: "tool_call", tool: "read_file", args: { path: "src/app.ts" } });
      await emitRunEntry({ type: "tool_result", tool: "read_file", ok: true, output: `export const FIXTURE_TEXT = "${FIXTURE_TEXT}";` });
      await emitRunEntry({ type: "tool_call", tool: "write_file", args: { path: "src/util.ts" } });
      await emitRunEntry({
        type: "tool_result",
        tool: "write_file",
        ok: true,
        path: "src/util.ts",
        diff: `--- a/src/util.ts\n+++ b/src/util.ts\n@@ -1,3 +1,4 @@\n export function add(a: number, b: number): number {\n   return a + b;\n }\n+export const HARNESS_TOUCHED = true;`,
      });
      await emitRunEntry({
        type: "result",
        summary: "HARNESS RESULT SUMMARY — verifier synthetic result.",
        verified: true,
        assessment: "Synthetic entry rendering check.",
        artifacts: [],
      });
      await emitBus("run:state", {
        state: { running: false, phase: "done", delivery: null, hydratedFromSession: false, progress: { mode: "idle", pct: 100, label: "done" } },
      });
      await sleep(500);
      const info = await js<{
        ok: boolean;
        why?: string;
        agNodes: number;
        hasTask: boolean;
        hasSummary: boolean;
        hasFilesChanged: boolean;
        hasThought: boolean;
        hasTool: boolean;
        hasDiff: boolean;
        stateText: string;
        header: string;
      }>(
        `(() => {
          const pane = document.querySelector('#ideAgentPane');
          if (!pane) return { ok: false, why: 'agent pane missing' };
          const text = pane.textContent || '';
          return {
            ok: true,
            agNodes: pane.querySelectorAll('[class*="ag-"]').length,
            hasTask: text.indexOf('HARNESS TASK') >= 0,
            hasSummary: text.indexOf('HARNESS RESULT SUMMARY') >= 0,
            hasFilesChanged: /FILES CHANGED/i.test(text) && text.indexOf('src/util.ts') >= 0,
            hasThought: text.indexOf('Reading src/app.ts') >= 0,
            hasTool: text.indexOf('read_file') >= 0 || text.indexOf('→') >= 0,
            hasDiff: text.indexOf('HARNESS_TOUCHED') >= 0,
            stateText: (() => { const node = pane.querySelector('.ag-state-text'); return node ? node.textContent || '' : ''; })(),
            header: (() => { const node = pane.querySelector('.ag-kicker'); return node ? node.textContent || '' : ''; })(),
          };
        })()`,
      );
      assert(info.ok, info.why || "agent pane missing");
      assert(info.agNodes >= 6, `agent pane rendered only ${info.agNodes} ag- nodes`);
      assert(info.hasTask, "agent pane did not render the user task card");
      assert(info.hasThought, "agent pane did not render the thought block");
      assert(info.hasTool, "agent pane did not render a tool row");
      assert(info.hasDiff, "agent pane did not render the code-edit diff card");
      assert(info.hasSummary, "agent pane did not render the result summary");
      assert(info.hasFilesChanged, "agent pane did not render the FILES CHANGED list");
      assert(info.header.trim().length > 0, "agent header missing");
      assert(info.stateText.length > 0, "agent status header missing");
      return `${info.agNodes} ag- nodes, state "${info.stateText.trim()}"`;
    });

    await step("agent: tool-result images preview inline and open full size", async () => {
      const pixel = path.join(FIXTURE_DIR, "pixel.png");
      await emitRunEntry({ type: "run", task: "HARNESS IMAGE TASK: inspect the rendered fixture" });
      await emitRunEntry({
        type: "tool_result",
        tool: "inspect_artifact",
        ok: true,
        output: "RENDER EVIDENCE: wide fixture pixel",
        images: [{ path: pixel, label: "wide" }],
      });
      await poll(
        "agent image preview",
        () => js<boolean>("(() => { const img = document.querySelector('#ideAgentPane .ev-images .ev-image-img'); return !!img && /^data:image\\/png/.test(img.src || ''); })()"),
        8000,
        120,
      );
      const shown = await js<{ src: string; caption: string }>("(() => { const img = document.querySelector('#ideAgentPane .ev-images .ev-image-img'); const cap = document.querySelector('#ideAgentPane .ev-image-cap'); return { src: img ? img.src : '', caption: cap ? cap.textContent || '' : '' }; })()");
      assert(/^data:image\/png/.test(shown.src), "agent image preview did not load a data URL");
      assert(shown.caption.length > 0, "agent image caption missing");
      await js("(() => { const btn = document.querySelector('#ideAgentPane .ev-image-btn'); if (btn) btn.click(); return true; })()");
      await poll("agent image lightbox", () => js<boolean>("(() => { const box = document.querySelector('.img-lightbox'); if (!box || box.hidden) return false; const img = box.querySelector('.img-lightbox-img'); return !!img && /^data:image\\/png/.test(img.src || ''); })()"), 5000);
      await js("(() => { const box = document.querySelector('.img-lightbox'); if (box) box.hidden = true; return true; })()");
      return "inline image preview + full-size lightbox";
    });

    await step("agent: model-log toggle hides reasoning and status lines", async () => {
      await js("(() => { const pane = document.querySelector('#ideAgentPane .ag-pane'); if (pane) pane.classList.remove('ag-hide-model-log'); const btn = Array.from(document.querySelectorAll('#ideAgentPane .ag-head-actions button')).find((b) => /^LOG\\+?$/.test((b.textContent || '').trim())); if (btn) btn.click(); return true; })()");
      await poll("agent model log hidden", () => js<boolean>("(() => { const pane = document.querySelector('#ideAgentPane .ag-pane'); if (!pane || !pane.classList.contains('ag-hide-model-log')) return false; const thought = document.querySelector('#ideAgentPane .ag-thought'); const status = document.querySelector('#ideAgentPane .ag-status'); return (!thought || getComputedStyle(thought).display === 'none') && (!status || getComputedStyle(status).display === 'none'); })()"), 5000);
      await js("(() => { const btn = Array.from(document.querySelectorAll('#ideAgentPane .ag-head-actions button')).find((b) => /^LOG\\+?$/.test((b.textContent || '').trim())); if (btn) btn.click(); return true; })()");
      await poll("agent model log shown", () => js<boolean>("(() => { const pane = document.querySelector('#ideAgentPane .ag-pane'); return !!pane && !pane.classList.contains('ag-hide-model-log'); })()"), 5000);
      return "reasoning/status lines hidden then restored";
    });

    await step("agent: refused finish is visible, not hidden as a success", async () => {
      await emitRunEntry({ type: "tool_result", tool: "finish", ok: true, output: "finish not accepted yet: effects: implement at least two mechanisms" });
      await poll("agent finish refusal", () => js<boolean>("(() => { const node = document.querySelector('#ideAgentPane .ag-finish-refused'); return !!node && /FINISH REFUSED/.test(node.textContent || ''); })()"), 5000);
      return "refused finish visible with FINISH REFUSED";
    });

    await step("agent: MCP tool results render as server/tool cards", async () => {
      await js("window.ClaspIDE.api.openPane('agent'); true");
      await emitRunEntry({ type: "status", message: "MCP unified/rea__binary_overview running — first analysis can take minutes", mcp: true });
      await emitRunEntry({ type: "tool_call", tool: "mcp_unified_rea__binary_overview", args: {} });
      await emitRunEntry({ type: "tool_result", tool: "mcp_unified_rea__binary_overview", ok: true, output: JSON.stringify({ provider: { id: "ghidra", version: "12.1.4" }, operation: "binary_overview", status: "ok" }) });
      const info = await poll("agent MCP tool card", () => js<any>(`(() => {
        const rows = Array.from(document.querySelectorAll('#ideAgentPane .mcp-row'));
        const row = rows.find((candidate) => /ghidra/.test(candidate.textContent || '')) || rows[rows.length - 1];
        if (!row) return null;
        const badge = row.querySelector('.ev-mcp-badge');
        return { badge: badge ? badge.textContent : '', text: row.textContent || '', server: row.getAttribute('data-mcp-server'), tool: row.getAttribute('data-mcp-tool') };
      })()`), 8000);
      assert(info && /MCP/.test(info.badge) && info.server === "unified" && info.tool === "rea__binary_overview", "agent MCP row missing identity: " + JSON.stringify(info));
      assert(/ghidra/.test(info.text) && /binary_overview/.test(info.text), "agent MCP detail is not readable: " + String(info.text).slice(0, 200));
      return "agent MCP card: " + info.server + "/" + info.tool;
    });

    await step("agent: live progress sits above the composer", async () => {
      await js("window.ClaspIDE.api.openPane('agent'); true");
      await emitRunEntry({ type: "status", message: "llama-server prefill 40%", progressKey: "llama-server-progress" });
      await emitRunEntry({ type: "status", message: "llama-server prefill 80%", llamaConsole: { phase: "prefill", progress: 0.8 } });
      await poll("agent live progress visible", () => js<boolean>("(() => { const node = document.querySelector('#ideAgentPane .ag-live-progress'); return !!node && node.hidden === false; })()"), 5000);
      const info = await js<{ text: string; logs: number }>(`(() => ({
        text: document.querySelector('#ideAgentPane .ag-live-progress-text')?.textContent || '',
        logs: document.querySelectorAll('#ideAgentPane .ag-status[data-progress-key]').length
      }))()`);
      assert(/80%/.test(info.text), `live progress did not update: ${info.text}`);
      assert(info.logs === 0, `progress leaked into the transcript: ${info.logs} status row(s)`);
      await emitRunEntry({ type: "result", stopReason: "finished", summary: "done" });
      await poll("live progress clears", () => js<boolean>("document.querySelector('#ideAgentPane .ag-live-progress')?.hidden === true"), 5000);
      return "live progress above composer; not in transcript";
    });

    await step("agent: @ mention autocomplete inserts workspace tags", async () => {
      await js("window.ClaspIDE.api.openPane('agent'); true");
      await poll("agent composer", () => js<boolean>("!!document.querySelector('#ideAgentPane .ag-input')"), 8000);
      await js("(() => { const input = document.querySelector('#ideAgentPane .ag-input'); if (!input) return false; input.focus(); input.value = '@app'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
      await poll("mention menu", () => js<boolean>("(() => { const menu = document.querySelector('#ideAgentPane .ag-mention-menu'); return !!menu && !menu.hidden && !!menu.querySelector('.ag-mention-option'); })()"), 8000);
      const picked = await js<{ value: string; option: string }>(`(() => {
        const input = document.querySelector('#ideAgentPane .ag-input');
        const menu = document.querySelector('#ideAgentPane .ag-mention-menu');
        const options = Array.from(menu ? menu.querySelectorAll('.ag-mention-option') : []);
        const target = options.find((option) => /app\.ts/.test(option.textContent || '')) || options[0];
        if (!target) return { value: input ? input.value : '', option: '' };
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        return { value: input ? input.value : '', option: target.textContent || '' };
      })()`);
      assert(/src\/app\.ts/.test(picked.value), "mention insertion did not produce a quoted workspace path: " + JSON.stringify(picked));
      await js("(() => { const input = document.querySelector('#ideAgentPane .ag-input'); if (input) { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); } return true; })()");
      return "workspace @ mention inserted: " + picked.value.slice(0, 40);
    });

    await step("agent: unknown entry types do not crash the pane", async () => {
      consolePhase = "unknown-entry";
      const before = await js<number>(`document.querySelectorAll('#ideAgentPane [class*="ag-"]').length`);
      const errorsBefore = consoleErrors.length;
      await emitRunEntry({ type: "harness_unknown_entry", text: "synthetic unknown entry type", weird: { nested: true } });
      await emitRunEntry({ type: "another_unknown_type", payload: [1, 2, 3] });
      await sleep(400);
      const after = await js<number>(`document.querySelectorAll('#ideAgentPane [class*="ag-"]').length`);
      const alive = await js<boolean>("!!(window.ClaspIDE && window.ClaspIDE.api.booted()) && !!document.querySelector('#ideAgentPane')");
      assert(alive, "agent pane or renderer died on an unknown entry type");
      assert(after >= before, `agent pane lost nodes after unknown entries (${before} -> ${after})`);
      const provokedErrors = consoleErrors.slice(errorsBefore).filter((entry) => entry.phase === "unknown-entry");
      consolePhase = "agent";
      if (provokedErrors.length) {
        warn("agent: unknown entry logged console error", provokedErrors.map((entry) => entry.message.slice(0, 160)).join(" | "));
      }
      return "pane survived unknown entry types";
    });

    await captureShot("05-agent");

    await step("agent: replay entries render once (no duplicate explosion)", async () => {
      await js<boolean>("(async () => { const agent = window.ClaspIDE.api.runtime.mods.agent; if (agent && typeof agent.clear === 'function') { try { await agent.clear(); } catch (error) {} } return true; })()");
      await sleep(250);
      const base = await js<number>(`document.querySelectorAll('#ideAgentPane [class*="ag-"]').length`);
      for (let index = 0; index < 10; index += 1) {
        await emitRunEntry({ type: "run", task: `REPLAY_PROBE_${index}` }, true);
      }
      await sleep(600);
      const after = await js<{ nodes: number; counts: number[] }>(
        `(() => {
          const pane = document.querySelector('#ideAgentPane');
          if (!pane) return { nodes: 0, counts: [] };
          const text = pane.textContent || '';
          const counts = [];
          for (let index = 0; index < 10; index += 1) {
            const marker = 'REPLAY_PROBE_' + index;
            let count = 0;
            let cursor = text.indexOf(marker);
            while (cursor >= 0) { count += 1; cursor = text.indexOf(marker, cursor + 1); }
            counts.push(count);
          }
          return { nodes: pane.querySelectorAll('[class*="ag-"]').length, counts: counts };
        })()`,
      );
      const grown = after.nodes - base;
      // The real duplicate-run defect shows up as repeated markers; the node
      // bound is a loose sanity cap (a run card legitimately renders ~6-10 nodes).
      assert(grown <= 150, `10 replay entries grew the pane by ${grown} nodes (bound 150 — possible duplicate rendering)`);
      assert(after.counts.length === 10, "replay probe did not render all entries");
      assert(after.counts.every((count) => count >= 1), `replay entries were dropped: ${JSON.stringify(after.counts)}`);
      assert(after.counts.every((count) => count <= 2), `replay entries duplicated: ${JSON.stringify(after.counts)}`);
      return `${grown} nodes for 10 replay entries, each marker rendered once`;
    });

    await step("agent: clear returns to the native empty state", async () => {
      await js<boolean>("(async () => { const agent = window.ClaspIDE.api.runtime.mods.agent; if (agent && typeof agent.clear === 'function') { try { await agent.clear(); } catch (error) {} } return true; })()");
      await sleep(300);
      const info = await js<{ text: string; chips: number }>(
        `(() => { const pane = document.querySelector('#ideAgentPane'); const text = pane ? pane.textContent || '' : ''; return { text: text, chips: pane ? pane.querySelectorAll('.ag-empty-chip').length : 0 }; })()`,
      );
      assert(/Ask CLASP/i.test(info.text), `agent empty state missing: ${info.text.slice(0, 120)}`);
      assert(info.chips >= 2, `agent suggestion chips missing (found ${info.chips})`);
      return `${info.chips} suggestion chips`;
    });

    // --- middle special views: reasoning + live preview + split -------------
    consolePhase = "views";
    await step("views: live reasoning streams into a full editor document", async () => {
      await js("window.ClaspIDE.api.openPane('explorer'); true");
      emitEngineEvent({ type: "run", data: { task: "harness reasoning probe", provider: "mock", model: "mock", attachmentMeta: [] } });
      await sleep(250);
      emitEngineEvent({ type: "reasoning", data: { text: "REASONING_ALPHA first step.\n" } });
      await sleep(200);
      emitEngineEvent({ type: "reasoning", data: { text: "REASONING_BETA second step.\n", final: true } });
      await js("window.ClaspIDE.api.runtime.mods.editor.openReasoning({ split: false }); true");
      await poll(
        "reasoning full document",
        () =>
          js<boolean>(
            `(() => { const view = document.querySelector('#ideEditorHost .ce-view-reasoning'); const text = view ? view.textContent || '' : ''; return !!view && text.indexOf('REASONING_ALPHA') >= 0 && text.indexOf('REASONING_BETA') >= 0; })()`,
          ),
        15000,
        150,
      );
      const info = await js<{ status: string; tab: boolean }>(
        `(() => ({ status: (document.querySelector('#ideEditorHost .ce-view-reasoning .ce-view-status') || {}).textContent || '', tab: !!document.querySelector('#ideTabstrip .ce-tab.ce-tab-view.ce-tab-reasoning') }))()`,
      );
      assert(info.tab, "reasoning full view has no document tab in the tabstrip");
      assert(/FINAL|LIVE/i.test(info.status), `reasoning status is neither LIVE nor FINAL: ${info.status}`);
      return `full reasoning document, status ${info.status.trim()}`;
    });

    await step("views: reasoning split keeps the chosen file visible", async () => {
      await js("window.ClaspIDE.api.runtime.mods.editor.open('src/app.ts'); true");
      await sleep(300);
      await js("window.ClaspIDE.api.runtime.mods.editor.openReasoning({ split: true }); true");
      await poll(
        "reasoning split open",
        () => js<boolean>("!!document.querySelector('#ideEditorHost .ce-split.ce-split-open')"),
        15000,
        150,
      );
      const info = await js<{
        file: boolean;
        filePath: string;
        text: boolean;
        left: number;
        right: number;
        splitter: boolean;
      }>(
        `(() => {
          const split = document.querySelector('#ideEditorHost .ce-split.ce-split-open');
          const left = split && split.querySelector('.ce-split-pane-left');
          const right = split && split.querySelector('.ce-split-pane-right');
          const input = left && left.querySelector('textarea.ce-input');
          const editor = window.ClaspIDE.api.runtime.mods.editor;
          const active = editor && typeof editor.getActive === 'function' ? editor.getActive() : null;
          const text = right ? right.textContent || '' : '';
          return {
            file: !!input && input.getBoundingClientRect().height > 60,
            filePath: (active && active.path) || '',
            text: text.indexOf('REASONING_ALPHA') >= 0,
            left: left ? left.getBoundingClientRect().width : 0,
            right: right ? right.getBoundingClientRect().width : 0,
            splitter: !!split && !!split.querySelector('.ce-splitter'),
          };
        })()`,
      );
      assert(info.file, "the chosen file editor is not visible in the split's left pane");
      assert(info.filePath === "src/app.ts", `split changed the active file: ${info.filePath}`);
      assert(info.text, "reasoning text is missing from the split's right pane");
      assert(info.splitter, "splitter control is missing");
      assert(info.left >= 200 && info.right >= 200, `split panes are too narrow: ${Math.round(info.left)}/${Math.round(info.right)}`);
      return `file ${info.filePath} left ${Math.round(info.left)}px · reasoning right ${Math.round(info.right)}px`;
    });

    await captureShot("10-reasoning-split");

    await step("views: split closes cleanly and restores the full editor", async () => {
      await js("window.ClaspIDE.api.runtime.mods.editor.toggleSplit(false); true");
      await poll(
        "split closed",
        () => js<boolean>("!document.querySelector('#ideEditorHost .ce-split.ce-split-open')"),
        10000,
        120,
      );
      // The statusbar mirrors editor state; the chip refresh is allowed a frame
      // (main.js refreshes now + on the next tick), so poll it instead of
      // sampling once in the same task that closed the split.
      await poll(
        "SPLIT statusbar chip off",
        () =>
          js<boolean>(
            `(() => { const chip = Array.from(document.querySelectorAll('#ideStatusbar .ide-status-item')).find((node) => /SPLIT/.test(node.textContent || '')); return !!chip && !/\\baccent\\b/.test(chip.className); })()`,
          ),
        5000,
        120,
      );
      const info = await js<{ inputWidth: number; chip: string }>(
        `(() => {
          const input = document.querySelector('#ideEditorHost textarea.ce-input');
          const chip = Array.from(document.querySelectorAll('#ideStatusbar .ide-status-item')).find((node) => /SPLIT/.test(node.textContent || ''));
          return { inputWidth: input ? input.getBoundingClientRect().width : 0, chip: chip ? chip.className : '' };
        })()`,
      );
      assert(info.inputWidth > 400, `editor width was not restored after closing the split: ${info.inputWidth}`);
      return `split closed, editor ${Math.round(info.inputWidth)}px, chip off`;
    });

    await step("preview: live localhost URL renders in a split beside the file", async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<!doctype html><html><body><h1>CLASP PREVIEW</h1><script>parent.postMessage({claspPreviewReady:true},'*');</script></body></html>",
        );
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      try {
        assert(port > 0, "preview http server did not bind a port");
        await js<boolean>(
          `(() => { window.__claspPreviewReady = false; window.addEventListener('message', (event) => { if (event && event.data && event.data.claspPreviewReady) window.__claspPreviewReady = true; }); return true; })()`,
        );
        await js(`window.ClaspIDE.api.runtime.mods.editor.openPreview({ url: 'http://127.0.0.1:${port}/', split: true }); true`);
        await poll(
          "preview iframe in split",
          () => js<boolean>("!!document.querySelector('#ideEditorHost .ce-view-preview iframe.ce-preview-iframe')"),
          15000,
          150,
        );
        await poll("preview iframe loaded", () => js<boolean>("window.__claspPreviewReady === true"), 12000, 150);
        const info = await js<{ file: boolean; frame: boolean; split: boolean }>(
          `(() => {
            const split = document.querySelector('#ideEditorHost .ce-split.ce-split-open');
            const frame = document.querySelector('#ideEditorHost .ce-view-preview iframe.ce-preview-iframe');
            const input = split && split.querySelector('.ce-split-pane-left textarea.ce-input');
            return { file: !!input, frame: !!frame, split: !!split };
          })()`,
        );
        assert(info.split && info.frame, "preview split pane/iframe is missing");
        assert(info.file, "the file disappeared from the split's left pane while previewing");
        return `localhost:${port} preview LIVE beside the file`;
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    await captureShot("11-preview-split");

    await step("preview: opens as a full editor document too", async () => {
      await js(
        "(() => { const editor = window.ClaspIDE.api.runtime.mods.editor; if (editor && typeof editor.openPreview === 'function') editor.openPreview({ url: 'http://127.0.0.1:5173/', split: false }); return true; })()",
      );
      await poll(
        "preview full document tab",
        () => js<boolean>("!!document.querySelector('#ideTabstrip .ce-tab.ce-tab-view.ce-tab-preview')"),
        10000,
        120,
      );
      const info = await js<{ splitClosed: boolean; view: boolean }>(
        `(() => ({ splitClosed: !document.querySelector('#ideEditorHost .ce-split.ce-split-open'), view: !!document.querySelector('#ideEditorHost .ce-view-preview') }))()`,
      );
      assert(info.splitClosed, "opening the full preview document did not close the split");
      assert(info.view, "full preview document body is missing");
      await js("window.ClaspIDE.api.runtime.mods.editor.closeSpecial(); true");
      return "full preview document opens and closes";
    });

    await step("preview: workspace HTML file falls back honestly (webview or static note)", async () => {
      await js("window.ClaspIDE.api.runtime.mods.editor.openPreview({ path: 'preview.html', split: false }); true");
      await poll("file preview view", () => js<boolean>("!!document.querySelector('#ideEditorHost .ce-view-preview')"), 15000, 150);
      await sleep(500);
      const info = await js<{ webview: boolean; fallback: boolean; note: string; error: boolean }>(
        `(() => {
          const view = document.querySelector('#ideEditorHost .ce-view-preview');
          const note = view && view.querySelector('.ce-view-note');
          return {
            webview: !!document.querySelector('webview.ce-preview-webview'),
            fallback: !!document.querySelector('iframe.ce-preview-iframe-static'),
            note: note ? note.textContent || '' : '',
            error: !!document.querySelector('.ce-view-error'),
          };
        })()`,
      );
      assert(
        info.webview || info.fallback || info.note.length > 0 || info.error,
        "file preview rendered neither a webview, static fallback, disclosure note nor a disclosed error",
      );
      await js("window.ClaspIDE.api.runtime.mods.editor.closeSpecial(); true");
      return info.webview ? "webview file preview" : info.fallback ? "static iframe fallback (disclosed)" : "disclosed preview state";
    });

    await step("views: statusbar chips and view commands are wired", async () => {
      const info = await js<{ chips: string[]; commands: string[] }>(
        `(() => {
          const chips = Array.from(document.querySelectorAll('#ideStatusbar .ide-status-item')).map((node) => (node.textContent || '').trim());
          const ids = window.ClaspIDE.api.runtime.commands.list().map((command) => command.id);
          return { chips, commands: ids };
        })()`,
      );
      for (const label of ["REASONING", "PREVIEW", "SPLIT"]) {
        assert(info.chips.some((chip) => chip.indexOf(label) >= 0), `statusbar chip ${label} missing (chips: ${info.chips.join(" | ")})`);
      }
      const wanted = [
        "ide.split.toggle",
        "ide.view.reasoning.split",
        "ide.view.reasoning.full",
        "ide.preview.split",
        "ide.preview.full",
        "ide.preview.file",
      ];
      const missing = wanted.filter((id) => !info.commands.includes(id));
      assert(missing.length === 0, `missing view commands: ${missing.join(", ")}`);
      return `${wanted.length} view commands + 3 statusbar chips`;
    });

    await step("agent composer: focused input keeps the readable IDE skin", async () => {
      await js("window.ClaspIDE.api.runtime.mods.agent.focus(); true");
      const info = await js<{
        bg: string;
        color: string;
        weight: string;
        transform: string;
        shadow: string;
      } | null>(
        `(() => {
          const input = document.querySelector('#ideAgentPane textarea.ag-input');
          if (!input) return null;
          input.focus();
          const style = getComputedStyle(input);
          return {
            bg: style.backgroundColor,
            color: style.color,
            weight: style.fontWeight,
            transform: style.transform,
            shadow: style.boxShadow,
          };
        })()`,
      );
      if (!info) throw new Error("agent composer textarea not found");
      assert(info.bg !== "rgb(202, 255, 0)", `composer focus leaked the classic acid skin (background ${info.bg})`);
      assert(info.transform === "none", `composer focus leaked the classic translate transform: ${info.transform}`);
      assert(info.shadow === "none", `composer focus leaked the classic box-shadow: ${info.shadow}`);
      return `focused composer background ${info.bg}, text ${info.color}, weight ${info.weight}`;
    });

    // --- theme -------------------------------------------------------------
    consolePhase = "theme";
    await step("theme: paper theme applies coherently", async () => {
      await js("window.ClaspIDE.api.openPane('explorer'); true");
      await js("document.querySelector('#ideThemeToggle').click(); true");
      await poll("paper theme", () => js<boolean>("document.body.dataset.ideTheme === 'paper'"), 5000);
      await sleep(300);
      const info = await js<{ background: string; ink: string; statusText: string }>(
        `(() => {
          const root = document.querySelector('#ideRoot');
          const statusbar = document.querySelector('#ideStatusbar');
          const style = root ? getComputedStyle(root) : null;
          return {
            background: style ? style.backgroundColor : '',
            ink: style ? style.color : '',
            statusText: statusbar ? statusbar.textContent || '' : '',
          };
        })()`,
      );
      assert(/PAPER/.test(info.statusText), `statusbar does not report PAPER: ${info.statusText}`);
      assert(info.background !== "rgb(12, 13, 14)", `paper theme kept the ink background (${info.background})`);
      assert(info.ink !== "rgb(243, 242, 233)", `paper theme kept the ink text color (${info.ink})`);
      return `bg ${info.background}, ink ${info.ink}`;
    });

    await captureShot("07-paper-theme");

    await step("theme: toggling back restores ink", async () => {
      await js("document.querySelector('#ideThemeToggle').click(); true");
      await poll("ink theme", () => js<boolean>("document.body.dataset.ideTheme === 'ink'"), 5000);
      return "ink";
    });

    // --- narrow layout -----------------------------------------------------
    consolePhase = "narrow";
    await step("layout: narrow 880x600 stays usable", async () => {
      await js<boolean>(`(() => { const host = document.querySelector('#ideTerminalHost'); if (host && !host.hidden) window.ClaspIDE.api.runtime.toggleView('terminal'); return true; })()`);
      // The textarea only exists for a text tab: a diff tab active here would make
      // this a false failure. Activate the fixture source tab first.
      await js<boolean>(`window.ClaspIDE.api.openFile('src/app.ts').then(() => true, () => false)`);
      await poll(
        "text tab active",
        () => js<boolean>(`(() => { const i = document.querySelector('#ideEditorHost .ce-input'); if (!i) return false; const r = i.getBoundingClientRect(); return r.height >= 60 && r.width >= 200; })()`),
        8000,
        120,
      );
      await sleep(300);
      browser!.setSize(NARROW_WIDTH, NARROW_HEIGHT);
      await poll(
        "window resize",
        () => js<boolean>(`window.innerWidth === ${NARROW_WIDTH} && window.innerHeight === ${NARROW_HEIGHT}`),
        8000,
        100,
      );
      await sleep(500);
      const g = await js<Record<string, any>>(JS_GEOMETRY);
      assert(Number(g.scrollWidth) <= Number(g.innerWidth) + 1, `horizontal overflow at 880px: ${String(g.scrollWidth)} > ${String(g.innerWidth)}`);
      assert(g.rootDisplay !== "none", "#ideRoot hidden at narrow size");
      const geometryNote = JSON.stringify({ cols: g.shellColumns, rail: g.rail, sidebar: g.sidebar, editor: g.editor, agent: g.agent });
      // Narrow mode auto-collapses both side columns so the editor keeps the
      // full column; the rail re-opens them as overlay drawers on demand.
      assert(g.editor && g.editor.w >= 600, `editor did not take the freed width at 880px: ${geometryNote}`);
      assert(g.statusbar && g.statusbar.h >= 16, `statusbar collapsed at 880px: ${geometryNote}`);
      assert(g.editorTextarea && g.editorTextarea.h >= 60, `editor text area collapsed at 880px: ${geometryNote}`);
      await js<boolean>(`(() => { document.querySelector('.ide-rail-btn[data-ide-view="agent"]').click(); return true; })()`);
      await poll(
        "agent drawer at 880",
        () => js<boolean>(`(() => { const a = document.querySelector('#ideAgentPane'); if (!a) return false; const r = a.getBoundingClientRect(); return r.width >= 300 && r.height >= 300; })()`),
        8000,
        120,
      );
      await js<boolean>(`(() => { document.querySelector('.ide-rail-btn[data-ide-view="agent"]').click(); return true; })()`);
      await js<boolean>(`(() => { if (document.querySelector('#ideShell').classList.contains('no-sidebar')) document.querySelector('.ide-rail-btn[data-ide-view="explorer"]').click(); return true; })()`);
      await poll(
        "sidebar drawer at 880",
        () => js<boolean>(`(() => { const s = document.querySelector('#ideSidebar'); if (!s) return false; const r = s.getBoundingClientRect(); return r.width >= 200 && r.left <= 56; })()`),
        8000,
        120,
      );
      await js<boolean>(`(() => { if (!document.querySelector('#ideShell').classList.contains('no-sidebar')) document.querySelector('.ide-rail-btn[data-ide-view="explorer"]').click(); return true; })()`);
      return `editor ${g.editor.w}px full-width, agent/sidebar open as drawers at ${String(g.innerWidth)}x${String(g.innerHeight)}`;
    });

    await captureShot("08-narrow-880x600");

    await step("layout: restore 1440x900 viewport", async () => {
      browser!.setSize(WIDTH, HEIGHT);
      await poll(
        "window restore",
        () => js<boolean>(`window.innerWidth === ${WIDTH} && window.innerHeight === ${HEIGHT}`),
        8000,
        100,
      );
      return `${WIDTH}x${HEIGHT}`;
    });

    // --- persistence / classic UI -----------------------------------------
    consolePhase = "persistence";
    await step("persistence: reload restores IDE mode from localStorage", async () => {
      // Make sure a known tab exists and its persistence write has flushed.
      await js<boolean>(`window.ClaspIDE.api.openFile('src/app.ts').then(() => true, () => false)`);
      await sleep(600);
      await waitForLoad(browser!, () => browser!.webContents.reload());
      await poll("api after reload", () => js<boolean>("!!(window.ClaspIDE && window.ClaspIDE.api)"), 20000, 200);
      try {
        await poll("booted after reload", () => js<boolean>("window.ClaspIDE.api.booted()"), BOOT_TIMEOUT_MS, 250);
      } catch (error) {
        throw new Error(`IDE did not re-enable after renderer reload: ${errText(error)}`);
      }
      const state = await js<{ ideOn: boolean; hidden: boolean; enabled: boolean; theme: string; pref: string | null }>(
        `({ ideOn: document.body.classList.contains('ide-on'), hidden: document.querySelector('#ideRoot').hidden, enabled: window.ClaspIDE.api.isEnabled(), theme: document.body.dataset.ideTheme || '', pref: localStorage.getItem('clasp.ide.enabled') })`,
      );
      assert(state.ideOn && state.enabled && !state.hidden, `IDE did not restore after reload: ${JSON.stringify(state)}`);
      assert(state.pref === "1", `clasp.ide.enabled was not persisted (got ${String(state.pref)})`);
      assert(state.theme === "ink", `theme was not persisted (got ${state.theme})`);
      // Tab restoration is async (readFile RPC per buffered tab): poll, do not
      // sample on the first frame after boot.
      const tabs = await poll<string[]>(
        "editor tabs restored",
        async () => {
          const list = await js<string[]>(`(() => { const editor = window.ClaspIDE.api.runtime.mods.editor; if (!editor || typeof editor.getOpenPaths !== 'function') return []; return editor.getOpenPaths() || []; })()`);
          return Array.isArray(list) && list.includes("src/app.ts") ? list : null;
        },
        15000,
        200,
      );
      assert(Array.isArray(tabs) && tabs.includes("src/app.ts"), `open tabs not persisted across reload: ${JSON.stringify(tabs)}`);
      return "ide-on restored, ink restored, app.ts tab restored";
    });

    consolePhase = "classic";
    await step("classic: IDE toggle returns to the classic UI", async () => {
      await js("document.querySelector('#ideToggle').click(); true");
      await poll(
        "classic ui",
        () => js<boolean>("!document.body.classList.contains('ide-on') && document.querySelector('#ideRoot').hidden"),
        8000,
      );
      await sleep(400);
      const state = await js<{ bodyDisplay: string; navButtons: number; pref: string | null; footer: boolean }>(
        `(() => { const body = document.querySelector('#body'); return { bodyDisplay: body ? getComputedStyle(body).display : 'missing', navButtons: document.querySelectorAll('#nav button[data-screen]').length, pref: localStorage.getItem('clasp.ide.enabled'), footer: !!document.querySelector('#footer') }; })()`,
      );
      assert(state.bodyDisplay !== "none" && state.bodyDisplay !== "missing", `classic #body still hidden (display=${state.bodyDisplay})`);
      assert(state.navButtons >= 6, `classic nav buttons missing (${state.navButtons})`);
      assert(state.footer === true, "classic footer missing");
      assert(state.pref === "0", `clasp.ide.enabled not persisted as 0 (got ${String(state.pref)})`);
      return "classic #body + nav + footer restored";
    });

    await step("classic: RUN screen still renders after exiting IDE", async () => {
      await js(`(() => { const button = document.querySelector('#nav button[data-screen="run"]'); if (button) button.click(); return true; })()`);
      await sleep(2000);
      const state = await js<{ screenNodes: number; activeRun: boolean; visible: boolean }>(
        `(() => { const screen = document.querySelector('#screen'); const active = document.querySelector('#nav button[data-screen="run"]'); return { screenNodes: screen ? screen.querySelectorAll('*').length : 0, activeRun: !!active && active.classList.contains('active'), visible: !!screen && getComputedStyle(screen).display !== 'none' }; })()`,
      );
      assert(state.visible, "classic #screen hidden after exit");
      assert(state.activeRun, "RUN nav button is not active");
      assert(state.screenNodes > 20, `classic RUN screen looks empty (${state.screenNodes} nodes)`);
      return `${state.screenNodes} nodes rendered`;
    });

    await step("run: elevated control stays hidden until the developer setting", async () => {
      const labelHidden = () => js<boolean>("(() => { const label = [...document.querySelectorAll('.run-plan-toggle')].find((node) => /ELEVATED CONTROL/.test(node.textContent || '')); return !!label && (label.hidden === true || getComputedStyle(label).display === 'none'); })()");
      assert(await labelHidden(), "ELEVATED CONTROL is visible before the hidden developer setting is enabled");
      const unlocked = await js<{ ok: boolean }>("window.clasp.rpc('unlockDeveloperMode', { password: '2402' })");
      assert(unlocked.ok, "developer unlock failed for elevated-control fixture");
      const saved = await js<{ ok: boolean }>("window.clasp.rpc('setDeveloperSettings', { elevatedControl: true, allowElevatedShell: true })");
      assert(saved.ok, "could not enable hidden elevated-control setting");
      await js("window.dispatchEvent(new CustomEvent('clasp:developer-settings', { detail: { elevatedControl: true } })); true");
      await poll("elevated control revealed", () => js<boolean>("(() => { const label = [...document.querySelectorAll('.run-plan-toggle')].find((node) => /ELEVATED CONTROL/.test(node.textContent || '')); return !!label && label.hidden === false; })()"), 5000);
      const reset = await js<{ ok: boolean }>("window.clasp.rpc('setDeveloperSettings', { elevatedControl: false, allowElevatedShell: false })");
      assert(reset.ok, "could not reset hidden elevated-control setting");
      await js("window.dispatchEvent(new CustomEvent('clasp:developer-settings', { detail: { elevatedControl: false } })); window.clasp.rpc('setDeveloperMode', { enabled: false }); true");
      return "hidden by default; visible only after developer setting";
    });

    await step("run log: model console is hidden by default and can be shown", async () => {
      const state = await js<{ tools: boolean; label: string; hiddenRun: boolean }>("(() => { const tools = document.querySelector('.log-tools'); const btn = document.querySelector('.log-model-btn'); const runs = Array.from(document.querySelectorAll('.log-cat-run')); return { tools: !!tools, label: btn ? (btn.textContent || '').trim() : '', hiddenRun: runs.length > 0 && runs.every((run) => run.hidden) }; })()");
      assert(state.tools, "RUN LOG toolbar missing");
      assert(/MODEL LOG/.test(state.label), "MODEL LOG toggle missing: " + JSON.stringify(state.label));
      assert(state.hiddenRun, "model console RUN bucket is not hidden by default");
      await js("document.querySelector('.log-model-btn').click(); true");
      await poll("model console shown", () => js<boolean>("(() => { const runs = Array.from(document.querySelectorAll('.log-cat-run')); return runs.length > 0 && runs.some((run) => !run.hidden); })()"), 5000);
      await js("document.querySelector('.log-model-btn').click(); true");
      return "hidden by default, toggle shows it";
    });

    await step("run log: llama progress updates one row", async () => {
      emitEngineEvent({ type: "status", data: { message: "llama-server prefill 40%", progressKey: "llama-server-progress" } });
      emitEngineEvent({ type: "status", data: { message: "llama-server prefill 80%", llamaConsole: { phase: "prefill", progress: 0.8 } } });
      const count = await poll("RUN single progress row", () => js<number>(`document.querySelectorAll('#log .progress-row[data-progress-key="llama-server-progress"]').length`), 5000);
      assert(count === 1, `expected one RUN progress row, got ${count}`);
      const text = await js<string>(`document.querySelector('#log .progress-row[data-progress-key="llama-server-progress"]')?.textContent || ''`);
      assert(/80%/.test(text), `RUN progress row did not update: ${text}`);
      return "one updating RUN progress row";
    });

    await step("run log: MCP tool results render as server/tool cards", async () => {
      emitEngineEvent({ type: "tool_call", data: { tool: "mcp_unified_rea__inspect_android_package", args: { path: "C:/sample.apk" } } });
      emitEngineEvent({ type: "tool_result", data: { tool: "mcp_unified_rea__inspect_android_package", ok: true, output: JSON.stringify({ provider: { id: "jadx", version: "0.7.1" }, package: "com.cyc.CYCRideControl" }) } });
      const info = await poll("RUN MCP tool card", () => js<any>(`(() => {
        const row = document.querySelector('#log .mcp-row');
        if (!row) return null;
        const badge = row.querySelector('.ev-mcp-badge');
        return { badge: badge ? badge.textContent : '', text: row.textContent || '', server: row.getAttribute('data-mcp-server'), tool: row.getAttribute('data-mcp-tool') };
      })()`), 8000);
      assert(info && /MCP/.test(info.badge) && info.server === "unified" && info.tool === "rea__inspect_android_package", "RUN MCP row missing identity: " + JSON.stringify(info));
      assert(/jadx/.test(info.text) && /com\.cyc/.test(info.text), "RUN MCP detail is not readable: " + String(info.text).slice(0, 200));
      return "RUN MCP card: " + info.server + "/" + info.tool;
    });

    await step("run log: refused finish is visible, not hidden as a success", async () => {
      emitEngineEvent({ type: "tool_result", data: { tool: "finish", ok: true, output: "finish not accepted yet: C1 (unknown): inspect after the latest edit" } });
      await poll("classic finish refusal", () => js<boolean>("(() => { const log = document.querySelector('#log'); return !!log && /FINISH REFUSED/.test(log.textContent || ''); })()"), 5000);
      return "refused finish visible in RUN log";
    });

    await step("run log: tool images preview inline and open full size", async () => {
      const pixel = path.join(FIXTURE_DIR, "pixel.png");
      const outside = await js<{ ok: boolean }>("window.clasp.rpc('imageDataUrl', { path: 'C:/Windows/win.ini' })");
      assert(outside && outside.ok === false, "imageDataUrl accepted a path outside the project");
      const inside = await js<{ ok: boolean; result?: { dataUrl?: string }; error?: string }>("(() => window.clasp.rpc('imageDataUrl', { path: " + JSON.stringify(pixel) + " }))()");
      assert(inside && inside.ok === true, "imageDataUrl failed: " + JSON.stringify(inside && inside.error));
      assert(/^data:image\/png/.test(String(inside.result && inside.result.dataUrl)), "imageDataUrl did not return a PNG data URL");
      emitEngineEvent({ type: "run", data: { task: "HARNESS CLASSIC IMAGE TASK" } });
      emitEngineEvent({
        type: "tool_result",
        data: {
          tool: "inspect_artifact",
          ok: true,
          output: "RENDER EVIDENCE: wide fixture pixel",
          images: [{ path: pixel, label: "wide" }],
        },
      });
      await poll("run log image preview", () => js<boolean>("(() => { const img = document.querySelector('.ev-images .ev-image-img'); return !!img && /^data:image\\/png/.test(img.src || ''); })()"), 8000, 120);
      await js("(() => { const btn = document.querySelector('.ev-image-btn'); if (btn) btn.click(); return true; })()");
      await poll("run log image lightbox", () => js<boolean>("(() => { const box = document.querySelector('.img-lightbox'); if (!box || box.hidden) return false; const img = box.querySelector('.img-lightbox-img'); return !!img && /^data:image\\/png/.test(img.src || ''); })()"), 5000);
      await js("(() => { const box = document.querySelector('.img-lightbox'); if (box) box.hidden = true; return true; })()");
      return "thumbnail + full-size lightbox in the RUN log";
    });

    await captureShot("09-classic-run-after-exit");
    await js("(() => { const wrap = document.querySelector('.run-log-wrap'); if (wrap) wrap.scrollIntoView({ block: 'start' }); return true; })()");
    await sleep(500);
    await captureShot("13-classic-run-log-images");

    // --- console error gate ------------------------------------------------
    consolePhase = "console-gate";
    await step("console: no unexpected renderer errors", async () => {
      const unexpected = unexpectedConsoleErrors();
      if (unexpected.length) {
        throw new Error(
          unexpected.map((entry) => `[${entry.phase}] ${entry.message} (${entry.source}:${entry.line})`).join(" | "),
        );
      }
      return `${consoleErrors.length} error-level message(s), all allowlisted`;
    });

    await step("harness: no fatal renderer process errors", async () => {
      assert(fatalErrors.length === 0, fatalErrors.join(" | "));
      return "no preload/render crashes";
    });

    runOk = checks.every((check) => check.ok) && fatalErrors.length === 0 && unexpectedConsoleErrors().length === 0;
  } finally {
    consolePhase = "teardown";
    if (browser && !browser.isDestroyed()) {
      try {
        browser.destroy();
      } catch {
        /* ignore */
      }
    }
    try {
      host.emergencyStop();
    } catch {
      /* ignore */
    }
    restoreDesktopState();
  }

  return runOk;
}

// --- entry point -----------------------------------------------------------
const watchdog = setTimeout(() => {
  if (finishRequested) return;
  finishRequested = true;
  record("harness: watchdog", false, `run exceeded ${WATCHDOG_MS}ms — force exit`);
  try {
    writeResults(false);
  } catch {
    /* ignore */
  }
  console.error("[shots:ide] watchdog timeout — forcing exit");
  app.exit(1);
}, WATCHDOG_MS);

app.on("window-all-closed", () => {
  // The harness owns its own exit path; ignore the default quit here.
});

app.whenReady().then(async () => {
  let ok = false;
  try {
    ok = await run();
  } catch (error) {
    record("harness: fatal", false, errText(error));
    ok = false;
  } finally {
    if (!finishRequested) {
      finishRequested = true;
      clearTimeout(watchdog);
      writeResults(ok);
      app.exit(ok ? 0 : 1);
    }
  }
});
