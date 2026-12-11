/**
 * MAKE-TEST-FIXTURE — a synthetic "design screenshot" with known ground truth.
 *
 * Regression test for image-dna.cjs. Every value below is chosen by hand, so the measurement can be
 * checked against the answer rather than eyeballed. Glyphs are drawn as vertical stems (two bars per
 * character cell) because that is what makes interior rows carry the high-frequency detail a real
 * text line has — solid rectangles would defeat the line detector for the wrong reason.
 *
 * Usage: node scripts/design-dna/make-test-fixture.cjs [--out=research/design-dna/shots]
 * Writes: fixture-reference.png and fixture-build.png (the same design, 6% narrower margins and a
 * smaller display size, so compare mode has something real to disagree about).
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const { TOOLS, PROJECT: ROOT, OUTROOT, inProject } = require("./_paths.cjs");
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const OUT = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "shots");

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
};
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const GROUND = [244, 241, 234];
const INK = [20, 20, 20];
const ACCENT = [194, 64, 42];

function makeCanvas(w, h) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = GROUND[0];
    data[i + 1] = GROUND[1];
    data[i + 2] = GROUND[2];
    data[i + 3] = 255;
  }
  return data;
}
function fill(data, W, H, x0, y0, x1, y1, [r, g, b]) {
  for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y += 1) {
    for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x += 1) {
      const i = (y * W + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
}
/** Glyph-like text: per character cell, two vertical stems of alternating height. */
function drawText(data, W, H, x, y, capHeight, width, color, density = 0.55) {
  const cell = Math.max(5, Math.round(capHeight * density));
  let cursor = x;
  let n = 0;
  while (cursor + cell <= x + width) {
    const h = n % 3 === 1 ? Math.round(capHeight * 0.62) : capHeight;
    const barW = Math.max(2, Math.round(capHeight * 0.11));
    fill(data, W, H, cursor, y + (capHeight - h), cursor + barW - 1, y + capHeight - 1, color);
    fill(data, W, H, cursor + barW + 1, y + (capHeight - h), cursor + barW * 2, y + capHeight - 1, color);
    cursor += cell;
    n += 1;
    if (n % 7 === 0) cursor += Math.round(cell * 0.9); // word gap
  }
  return cursor;
}

/** Reference layout, or a build that differs in known ways when `variant` is set. */
function render(variant) {
  const W = 1600;
  const H = 1000;
  const data = makeCanvas(W, H);
  const margin = variant === "build" ? 112 : 120; // 6.7% narrower
  const displayCap = variant === "build" ? 54 : 60; // smaller display type
  const right = W - 1 - margin;

  // header: nav text left + right, 10px cap
  drawText(data, W, H, margin, 40, 10, 300, INK);
  drawText(data, W, H, right - 320, 40, 10, 320, INK);
  // hero: three display lines at 60px cap, 72px leading
  for (let i = 0; i < 3; i += 1) drawText(data, W, H, margin, 150 + i * 72, displayCap, right - margin - (i === 2 ? 700 : 0), INK);
  // accent button (keeps the accent above the palette's share floor)
  fill(data, W, H, margin, 400, margin + 200, 448, ACCENT);
  // accent hairline rule across the container
  fill(data, W, H, margin, 470, right, 472, ACCENT);
  // two columns of body copy at 11px cap, 20px leading, gutter in the middle
  const colGap = 60;
  const colW = Math.floor((right - margin - colGap) / 2);
  const col2 = margin + colW + colGap;
  for (let i = 0; i < 11; i += 1) {
    drawText(data, W, H, margin, 520 + i * 20, 11, colW - 40, INK);
    drawText(data, W, H, col2, 520 + i * 20, 11, colW - 40, INK);
  }
  // footer: small print, 9px cap
  drawText(data, W, H, margin, 850, 9, 420, INK);
  drawText(data, W, H, right - 260, 850, 9, 260, INK);
  return { W, H, data };
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  for (const variant of ["reference", "build"]) {
    const { W, H, data } = render(variant === "build" ? "build" : "reference");
    const file = path.join(OUT, `fixture-${variant}.png`);
    fs.writeFileSync(file, encodePng(W, H, data));
    console.log(`wrote ${path.relative(ROOT, file)}  (${W}×${H})`);
  }
  console.log("\nground truth for fixture-reference.png:");
  console.log("  ground #f4f1ea · ink #141414 · accent #c2402a");
  console.log("  margins 120 / 120 · container 1360 (85% of width) · 2 columns · gutter 60");
  console.log("  sections: header(40-50) hero(150-422) columns(520-730) footer(850-859)");
  console.log("  type ladder (cap heights): 60 display · 11 body · 10 nav · 9 footer · leading 72 / 20");
  console.log("\nground truth for fixture-build.png: margins 112, display cap 54 — everything else identical.");
}

main();
