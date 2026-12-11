// Rasterize assets/icon.svg → high-res PNGs via Chromium canvas (crisp, centered).
// Outputs: assets/icon.png (1024), assets/icon-512.png (512).
// Run: npm run icon

import { app, BrowserWindow } from "electron";
import * as fs from "fs";
import * as path from "path";

const root = path.resolve(__dirname, "..", "..");
const svgPath = path.join(root, "assets", "icon.svg");
const outHi = path.join(root, "assets", "icon.png");
const out512 = path.join(root, "assets", "icon-512.png");

const HI = 2048; // supersample, then we also write 1024 via canvas

async function main(): Promise<void> {
  const svg = fs.readFileSync(svgPath, "utf8");
  // Embed SVG as data URL so canvas drawImage gets a crisp vector paint.
  const svgData = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const html = `<!doctype html>
<html><head><meta charset="utf-8"/></head>
<body style="margin:0;background:#CAFF00;overflow:hidden">
<canvas id="c" width="${HI}" height="${HI}" style="width:${HI}px;height:${HI}px;display:block"></canvas>
<script>
(async () => {
  const size = ${HI};
  const canvas = document.getElementById("c");
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  const img = new Image();
  img.decoding = "sync";
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = ${JSON.stringify(svgData)};
  });
  // Paint vector into supersampled canvas (fills exactly — SVG viewBox is square).
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = "#CAFF00";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(img, 0, 0, size, size);

  // Also produce 1024 + 512 in-page for download hooks.
  function down(to) {
    const c2 = document.createElement("canvas");
    c2.width = to; c2.height = to;
    const g = c2.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(canvas, 0, 0, to, to);
    return c2.toDataURL("image/png");
  }
  window.__icon2048 = canvas.toDataURL("image/png");
  window.__icon1024 = down(1024);
  window.__icon512 = down(512);
  document.title = "ready";
})().catch((e) => { document.title = "err:" + e; });
</script>
</body></html>`;

  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  const win = new BrowserWindow({
    width: HI,
    height: HI,
    show: false,
    useContentSize: true,
    backgroundColor: "#CAFF00",
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
    },
  });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

  // Wait until canvas paint finished.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const title = await win.webContents.executeJavaScript("document.title");
    if (title === "ready") break;
    if (String(title).startsWith("err:")) throw new Error(String(title));
    await new Promise((r) => setTimeout(r, 50));
  }

  const b64_1024 = await win.webContents.executeJavaScript("window.__icon1024");
  const b64_512 = await win.webContents.executeJavaScript("window.__icon512");
  const b64_2048 = await win.webContents.executeJavaScript("window.__icon2048");

  const writeDataUrl = (file: string, dataUrl: string): void => {
    const b64 = dataUrl.replace(/^data:image\/png;base64,/, "");
    fs.writeFileSync(file, Buffer.from(b64, "base64"));
  };

  // Primary icon for Electron / builders: 1024 (sharp, not oversized for win).
  writeDataUrl(outHi, b64_1024);
  writeDataUrl(out512, b64_512);
  writeDataUrl(path.join(root, "assets", "icon-2048.png"), b64_2048);

  console.log(
    "wrote",
    path.basename(outHi),
    fs.statSync(outHi).size,
    "·",
    path.basename(out512),
    fs.statSync(out512).size,
    "· icon-2048.png",
    fs.statSync(path.join(root, "assets", "icon-2048.png")).size,
  );
  win.destroy();
  app.quit();
}

app.whenReady().then(main).catch((err) => {
  console.error(err);
  app.exit(1);
});
