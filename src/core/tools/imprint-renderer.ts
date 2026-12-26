/**
 * Standalone software compositor. The exporter embeds this function verbatim.
 * The scene is in design pixels, +Y down. Light points toward the source.
 * Pixel colors are display RGB so a flat ink plate matches its CSS swatch.
 */
export function drawImprint(canvas: any, scene: any, surfaces: { projection?: any } = {},
  solid?: (canvas: any, layer: any, light: number) => void): void {
  const { abs, ceil, cos, exp, floor, imul, max, min, PI, round, sin, sqrt } = Math;
  const env = globalThis as any;
  const W = canvas.width, H = canvas.height;
  if (!W || !H) return;
  const scale = W / scene.width;
  const theta = (scene.light ?? 225) * PI / 180;
  const lx = cos(theta), ly = sin(theta);
  const sat = (x: number) => min(1, max(0, x));
  const mix = (x: number, y: number, k: number) => x + (y - x) * k;
  const bell = (x: number) => exp(-x * x);
  const smooth = (x: number) => { const t = sat(x); return t * t * (3 - 2 * t); };
  const grain = sat(scene.grain ?? 0);
  // Hash the position rather than walking a random sequence. Changing one
  // shape leaves the fibres of all other plates exactly where they were.
  function noise(x: number, y: number) {
    let v = imul(floor(x), 19349663) ^ imul(floor(y), 73856093);
    v = imul(v ^ (v >>> 13), 0x5bd1e995);
    return ((v ^ (v >>> 15)) >>> 0) / 4294967296 - .5;
  }
  function fibres(x: number, y: number) {
    const u = floor(x), v = floor(y);
    return mix(mix(noise(u, v), noise(u + 1, v), x - u),
               mix(noise(u, v + 1), noise(u + 1, v + 1), x - u), y - v);
  }

  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const plate = canvas.ownerDocument?.createElement("canvas") ?? new env.OffscreenCanvas(1, 1);
  const pen = plate.getContext("2d", { willReadFrequently: true });
  // A separate canvas for coverage also makes repeated draws independent
  // of transforms, shadows and alpha left by the caller.
  plate.width = 1;
  plate.height = 1;
  pen.fillStyle = scene.background ?? "#ffffff";
  pen.fillRect(0, 0, 1, 1);
  const bg = pen.getImageData(0, 0, 1, 1).data;
  const image = ctx.createImageData(W, H);
  const pixels: Uint8ClampedArray = image.data;
  if (bg[3]) {
    const packed = new Uint32Array(pixels.buffer, pixels.byteOffset, W * H);
    packed.fill(new Uint32Array(bg.buffer, bg.byteOffset, 1)[0]);
  }
  function over(i: number, r: number, g: number, b: number, opacity: number) {
    if (opacity <= 0) return;
    const a = opacity + (1 - opacity) * pixels[i + 3] / 255;
    const t = opacity / a;
    pixels[i] = mix(pixels[i], r, t);
    pixels[i + 1] = mix(pixels[i + 1], g, t);
    pixels[i + 2] = mix(pixels[i + 2], b, t);
    pixels[i + 3] = 255 * a;
  }

  // Signed Euclidean distance to the subpixel contour, including holes in
  // type and paths. Each pass finds the lower envelope of parabolas in O(n).
  function contour(mask: Uint8ClampedArray, w: number, h: number) {
    const d = new Float32Array(w * h);
    const row = new Float32Array(max(w, h));
    const roots = new Int32Array(row.length);
    const cuts = new Float64Array(row.length);
    const inf = 1e15;
    for (let i = 0, j = 3; i < d.length; ++i, j += 4) {
      const a = mask[j];
      if (a > 0 && a < 255) d[i] = (a / 255 - .5) ** 2;
      else if ((i % w && abs(a - mask[j - 4]) === 255) ||
               (i % w < w - 1 && abs(a - mask[j + 4]) === 255) ||
               (i >= w && abs(a - mask[j - 4 * w]) === 255) ||
               (i < d.length - w && abs(a - mask[j + 4 * w]) === 255)) d[i] = .25;
      else d[i] = inf;
    }
    function pass(start: number, step: number, length: number) {
      let n = 0;
      for (let q = 0, i = start; q < length; ++q, i += step) {
        row[q] = d[i];
        if (row[q] >= inf) continue;
        let split = -Infinity;
        while (n > 0) {
          const p = roots[n - 1];
          split = (row[q] - row[p]) / (2 * (q - p)) + (q + p) * .5;
          if (split > cuts[n - 1]) break;
          --n;
        }
        roots[n] = q;
        cuts[n] = n === 0 ? -Infinity : split;
        ++n;
      }
      if (!n) return;
      let index = 0;
      for (let q = 0, i = start; q < length; ++q, i += step) {
        while (index + 1 < n && cuts[index + 1] <= q) ++index;
        const p = roots[index];
        d[i] = (q - p) ** 2 + row[p];
      }
    }
    for (let i = 0; i < h; ++i) pass(i * w, 1, w);
    for (let i = 0; i < w; ++i) pass(i, w, h);
    for (let i = 0; i < d.length; ++i) d[i] = (mask[4 * i + 3] < 128 ? -1 : 1) * sqrt(d[i]);
    return d;
  }

  function render(layer: any) {
    const mat = layer.material ?? (layer.type === "solid" ? "satin" : "ink");
    const glass = mat === "glass", chrome = mat === "chrome", satin = mat === "satin";
    const rubber = mat === "rubber", paper = mat === "paper", ink = mat === "ink", glow = mat === "glow";
    const opacity = sat(layer.opacity ?? 1);
    if (!opacity || !(layer.w > 0 && layer.h > 0)) return;
    const rough = sat(layer.rough ?? (glass ? .08 : chrome ? .13 : satin ? .36 : rubber ? .74 : .58));
    const texture = sat(layer.texture ?? (ink || glow ? 0 : paper ? .7 : rubber ? .6 : satin ? .45 : .12));
    const pigment = parseInt((layer.fill ?? "#808080").slice(1), 16);
    const R = pigment >> 16 & 255, G = pigment >> 8 & 255, B = pigment & 255;
    const a = (layer.rotate ?? 0) * PI / 180, c = cos(a), s = sin(a);
    const halfW = .5 * layer.w * scale, halfH = .5 * layer.h * scale;
    const cx = layer.x * scale + halfW, cy = layer.y * scale + halfH;
    const small = min(halfW, halfH);
    const depth = min(max(W, H), max(0, (layer.depth ?? (ink ? 0 : paper ? 1 : glow ? 12 : 8)) * scale));
    const bevel = min(small, max(0, layer.bevel == null ?
      depth * (glass ? 1.15 : rubber ? .96 : .71) : layer.bevel * scale));
    const padding = ceil(min(max(W, H), max(bevel, depth * (glow ? 3 : 1.8)))) + 4;
    const ex = abs(c) * halfW + abs(s) * halfH, ey = abs(s) * halfW + abs(c) * halfH;
    const left = max(-padding, floor(cx - ex) - padding);
    const top = max(-padding, floor(cy - ey) - padding);
    const right = min(W + padding, ceil(cx + ex) + padding);
    const bottom = min(H + padding, ceil(cy + ey) + padding);
    const w = right - left, h = bottom - top;
    const x0 = max(left, 0), x1 = min(W, right), y0 = max(top, 0), y1 = min(H, bottom);
    if (x1 <= x0 || y1 <= y0) return;
    if (w*h > 16777216) throw new Error("Reduce layer padding, bevel or canvas resolution");
    plate.width = w;
    plate.height = h;
    pen.translate(cx - left, cy - top);
    pen.rotate(a);
    pen.scale(scale, scale);
    pen.translate(-layer.w * .5, -layer.h * .5);
    pen.fillStyle = "#fff";
    if (layer.type === "solid") {
      if (!solid) throw new Error("Missing Imprint solid renderer");
      // The callback owns the rendering context. Even asking for a 2D
      // context on the new canvas would prevent a 3D context being created.
      const projection = surfaces.projection ??= canvas.ownerDocument?.createElement("canvas") ?? new env.OffscreenCanvas(1, 1);
      projection.width = max(1, round(2 * halfW));
      projection.height = max(1, round(2 * halfH));
      solid(projection, layer, scene.light ?? 225);
      if (depth > 0) {
        pen.shadowOffsetX = -lx * depth * .58;
        pen.shadowOffsetY = -ly * depth * .58;
        pen.shadowBlur = .7 + depth * .77;
        pen.shadowColor = "rgba(5,6,9,.48)";
      }
      pen.drawImage(projection, 0, 0, layer.w, layer.h);
      const rgba = pen.getImageData(0, 0, w, h).data;
      for (let y = y0; y < y1; ++y) {
        let j = ((y - top) * w + x0 - left) * 4;
        for (let x = x0; x < x1; ++x, j += 4) {
          if (rgba[j + 3]) over((y * W + x) * 4, rgba[j], rgba[j + 1], rgba[j + 2], opacity * rgba[j + 3] / 255);
        }
      }
      return;
    }
    if (layer.type === "path") {
      pen.fill(new env.Path2D(layer.d));
    } else if (layer.type === "text") {
      const font = layer.font || "700 200px Arial, sans-serif";
      pen.font = /\d(?:px|pt|em|rem|%)\b/i.test(font) ? font : "200px " + font;
      pen.textBaseline = "alphabetic";
      const m = pen.measureText(layer.text);
      const width = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
      const height = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
      if (!(width > 0 && height > 0)) return;
      pen.scale(layer.w / width, layer.h / height);
      pen.fillText(layer.text, m.actualBoundingBoxLeft, m.actualBoundingBoxAscent);
    } else {
      pen.beginPath();
      if (layer.type === "ellipse") {
        pen.ellipse(layer.w / 2, layer.h / 2, layer.w / 2, layer.h / 2, 0, 0, 2 * PI);
      } else {
        const radius = min(layer.w / 2, layer.h / 2, max(0, layer.radius ?? 0));
        if (radius) pen.roundRect(0, 0, layer.w, layer.h, radius);
        else pen.rect(0, 0, layer.w, layer.h);
      }
      pen.fill();
    }
    const mask: Uint8ClampedArray = pen.getImageData(0, 0, w, h).data;
    // A flat print needs no height field.
    if (ink && !depth && !bevel) {
      for (let y = y0; y < y1; ++y) {
        let j = ((y - top) * w + x0 - left) * 4 + 3;
        for (let x = x0; x < x1; ++x, j += 4) {
          if (!mask[j]) continue;
          const f = texture ? noise(x, y) * texture * 26 : 0;
          over((y * W + x) * 4, R + f, G + f, B + f, mask[j] / 255 * opacity);
        }
      }
      return;
    }
    const field = contour(mask, w, h);
    const step = max(1, min(5, round(bevel * .14)));
    const drop = depth * .58;
    // Never sample the opposite edge or an undefined alpha outside the mask.
    const shifted = (amount: number) => {
      const dx = round(lx * amount), dy = round(ly * amount);
      return (x: number,y: number) => {
        const col=x-left+dx, row=y-top+dy;
        return col>=0 && col<w && row>=0 && row<h ? field[row*w+col] : -Infinity;
      };
    };
    const castDistance = shifted(drop), halfDistance = shifted(drop*.5), wallDistance = shifted(depth*.23);
    const softness = .8 + depth * .47;
    const polish = (1 - rough) ** 2;
    const sourceW = x1 - x0;
    const source = glass ? new Uint8ClampedArray(sourceW * (y1 - y0) * 4) : null;
    if (source) {
      for (let y = y0; y < y1; ++y) {
        source.set(pixels.subarray((y * W + x0) * 4, (y * W + x1) * 4), (y - y0) * sourceW * 4);
      }
    }
    // Bilinear reconstruction in associated alpha keeps light lettering
    // and transparent canvases free of dark fringes around refracted edges.
    let sr = 0, sg = 0, sb = 0, sa = 0;
    function sample(u: number, v: number, weight: number) {
      const src = source!;
      u = min(x1 - 1, max(x0, u)) - x0;
      v = min(y1 - 1, max(y0, v)) - y0;
      const i = (floor(u) + floor(v) * sourceW) * 4;
      const j = i + (floor(u) + 1 < sourceW ? 4 : 0);
      const k = i + (floor(v) + 1 < y1 - y0 ? 4 * sourceW : 0);
      const l = k + j - i, fx = u - floor(u), fy = v - floor(v);
      const a = (1 - fx) * (1 - fy) * src[i + 3] * weight / 255;
      const b = fx * (1 - fy) * src[j + 3] * weight / 255;
      const c = (1 - fx) * fy * src[k + 3] * weight / 255;
      const d = fx * fy * src[l + 3] * weight / 255;
      sr += src[i] * a + src[j] * b + src[k] * c + src[l] * d;
      sg += src[i + 1] * a + src[j + 1] * b + src[k + 1] * c + src[l + 1] * d;
      sb += src[i + 2] * a + src[j + 2] * b + src[k + 2] * c + src[l + 2] * d;
      sa += a + b + c + d;
    }

    for (let y = y0; y < y1; ++y) {
      for (let x = x0; x < x1; ++x) {
        const i = (y * W + x) * 4, j = (y - top) * w + x - left;
        const d = field[j], coverage = mask[j * 4 + 3] / 255;
        if (glow) {
          const halo = exp(-max(0, -d) / max(.5, depth * .42));
          const strength = opacity * (.64 * halo + .36 * coverage);
          if (strength > .001) {
            const core = .45 * coverage * (1 - rough * .7);
            over(i, mix(R, 255, core), mix(G, 255, core), mix(B, 255, core), strength);
          }
          continue;
        }
        if (coverage < 1 && depth > 0 && d > -padding + 1) {
          const contact = exp(-max(0, -d) / (.47 + depth * .17));
          const cast = smooth(.5 + castDistance(x,y) / (2 * softness));
          const under = smooth(.5 + halfDistance(x,y) / softness);
          const shade = (.34 * contact + .26 * cast + .16 * under) * min(1, depth * 1.25);
          over(i, 8, 8, 12, opacity * shade * (glass ? .56 : 1));
          const side = sat(wallDistance(x,y) + .5);
          if (side > 0) {
            const factor = .37 + .16 * contact + (chrome ? .18 * bell((contact - .5) * 8) : 0);
            over(i, R * factor, G * factor, B * factor, opacity * side * (glass ? .32 : 1));
          }
        }
        if (!coverage) continue;
        const dx = x + .5 - cx, dy = y + .5 - cy;
        const px = c * dx + s * dy, py = c * dy - s * dx;
        const u = px / halfW, v = py / halfH;
        const along = (lx * dx + ly * dy) / (abs(lx * c + ly * s) * halfW + abs(ly * c - lx * s) * halfH);
        const across = (ly * dx - lx * dy) / (abs(ly * c - lx * s) * halfW + abs(lx * c + ly * s) * halfH);
        const sand = noise(x, y);
        // A circular bevel in cross section. Central differences on the
        // distance field give the same rim to letters, polygons and lenses.
        const slope = bevel ? sat(1 - max(0, d) / bevel) : 0;
        let nx = 0, ny = 0;
        if (slope) {
          const gx = field[j - min(x-left,step)] - field[j + min(right-x-1,step)];
          const gy = field[j - min(y-top,step)*w] - field[j + min(bottom-y-1,step)*w];
          const k = slope / max(.1, sqrt(gx * gx + gy * gy));
          nx = gx * k;
          ny = gy * k;
        }
        const nz = sqrt(max(0, 1 - nx * nx - ny * ny));
        const facing = nx * lx + ny * ly;
        const diffuse = max(0, nz * .76 + facing * .65);
        const bounce = .5 - .5 * facing;
        const lip = bell((d - .55) / max(.53, scale * .58));
        const rim = (1 - nz) ** 3;
        const key = sat(nz * .938 + facing * .346) ** (10 + 140 * polish);
        // A studio rig reflected in the local normal. Tall strips and dark
        // flags have progressively softer boundaries on a rougher finish.
        const ray = 2 * nz * facing + along * .53 + across * .065;
        const cross = 2 * nz * (nx * ly - ny * lx) + across * .57;
        const blur = .22 * rough * rough;
        const strip = bell((ray - .33 + .33 * cross) / (.032 + blur));
        const sky = bell((ray - .25) / (.28 + blur));
        const kicker = bell((cross + .39 + .27 * ray) / (.048 + blur));
        const spec = (key * .75 + strip * .68 + kicker * .42) * (.2 + .8 * polish);
        const light = .25 + .92 * diffuse + .07 * along + .02 * bounce;
        let shade = light, add = 0;
        if (glass) {
          // A shallow convex face and thicker rolled edge sample the earlier
          // layers. Extra taps spread the image as the finish becomes frosty.
          const travel = depth * (.65 + .5 * nz);
          const focus = min(.23, .36 * depth / max(1, small));
          const blurRadius = rough * rough * (.45 + depth * .46);
          const rx = x - nx * travel - dx * focus + sand * blurRadius;
          const ry = y - ny * travel - dy * focus + noise(y + 83, x) * blurRadius;
          sr = sg = sb = sa = 0;
          if (blurRadius > .4) {
            sample(rx, ry, .36);
            sample(rx + blurRadius, ry, .16);
            sample(rx - blurRadius, ry, .16);
            sample(rx, ry + blurRadius, .16);
            sample(rx, ry - blurRadius, .16);
          } else sample(rx, ry, 1);
          let red = sr, green = sg, blue = sb;
          const transmission = sa;
          if (slope > .04 && travel > 2) {
            const dispersion = min(2.4, travel * .066) * polish;
            sr = sg = sb = sa = 0;
            sample(rx + nx * dispersion, ry + ny * dispersion, 1);
            red = mix(red, sr, .72);
            sr = sg = sb = sa = 0;
            sample(rx - nx * dispersion, ry - ny * dispersion, 1);
            blue = mix(blue, sb, .72);
          }
          const absorption = .39 + .25 * slope + .13 * rough;
          const edge = bell((slope - .73) * 10);
          const shine = sat(.035 + .08 * sky + .12 * spec + .43 * rim +
            .6 * spec * slope + edge * (.24 + facing * .19) + lip * (.22 + .18 * facing));
          const haze = sat(.09 + .24 * rough + .22 * slope);
          const clear = (1 - shine) * (1 - haze);
          const alpha = (1 - clear) + clear * transmission;
          const dye = (1 - shine) * haze;
          const ambient = 255 * shine + sand * 12 * texture * alpha;
          const lightThrough = clear * (1 - .39 * slope - .1 * lip);
          const t = opacity * coverage;
          const old = pixels[i + 3] / 255 * (1 - t), combined = old + alpha * t;
          pixels[i] = (old * pixels[i] + t * (red * lightThrough * (1 - absorption * (1 - R / 255)) + R * dye + ambient)) / combined;
          pixels[i + 1] = (old * pixels[i + 1] + t * (green * lightThrough * (1 - absorption * (1 - G / 255)) + G * dye + ambient)) / combined;
          pixels[i + 2] = (old * pixels[i + 2] + t * (blue * lightThrough * (1 - absorption * (1 - B / 255)) + B * dye + ambient)) / combined;
          pixels[i + 3] = combined * 255;
          continue;
        }
        if (chrome) {
          const brush = fibres(px * .027, py * .94) * texture;
          const axis = ray + .17 * cross + brush * .06;
          const horizon = smooth((axis + .12) / (.03 + blur));
          const flag = bell((axis - .025) / (.11 + blur));
          const floor = bell((axis + .31) / (.125 + blur));
          const reflection = .13 + .63 * horizon - .51 * flag + .47 * floor + .28 * sky;
          shade = mix(.53, reflection, 1 - rough * .66) * (.81 + .19 * nz);
          add = 9 + 159 * spec + 72 * lip * (.48 + .52 * facing) + 55 * rim + brush * 42;
        } else if (satin) {
          const brush = fibres(px * .038, py * .91) + .4 * sand;
          const streak = sin(2 * PI * v + .84 * u) * .06;
          const band = bell((ray + .11 * cross + streak - .23) / (.125 + blur));
          shade = (.86 + .09 * along + .10 * sky + brush * texture * .11) * light;
          add = 255 * (.14 * spec + band * (.32 - .19 * rough) + .12 * rim + lip * .16 * sat(.5 + facing));
        } else if (rubber) {
          const pores = fibres(px * .57, py * .57);
          const tooth = texture * (sand * .53 + pores);
          shade = (.91 + tooth * .12) * light;
          add = 3 + tooth * 22 + 255 * (.046 * key + .034 * sky + .076 * rim + .15 * spec * slope);
        } else if (paper) {
          const stock = fibres(px * .07, py * .085);
          const fibre = fibres(px * .23 + py * .031, py * .91);
          shade = .985 + .028 * along + .34 * (diffuse - .76);
          add = texture * (sand * 22 + stock * 17 + fibre * 18) + lip * (16 * facing + 4);
        } else {
          add = sand * texture * 26 + 115 * spec * slope;
        }
        over(i, R * shade + add, G * shade + add, B * shade + add, opacity * coverage);
      }
    }
  }
  for (const layer of scene.layers) render(layer);
  if (grain > 0) {
    for (let i = 0; i < W * H; ++i) {
      if (!pixels[i * 4 + 3]) continue;
      const f = noise(i % W + 73, floor(i / W) + 177) * grain * 39;
      pixels[4 * i] += f;
      pixels[4 * i + 1] += f;
      pixels[4 * i + 2] += f;
    }
  }
  ctx.putImageData(image, 0, 0);
}
