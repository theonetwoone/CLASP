// Compose the repository hero from real, freshly captured build screenshots.
// Run: node_modules/electron/dist/electron.exe dist/scripts/marketing-hero.js
import { app, BrowserWindow } from "electron";
import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..", "..");
const SHOTS = path.join(ROOT, "test-artifacts", "marketing");
const OUT = path.join(SHOTS, "00-hero.png");

function dataUri(file: string): string {
  return `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
}

async function main(): Promise<void> {
  const run = dataUri(path.join(SHOTS, "01-run.png"));
  const manager = dataUri(path.join(SHOTS, "03-model-manager.png"));
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}html,body{margin:0;width:1600px;height:1120px;overflow:hidden}
  body{background:#0a0b0d;color:#f4f4ee;font-family:'Segoe UI',Arial,sans-serif;position:relative;padding:56px 64px 58px}
  body:before{content:"";position:absolute;inset:0;background:
    radial-gradient(1100px 620px at 88% 10%,rgba(216,255,0,.13),transparent 60%),
    radial-gradient(900px 560px at 4% 95%,rgba(216,255,0,.07),transparent 65%),
    linear-gradient(180deg,#0b0c0e,#111216)}
  body:after{content:"";position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.028) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.028) 1px,transparent 1px);background-size:40px 40px;opacity:.7}
  .wrap{position:relative;z-index:1;display:grid;grid-template-columns:540px 1fr;gap:52px;height:calc(100% - 28px)}
  .brand{display:flex;align-items:center;gap:16px;margin-bottom:52px}
  .mark{width:54px;height:54px;border:2px solid #d8ff00;display:grid;place-items:center;color:#d8ff00;font:900 34px/1 Impact,'Arial Black',sans-serif}
  .word{font:900 30px/1 Impact,'Arial Black',sans-serif;letter-spacing:.08em}
  .tag{font:700 10px/1.4 'Consolas',monospace;color:#b9baad;letter-spacing:.16em;margin-top:8px}
  .eyebrow{font:700 12px/1 'Consolas',monospace;letter-spacing:.24em;color:#d8ff00;margin-bottom:18px}
  h1{font:900 72px/.92 Impact,'Arial Black',sans-serif;letter-spacing:-.01em;margin:0;color:#f7f7ef}
  h1 em{color:#d8ff00;font-style:normal}
  .lead{font-size:18px;line-height:1.5;color:#c9cabf;margin:22px 0 0;max-width:510px}
  .chips{display:flex;flex-wrap:wrap;gap:9px;margin-top:26px;max-width:500px}
  .chip{border:1px solid #5b5d55;color:#e6e6dc;padding:7px 10px;font:700 10px/1 'Consolas',monospace;letter-spacing:.1em}
  .chip.hot{border-color:#d8ff00;color:#d8ff00;background:rgba(216,255,0,.07)}
  .facts{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:34px;max-width:510px}
  .fact{border-top:1px solid #3e403b;padding-top:10px}
  .fact b{display:block;font:900 20px/1 Impact,'Arial Black',sans-serif;color:#f2f2e8;letter-spacing:.03em}
  .fact span{font:700 10px/1.4 'Consolas',monospace;color:#9fa196;letter-spacing:.08em}
  .shots{display:flex;flex-direction:column;align-items:flex-end;justify-content:center;gap:14px;min-height:0}
  .frame{position:relative;border:2px solid #d8ff00;background:#111;box-shadow:20px 20px 0 rgba(0,0,0,.5);width:860px;flex:0 0 auto}
  .frame img{display:block;width:100%}
  .frame:after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(180deg,transparent 70%,rgba(10,11,13,.35))}
  .inset{width:620px;border:2px solid #d8ff00;background:#111;box-shadow:18px 18px 0 rgba(0,0,0,.55);flex:0 0 auto}
  .inset img{display:block;width:100%}
  .caption{width:860px;text-align:right;font:700 10px/1.4 'Consolas',monospace;color:#9fa196;letter-spacing:.08em;margin-top:2px}
  .bottom{position:absolute;left:64px;right:64px;bottom:24px;display:flex;justify-content:space-between;align-items:center;font:700 10px/1 'Consolas',monospace;color:#7f8178;letter-spacing:.12em;z-index:2}
  .bottom b{color:#d8ff00}
  </style></head><body>
  <div class="wrap">
    <div>
      <div class="brand"><div class="mark">C</div><div><div class="word">CLASP</div><div class="tag">// QUALITY FLYWHEEL · LOCAL-FIRST AGENT</div></div></div>
      <div class="eyebrow">ONE TASK. ONE LOOP. PROOF.</div>
      <h1>BUILD.<br>VERIFY.<br><em>REPEAT.</em></h1>
      <p class="lead">A desktop coding harness that refuses to call an unverified result done. Local Qwen4 or hosted models, durable corrections, domain evaluation lenses and a portable model library.</p>
      <div class="chips"><span class="chip hot">QWEN4 TOP PICK</span><span class="chip">LOCAL MODELS</span><span class="chip">PORTABLE PROFILE</span><span class="chip">IDE + CHAT</span><span class="chip">NO FAKE DONE</span></div>
      <div class="facts">
        <div class="fact"><b>35B-A3B</b><span>QWEN4 MOE · 98K TESTED CONTEXT</span></div>
        <div class="fact"><b>86/86</b><span>IDE HARNESS CHECKS</span></div>
        <div class="fact"><b>65</b><span>CHECK SUITES</span></div>
        <div class="fact"><b>1</b><span>COMPILED WINDOWS INSTALLER</span></div>
      </div>
    </div>
    <div class="shots">
      <div class="frame"><img src="${run}"></div>
      <div class="inset"><img src="${manager}"></div>
      <div class="caption">ACTUAL BUILD · WINDOWS 11 · QWEN4 LOCAL PROFILE · 2026-12-09</div>
    </div>
  </div>
  <div class="bottom"><span>CLASP · SOURCE-AVAILABLE · PERSONAL NON-COMMERCIAL EVALUATION</span><span><b>github.com/theonetwoone/CLASP</b> · installer included</span></div>
  </body></html>`;
  const win = new BrowserWindow({
    width: 1600,
    height: 1120,
    show: false,
    frame: false,
    backgroundColor: "#0a0b0d",
    webPreferences: { offscreen: true, contextIsolation: true, sandbox: true },
  });
  await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
  await new Promise((resolve) => setTimeout(resolve, 900));
  const image = await win.webContents.capturePage();
  fs.writeFileSync(OUT, image.toPNG());
  console.log(`[marketing] hero ${(fs.statSync(OUT).size / 1024).toFixed(1)} KB`);
  win.destroy();
  app.quit();
}

app.whenReady().then(() => {
  void main().catch((error) => {
    console.error(error);
    app.exit(1);
  });
});
