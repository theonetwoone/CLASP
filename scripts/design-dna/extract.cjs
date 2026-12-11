/**
 * DESIGN-DNA EXTRACTOR — real Chromium measurement of a live site.
 *
 * Why this exists: a look & feel cannot be reconstructed from HTML text. It lives in computed
 * styles, loaded font binaries, WebGL canvases, scroll-driven timelines, media assets and the
 * actual CSS/JS shipped. This tool opens the site in the Electron/Chromium build CLASP already
 * ships, scrolls it, captures frames, measures the document, and pulls the real stylesheets,
 * scripts and asset URLs out over CDP.
 *
 * Usage (from the repo root):
 *   node_modules\electron\dist\electron.exe scripts\design-dna\extract.cjs \
 *     --manifest=scripts\design-dna\sites.json --out=research\design-dna\raw \
 *     [--only=slug1,slug2] [--concurrency=2] [--settle=6000] [--headed]
 *
 * Output per site: research/design-dna/raw/<slug>/{probe.json,network.json,assets.json,
 * motion-timeline.json,code/*,shots/*.jpg,summary.md}
 */
const path = require("path");
const fs = require("fs");
const { app, BrowserWindow, session } = require("electron");

const { TOOLS, PROJECT: ROOT, OUTROOT, inProject } = require("./_paths.cjs");

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const MANIFEST = arg("manifest") ? inProject(arg("manifest")) : path.join(TOOLS, "sites.json");
const OUT = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "raw");
const CONCURRENCY = Math.max(1, Math.min(4, parseInt(arg("concurrency", "2"), 10) || 2));
const SETTLE = Math.max(1000, parseInt(arg("settle", "6500"), 10) || 6500);
const ONLY = (arg("only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const SITE_TIMEOUT = Math.max(30000, parseInt(arg("siteTimeout", "120000"), 10) || 120000);
const FULLPAGE_MAX = 14000;
const CSS_MAX_BYTES = 2_000_000;
const JS_MAX_BYTES = 500_000;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const ASSET_EXT = {
  model3d: ["glb", "gltf", "fbx", "obj", "usdz", "drc", "ply", "stl"],
  texture: ["hdr", "exr", "ktx2", "basis", "dds", "png", "jpg", "jpeg", "webp", "avif", "svg", "gif", "tif", "tiff"],
  video: ["mp4", "webm", "mov", "m4v", "ogv", "mkv"],
  audio: ["mp3", "wav", "ogg", "m4a", "aac", "flac"],
  font: ["woff2", "woff", "otf", "ttf", "eot"],
  shader: ["glsl", "vert", "frag", "vs", "fs", "wgsl"],
  data: ["json", "bin", "csv", "xml", "txt"],
  style: ["css"],
  script: ["js", "mjs", "cjs"],
  lottie: ["lottie"],
};

function classify(url, mime) {
  const ext = (url.split("?")[0].split("#")[0].match(/\.([a-z0-9]+)$/i) || [])[1];
  const e = (ext || "").toLowerCase();
  const m = (mime || "").toLowerCase();
  if (m.includes("model/gltf") || m.includes("application/octet-stream")) {
    if (["glb", "gltf", "drc", "ktx2", "basis"].includes(e)) return "model3d";
  }
  for (const [kind, exts] of Object.entries(ASSET_EXT)) if (exts.includes(e)) return kind;
  if (m.includes("font")) return "font";
  if (m.includes("video")) return "video";
  if (m.includes("audio")) return "audio";
  if (m.includes("image")) return "texture";
  if (m.includes("css")) return "style";
  if (m.includes("javascript")) return "script";
  return "other";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- extraction

async function runProbe(win, script) {
  return win.webContents.executeJavaScript(script, true);
}

function motionInitSource() {
  return `(() => {
    const score = (el) => {
      let s = 0;
      const c = (el.className && typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '');
      if (/marquee|ticker|reveal|parallax|pin|sticky|cursor|split|char|word|line-mask|magnetic|hover|scroll/i.test(c)) s += 3;
      for (const a of el.attributes || []) if (a.name.startsWith('data-scroll') || a.name.startsWith('data-speed') || a.name.startsWith('data-parallax') || a.name.startsWith('data-anim') || a.name.startsWith('data-lag')) s += 4;
      try {
        const st = getComputedStyle(el);
        if (st.position === 'sticky') s += 4;
        if (st.position === 'fixed' && el.getBoundingClientRect().width < innerWidth) s += 1;
        if (st.transform && st.transform !== 'none') s += 2;
        if (st.animationName && st.animationName !== 'none') s += 2;
        if (st.willChange && st.willChange !== 'auto') s += 1;
        if (st.clipPath && st.clipPath !== 'none') s += 2;
        if (st.mixBlendMode && st.mixBlendMode !== 'normal') s += 2;
      } catch {}
      const tag = el.tagName.toLowerCase();
      if (tag === 'canvas' || tag === 'video') s += 3;
      if (/^h[1-3]$/.test(tag)) s += 1;
      return s;
    };
    const cands = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      const sc = score(el);
      if (sc >= 3) cands.push([sc, el]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    const picked = cands.slice(0, 70).map(([, el]) => el);
    picked.forEach((el, i) => { el.setAttribute('data-dna-idx', String(i)); });
    return picked.map((el, i) => ({ idx: i, sel: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0,2).join('.') : ''), score: cands[i] ? cands[i][0] : 0 }));
  })()`;
}

function motionSampleSource() {
  return `(() => {
    const rows = [];
    for (const el of Array.from(document.querySelectorAll('[data-dna-idx]'))) {
      const r = el.getBoundingClientRect();
      let s = {};
      try { s = getComputedStyle(el); } catch {}
      rows.push({
        i: +el.getAttribute('data-dna-idx'),
        t: Math.round(r.top),
        l: Math.round(r.left),
        w: Math.round(r.width),
        h: Math.round(r.height),
        tr: s.transform && s.transform !== 'none' ? String(s.transform).slice(0, 60) : '',
        o: s.opacity,
        cp: s.clipPath && s.clipPath !== 'none' ? String(s.clipPath).slice(0, 60) : '',
        f: s.filter && s.filter !== 'none' ? String(s.filter).slice(0, 40) : '',
        vis: r.bottom > 0 && r.top < innerHeight ? 1 : 0
      });
    }
    return { y: Math.round(scrollY), rows };
  })()`;
}

async function captureSite(entry, index, total) {
  const label = `[${index + 1}/${total}] ${entry.slug}`;
  const outDir = path.join(OUT, entry.slug);
  const shotsDir = path.join(outDir, "shots");
  const codeDir = path.join(outDir, "code");
  fs.mkdirSync(shotsDir, { recursive: true });
  fs.mkdirSync(codeDir, { recursive: true });

  const started = Date.now();
  const requests = new Map();
  const bodies = [];
  const notes = [];

  const win = new BrowserWindow({
    show: hasFlag("headed"),
    x: -4000,
    y: 0,
    width: 1600,
    height: 950,
    backgroundColor: "#ffffff",
    skipTaskbar: true,
    webPreferences: {
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      webgl: true,
      images: true,
      autoplayPolicy: "no-user-gesture-required",
      offscreen: false,
    },
  });
  if (!hasFlag("headed")) win.setOpacity(0);
  win.setMenuBarVisibility(false);

  const dbg = win.webContents.debugger;
  try {
    dbg.attach("1.3");
  } catch (e) {
    notes.push("debugger attach failed: " + e.message);
  }
  let pageErrors = [];
  win.webContents.on("console-message", (_e, level, message) => {
    if (level >= 2 && pageErrors.length < 12) pageErrors.push(String(message).slice(0, 200));
  });

  dbg.on("message", async (_event, method, params) => {
    try {
      if (method === "Network.requestWillBeSent") {
        requests.set(params.requestId, {
          url: params.request.url,
          method: params.request.method,
          type: params.type,
          initiator: params.initiator && params.initiator.type,
          ts: params.timestamp,
        });
      } else if (method === "Network.responseReceived") {
        const r = requests.get(params.requestId) || { url: params.response.url };
        r.status = params.response.status;
        r.mimeType = params.response.mimeType;
        r.fromCache = !!params.response.fromDiskCache;
        r.fromServiceWorker = !!params.response.fromServiceWorker;
        r.encodedLength = params.response.encodedDataLength;
        r.headers = params.response.headers;
        r.type = params.type || r.type;
        requests.set(params.requestId, r);
      } else if (method === "Network.loadingFinished") {
        const r = requests.get(params.requestId);
        if (r) r.bytes = params.encodedDataLength;
      } else if (method === "Network.loadingFailed") {
        const r = requests.get(params.requestId);
        if (r) r.failed = params.errorText;
      }
    } catch {
      /* the logger must never break the page */
    }
  });

  const exec = (src) => win.webContents.executeJavaScript(src, true);
  const shot = async (file, opts) => {
    try {
      const res = await dbg.sendCommand("Page.captureScreenshot", {
        format: "jpeg",
        quality: 70,
        captureBeyondViewport: !!(opts && opts.full),
        ...(opts && opts.clip ? { clip: opts.clip } : {}),
      });
      fs.writeFileSync(path.join(shotsDir, file), Buffer.from(res.data, "base64"));
      return true;
    } catch (e) {
      notes.push(`shot ${file} failed: ${e.message}`);
      return false;
    }
  };

  const result = { slug: entry.slug, url: entry.url, awwwards: entry.awwwards || "", notes, startedAt: new Date().toISOString() };
  try {
    session.defaultSession.setUserAgent(UA);
    win.webContents.setUserAgent(UA);

    await Promise.race([
      win.loadURL(entry.url, { userAgent: UA, extraHeaders: "Accept-Language: en-US,en;q=0.9\r\n" }),
      sleep(45000).then(() => {
        throw new Error("navigation timeout");
      }),
    ]);
    // settle: wait for quiet network or the settle budget, whichever comes first
    const settleStart = Date.now();
    let lastCount = -1;
    while (Date.now() - settleStart < SETTLE) {
      await sleep(500);
      const inflight = Array.from(requests.values()).filter((r) => r.status === undefined).length;
      const count = requests.size;
      if (count === lastCount && inflight === 0) break;
      lastCount = count;
    }
    await exec("document.fonts && document.fonts.ready ? document.fonts.ready.then(()=>true) : true").catch(() => {});
    await exec(
      "(()=>{document.querySelectorAll('video').forEach(v=>{try{v.muted=true;if(v.paused&&v.autoplay!==false)v.play().catch(()=>{});}catch{}});return true;})()",
    ).catch(() => {});
    await exec(
      `(()=>{const b=[...document.querySelectorAll('button,a,[role=button]')].find(el=>/^(accept|agree|i agree|ok|got it|allow all|accept all|consent|akkoord|accepter|acepto|entendi)$/i.test((el.textContent||'').trim()));if(b&&b.getBoundingClientRect().top>=0){b.click();return 'dismissed';}return 'none';})()`,
    ).catch(() => {});
    await sleep(600);

    // ---- measured document probe
    const probe = await runProbe(win, `(${probeFn.toString()})()`);
    probe.meta = probe.meta || {};
    probe.loadMs = Date.now() - started;
    probe.pageErrors = pageErrors;
    fs.writeFileSync(path.join(outDir, "probe.json"), JSON.stringify(probe, null, 2), "utf8");

    // ---- scroll pass: frames + motion timeline
    await exec(motionInitSource()).then((tracked) => {
      result.tracked = tracked;
    }).catch(() => {});
    fs.writeFileSync(path.join(outDir, "tracked-elements.json"), JSON.stringify(result.tracked || [], null, 2), "utf8");

    const fractions = [0, 0.08, 0.16, 0.25, 0.33, 0.42, 0.5, 0.58, 0.67, 0.75, 0.83, 0.92, 1];
    const timeline = [];
    for (let i = 0; i < fractions.length; i += 1) {
      const f = fractions[i];
      await exec(
        `(()=>{const max=document.documentElement.scrollHeight-innerHeight;const y=Math.round(max*${f});window.scrollTo({top:y,behavior:'instant'});const sc=document.querySelector('[data-dna-scroll]');if(sc)sc.scrollTop=sc.scrollHeight*${f};return y;})()`,
      ).catch(() => {});
      await sleep(i === 0 ? 900 : 780);
      const sample = await exec(motionSampleSource()).catch(() => null);
      if (sample) timeline.push({ f, y: sample.y, rows: sample.rows });
      await shot(`scroll-${String(i).padStart(2, "0")}-${String(Math.round(f * 100)).padStart(3, "0")}.jpg`);
      if (i === Math.floor(fractions.length / 2)) {
        await exec("(()=>{const x=innerWidth/2,y=innerHeight/2;dispatchEvent(new MouseEvent('mousemove',{clientX:x,clientY:y,bubbles:true}));document.elementFromPoint(x,y)?.dispatchEvent(new MouseEvent('mouseover',{clientX:x,clientY:y,bubbles:true}));return true;})()").catch(() => {});
      }
    }
    fs.writeFileSync(path.join(outDir, "motion-timeline.json"), JSON.stringify(timeline, null, 2), "utf8");

    // ---- full page frame
    const dims = await exec("(()=>({h:document.documentElement.scrollHeight,w:document.documentElement.scrollWidth}))()").catch(() => ({ h: 950, w: 1600 }));
    await exec("window.scrollTo({top:0,behavior:'instant'})").catch(() => {});
    await sleep(900);
    await shot("full-page.jpg", { full: true, clip: { x: 0, y: 0, width: Math.min(dims.w || 1600, 2400), height: Math.min(dims.h || 950, FULLPAGE_MAX), scale: 1 } });

    // ---- pull real code + assets out of the network log over CDP
    const all = Array.from(requests.values()).filter((r) => r.url && /^https?:/.test(r.url));
    const seen = new Set();
    const list = [];
    for (const r of all) {
      const kind = classify(r.url, r.mimeType);
      const key = r.url;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        url: r.url,
        kind,
        type: r.type || "",
        status: r.status ?? null,
        mime: r.mimeType || "",
        bytes: r.bytes ?? r.encodedLength ?? null,
        cache: !!r.fromCache,
        sw: !!r.fromServiceWorker,
        failed: r.failed || "",
        host: (() => {
          try {
            return new URL(r.url).host;
          } catch {
            return "";
          }
        })(),
        ext: ((r.url.split("?")[0].match(/\.([a-z0-9]+)$/i) || [])[1] || "").toLowerCase(),
      });
    }
    fs.writeFileSync(path.join(outDir, "network.json"), JSON.stringify(list, null, 2), "utf8");
    const assets = {};
    for (const item of list) {
      if (item.kind === "other") continue;
      (assets[item.kind] = assets[item.kind] || []).push(item);
    }
    fs.writeFileSync(path.join(outDir, "assets.json"), JSON.stringify(assets, null, 2), "utf8");

    // fetch bodies of stylesheets + scripts through the debugger (bypasses CORS)
    const pickBodies = async (kind, cap, maxBytes) => {
      const targets = list.filter((r) => r.kind === kind && !r.failed && (r.bytes || 1) < maxBytes * 3).slice(0, cap);
      const saved = [];
      for (const t of targets) {
        const req = Array.from(requests.entries()).find(([, v]) => v.url === t.url);
        if (!req) continue;
        try {
          const res = await dbg.sendCommand("Network.getResponseBody", { requestId: req[0] });
          const text = res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body;
          const clipped = text.length > maxBytes ? text.slice(0, maxBytes) + `\n/* truncated at ${maxBytes} chars */\n` : text;
          const name = (() => {
            try {
              const u = new URL(t.url);
              const base = (u.pathname.split("/").pop() || "index").replace(/[^a-z0-9._-]/gi, "_").slice(0, 60) || "index";
              return `${u.host.replace(/[^a-z0-9.-]/gi, "_")}__${base}${kind === "style" ? "" : ".js"}`;
            } catch {
              return `body-${saved.length}`;
            }
          })();
          fs.writeFileSync(path.join(codeDir, name), clipped, "utf8");
          saved.push({ url: t.url, file: name, chars: text.length });
        } catch {
          /* body unavailable (cache/stream) — the URL + size in network.json still records it */
        }
      }
      return saved;
    };
    const cssSaved = await pickBodies("style", 12, CSS_MAX_BYTES);
    const jsSaved = await pickBodies("script", 8, JS_MAX_BYTES);
    result.code = { css: cssSaved, js: jsSaved };
    fs.writeFileSync(path.join(outDir, "code-index.json"), JSON.stringify({ css: cssSaved, js: jsSaved }, null, 2), "utf8");

    result.probe = {
      title: probe.meta.title,
      screens: probe.structure ? probe.structure.screens : null,
      nodeCount: probe.structure ? probe.structure.nodeCount : null,
      canvases: probe.canvases ? probe.canvases.count : 0,
      videos: probe.media ? probe.media.videos.length : 0,
      sections: probe.layout ? probe.layout.sectionCount : 0,
      libraries: probe.libraries ? probe.libraries.globals : [],
      scrollTriggerCount: probe.motion && probe.motion.scrollTrigger ? probe.motion.scrollTrigger.count : 0,
      errors: (probe.errors || []).length,
    };
    result.ok = true;
  } catch (e) {
    result.ok = false;
    result.error = (e && e.message) || String(e);
    try {
      fs.writeFileSync(path.join(outDir, "error.txt"), String((e && e.stack) || e), "utf8");
    } catch {}
  } finally {
    try {
      dbg.detach();
    } catch {}
    try {
      win.destroy();
    } catch {}
    result.ms = Date.now() - started;
    console.log(
      `${label} ${result.ok ? "ok" : "FAIL"} ${Math.round(result.ms / 1000)}s` +
        (result.ok ? ` screens=${result.probe.screens} canvas=${result.probe.canvases} video=${result.probe.videos} st=${result.probe.scrollTriggerCount} libs=[${result.probe.libraries.join(",")}]` : ` err=${result.error}`),
    );
  }
  return result;
}

// ------------------------------------------------------------------- runner

const probeFn = require("./probe.js");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-unsafe-swiftshader");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion,IntensiveWakeUpThrottling");
app.commandLine.appendSwitch("lang", "en-US");
app.userAgentFallback = UA;

app.whenReady().then(async () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const sites = (manifest.sites || manifest).filter((s) => !ONLY.length || ONLY.includes(s.slug));
  fs.mkdirSync(OUT, { recursive: true });
  console.log(`design-dna: ${sites.length} site(s) → ${OUT} (concurrency ${CONCURRENCY})`);
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < sites.length) {
      const index = cursor++;
      const entry = sites[index];
      const dest = path.join(OUT, entry.slug, "probe.json");
      if (hasFlag("resume") && fs.existsSync(dest)) {
        console.log(`[skip] ${entry.slug} (already extracted)`);
        results.push({ slug: entry.slug, url: entry.url, ok: true, skipped: true });
        continue;
      }
      const res = await Promise.race([
        captureSite(entry, index, sites.length),
        sleep(SITE_TIMEOUT).then(() => ({ slug: entry.slug, url: entry.url, ok: false, error: `hard timeout ${SITE_TIMEOUT}ms` })),
      ]);
      results.push(res);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sites.length) }, worker));
  fs.writeFileSync(path.join(OUT, "_run.json"), JSON.stringify({ at: new Date().toISOString(), results }, null, 2), "utf8");
  const ok = results.filter((r) => r.ok && !r.skipped).length;
  console.log(`design-dna: done — ${ok}/${sites.length} captured`);
  app.exit(0);
});

app.on("window-all-closed", () => {});
