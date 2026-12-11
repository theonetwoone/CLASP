// Build assets/icon.svg from the high-quality SUCCESS export.
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const fixedPath = path.join(root, "assets", "clasp-success fixed.svg");
const fallback = path.join(root, "assets", "clasp-success.svg");
const srcPath = fs.existsSync(fixedPath) ? fixedPath : fallback;
const fixed = fs.readFileSync(srcPath, "utf8");

const inner = fixed
  .replace(/^\uFEFF?/, "")
  .replace(/<\?xml[^>]*\?>\s*/i, "")
  .replace(/<svg[^>]*>/i, "")
  .replace(/<\/svg>\s*$/i, "")
  .trim();

const vw = 695.94;
const vh = 689.47;
const pad = 48;
const scale = Math.min((1024 - pad * 2) / vw, (1024 - pad * 2) / vh);
const tw = vw * scale;
const th = vh * scale;
const tx = (1024 - tw) / 2;
const ty = (1024 - th) / 2;

const out = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024" role="img" aria-labelledby="title">
  <title id="title">CLASP</title>
  <rect width="1024" height="1024" fill="#CAFF00"/>
  <g transform="translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${scale.toFixed(6)})">
${inner}
  </g>
</svg>
`;

const outPath = path.join(root, "assets", "icon.svg");
fs.writeFileSync(outPath, out, "utf8");
console.log("wrote", outPath, "from", path.basename(srcPath), "scale", scale.toFixed(4));
