/** Offline stress checks for hidden-window ownership, timers and event bridges.
 * Run as a standalone Node process. Electron is replaced before any host import.
 */
import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { attachRuntimeProbe, RUNTIME_PROBE_BOOTSTRAP } from "../main/runtime-probe";
import type { BrowserWindow } from "electron";

class Contents extends EventEmitter {
  url = "";
  cleanups = 0;
  ipc = new EventEmitter();
  mainFrame = {};
  phases: string[] = [];
  isDestroyed() { return false; }
  isCrashed() { return false; }
  send(channel: string, data: { phase: string }) {
    if (channel === "clasp:preview-frame") this.phases.push(data.phase);
  }
  debugger = { isAttached: () => false };
  getURL() { return this.url; }
  getTitle() { return "fixture"; }
  async executeJavaScript(script: string) {
    if (script.startsWith("document.dispatchEvent")) this.cleanups++;
    return {};
  }
  async capturePage() { throw new Error("offline capture failure"); }
}

class FakeWindow extends EventEmitter {
  webContents = new Contents();
  destroyed = false;
  setSize() {}
  show() {}
  hide() {}
  isVisible() { return true; }
  isMinimized() { return false; }
  setAlwaysOnTop() {}
  isDestroyed() { return this.destroyed; }
  destroy() {
    assert.equal(this.destroyed, false);
    this.destroyed = true;
    this.emit("closed");
  }
  async loadURL(url: string) {
    this.webContents.url = url;
    if (url.endsWith("/failure")) throw new Error("offline load failure");
    if (url.endsWith("/hang")) return new Promise<void>(() => {});
    this.webContents.emit("did-navigate", {}, url, 200);
  }
  asWindow() { return this as unknown as BrowserWindow; }
}

function checkProbe() {
  const page = Object.assign(new EventEmitter().setMaxListeners(0), { addEventListener: EventEmitter.prototype.on });
  let messages = 0;
  const context = vm.createContext({ window: page, console: { error() { messages++; } } });
  for (let i=0; i<40; i++) vm.runInContext(RUNTIME_PROBE_BOOTSTRAP, context);
  page.emit("error", { message: "one event" });
  assert.equal(messages, 1);
  assert.equal(page.listenerCount("unhandledrejection"), 1);

  const fake = new FakeWindow();
  for (let i=0; i<40; i++) {
    const probe = attachRuntimeProbe(fake.asWindow());
    for (let j=0; j<250; j++) fake.webContents.emit("console-message", {}, 2, "message " + j, 1, "fixture");
    fake.webContents.emit("console-message", {}, 3, "[uncaught] visible after cap", 1, "fixture");
    fake.webContents.emit("did-fail-load", {}, 404, "failed", "fixture", true);
    const summary = probe.flush();
    assert.equal(summary.consoleCount, 251);
    assert.equal(summary.exceptionCount, 1);
    assert.equal(summary.failedLoadCount, 1);
    assert.equal(summary.messages.length, 8);
    probe.dispose();
    assert.equal(fake.webContents.listenerCount("console-message"), 0);
    assert.equal(fake.webContents.listenerCount("did-fail-load"), 0);
  }
  console.log("40 bridge injections, one error record. 10,040 console events counted with bounded samples.");
}

async function checkWindows(root: string) {
  const browse = await import("../main/browse-page");
  const { captureHtmlShots } = await import("../main/capture-html");
  const { assistedInspect } = await import("../main/assisted-inspect");
  const { connectPreviewReceiver } = await import("../main/preview-follow");
  const oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  const timers = new Map<NodeJS.Timeout, number>();
  const size = { width: 1200, height: 800 };
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    const timer = oldSet(fn, ms);
    if ([20000, 15000, 1000].includes(ms)) timers.set(timer, ms);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
    timers.delete(timer);
    oldClear(timer);
  }) as typeof clearTimeout;
  try {
    const opts = { url: "https://offline.invalid/failure", outDir: root, settleMs: 0, captureShots: false };
    for (let i=0; i<40; i++) {
      await assert.rejects(browse.browsePageElectron({ ...opts, sessionId: "failed-" + i }), /offline load failure/);
    }
    assert.equal(browse.browserSessionCount(), 0);
    assert.equal(timers.size, 0);
    const hung = browse.browsePageElectron({ ...opts, url: "https://offline.invalid/hang", sessionId: "hung" });
    assert.equal(browse.destroyBrowserSession("hung"), true);
    await assert.rejects(hung, /closed during navigation/);
    assert.equal(timers.size, 0);

    const url = "https://offline.invalid/success";
    const receipt = await browse.browsePageElectron({ ...opts, url, sessionId: "kept" });
    assert.equal(receipt.statusCode, 200);
    assert.equal(browse.browserSessionCount(), 1);
    assert.deepEqual([...timers.values()], [1000]); // CLASP_BROWSER_IDLE_MS, including its lower bound
    const old = browse.acquireBrowserSessionWindow("kept", size);
    assert.equal(old.reused, true);
    assert.equal(timers.size, 0);
    assert.equal(browse.browserSessionState("kept")?.url, url);
    browse.keepBrowserSession("kept", old.win);
    old.win.destroy();
    assert.equal(browse.browserSessionCount(), 0);
    assert.equal(timers.size, 0);
    const replacement = browse.acquireBrowserSessionWindow("kept", size);
    assert.equal(replacement.reused, false);
    browse.noteBrowserSessionState("kept", { url, sourceHash: "", usedAt: 1 }, old.win);
    browse.keepBrowserSession("kept", old.win);
    assert.equal(browse.destroyBrowserSession("kept", old.win), false);
    assert.equal(browse.browserSessionState("kept"), undefined);
    assert.equal(replacement.win.isDestroyed(), false);
    assert.equal(timers.size, 0);
    (replacement.win.webContents as unknown as EventEmitter).emit("render-process-gone");
    assert.equal(replacement.win.isDestroyed(), true);
    assert.equal(browse.browserSessionCount(), 0);

    // The preview receiver is separate from the hidden source window.
    // Even a failed screenshot must not fail the original action.
    const receiver = new FakeWindow();
    const shell = path.join(root, "fixture-shell.html");
    receiver.webContents.url = pathToFileURL(shell).href;
    connectPreviewReceiver(receiver.asWindow(), shell);
    receiver.webContents.ipc.emit("clasp:preview-follow", { senderFrame: receiver.webContents.mainFrame }, true);
    const watched = await browse.browsePageElectron({ ...opts, url, sessionId: "watched",
      actions: [{type: "waitFor", selector: "body", timeoutMs: 20}] });
    assert.equal(watched.actionTrace?.[0]?.ok, true);
    assert.deepEqual(receiver.webContents.phases, ["before", "after"]);
    assert.ok(browse.destroyBrowserSession("watched"));
    assert.equal(receiver.isDestroyed(), false);
    receiver.destroy();

    const htmlPath = path.join(root, "fixture.html");
    fs.writeFileSync(htmlPath, "<h1>fixture</h1>");
    const sourceHash = createHash("sha256").update(fs.readFileSync(htmlPath)).digest("hex");
    const { win } = browse.acquireBrowserSessionWindow("resumed", size);
    browse.noteBrowserSessionState("resumed", { url: pathToFileURL(htmlPath).href, sourceHash, usedAt: Date.now() }, win);
    await assert.rejects(captureHtmlShots({sessionId: "resumed", htmlPath, outDir: root,
      viewports: ["wide"], settleMs: 0 }), /offline capture failure/);
    assert.equal(win.isDestroyed(), true);
    assert.equal(browse.browserSessionCount(), 0);

    const assisted = new FakeWindow();
    for (let i=0; i<20; i++) {
      const result = assistedInspect(assisted.asWindow(), root, 15000);
      assisted.webContents.emit("did-finish-load");
      assisted.webContents.emit("console-message", {}, 1, '__CLASP_ASSIST__{"action":"done"}');
      await result;
      assert.equal(assisted.webContents.listenerCount("did-finish-load"), 0);
      assert.equal(assisted.webContents.listenerCount("console-message"), 0);
      assert.equal(assisted.listenerCount("closed"), 0);
    }
    assert.equal(assisted.webContents.cleanups, 20);
    const interrupted = assistedInspect(assisted.asWindow(), root, 15000);
    assisted.destroy();
    assert.equal((await interrupted).items.length, 0);
    assert.equal(timers.size, 0);
    console.log("40 failures, closed navigation, idle reuse, renderer failure, resumed capture and 21 inspect cycles released all owned resources.");
  } finally {
    browse.shutdownBrowseSessions();
    globalThis.setTimeout = oldSet;
    globalThis.clearTimeout = oldClear;
    for (const handle of timers.keys()) oldClear(handle);
  }
}

async function within(work: Promise<void>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("offline lifecycle timed out")), 12000);
    })]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function checkRun(root: string) {
  const { EngineSession } = await import("../main/engine-session");
  const { MockProvider } = await import("../core/providers/mock");
  const browse = await import("../main/browse-page");
  const released: string[] = [];
  let resolve!: () => void;
  const done = new Promise<void>(r => { resolve = r; });
  const provider = new MockProvider([], {
    toolCalls: [{ name: "finish", arguments: { summary: "4", noWorkspaceChange: true } }],
  });
  let acquisitions = 0;
  const session = new EngineSession({
    projectRoot: root, provider,
    emit: event => {
      if (event.type === "run") {
        browse.acquireBrowserSessionWindow(String(event.data.runId), { width: 600, height: 400 });
        acquisitions++;
      }
    },
    askPermission: async () => "deny",
    releaseRunBrowser: id => {
      released.push(id);
      browse.destroyBrowserSession(id);
      resolve();
    },
  });
  const result = await session.runTask("What is 2 + 2? Only answer.", [], {
    maxIterations: 2, brainJudgment: "off", intentClarify: "off", serveMemory: false, researchStance: "off",
  });
  try {
    await within(done);
    assert.deepEqual(released, [result.runId]);
    assert.equal(acquisitions, 1);
    assert.equal(browse.browserSessionCount(), 0);
    assert.equal(session.getState().running, false);
    assert.match(session.getContextCapsule().task, /2 \+ 2/);
    const folder = path.join(root, "new-project");
    fs.mkdirSync(folder);
    browse.acquireBrowserSessionWindow("mcp", { width: 600, height: 400 });
    session.setProjectRoot(folder);
    assert.equal(browse.browserSessionCount(), 0);
    assert.equal(session.getContextUsage().used, 0);
    assert.doesNotMatch(session.getContextCapsule().task, /2 \+ 2/);

    // Deliberately finish the previous provider call after the user cleared.
    let unblock!: () => void, entered!: () => void;
    const pending = new Promise<void>(r => { unblock = r; });
    const reached = new Promise<void>(r => { entered = r; });
    const stream = provider.streamChat.bind(provider);
    provider.streamChat = async function* (messages, tools, opts) {
      entered();
      await pending;
      yield* stream(messages, tools, opts);
    };
    const later = await session.runTask("Only answer this: 8 + 8?", [], {
      maxIterations: 2, brainJudgment: "off", intentClarify: "off", serveMemory: false, researchStance: "off",
    });
    await within(reached);
    assert.equal(session.clearSession().cancelled, true);
    assert.equal(browse.browserSessionCount(), 0);
    const finalized = new Promise<void>(r => { resolve = r; });
    unblock();
    await within(finalized);
    assert.equal(released.filter(id => id === later.runId).length, 2);
    assert.equal(session.getState().sessionMode, "new");
    assert.equal(session.getContextUsage().used, 0);
    const fresh = session.getContextCapsule();
    assert.doesNotMatch(fresh.task, /8 \+ 8/);
    assert.equal(fresh.messages.length, 0);
    assert.equal(fresh.lastCompactAt, null);
    console.log("Verified preview delivery and isolation, run teardown, folder switch and late completion after Clear Session.");
  } finally {
    browse.shutdownBrowseSessions();
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-lifecycle-"));
  const electron = require.resolve("electron");
  const previous = require.cache[electron];
  require.cache[electron] = { exports: { BrowserWindow: FakeWindow } } as NodeJS.Module;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline test"); };
  Object.assign(process.env, {
    CLASP_HOME: path.join(root, "home"), CLASP_PROVIDER_PROVIDER: "mock", CLASP_PROVIDER_MODEL: "mock-model",
    CLASP_ALLOW_MOCK: "1", CLASP_BROWSER_IDLE_MS: "1000",
  });
  try {
    checkProbe();
    await checkWindows(root);
    await checkRun(root);
  } finally {
    globalThis.fetch = oldFetch;
    if (previous) require.cache[electron] = previous;
    else delete require.cache[electron];
    fs.rmSync(root, { force: true, recursive: true });
  }
}
if (require.main === module) void main().catch(error => { console.error(error); process.exitCode = 1; });
