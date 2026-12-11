/**
 * DESIGN-DNA READER — read-only, in-memory source analysis.
 *
 * Fetches a site's document, its stylesheets and its scripts, mines them IN MEMORY, and writes
 * only a small digest JSON per site (tens of KB, not the source bytes). Nothing bulky is stored:
 * no bundles, no images, no binaries. It spawns no processes and opens no windows.
 *
 * What it can answer: which libraries carry the motion, the real @font-face set, the CSS custom
 * property tokens, the type scale, the colour vocabulary, easings/durations, @keyframes bodies,
 * breakpoints, shader chunks present in the JS, and every 3D/video/font asset URL the site
 * requests. What it cannot: computed styles, scroll behaviour, WebGL output — that needs a real
 * renderer (extract.cjs, run from the CLASP app or a normal shell).
 *
 * Usage:
 *   node scripts/design-dna/read.cjs [--only=slug1,slug2] [--concurrency=3]
 *   node scripts/design-dna/read.cjs --from=research/design-dna/candidates/<ask>.json   # discovered candidates
 *   node scripts/design-dna/read.cjs --urls=https://a.example/,https://b.example/       # arbitrary targets
 *
 * `--from` closes the discovery loop: the finder's shortlist is a first-class input, and the
 * candidate's discovery provenance (venue, score, gallery tags, reasons) rides into the digest.
 */
const fs = require("fs");
const path = require("path");

const { TOOLS, PROJECT: ROOT, OUTROOT, inProject } = require("./_paths.cjs");
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const OUT = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "digests");
const CONCURRENCY = Math.max(1, Math.min(6, parseInt(arg("concurrency", "3"), 10) || 3));
const ONLY = (arg("only", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_CSS_BYTES = 1_500_000;
const MAX_JS_BYTES = 2_500_000;
const MAX_JS_FILES = 10;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const HEADERS = { "user-agent": UA, "accept-language": "en-US,en;q=0.9" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, accept, maxBytes) {
  const res = await fetch(url, {
    headers: { ...HEADERS, accept: accept || "text/html,application/xhtml+xml,*/*;q=0.8" },
    redirect: "follow",
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const truncated = buf.length > (maxBytes || Infinity);
  return {
    url,
    finalUrl: res.url,
    status: res.status,
    headers: res.headers,
    bytes: buf.length,
    text: buf.subarray(0, maxBytes || buf.length).toString("utf8"),
    truncated,
  };
}

const ASSET_EXT = {
  model3d: ["glb", "gltf", "fbx", "obj", "usdz", "drc", "ply"],
  texture: ["hdr", "exr", "ktx2", "basis", "dds", "png", "jpg", "jpeg", "webp", "avif", "svg", "gif"],
  video: ["mp4", "webm", "mov", "m4v", "ogv"],
  audio: ["mp3", "wav", "ogg", "m4a", "aac"],
  font: ["woff2", "woff", "otf", "ttf", "eot"],
  shader: ["glsl", "vert", "frag", "wgsl"],
  data: ["json", "bin", "lottie"],
};
function classifyUrl(abs) {
  const ext = (abs.split("?")[0].match(/\.([a-z0-9]{2,5})$/i) || [])[1]?.toLowerCase() || "";
  for (const [kind, exts] of Object.entries(ASSET_EXT)) if (exts.includes(ext)) return { kind, ext };
  return { kind: "other", ext };
}
function mineUrls(text, base) {
  const found = new Map();
  const push = (raw) => {
    if (!raw) return;
    let url = String(raw).trim().replace(/^["'`(]|["'`)]$/g, "").replace(/\\\//g, "/");
    if (!url || /^(data:|blob:|#|mailto:|tel:)/.test(url)) return;
    if (url.startsWith("//")) url = "https:" + url;
    let abs;
    try {
      abs = new URL(url, base).href.split("#")[0];
    } catch {
      return;
    }
    if (!/^https?:/.test(abs)) return;
    const { kind, ext } = classifyUrl(abs);
    if (kind === "other") return;
    if (!found.has(abs)) found.set(abs, { url: abs, kind, ext });
  };
  for (const m of text.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)) push(m[2]);
  for (const m of text.matchAll(/["'`]((?:https?:)?\/\/[^"'`\s<>]{4,300}?\.(?:glb|gltf|hdr|exr|ktx2|basis|drc|mp4|webm|mov|png|jpe?g|webp|avif|svg|gif|woff2?|otf|ttf|json|bin|lottie|glsl|vert|frag))(?:\?[^"'`\s<>]*)?["'`]/gi)) push(m[1]);
  for (const m of text.matchAll(/(?:src|href|poster|data-src|data-video|data-model)=["']([^"']+)["']/gi)) push(m[1]);
  return Array.from(found.values());
}

const LIB_SIGNATURES = [
  ["gsap", /\bgsap\b|GreenSock|TweenMax|TimelineMax/i],
  ["ScrollTrigger", /ScrollTrigger/],
  ["ScrollSmoother", /ScrollSmoother/],
  ["SplitText", /SplitText/],
  ["Lenis", /\bLenis\b|studio-freight\/lenis|darkroom\.engineering\/lenis/i],
  ["locomotive-scroll", /locomotive-scroll|LocomotiveScroll/i],
  ["three.js", /\bTHREE\b|three\.module|three\.min|three@0\./],
  ["react-three-fiber", /@react-three\/fiber/],
  ["drei", /@react-three\/drei/],
  ["OGL", /\bOGL\b|ogl@/],
  ["curtains.js", /curtainsjs|Curtains/],
  ["PixiJS", /pixi\.js|PIXI\./],
  ["Babylon", /babylon\.js|BABYLON\./],
  ["Spline", /spline\.design|@splinetool|SplineCanvas/],
  ["shader-doodle", /shader-doodle/],
  ["framer-motion", /framer-motion|motion-dom/],
  ["motion-one", /motion-one|@motionone/],
  ["anime.js", /anime\.js|animejs/i],
  ["barba.js", /barba\.js|@barba/],
  ["swup", /\bswup\b/i],
  ["taxi.js", /taxi\.js/i],
  ["highway.js", /highway\.js/i],
  ["Swiper", /swiper@|new Swiper/i],
  ["Embla", /embla-carousel/],
  ["Splide", /splide/],
  ["matter.js", /matter\.js|Matter\.Engine/],
  ["p5.js", /p5\.js|p5\.min/],
  ["Howler", /howler/i],
  ["Rive", /rive\.js|@rive-app/],
  ["Splitting.js", /splitting\.js|Splitting\(/],
  ["split-type", /split-type|SplitType/],
  ["VanillaTilt", /vanilla-tilt/i],
  ["Lottie", /lottie-web|bodymovin|lottie-player/i],
  ["Theatre.js", /@theatre\/core/],
  ["Rapier/cannon", /rapier|cannon-es|ammo\.js/i],
  ["Draco", /DRACOLoader|draco_decoder|draco_wasm/],
  ["KTX2/Basis", /KTX2Loader|basis_transcoder/],
  ["Meshopt", /meshopt_decoder/],
  ["GLTFLoader", /GLTFLoader/],
  ["RGBELoader", /RGBELoader|EquirectangularReflectionMapping/],
  ["postprocessing", /EffectComposer|UnrealBloomPass|postprocessing/],
  ["Next.js", /__NEXT_DATA__|\/_next\/static/],
  ["Nuxt", /__NUXT__|\/_nuxt\//],
  ["Astro", /astro-island|data-astro-/],
  ["SvelteKit", /__sveltekit|svelte-kit/],
  ["Webflow", /data-wf-page|webflow\.js|w-nav/],
  ["Shopify", /cdn\.shopify|Shopify\.theme/],
  ["WordPress", /wp-content|wp-json/],
  ["PrestaShop", /prestashop/i],
  ["React", /react-dom|__REACT_DEVTOOLS/],
  ["Vue", /vue\.runtime|createApp\(/],
  ["jQuery", /jquery/i],
  ["Tailwind", /tailwind/i],
  ["Finsweet/Webflow attrs", /data-w-id|fs-cc/],
];

function analyze(entry, html, cssTexts, jsTexts, http) {
  const corpus = [html, ...cssTexts, ...jsTexts].join("\n");
  const css = cssTexts.join("\n");
  const js = jsTexts.join("\n");

  const libs = LIB_SIGNATURES.filter(([, re]) => re.test(corpus)).map(([n]) => n);

  const pick = (re, n, limit, src) => {
    const hay = src || corpus;
    const out = Array.from(hay.matchAll(re), (m) => String(m[0]).replace(/\s+/g, " ").trim());
    return Array.from(new Set(out)).slice(0, n || 30).map((s) => s.slice(0, limit || 300));
  };

  // @font-face — the real typeface set
  const faces = [];
  for (const m of css.matchAll(/@font-face\s*\{([^}]{0,700})\}/g)) {
    const b = m[1];
    faces.push({
      family: ((b.match(/font-family\s*:\s*["']?([^;"'}]+)/i) || [])[1] || "").trim(),
      weight: ((b.match(/font-weight\s*:\s*([^;"'}]+)/i) || [])[1] || "").trim(),
      style: ((b.match(/font-style\s*:\s*([^;"'}]+)/i) || [])[1] || "").trim(),
      display: ((b.match(/font-display\s*:\s*([^;"'}]+)/i) || [])[1] || "").trim(),
      variation: ((b.match(/font-variation-settings\s*:\s*([^;"'}]+)/i) || [])[1] || "").trim().slice(0, 60),
      src: Array.from(b.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi), (x) => x[1]).slice(0, 2),
    });
    if (faces.length >= 30) break;
  }
  const families = Array.from(new Set(faces.map((f) => f.family).filter(Boolean)));
  const fontStacks = pick(/font-family\s*:\s*[^;{}]{2,120}/gi, 26, 200, css);
  const fontUrls = Array.from(new Set(faces.flatMap((f) => f.src))).slice(0, 20);

  // CSS custom properties = declared design tokens
  const vars = {};
  for (const m of corpus.matchAll(/(--[a-z0-9-]{2,48})\s*:\s*([^;{}]{1,140})/gi)) {
    const v = m[2].replace(/\s+/g, " ").trim();
    if (!v || /^var\(/.test(v)) continue;
    (vars[m[1]] = vars[m[1]] || new Set()).add(v.slice(0, 90));
  }
  const tokens = Object.fromEntries(
    Object.entries(vars).slice(0, 140).map(([k, set]) => [k, Array.from(set).slice(0, 3)]),
  );

  // scale / colour / motion vocabulary
  const sizes = pick(/font-size\s*:\s*[^;{}]{1,60}/gi, 50, 80, css);
  const clamps = pick(/clamp\([^)]{6,90}\)/g, 24, 90, css);
  const coloursRaw = {};
  for (const m of corpus.matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b|rgba?\([^)]{3,40}\)|hsla?\([^)]{3,40}\)|oklch\([^)]{3,60}\)/g)) {
    const raw = m[0];
    // Minified template-literal fragments (rgb(${i},${r},...) are code, not design tokens.
    if (/[$`{}]/.test(raw)) continue;
    const c = raw.toLowerCase().replace(/\s+/g, "");
    coloursRaw[c] = (coloursRaw[c] || 0) + 1;
  }
  const colours = Object.entries(coloursRaw)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 34)
    .map(([value, count]) => ({ value, count }));
  const easings = pick(/cubic-bezier\([^)]{3,60}\)/g, 20, 60, css);
  const durations = pick(/(?:transition|animation)-duration\s*:\s*[^;{}]{1,60}/gi, 24, 70, css);
  const easingTokens = pick(/--[a-z0-9-]*(?:eas|curve|motion|duration|speed)[a-z0-9-]*\s*:\s*[^;{}]{1,80}/gi, 24, 90);
  const transforms = pick(/transform\s*:\s*[^;{}]{3,110}/gi, 20, 120, css);
  const blendAndFilters = pick(/(?:mix-blend-mode|backdrop-filter|filter|clip-path|mask-image|-webkit-text-stroke)\s*:\s*[^;{}]{1,90}/gi, 30, 100, css);
  const stickySnap = pick(/(?:position\s*:\s*sticky|scroll-snap-type\s*:\s*[^;{}]{1,40})/gi, 12, 50, css);
  const grids = pick(/grid-template-columns\s*:\s*[^;{}]{1,110}/gi, 20, 120, css);
  const queries = pick(/@media[^{]{2,100}\{/g, 30, 100, css);
  const containerQueries = pick(/@container[^{]{2,80}\{/g, 12, 90, css);
  const animations = pick(/animation\s*:\s*[^;{}]{3,120}/gi, 24, 130, css);

  // @keyframes bodies (the literal loops)
  const keyframes = [];
  for (const m of css.matchAll(/@keyframes\s+([A-Za-z0-9_-]+)\s*\{/g)) {
    const open = css.indexOf("{", m.index);
    let depth = 0;
    let end = open;
    for (let i = open; i < css.length && i < open + 3000; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    keyframes.push({ name: m[1], body: css.slice(open, end).replace(/\s+/g, " ").slice(0, 320) });
    if (keyframes.length >= 26) break;
  }

  // motion configuration actually shipped in the JS
  const motionConfig = {
    scrollTriggerBlocks: pick(/scrollTrigger\s*:\s*\{[^}]{0,240}\}/g, 16, 260, js),
    scrub: pick(/scrub\s*:\s*(?:true|\d+(?:\.\d+)?)/g, 12, 40, js),
    pin: pick(/pin\s*:\s*(?:true|["'][^"']{1,60}["'])/g, 12, 70, js),
    stagger: pick(/stagger\s*:\s*[^,}]{1,90}/g, 14, 100, js),
    ease: pick(/ease\s*:\s*["'][^"']{2,60}["']/g, 16, 70, js),
    lerp: pick(/lerp\s*[:(=]\s*0?\.\d+/g, 10, 30, js),
    lenisConfig: pick(/(?:wheelMultiplier|smoothWheel|syncTouch|touchMultiplier|infinite)\s*:\s*[^,}]{1,40}/g, 12, 60, js),
    splitText: pick(/(?:new\s+SplitText|SplitText\.create)[^;]{0,180}/g, 8, 200, js),
    timelineDefaults: pick(/defaults\s*:\s*\{[^}]{0,160}\}/g, 10, 180, js),
    cssVarsInJs: pick(/--[a-z0-9-]{2,40}["']?\s*,\s*["'][^"']{0,40}["']/g, 14, 70, js),
  };

  // WebGL / shader evidence present in bundles
  const shaderChunks = [];
  for (const m of js.matchAll(/(?:gl_FragColor|gl_Position|varying\s+vec[234]|uniform\s+(?:float|vec[234]|sampler2D))/g)) {
    if (shaderChunks.length >= 8) break;
    shaderChunks.push(js.slice(Math.max(0, m.index - 260), m.index + 160).replace(/\s+/g, " ").slice(-360));
  }
  const uniforms = pick(/uniform\s+\w+\s+\w+/g, 20, 60, js);
  const noiseFns = pick(/snoise|simplex|perlin|fbm|curl|voronoi/gi, 12, 30, js);

  const assets = mineUrls(corpus, http.finalUrl || entry.url);
  const byKind = {};
  for (const a of assets) (byKind[a.kind] = byKind[a.kind] || []).push(a.url);

  const htmlDataAttrs = {};
  for (const m of html.matchAll(/\s(data-[a-z0-9-]{2,30})=/gi)) htmlDataAttrs[m[1]] = (htmlDataAttrs[m[1]] || 0) + 1;

  /* ---------------------------------------------------------------------
   * ENGINE EVIDENCE — for the sites whose design lives in JavaScript (WebGL scenes, shader
   * sources, GSAP timelines, three.js materials) rather than in a stylesheet. A 600-byte HTML
   * shell with 2 MB of JS has no CSS to read: its look IS the shader and the timeline.
   * ------------------------------------------------------------------- */
  const engine = { shaderSources: [], threeSignals: {}, gsapSamples: [], scrollSignals: {}, fontLoads: [], moduleFiles: [] };

  // Verbatim shader bodies: template strings or quoted strings that compile GLSL.
  const shaderRe = /(`|'|")((?:(?!\1)[\s\S]){40,4000}?)(gl_FragColor|gl_Position)((?:(?!\1)[\s\S]){0,4000}?)\1/g;
  for (const m of js.matchAll(shaderRe)) {
    const body = (m[2] + m[3] + m[4]).replace(/\s+/g, " ").trim();
    if (body.length < 60) continue;
    engine.shaderSources.push(body.slice(0, 1400));
    if (engine.shaderSources.length >= 5) break;
  }
  for (const key of ["fragmentShader", "vertexShader", "ShaderMaterial", "RawShaderMaterial"]) {
    const idx = js.indexOf(key);
    if (idx >= 0) engine.shaderSources.push(`${key}@${idx}: ` + js.slice(idx, idx + 400).replace(/\s+/g, " "));
  }
  engine.shaderSources = engine.shaderSources.slice(0, 8);

  const threeKeywords = [
    "new Scene(", "PerspectiveCamera", "OrthographicCamera", "WebGLRenderer", "ShaderMaterial",
    "MeshStandardMaterial", "MeshPhysicalMaterial", "MeshTransmissionMaterial", "MeshNormalMaterial",
    "useFrame", "useGLTF", "useTexture", "useScroll", "Environment", "EffectComposer", "RenderPass",
    "UnrealBloomPass", "InstancedMesh", "Points(", "Raycaster", "Clock(", "OrbitControls",
    "GLTFLoader", "DRACOLoader", "KTX2Loader", "RGBELoader", "TextureLoader", "VideoTexture",
    "CanvasTexture", "DataTexture", "PlaneGeometry", "SphereGeometry", "BoxGeometry", "IcosahedronGeometry",
    "TorusKnotGeometry", "ShaderPass", "FBO", "GPUComputationRenderer", "getContext('webgl", 'getContext("webgl',
  ];
  for (const k of threeKeywords) {
    const c = js.split(k).length - 1;
    if (c > 0) engine.threeSignals[k] = c;
  }

  for (const m of js.matchAll(/(?:gsap|tl|timeline)\s*\.\s*(?:to|from|fromTo|set|toArray)\s*\(\s*[^;]{0,200}/g)) {
    engine.gsapSamples.push(m[0].replace(/\s+/g, " ").slice(0, 220));
    if (engine.gsapSamples.length >= 14) break;
  }
  for (const m of js.matchAll(/ScrollTrigger\s*\.\s*(?:create|batch|matchMedia)\s*\(\s*\{[^}]{0,260}\}/g)) {
    engine.gsapSamples.push("ST " + m[0].replace(/\s+/g, " ").slice(0, 260));
    if (engine.gsapSamples.length >= 24) break;
  }

  for (const k of ["IntersectionObserver", "requestAnimationFrame", "ResizeObserver", "scrollY", "scrollTop", "lerp(", "damping", "Lenis", "ScrollSmoother", "matchMedia("]) {
    const c = js.split(k).length - 1;
    if (c > 0) engine.scrollSignals[k] = c;
  }

  for (const m of js.matchAll(/new\s+FontFace\s*\([^;]{0,160}/g)) engine.fontLoads.push(m[0].replace(/\s+/g, " ").slice(0, 180));
  for (const m of js.matchAll(/["'`]([^"'`]{2,80}\.(?:woff2|woff|otf|ttf))["'`]/gi)) engine.fontLoads.push(m[1]);
  engine.fontLoads = Array.from(new Set(engine.fontLoads)).slice(0, 12);

  engine.moduleFiles = Array.from(html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi), (m) => m[1]).slice(0, 20);
  engine.preloads = Array.from(html.matchAll(/<link[^>]+rel=["']preload["'][^>]*>/gi), (m) => m[0].replace(/\s+/g, " ").slice(0, 170)).slice(0, 12);

  return {
    slug: entry.slug,
    url: entry.url,
    awwwards: entry.awwwards || "",
    readAt: new Date().toISOString(),
    http: { status: http.status, finalUrl: http.finalUrl, server: http.headers.get("server") || "", cdn: http.headers.get("cf-ray") ? "cloudflare" : http.headers.get("x-vercel-id") ? "vercel" : "", htmlBytes: http.htmlBytes, cssBytes: css.length, jsBytes: js.length, cssFiles: http.cssFiles, jsFiles: http.jsFiles },
    title: ((html.match(/<title[^>]*>([^<]*)/i) || [])[1] || "").trim(),
    description: ((html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i) || [])[1] || "").trim(),
    generator: ((html.match(/<meta[^>]+name=["']generator["'][^>]+content=["']([^"']*)/i) || [])[1] || "").trim(),
    themeColor: ((html.match(/<meta[^>]+name=["']theme-color["'][^>]+content=["']([^"']*)/i) || [])[1] || "").trim(),
    libs,
    fonts: { faces: faces.slice(0, 20), families, stacks: fontStacks, urls: fontUrls },
    tokens,
    type: { sizes, clamps, variableFonts: pick(/font-variation-settings\s*:\s*[^;{}]{1,90}/gi, 12, 100, css) },
    colours,
    motion: { easings, durations, easingTokens, animations, keyframes, motionConfig },
    layout: { grids, mediaQueries: queries, containerQueries, stickySnap, transforms, blendAndFilters },
    webgl: { shaderChunks, uniforms, noiseFns, present: shaderChunks.length > 0 },
    engine,
    assets: { counts: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.length])), byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, Array.from(new Set(v)).slice(0, 30)])) },
    htmlSignals: { dataAttributes: Object.entries(htmlDataAttrs).slice(0, 24).map(([k, v]) => k + "×" + v), inlineStyleBytes: (html.match(/<style[^>]*>[\s\S]*?<\/style>/gi) || []).join("").length, scriptTags: (html.match(/<script/gi) || []).length },
    /**
     * HONESTY MARKERS — a level-1 reader cannot tell site code from library code in a bundle, and
     * pretending otherwise is how a framework's shader gets credited to a studio. Anything listed
     * here is a SIGNAL to confirm against the site's authored CSS/JS, never a finding.
     */
    heuristics: {
      note: "These sections match library/framework code as readily as site code (three.js/PlayCanvas GLSL and uniforms, GSAP internals, RainbowKit/Tailwind/Swiper tokens). Confirm against the site's own authored files before putting any of it in a transfer spec.",
      unverifiedFields: ["webgl.shaderChunks", "webgl.uniforms", "webgl.noiseFns", "motion.keyframes", "colours"],
      libsCaveat: "`libs` is PRESENCE in the bytes fetched, not PROOF of use. Measured failure modes: (a) a framework's own bundled source matches (GSAP ships ScrollSmoother inside its bundle, so it appears even when the site never uses it); (b) the real motion/3D layer can live in an external module fetched at runtime from another origin, so it is absent from this digest entirely. Verify a library claim against the site's markup/config before reporting it as used.",
    },
  };
}

async function readSite(entry) {
  const html = await fetchText(entry.url, undefined, 3_000_000);
  const base = html.finalUrl;
  const cssUrls = [];
  for (const m of html.text.matchAll(/<link[^>]+rel=["']?stylesheet["']?[^>]*>/gi)) {
    const href = (m[0].match(/href=["']([^"']+)/i) || [])[1];
    if (href) {
      try {
        cssUrls.push(new URL(href, base).href);
      } catch {}
    }
  }
  for (const m of html.text.matchAll(/@import\s+(?:url\()?["']?([^"')]+)/gi)) {
    try {
      cssUrls.push(new URL(m[1], base).href);
    } catch {}
  }
  const inlineCss = Array.from(html.text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi), (m) => m[1]).join("\n");
  const jsUrls = Array.from(html.text.matchAll(/<script[^>]+src=["']([^"']+)["']/gi), (m) => m[1])
    .map((u) => {
      try {
        return new URL(u, base).href;
      } catch {
        return "";
      }
    })
    .filter(Boolean);

  const cssTexts = [inlineCss].filter(Boolean);
  const cssFiles = [];
  for (const url of Array.from(new Set(cssUrls)).slice(0, 12)) {
    try {
      const f = await fetchText(url, "text/css,*/*;q=0.1", MAX_CSS_BYTES);
      if (f.status < 400 && f.text.length) {
        cssTexts.push(f.text);
        cssFiles.push({ url, bytes: f.bytes, truncated: f.truncated });
      }
    } catch {}
  }
  const jsTexts = [];
  const jsFiles = [];
  for (const url of Array.from(new Set(jsUrls)).slice(0, MAX_JS_FILES)) {
    try {
      const head = await fetch(url, { method: "HEAD", headers: HEADERS }).catch(() => null);
      const len = head ? parseInt(head.headers.get("content-length") || "0", 10) : 0;
      if (len > MAX_JS_BYTES) {
        jsFiles.push({ url, bytes: len, skipped: "too large" });
        continue;
      }
      const f = await fetchText(url, "*/*", MAX_JS_BYTES);
      if (f.status < 400 && f.text.length) {
        jsTexts.push(f.text);
        jsFiles.push({ url, bytes: f.bytes, truncated: f.truncated });
      }
    } catch {}
  }

  const digest = analyze(entry, html.text, cssTexts, jsTexts, {
    status: html.status,
    finalUrl: base,
    headers: html.headers,
    htmlBytes: html.bytes,
    cssFiles: cssFiles.length,
    jsFiles: jsFiles.length,
  });
  digest.files = { css: cssFiles, js: jsFiles };
  return digest;
}

function slugify(value) {
  return (
    String(value || "")
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "candidate"
  );
}

/**
 * Candidate sources. The finder's output is a first-class input, so a run can go
 * ask → find → read → distill without a human building a manifest in between.
 */
function loadTargets() {
  const explicit = (arg("urls", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (explicit.length) {
    return explicit.map((url) => ({ slug: slugify(url), url }));
  }
  const from = arg("from", "");
  if (from) {
    const file = path.isAbsolute(from) ? from : path.join(ROOT, from);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const list = Array.isArray(parsed) ? parsed : parsed.shortlist || parsed.candidates || [];
    const seen = new Set();
    const targets = [];
    let skipped = 0;
    for (const c of list) {
      // Prefer the candidate's OWN url. Falling back to `galleryUrl` would read the gallery listing
      // and file it as if it were the candidate — a discovery surface is a lead, not the design.
      const url = c.siteUrl || c.url || "";
      if (!/^https?:/i.test(url)) {
        skipped += 1;
        continue;
      }
      let slug = slugify(c.slug || c.title || url);
      while (seen.has(slug)) slug = `${slug}-2`;
      seen.add(slug);
      targets.push({
        slug,
        url,
        // Provenance from the discovery step rides along, so a digest can say how it was found.
        discovery: {
          foundVia: c.foundAt || "",
          galleryUrl: c.galleryUrl || "",
          score: c.score ?? null,
          galleryTags: c.tags || [],
          why: c.why || [],
          conflicts: c.conflicts || [],
          fromFile: path.relative(ROOT, file),
        },
      });
    }
    if (skipped) console.log(`read: skipped ${skipped} candidate(s) with no resolvable site URL (a gallery page is a lead, not a source)`);
    if (!targets.length) throw new Error(`no resolvable candidate URLs in ${from} (looked for siteUrl/url; galleryUrl alone is not enough)`);
    return targets;
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(TOOLS, "sites.json"), "utf8"));
  return manifest.sites;
}

async function main() {
  const all = loadTargets();
  const sites = all.filter((s) => !ONLY.length || ONLY.includes(s.slug) || ONLY.includes(path.basename(String(s.url))));
  if (!sites.length) {
    console.log("read: nothing to read (check --only / --from)");
    return;
  }
  fs.mkdirSync(OUT, { recursive: true });
  let cursor = 0;
  const results = [];
  const worker = async () => {
    while (cursor < sites.length) {
      const entry = sites[cursor++];
      const t0 = Date.now();
      try {
        const digest = await readSite(entry);
        if (entry.discovery) digest.discovery = entry.discovery;
        fs.writeFileSync(path.join(OUT, `${entry.slug}.json`), JSON.stringify(digest, null, 2), "utf8");
        results.push({ slug: entry.slug, ok: true, url: entry.url, libs: digest.libs, counts: digest.assets.counts, ms: Date.now() - t0 });
        console.log(
          `ok ${entry.slug} (${Math.round((Date.now() - t0) / 1000)}s) libs=[${digest.libs.slice(0, 9).join(",")}] fonts=${digest.fonts.families.length} vars=${Object.keys(digest.tokens).length} assets=${JSON.stringify(digest.assets.counts)}`,
        );
      } catch (e) {
        results.push({ slug: entry.slug, ok: false, url: entry.url, error: e.message });
        console.log(`FAIL ${entry.slug}: ${e.message}`);
      }
      await sleep(300);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sites.length) }, worker));
  fs.writeFileSync(path.join(OUT, "_read.json"), JSON.stringify({ at: new Date().toISOString(), results }, null, 2), "utf8");
  console.log(`read: ${results.filter((r) => r.ok).length}/${sites.length} sites`);
}

main();
