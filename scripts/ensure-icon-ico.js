// Ensure assets/icon.ico exists (PNG-in-ICO) for Windows shortcuts / NSIS.
// Run from repo root: node scripts/ensure-icon-ico.js

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const pngCandidates = [
  path.join(root, "assets", "icon-512.png"),
  path.join(root, "assets", "icon.png"),
];
const icoPath = path.join(root, "assets", "icon.ico");

function pngToIco(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = 0;
  entry[1] = 0;
  entry.writeUInt16LE(0, 2);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

const pngPath = pngCandidates.find((p) => fs.existsSync(p));
if (!pngPath) {
  console.error("no icon png found under assets/");
  process.exit(1);
}
fs.writeFileSync(icoPath, pngToIco(fs.readFileSync(pngPath)));
console.log("wrote " + icoPath + " from " + path.basename(pngPath));
