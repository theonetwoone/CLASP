/** Offline checks. Run under Node for transport checks or Electron to add the real Chromium fixture. */
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  compactDesignObservation, DESIGN_OBSERVATION_LIMIT, DESIGN_OBSERVATION_SCRIPT,
  designTimelineRows, designTimelineStart,
} from "../core/research/design-observation";
import { registerBrowseTools } from "../core/tools/browse";
import { Registry, type ToolContext } from "../core/tools/registry";
import { CheckpointStore } from "../core/tools/checkpoints";

const html = `<!doctype html><meta charset="utf-8">
<style>
body { margin:0; color:rgb(36,37,42); }
main { display:grid; grid-template-columns: 2fr 1fr; gap:18px; padding:24px; }
h1 { margin:0; font:600 54px/60px Georgia; letter-spacing:-2px; animation:float 3s linear infinite alternate; }
@keyframes float { from{transform:translateY(0px)} to{transform:translateY(96px)} }
button { transition:transform 450ms cubic-bezier(.15,.55,.3,1); }
#lens { height:80px; backdrop-filter:blur(8px); filter:url(#warp); border-radius:42px; background:rgba(255,255,255,.25); }
video,canvas,svg { display:block; width:160px; height:90px; }
</style>
<main id="hero">
<h1 id="title">Title</h1><p id="subtitle">Content</p><button id="action">Continue</button>
<canvas id="scene" width="640" height="360"></canvas><video id="clip" loop></video>
<svg id="icon" viewBox="0 0 160 90"><defs><filter id="warp">
<feTurbulence baseFrequency=".025"><animate attributeName="baseFrequency" values=".011;.018;.011" dur="4s" repeatCount="indefinite"/></feTurbulence><feDisplacementMap scale="19"/></filter></defs>
<circle cx="24" cy="24" r="20" fill="#fc3"/></svg><div id="lens"></div>
</main><script>
document.getElementById("subtitle").animate([{opacity:0.2},{opacity:0.9}],{duration:2700,iterations:Infinity});
</script>`;

async function checkBrowser(root: string) {
  const { app, BrowserWindow } = await import("electron");
  await app.whenReady();
  const file = path.join(root, "fixture.html");
  fs.writeFileSync(file, html);
  const win = new BrowserWindow({
    show: false, width: 1200, height: 740,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  let observed = "";
  try {
    await win.loadFile(file);
    const groups = await win.webContents.executeJavaScriptInIsolatedWorld(1213, [{ code: DESIGN_OBSERVATION_SCRIPT }], false);
    observed = compactDesignObservation(groups);
    assert.match(observed, /Viewport \d+×\d+/);
    assert.match(observed, /Composition main#hero .*grid columns=.*gap=18px/);
    assert.match(observed, /Type h1#title .*Georgia.*54px\/60px.*tracking=-2px/);
    assert.match(observed, /Motion h1#title CSS float .*3000ms.*translateY/);
    assert.match(observed, /Motion p#subtitle WAAPI .*2700ms.*opacity/);
    assert.match(observed, /Change (h1#title|p#subtitle) in \d+ms/);
    assert.match(observed, /Transition button#action declared transform .*0\.45s/);
    assert.match(observed, /Surface div#lens .*backdropFilter=blur\(8px\)/);
    assert.match(observed, /SVG filter#warp .*feTurbulence.*feDisplacementMap.*scale=19/);
    assert.match(observed, /Change feTurbulence in \d+ms baseFrequencyX\.animVal=0\.01\d+→0\.01\d+ baseVal=0\.025 filter=warp/);
    assert.match(observed, /Media canvas#scene .*640×360.*renderer unverified/);
    assert.match(observed, /Media video#clip .*paused.*loop/);
    assert.match(observed, /Media svg#icon .*viewBox=0 0 160 90/);
    assert(observed.length <= DESIGN_OBSERVATION_LIMIT);
    assert.equal(await win.webContents.executeJavaScript("document.getElementById('scene').getContext('2d') !== null"), true);
  } catch (error) {
    console.error(observed);
    throw error;
  } finally { win.destroy(); }
  const { browsePageElectron, destroyBrowserSession } = await import("../main/browse-page");
  const outDir = path.join(root, "observed");
  const response = await browsePageElectron({
    url: pathToFileURL(file).href, outDir, viewports: ["wide"], captureShots: true,
    observeDesign: true, fullPage: false, settleMs: 40,
  });
  assert.match(response.designObservation || "", /Motion h1#title CSS float/);
  assert.match(response.designObservation || "", /Fit sample \d+×\d+/);
  assert.ok((response.designObservation || "").length <= DESIGN_OBSERVATION_LIMIT);
  assert.equal(fs.readFileSync(path.join(outDir, "design-observation.txt"), "utf8").trim(), response.designObservation);
  assert.ok(response.shots.length);
  assert.ok(response.designProbe?.includes("font-size"));
  assert.equal(response.statusCode, undefined);
  const timelineFile = path.join(root, "motion.html");
  fs.writeFileSync(timelineFile, `<!doctype html><style>
    body{margin:0;height:3000px}button{position:absolute;top:1700px;left:40%;width:180px;height:80px;
      opacity:1;transition:opacity 280ms linear}button:hover{opacity:.35}
    </style><button id="sample" onclick="document.title='clicked'">Target</button>`);
  const motion = await browsePageElectron({
    url: pathToFileURL(timelineFile).href, outDir, viewports: ["wide"], captureShots: true,
    observeDesign: true, fullPage: false, settleMs: 40,
    actions: [{ type: "scroll", selector: "#sample" }, { type: "hover", selector: "#sample" }],
  });
  const timeline = motion.designObservation || "";
  assert.deepEqual(motion.actionTrace?.map(row => [row.type, row.ok]), [["scroll", true], ["hover", true]]);
  assert.notEqual(motion.title, "clicked");
  assert.match(timeline, /Timeline scroll #1 before→during→after t\(ms\)=\d+→\d+→\d+.*scrollY=0→[1-9]/);
  assert.match(timeline, /Change button#sample during scroll #1 .*box=\?→\[/);
  assert.match(timeline, /Timeline hover #2 .*:hover=0→.*1/);
  assert.match(timeline, /Change button#sample during hover #2 .*opacity=1→.*→0\.35/);
  assert.match(timeline, /Viewport \d+×\d+ scrollY=[1-9]/);
  assert.equal(fs.readFileSync(path.join(outDir, "design-observation.txt"), "utf8").trim(), timeline);
  assert.ok(timeline.length <= DESIGN_OBSERVATION_LIMIT);
  console.log(timeline.split("\n").filter(line => /Timeline|during hover|during scroll/.test(line)).join("\n"));
  const server = http.createServer((request, response) => {
    response.writeHead(request.url === "/ok" ? 200 : 404, { "Content-Type": "text/html" });
    response.end("<title>Fixture</title><p>Document</p><img src='/missing'>");
  });
  const sessionId = "test_design_http";
  try {
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    assert(address && typeof address !== "string");
    const get = (route: string, continueSession = false) => browsePageElectron({
      url: "http://127.0.0.1:" + address.port + route, outDir, sessionId,
      viewports: [], captureShots: false, settleMs: 20,
      actions: continueSession ? [{ type: "waitFor", selector: "p", timeoutMs: 150 }] : [],
    });
    assert.equal((await get("/bad")).statusCode, 404);
    const repeated = await get("/bad", true);
    assert(repeated.session?.reused);
    assert.equal(repeated.statusCode, 404);
    assert.equal(repeated.designObservation, undefined);
    assert.equal((await get("/ok")).statusCode, 200);
  } finally {
    destroyBrowserSession(sessionId);
    server.close();
  }
  console.log("Chromium verified layout, type, media, dynamic motion, SVG filters and main-frame HTTP status.");
}

async function checkTransport(root: string) {
  const rows = designTimelineRows("hover", 1, {
    times: [0, 42, 331], scroll: [0, 0, 0], hover: [0, 1, 1],
    items: [{ name: "button#sample", frames: [{ opacity: "1" }, { opacity: "0.68" }, { opacity: "0.4" }] }],
  }, true);
  assert.match(rows.join("\n"), /opacity=1→0\.68→0\.4/);
  assert.match(designTimelineRows("hover", 1, null, false)[0], /unknown/);
  assert.match(designTimelineRows("scroll", 1, { times: [0, 10] }, true)[0], /unknown/);
  assert.doesNotMatch(designTimelineStart("#sample"), /\.scroll(?:To|IntoView)|\.click\(|\.dispatchEvent\(|\.focus\(/);
  const registry = new Registry();
  registerBrowseTools(registry);
  const flags: boolean[] = [];
  const ctx: ToolContext = {
    root, runId: "test_design_observation", approval: async () => "allow", checkpoints: new CheckpointStore(root),
    browsePage: async (args: { url: string; observeDesign?: boolean }) => {
      flags.push(!!args.observeDesign);
      return {
        url: args.url, finalUrl: args.url, title: "Test", text: "Test page", shots: [],
        statusCode: args.url.endsWith("/missing") ? 404 : 200,
        designProbe: "font-size: 15px;", designObservation: rows.join("\n") + "\nMotion h1 CSS rise " + "x".repeat(3000),
      };
    },
  };
  for (const mode of ["text", "shot", "both"]) {
    const result = await registry.get("browse_page")!.handler({ url: "https://fixture.invalid/", mode }, ctx);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.output.includes("Motion h1 CSS rise"), mode !== "text");
    assert.equal(result.output.includes("opacity=1→0.68→0.4"), mode !== "text");
    if (mode === "text") assert.equal(result.data?.designObservation, undefined);
    else assert.equal(String(result.data?.designObservation).length, DESIGN_OBSERVATION_LIMIT);
  }
  assert.deepEqual(flags, [false, true, true]);
  const missing = await registry.get("browse_page")!.handler({ url: "https://fixture.invalid/missing" }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /HTTP 404/);
  assert.equal(missing.data?.statusCode, 404);
  assert(!/\.scroll(?:To|IntoView)|\.click\(|\.play\(|\.pause\(|\.getContext\(/.test(DESIGN_OBSERVATION_SCRIPT));
  assert.equal(compactDesignObservation(undefined), "");
  const groups = [["Type A", "Type B"], ["Media X"], ["Motion Y", "Motion Y"]];
  assert.equal(compactDesignObservation(groups), "Type A\nMedia X\nMotion Y\nType B");
  console.log("Design observation transport, bounds and passive sampling checks passed.");
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-design-observation-"));
  const app = process.versions.electron ? require("electron").app as import("electron").App : null;
  if (app) {
    const userData = path.join(root, "profile");
    fs.mkdirSync(userData);
    app.setPath("userData", userData);
    app.setPath("sessionData", userData);
    app.on("window-all-closed", () => {});
  }
  try {
    await checkTransport(root);
    if (app) await checkBrowser(root);
  } finally {
    // Electron keeps its profile open until process exit on Windows.
    try { fs.rmSync(root, { force: true, recursive: true, maxRetries: 2 }); }
    catch (error) { if (!app) throw error; console.log("Temporary test profile:", root); }
  }
}
if (require.main === module || (process.versions.electron && process.argv.some(arg => arg.endsWith("checks-design-observation.js")))) {
  main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
}
