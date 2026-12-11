/**
 * IMAGE-DNA — reverse-engineer a design from screenshots, deterministically.
 *
 * A screenshot is evidence with a different instrument than a live page. This measures what pixels
 * can actually establish: the palette and its roles, the section/band rhythm, the column grid and
 * margins, the text-line ladder (relative type sizes, leading), contrast against the real
 * background, ink density and hairline rules. It writes the measurements as JSON and an annotated
 * overlay PNG so a vision model (or a person) can check the read against the picture itself.
 *
 * It cannot establish motion, scroll behaviour, interaction states, exact font families, or exact
 * CSS values — see `from-screenshots.md` in the look-and-feel-transfer skill for the line between
 * what an image proves and what it merely suggests.
 *
 * Dependency-free: PNG is decoded with Node's zlib (APNG/Adam7 and 16-bit are handled or reported).
 * Non-PNG input is decoded through Electron's nativeImage when running under Electron.
 *
 * Usage:
 *   node scripts/design-dna/image-dna.cjs shot.png [more.png ...] [--out=research/design-dna/shots]
 *   node scripts/design-dna/image-dna.cjs build.png --compare=reference.png
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const { TOOLS, PROJECT: ROOT, OUTROOT, inProject } = require("./_paths.cjs");
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const hit = argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const OUT = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "shots");
const COMPARE = arg("compare", "");
const files = argv.filter((a) => !a.startsWith("--"));

/* ------------------------------------------------------------------ PNG I/O */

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

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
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

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8;
  let ihdr = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let seenIhdr = 0;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
      seenIhdr += 1;
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (!seenIhdr) throw new Error("PNG without IHDR");
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  if (interlace !== 0) throw new Error("interlaced (Adam7) PNG is not supported — re-export without interlacing");
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`unsupported PNG bit depth ${bitDepth} (8 or 16 only)`);

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`);
  const sampleBytes = bitDepth / 8;
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const stride = Math.ceil((width * channels * bitDepth) / 8);

  const inflated = zlib.inflateSync(Buffer.concat(idat));
  const out = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[offset];
    offset += 1;
    inflated.copy ? inflated.copy(cur, 0, offset, offset + stride) : cur.set(inflated.subarray(offset, offset + stride));
    offset += stride;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const x = cur[i];
      if (filter === 1) cur[i] = (x + a) & 0xff;
      else if (filter === 2) cur[i] = (x + b) & 0xff;
      else if (filter === 3) cur[i] = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) cur[i] = (x + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`unknown PNG filter ${filter} on row ${y}`);
    }
    // expand to RGBA
    for (let x = 0; x < width; x += 1) {
      const p = x * channels * sampleBytes;
      const o = (y * width + x) * 4;
      const read = (k) => (bitDepth === 16 ? cur[p + k * 2] : cur[p + k]);
      if (colorType === 0) {
        out[o] = out[o + 1] = out[o + 2] = read(0);
        out[o + 3] = 255;
      } else if (colorType === 2) {
        out[o] = read(0);
        out[o + 1] = read(1);
        out[o + 2] = read(2);
        out[o + 3] = 255;
      } else if (colorType === 3) {
        const idx = read(0);
        out[o] = palette[idx * 3];
        out[o + 1] = palette[idx * 3 + 1];
        out[o + 2] = palette[idx * 3 + 2];
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 4) {
        out[o] = out[o + 1] = out[o + 2] = read(0);
        out[o + 3] = read(1);
      } else {
        out[o] = read(0);
        out[o + 1] = read(1);
        out[o + 2] = read(2);
        out[o + 3] = read(3);
      }
    }
    prev.set(cur);
  }
  return { width, height, data: out, source: "png" };
}

/** Non-PNG (JPEG/WebP) via Electron's nativeImage, when this runs under Electron. */
function decodeViaElectron(file) {
  let electron;
  try {
    electron = require("electron");
  } catch {
    return null;
  }
  if (!electron.nativeImage) return null;
  const img = electron.nativeImage.createFromPath(file);
  if (!img || img.isEmpty()) return null;
  const size = img.getSize();
  const bgra = img.toBitmap(); // BGRA, premultiplied
  const out = new Uint8Array(size.width * size.height * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = bgra[i + 2];
    out[i + 1] = bgra[i + 1];
    out[i + 2] = bgra[i];
    out[i + 3] = bgra[i + 3];
  }
  return { width: size.width, height: size.height, data: out, source: "electron" };
}

function loadImage(file) {
  const buf = fs.readFileSync(file);
  const isPng = buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
  if (isPng) return decodePng(buf);
  const viaElectron = decodeViaElectron(file);
  if (viaElectron) return viaElectron;
  throw new Error(
    "only PNG decoding is built in; for JPEG/WebP either export a PNG or run this under Electron " +
      "(node_modules/.bin/electron scripts/design-dna/image-dna.cjs <file>), which decodes via nativeImage",
  );
}

/* -------------------------------------------------------------- measurement */

const lum = (r, g, b) => {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const hex = (r, g, b) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
const ratio = (a, b) => {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
};
const saturation = (r, g, b) => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
};

/**
 * LOCAL-CONTRAST INK MASK — background is a LOCAL property, not a global colour.
 *
 * MEASURED on two real screenshots (2026-10): a single global background key cannot describe a design
 * whose ground is a gradient or a photograph. On a full-bleed 3D render it marked 89% of the frame as
 * ink, found ZERO text lines and reported a meaningless ground; on a sparse white page the dark text
 * fell under the palette share floor and the page ink came out `#ffffff`. Same bug, two faces.
 *
 * So the background is estimated per REGION (a blur of the luminance) and "ink" means local contrast
 * against it. Flat pages behave exactly as before; a gradient is followed; a photograph flags as
 * texture — which is what a non-text field should look like in this measurement.
 *
 * This is deliberately artifact-agnostic: it assumes nothing about pages, viewports or browsers. A
 * poster, a packaging shot, a UI frame and a photograph are all just images with local structure.
 */
function boxBlur(grid, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let sum = 0;
      let n = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy < 0 || xx < 0 || yy >= h || xx >= w) continue;
          sum += grid[yy * w + xx];
          n += 1;
        }
      }
      out[y * w + x] = n ? sum / n : 0;
    }
  }
  return out;
}

function localContrastMask(W, H, L, alpha, threshold = 0.06) {
  const SW = Math.max(4, Math.round(W / 8));
  const SH = Math.max(4, Math.round(H / 8));
  const small = new Float32Array(SW * SH);
  for (let sy = 0; sy < SH; sy += 1) {
    for (let sx = 0; sx < SW; sx += 1) {
      const x0 = Math.floor((sx * W) / SW);
      const x1 = Math.min(W, Math.ceil(((sx + 1) * W) / SW));
      const y0 = Math.floor((sy * H) / SH);
      const y1 = Math.min(H, Math.ceil(((sy + 1) * H) / SH));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          sum += L[y * W + x];
          n += 1;
        }
      }
      small[sy * SW + sx] = n ? sum / n : 0;
    }
  }
  // Two passes: enough to follow a gradient, not enough to follow glyph strokes.
  const blurred = boxBlur(boxBlur(small, SW, SH), SW, SH);
  const bgAt = (x, y) =>
    blurred[Math.min(SH - 1, Math.floor((y * SH) / H)) * SW + Math.min(SW - 1, Math.floor((x * SW) / W))];
  const isInk = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const p = y * W + x;
      isInk[p] = alpha[p] >= 128 && Math.abs(L[p] - bgAt(x, y)) > threshold ? 1 : 0;
    }
  }
  return { isInk, bgAt };
}

function measure(img) {
  const { width: W, height: H, data } = img;
  const L = new Float32Array(W * H);
  const alpha = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    L[p] = lum(data[i], data[i + 1], data[i + 2]);
    alpha[p] = data[i + 3];
  }

  // --- palette (quantised 5 bits/channel, area share)
  const counts = new Map();
  for (let p = 0; p < W * H; p += 1) {
    if (alpha[p] < 128) continue;
    const i = p * 4;
    const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
    const e = counts.get(key);
    if (e) {
      e.n += 1;
      e.r += data[i];
      e.g += data[i + 1];
      e.b += data[i + 2];
    } else {
      counts.set(key, { n: 1, r: data[i], g: data[i + 1], b: data[i + 2] });
    }
  }
  const total = W * H;
  const palette = Array.from(counts.values())
    .sort((a, b) => b.n - a.n)
    .slice(0, 24)
    .map((e) => {
      const r = Math.round(e.r / e.n);
      const g = Math.round(e.g / e.n);
      const b = Math.round(e.b / e.n);
      return { hex: hex(r, g, b), share: Math.round((e.n / total) * 1000) / 10, lum: Math.round(lum(r, g, b) * 1000) / 1000, sat: Math.round(saturation(r, g, b) * 100) / 100 };
    });
  const ground = palette[0] || { hex: "#ffffff", share: 100 };
  const groundRgb = palette.length ? palette[0] : null;
  const groundLum = groundRgb ? groundRgb.lum : 1;
  const dark = palette.filter((c) => c.share > 0.5).sort((a, b) => a.lum - b.lum);
  let ink = dark[0] || ground;
  const accents = palette.filter((c) => c.share >= 0.2 && c.share <= 12 && c.sat >= 0.35).slice(0, 6);

  // --- activity from LOCAL contrast (see localContrastMask): works on flat, gradient and photographic grounds
  const { isInk, bgAt } = localContrastMask(W, H, L, alpha);
  const isBg = new Uint8Array(W * H);
  for (let p = 0; p < W * H; p += 1) isBg[p] = isInk[p] ? 0 : 1;
  const inkPerRow = new Float32Array(H);
  const inkPerCol = new Float32Array(W);
  for (let y = 0; y < H; y += 1) {
    let n = 0;
    for (let x = 0; x < W; x += 1) {
      const v = 1 - isBg[y * W + x];
      n += v;
      inkPerCol[x] += v;
    }
    inkPerRow[y] = n / W;
  }
  for (let x = 0; x < W; x += 1) inkPerCol[x] /= H;

  // --- content bounds
  const rowHas = (y) => inkPerRow[y] > 0.0015;
  const colHas = (x) => inkPerCol[x] > 0.0015;
  let top = 0;
  let bottom = H - 1;
  let left = 0;
  let right = W - 1;
  while (top < H && !rowHas(top)) top += 1;
  while (bottom > top && !rowHas(bottom)) bottom -= 1;
  while (left < W && !colHas(left)) left += 1;
  while (right > left && !colHas(right)) right -= 1;

  // --- horizontal bands (sections): maximal runs of rows carrying ink
  const bands = [];
  let bandStart = -1;
  for (let y = 0; y <= H; y += 1) {
    const active = y < H && inkPerRow[y] > 0.002;
    if (active && bandStart < 0) bandStart = y;
    if (!active && bandStart >= 0) {
      bands.push({ top: bandStart, height: y - bandStart });
      bandStart = -1;
    }
  }
  const merged = [];
  for (const b of bands) {
    const last = merged[merged.length - 1];
    // a gap under 1.5% of the height is line spacing inside a block, not a section break
    if (last && b.top - (last.top + last.height) < Math.max(6, H * 0.015)) last.height = b.top + b.height - last.top;
    else merged.push({ ...b });
  }
  const sections = merged.map((b) => ({
    top: b.top,
    height: b.height,
    shareOfHeight: Math.round((b.height / H) * 1000) / 10,
    topPct: Math.round((b.top / H) * 1000) / 10,
    inkDensity: Math.round((Array.from(inkPerRow.slice(b.top, b.top + b.height)).reduce((a, v) => a + v, 0) / b.height) * 10000) / 100,
    gapBefore: null,
  }));
  for (let i = 1; i < sections.length; i += 1) sections[i].gapBefore = sections[i].top - (sections[i - 1].top + sections[i - 1].height);

  // --- vertical structure: columns are a property of a BAND, not of the whole page. Measuring the
  // page globally makes every column look occupied (a header spanning the full width fills them all),
  // so gutters are detected per section and the widest section wins.
  /**
   * Layout runs: raw ink runs merged across small gaps (letter/word spacing), then kept only if they
   * are wide enough to be a layout element. Without the merge, glyph stems become the unit and a
   * 2-column page reads as 364 runs; without the filter, letter gaps become gutters (measured: 37
   * "columns" on a 2-column fixture). Both mistakes come from measuring at glyph scale.
   */
  const buildRuns = (isOccupied, from, to, minGap, minWidth) => {
    const raw = [];
    let s = -1;
    for (let x = from; x <= to + 1; x += 1) {
      const occ = x <= to && isOccupied(x);
      if (occ && s < 0) s = x;
      if (!occ && s >= 0) {
        raw.push({ from: s, to: x - 1, width: x - s });
        s = -1;
      }
    }
    const merged = [];
    for (const r of raw) {
      const last = merged[merged.length - 1];
      if (last && r.from - last.to - 1 < minGap) {
        last.to = r.to;
        last.width = last.to - last.from + 1;
      } else {
        merged.push({ ...r });
      }
    }
    return merged.filter((r) => r.width >= minWidth);
  };

  const columnsInBand = (y0, y1) => {
    const rows = Math.max(1, y1 - y0 + 1);
    const span = right - left + 1;
    const colInk = new Float32Array(W);
    for (let x = left; x <= right; x += 1) {
      let n = 0;
      for (let y = y0; y <= y1; y += 1) if (!isBg[y * W + x]) n += 1;
      colInk[x] = n / rows;
    }
    const wide = buildRuns((x) => colInk[x] > 0.0015, left, right, Math.max(10, span * 0.01), Math.max(24, span * 0.12));
    const gut = [];
    for (let i = 1; i < wide.length; i += 1) {
      const gapW = wide[i].from - wide[i - 1].to - 1;
      if (gapW >= 8) gut.push({ from: wide[i - 1].to + 1, to: wide[i].from - 1, width: gapW });
    }
    const rawRuns = buildRuns((x) => colInk[x] > 0.0015, left, right, 0, 1).length;
    return { columns: Math.max(1, wide.length), gutters: gut, occupiedRuns: rawRuns };
  };
  const margins = { left, right: W - 1 - right, top, bottom: H - 1 - bottom };
  const containerWidth = right - left + 1;
  for (const s of sections) {
    const c = columnsInBand(s.top, s.top + s.height - 1);
    s.columns = c.columns;
    s.gutters = c.gutters;
    s.occupiedRuns = c.occupiedRuns;
  }
  const widest = sections
    .slice()
    .sort((a, b) => b.columns - a.columns || b.height - a.height)[0]; // tallest multi-column band = the layout grid
  const gridColumns = widest ? widest.columns : 1;
  const gutters = widest ? widest.gutters : [];

  // --- text lines: rows carrying ink AND local detail. The floor must come from the LOW end of the
  // detail distribution (a noise floor); taking a high percentile silently deletes real text lines
  // (measured: it discarded three of four hero lines on the regression fixture).
  const detail = new Float32Array(H);
  for (let y = 0; y < H; y += 1) {
    let d = 0;
    const row = y * W;
    for (let x = left + 1; x <= right; x += 1) {
      const a = L[row + x];
      const b = L[row + x - 1];
      if (!isBg[row + x] || !isBg[row + x - 1]) d += Math.abs(a - b);
    }
    detail[y] = d / Math.max(1, right - left);
  }
  const nonZeroDetail = Array.from(detail).filter((v) => v > 0).sort((a, b) => a - b);
  const p20 = nonZeroDetail.length ? nonZeroDetail[Math.floor(nonZeroDetail.length * 0.2)] : 0;
  const detailFloor = Math.max(0.003, p20 * 0.35);
  const lineRows = [];
  let ls = -1;
  for (let y = 0; y <= H; y += 1) {
    const active = y < H && detail[y] > detailFloor && inkPerRow[y] > 0.002;
    if (active && ls < 0) ls = y;
    if (!active && ls >= 0) {
      lineRows.push({ top: ls, bottom: y - 1 });
      ls = -1;
    }
  }
  const lines = [];
  for (const r of lineRows) {
    const h = r.bottom - r.top + 1;
    if (h < 4 || h > H * 0.35) continue;    let x0 = W;
    let x1 = -1;
    for (let x = left; x <= right; x += 1) {
      let has = false;
      for (let y = r.top; y <= r.bottom; y += 1) if (!isBg[y * W + x]) { has = true; break; }
      if (has) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
      }
    }
    if (x1 < 0) continue;
    const lineWidth = x1 - x0 + 1;
    // A text line is far wider than it is tall. A texture field (a render, a photograph, a pattern)
    // produces one tall box spanning its whole area — MEASURED: a 349px-tall "line" over a rock
    // photograph inside a dot dial. Reject a box that is too tall for its own width.
    if (h > Math.max(48, lineWidth * 0.3)) continue;
    // INK COLOUR: the most-contrasting quantile inside the box, not the most frequent non-background
    // pixel. MEASURED on real screenshots: the mode is outvoted by anti-aliasing haloes and by gradient
    // noise that the local mask flags, so white-on-blue text reported an ink the same colour as its
    // background. Glyph cores are the pixels that contrast MOST with the local background.
    const samples = [];
    for (let y = r.top; y <= r.bottom; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const p = y * W + x;
        if (alpha[p] < 128) continue;
        const i = p * 4;
        samples.push({ d: Math.abs(L[p] - bgAt(x, y)), r: data[i], g: data[i + 1], b: data[i + 2], bg: bgAt(x, y) });
      }
    }
    samples.sort((a, b) => b.d - a.d);
    const coreCount = Math.max(4, Math.floor(samples.length * 0.15));
    const core = samples.slice(0, coreCount);
    const rest = samples.slice(coreCount);
    const med = (arr, k) => {
      const v = arr.map((s) => s[k]).sort((a, b) => a - b);
      return v.length ? v[Math.floor(v.length / 2)] : 0;
    };
    let inkRgb = core.length ? [med(core, "r"), med(core, "g"), med(core, "b")] : null;
    const localBgLum = rest.length ? med(rest, "bg") : bgAt((x0 + x1) / 2, (r.top + r.bottom) / 2);
    // Two granularities: `runs` keeps word spacing (a display line of 5 words is 5 runs), `blocks`
    // merges words into text blocks, which is what reveals a layout (nav left + nav right = 2 blocks).
    const occupy = (x) => {
      for (let y = r.top; y <= r.bottom; y += 1) if (!isBg[y * W + x]) return true;
      return false;
    };
    const runs = buildRuns(occupy, left, right, Math.max(12, W * 0.012), Math.max(20, W * 0.015));
    const blocks = buildRuns(occupy, left, right, Math.max(24, W * 0.06), Math.max(24, W * 0.02));
    // A "text line" whose core barely differs from its own background is texture noise (a render, a
    // photograph, a dotted dial), not type. MEASURED: contrast-1.00 boxes over a rock photograph.
    const lineContrast = inkRgb ? ratio(lum(inkRgb[0], inkRgb[1], inkRgb[2]), localBgLum) : null;
    if (lineContrast === null || lineContrast < 1.15) continue;
    lines.push({
      top: r.top,
      height: h,
      left: x0,
      right: x1,
      width: x1 - x0 + 1,
      runs: runs.length,
      runRanges: runs.slice(0, 6),
      blocks: blocks.length,
      blockRanges: blocks.slice(0, 4),
      ink: inkRgb ? hex(inkRgb[0], inkRgb[1], inkRgb[2]) : null,
      contrast: lineContrast,
    });
  }
  const leading = [];
  for (let i = 1; i < lines.length; i += 1) {
    const pitch = lines[i].top - lines[i - 1].top;
    if (pitch > 2 && pitch < 220) leading.push(pitch);
  }
  // --- type ladder: cluster line heights (cap-height proxies) that repeat
  const ladder = [];
  for (const ln of lines) {
    const hit = ladder.find((c) => Math.abs(c.height - ln.height) <= Math.max(2, ln.height * 0.15));
    if (hit) {
      hit.count += 1;
      hit.widths.push(ln.width);
    } else {
      ladder.push({ height: ln.height, count: 1, widths: [ln.width] });
    }
  }
  ladder.sort((a, b) => b.height - a.height);

  // --- hairlines / rules: long single-colour horizontal runs, 1-3px thick
  let rules = 0;
  for (let y = 0; y < H; y += 1) {
    let run = 0;
    let maxRun = 0;
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const flat = Math.abs(data[i] - data[((y * W + Math.min(W - 1, x + 1)) * 4)]) < 6 && !isBg[y * W + x];
      run = flat ? run + 1 : 0;
      if (run > maxRun) maxRun = run;
    }
    if (maxRun > W * 0.5) rules += 1;
  }

  const contentInk = (() => {
    let n = 0;
    for (let y = top; y <= bottom; y += 1) for (let x = left; x <= right; x += 1) if (!isBg[y * W + x]) n += 1;
    return n / Math.max(1, (bottom - top + 1) * (right - left + 1));
  })();

  // The page's ink is what the TEXT is, not the darkest palette entry: on a sparse page the type can
  // sit under the palette share floor, and a photographic ground would win the "darkest" contest.
  // The page's ink is the colour of the TEXT THAT CARRIES THE READING — the highest-contrast line —
  // not the darkest palette entry (a photograph wins that contest) and not the most frequent line ink
  // (a page can be full of faint marks). Falls back to the palette only when no line was found.
  const strongest = lines
    .filter((l) => l.ink && typeof l.contrast === "number")
    .sort((a, b) => b.contrast - a.contrast)[0];
  const inkSource = strongest ? "highest-contrast text line" : "palette";
  if (strongest) ink = { hex: strongest.ink, share: ink.share ?? 0, lum: 0, sat: 0 };

  return {
    file: null,
    inkSource,
    _debug: process.env.DNA_DEBUG ? { detailFloor, lineRows: lineRows.slice(0, 40), detailActive: Array.from(detail).map((d, y) => (d > detailFloor && inkPerRow[y] > 0.002 ? 1 : 0)) } : undefined,
    size: { width: W, height: H, aspect: Math.round((W / H) * 1000) / 1000 },
    palette,
    roles: { ground: ground.hex, ink: ink.hex, accents: accents.map((a) => a.hex), distinctColors: counts.size },
    sections,
    grid: {
      margins,
      containerWidth,
      columns: gridColumns,
      gutters,
      widestSectionTop: widest ? widest.top : null,
      containerShareOfWidth: Math.round((containerWidth / W) * 1000) / 10,
    },
    type: {
      lineCount: lines.length,
      ladder: ladder.slice(0, 12).map((c) => ({ height: c.height, count: c.count, medianWidth: Math.round(c.widths.sort((a, b) => a - b)[Math.floor(c.widths.length / 2)]) })),
      medianLeading: leading.length ? Math.round((leading.sort((a, b) => a - b)[Math.floor(leading.length / 2)]) * 10) / 10 : null,
      lines: lines.slice(0, 80),
    },
    contrast: (() => {
      const ratios = lines.map((l) => l.contrast).filter((v) => typeof v === "number").sort((a, b) => a - b);
      if (!ratios.length) return { min: null, median: null };
      return { min: ratios[0], median: ratios[Math.floor(ratios.length / 2)], failing: lines.filter((l) => l.contrast !== null && l.contrast < 4.5).length };
    })(),
    density: {
      inkOfContent: Math.round(contentInk * 10000) / 100,
      whitespaceOfContent: Math.round((1 - contentInk) * 10000) / 100,
      hairlineRules: rules,
    },
    decoding: { source: img.source },
  };
}

/* ------------------------------------------------------------------ overlay */

function overlay(img, m) {
  const { width: W, height: H, data } = img;
  const out = new Uint8Array(data);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = 255;
  };
  const hline = (y, r, g, b, dash) => {
    for (let x = 0; x < W; x += 1) if (!dash || x % 8 < 5) set(x, y, r, g, b);
  };
  const vline = (x, r, g, b, dash) => {
    for (let y = 0; y < H; y += 1) if (!dash || y % 8 < 5) set(x, y, r, g, b);
  };
  const box = (x0, y0, x1, y1, r, g, b) => {
    for (let x = x0; x <= x1; x += 1) {
      set(x, y0, r, g, b);
      set(x, y1, r, g, b);
    }
    for (let y = y0; y <= y1; y += 1) {
      set(x0, y, r, g, b);
      set(x1, y, r, g, b);
    }
  };
  // section boundaries (magenta), margins (cyan), gutters (green), text lines (yellow)
  for (const s of m.sections) {
    hline(s.top, 255, 0, 220, false);
    hline(s.top + s.height - 1, 255, 0, 220, true);
  }
  const mg = m.grid.margins;
  vline(mg.left, 0, 200, 255, false);
  vline(W - 1 - mg.right, 0, 200, 255, false);
  hline(mg.top, 0, 200, 255, true);
  hline(H - 1 - mg.bottom, 0, 200, 255, true);
  for (const g of m.grid.gutters) vline(g.from, 0, 220, 90, true);
  for (const l of m.type.lines) box(l.left, l.top, l.right, l.top + l.height - 1, 255, 220, 0);
  return { width: W, height: H, data: out };
}

/* ------------------------------------------------------------------ compare */

function compare(ref, cand) {
  const d = [];
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const dist = (a, b) => {
    const A = rgb(a);
    const B = rgb(b);
    return Math.round(Math.sqrt((A[0] - B[0]) ** 2 + (A[1] - B[1]) ** 2 + (A[2] - B[2]) ** 2) * 10) / 10;
  };
  const check = (name, refV, candV, tol, unit) => {
    const delta = Math.round((candV - refV) * 100) / 100;
    d.push({ dimension: name, reference: refV, build: candV, delta, tolerance: `${tol}${unit || ""}`, verdict: Math.abs(delta) <= tol ? "match" : "off" });
  };
  check("viewport width", ref.size.width, cand.size.width, 0, "px");
  check("screen height", ref.size.height, cand.size.height, Math.max(8, ref.size.height * 0.02), "px");
  check("ground colour distance", 0, dist(ref.roles.ground, cand.roles.ground), 18, " rgb");
  check("ink colour distance", 0, dist(ref.roles.ink, cand.roles.ink), 24, " rgb");
  // Layout tolerances are tight on purpose: a design hand-off that moves the margin by 8px is a
  // different page, and the tool should say so rather than average it away.
  check("left margin", ref.grid.margins.left, cand.grid.margins.left, Math.max(3, ref.size.width * 0.003), "px");
  check("right margin", ref.grid.margins.right, cand.grid.margins.right, Math.max(3, ref.size.width * 0.003), "px");
  check("columns", ref.grid.columns, cand.grid.columns, 0, "");
  check("container share of width", ref.grid.containerShareOfWidth, cand.grid.containerShareOfWidth, 2, "%");
  check("section count", ref.sections.length, cand.sections.length, 1, "");
  check("ink density of content", ref.density.inkOfContent, cand.density.inkOfContent, 3, "%");
  const refBig = ref.type.ladder[0];
  const candBig = cand.type.ladder[0];
  if (refBig && candBig) check("largest type line height", refBig.height, candBig.height, Math.max(3, refBig.height * 0.08), "px");
  const refSmall = ref.type.ladder[ref.type.ladder.length - 1];
  const candSmall = cand.type.ladder[cand.type.ladder.length - 1];
  if (refSmall && candSmall) check("smallest type line height", refSmall.height, candSmall.height, Math.max(2, refSmall.height * 0.15), "px");
  if (ref.type.medianLeading && cand.type.medianLeading) check("median leading", ref.type.medianLeading, cand.type.medianLeading, Math.max(2, ref.type.medianLeading * 0.12), "px");
  const accRef = new Set(ref.roles.accents);
  const accCand = new Set(cand.roles.accents);
  const shared = Array.from(accRef).filter((a) => accCand.has(a));
  d.push({
    dimension: "accent colours",
    reference: Array.from(accRef).join(", ") || "(none)",
    build: Array.from(accCand).join(", ") || "(none)",
    delta: shared.length,
    tolerance: "≥1 shared",
    verdict: shared.length >= 1 || (accRef.size === 0 && accCand.size === 0) ? "match" : "off",
  });
  const off = d.filter((x) => x.verdict === "off").length;
  return { comparedAt: new Date().toISOString(), reference: ref.file, build: cand.file, dimensions: d, offDimensions: off, verdict: off === 0 ? "match" : off <= 2 ? "close" : "off" };
}

/* --------------------------------------------------------------------- main */

/** Row-level diagnostic: why a band or line was or was not detected. */
function debugRows(img, m, from, to) {
  const { width: W, height: H, data } = img;
  const counts = new Map();
  for (let p = 0; p < W * H; p += 1) {
    const i = p * 4;
    const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let bgKey = -1;
  let best = -1;
  for (const [k, n] of counts) if (n > best) ((best = n), (bgKey = k));
  const isBg = (x, y) => {
    const i = (y * W + x) * 4;
    const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
    return key === bgKey ? 1 : 0;
  };
  const L = new Float32Array(W * H);
  for (let p = 0, i = 0; p < W * H; p += 1, i += 4) L[p] = lum(data[i], data[i + 1], data[i + 2]);
  console.log(`\nrow diagnostic (bg key ${bgKey}) — top | inkFrac | detail | active`);
  const lo = Math.max(0, from);
  const hi = Math.min(H - 1, to);
  for (let y = lo; y <= hi; y += 1) {
    let ink = 0;
    let d = 0;
    for (let x = 0; x < W; x += 1) {
      const bg = isBg(x, y);
      if (!bg) ink += 1;
      if (x > 0) {
        const bgPrev = isBg(x - 1, y);
        if (!bg || !bgPrev) d += Math.abs(L[y * W + x] - L[y * W + x - 1]);
      }
    }
    const inkFrac = ink / W;
    const detail = d / W;
    console.log(`${String(y).padStart(5)} | ${inkFrac.toFixed(5)} | ${detail.toFixed(5)} | ${inkFrac > 0.002 && detail > 0.004 ? "yes" : ""}`);
  }
}

function main() {
  if (!files.length) {
    console.error("usage: node scripts/design-dna/image-dna.cjs <shot.png> [more.png …] [--compare=reference.png]");
    process.exit(1);
  }
  fs.mkdirSync(OUT, { recursive: true });
  const debug = arg("debug-rows", "");
  const results = [];
  for (const file of files) {
    const img = loadImage(file);
    const m = measure(img);
    m.file = path.relative(ROOT, file);
    if (debug) {
      const [a, b] = debug.split(",").map(Number);
      debugRows(img, m, a, b);
    }
    const base = path.basename(file).replace(/\.[a-z0-9]+$/i, "");
    const jsonPath = path.join(OUT, `${base}.dna.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(m, null, 2), "utf8");
    const ov = overlay(img, m);
    const ovPath = path.join(OUT, `${base}.overlay.png`);
    fs.writeFileSync(ovPath, encodePng(ov.width, ov.height, ov.data));
    results.push({ m, jsonPath, ovPath, img });
    console.log(
      `${m.file}  ${m.size.width}×${m.size.height}  ground ${m.roles.ground} ink ${m.roles.ink} accents ${m.roles.accents.join(",") || "-"}  ` +
        `sections ${m.sections.length}  columns ${m.grid.columns}  margins ${m.grid.margins.left}/${m.grid.margins.right}  ` +
        `lines ${m.type.lineCount} ladder [${m.type.ladder.slice(0, 4).map((l) => l.height).join(",")}]  ink ${m.density.inkOfContent}%`,
    );
    console.log(`  → ${path.relative(ROOT, jsonPath)}`);
    console.log(`  → ${path.relative(ROOT, ovPath)}  (magenta = section edges, cyan = margins, green = gutters, yellow = text lines)`);
  }
  if (COMPARE) {
    const refImg = loadImage(COMPARE);
    const refM = measure(refImg);
    refM.file = path.relative(ROOT, COMPARE);
    for (const r of results) {
      const cmp = compare(refM, r.m);
      const cmpPath = path.join(OUT, `${path.basename(r.jsonPath).replace(".dna.json", "")}.compare.json`);
      fs.writeFileSync(cmpPath, JSON.stringify(cmp, null, 2), "utf8");
      console.log(`\ncompare ${refM.file} → ${r.m.file}: ${cmp.verdict.toUpperCase()} (${cmp.offDimensions} dimension(s) off)`);
      for (const dim of cmp.dimensions) {
        if (dim.verdict === "off") console.log(`  OFF  ${dim.dimension}: reference ${dim.reference} vs build ${dim.build} (tol ${dim.tolerance})`);
      }
      console.log(`  → ${path.relative(ROOT, cmpPath)}`);
    }
  }
}

main();
