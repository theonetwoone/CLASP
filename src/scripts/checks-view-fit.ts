// Offline: electron <isolated outDir>/scripts/checks-view-fit.js
import { strict as assert } from "node:assert";
import { app, nativeImage } from "electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { compactViewFit, localViewTarget, probeViewFit } from "../core/research/view-fit";
import { captureHtmlShots } from "../main/capture-html";
import { browsePageElectron, shutdownBrowseSessions } from "../main/browse-page";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-fit-"));
app.setPath("userData", root);
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.disableHardwareAcceleration();
// The production capture path closes each hidden window before opening the next one.
app.on("window-all-closed", () => {});

const fixture = `<!doctype html><meta charset="utf-8"><style>
* { box-sizing:border-box } body { margin:0; background:#fff; }
button { position:absolute; width:95px; height:40px; left:12px; top:12px; }
.rail{position:absolute;top:230px; width:150px; height:75px;overflow:auto}
.ell{width:45px; overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
@media(min-width:700px){.compact{display:none}}
</style>
<button id="private-name"><span>SecretDraft</span></button>
<button style="top:90px;display:none">hidden</button>
<button style="top:1200px">below fold</button>
<div class="rail"><button style="left:600px">scroll to me</button></div>
<div class="ell" style="position:absolute;top:185px">Expected ellipsis</div>
<section class="compact">
<div style="position:absolute;z-index:5;left:8px;top:10px;width:106px;height:50px;background:#888"></div>
<button style="left:145px;width:14px;height:13px;font-size:8px">x</button>
<button disabled style="left:180px">locked</button>
<button style="left:95%;top:85px">cut</button>
<button style="left:115%;top:85px">outside</button>
<div style="position:absolute;top:135px;width:40px;white-space:nowrap;overflow:hidden">private truncated label</div>
</section>
<script>
function reportViewport(){
  const root=document.documentElement;
  console.log("viewport-sample:"+JSON.stringify([innerWidth,innerHeight,root.clientWidth,root.clientHeight]));
}
window.addEventListener("load",reportViewport);
window.addEventListener("resize",reportViewport);
</script>`;

const sizes: number[][] = [];
app.on("browser-window-created", (_, win) => {
  win.webContents.on("console-message", (_event, _level, message) => {
    if (message.startsWith("viewport-sample:")) sizes.push(JSON.parse(message.slice(16)));
  });
});

function measuredSizes(label: string, note: string): void {
  console.log(label, JSON.stringify(sizes));
  for (const [width, height] of [[1280,800],[390,844]]) {
    const sample = sizes.find(([w,h]) => w===width && h===height);
    assert(sample, label + ": missing inner size " + width + "x" + height);
    const [, , clientW, clientH] = sample;
    // Classic scrollbars take layout space; overlay scrollbars take none.
    assert(clientW<=width && clientW>=width-32 && clientH<=height && clientH>=height-32);
    assert(note.includes(`Fit sample ${clientW}×${clientH} CSS px`), note);
  }
  sizes.length=0;
}

function checkPixels(shot: {width:number;height:number;path:string}, width:number,height:number): void {
  assert.deepEqual([shot.width,shot.height],[width,height]);
  assert.deepEqual(nativeImage.createFromPath(shot.path).getSize(),{width,height});
}

async function check(): Promise<void> {
  assert(localViewTarget("http://[::1]:3200/"));
  assert(localViewTarget("https://localhost:4321/"));
  assert(!localViewTarget("https://localhost.example.com/"));
  assert(!localViewTarget("https://127.0.0.1@outside.example/"));
  assert(!localViewTarget("data:text/html,text"));
  assert.equal(compactViewFit({ w:"private", h:1 }), undefined);
  assert.equal(await probeViewFit({ executeJavaScriptInIsolatedWorld: async () => { throw Error("busy"); } }), undefined);
  const htmlPath = path.join(root, "preview.html");
  fs.writeFileSync(htmlPath, fixture);
  const options = { viewports: ["wide","narrow"], settleMs: 120 };
  const capture = await captureHtmlShots({ ...options, htmlPath, outDir:path.join(root,"shots") });
  assert.equal(capture.coverage?.gap, false);
  assert.equal(capture.shots.length, 2);
  assert(capture.coverage?.notes.some(note => note.includes("Fit sample")));
  measuredSizes("capture",capture.coverage!.notes.join(" "));
  checkPixels(capture.shots[0],1280,800);
  checkPixels(capture.shots[1],390,844);
  const browser = await browsePageElectron({ ...options, url:pathToFileURL(htmlPath).href,
    outDir:path.join(root,"browse"), captureShots:true, fullPage:true, sessionId:"fit" });
  measuredSizes("browse full",browser.designObservation || "");
  checkPixels(browser.shots[0],1280,1240);
  checkPixels(browser.shots[1],390,1240);
  const reused = await browsePageElectron({ ...options, url:pathToFileURL(htmlPath).href,
    outDir:path.join(root,"reused"), captureShots:true, fullPage:false, sessionId:"fit" });
  measuredSizes("browse reused",reused.designObservation || "");
  checkPixels(reused.shots[0],1280,800);
  checkPixels(reused.shots[1],390,844);
  const continued = await captureHtmlShots({ ...options, htmlPath,
    outDir:path.join(root,"continued"), sessionId:"fit" });
  assert.equal(continued.session?.reused,true);
  measuredSizes("capture continued",continued.coverage!.notes.join(" "));
  checkPixels(continued.shots[0],1280,800);
  checkPixels(continued.shots[1],390,844);
  for (const note of [capture.coverage?.notes.join("\n") || "", browser.designObservation || ""]) {
    console.log(note);
    assert.doesNotMatch(note,/private|SecretDraft|locked|Expected ellipsis/);
    const [wide,narrow] = note.split(/ \| |\n/);
    assert.match(wide,/Fit sample \d+×\d+ CSS px: 1 controls?,/);
    assert.doesNotMatch(wide,/Advisory|off-x|cut-x|pointer hit|disabled|<24|overflow in clip/);
    assert.match(narrow,/document \+\d+px wide/);
    for(const cue of ["off-x 1","cut-x 1","no pointer hit 1","disabled 1","target side <24px 1","text overflow in clip 1"]) {
      assert(narrow?.includes(cue), cue + ": " + narrow);
    }
    assert(note.length<480);
  }
  console.log("View fit checks passed: two real renderer paths, wide and narrow.");
}
app.whenReady().then(check).then(() => { shutdownBrowseSessions(); app.exit(0); })
  .catch(error => { console.error(error); shutdownBrowseSessions(); app.exit(1); });
