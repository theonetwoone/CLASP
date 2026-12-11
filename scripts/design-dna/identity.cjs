/**
 * IDENTITY — extract a design identity from measured digests, and BLEND several into one coherent
 * system for a different subject.
 *
 * Why this exists: mechanisms (see mechanisms.json) are the behaviour layer and they recombine. Identity
 * is the style layer, and styles do NOT simply merge: two display faces, two grounded palettes and two
 * density philosophies cannot all win. "Combine five references" therefore has to be a DECISION
 * procedure, not a concatenation — one owner per axis, the others demoted or dropped, every clash
 * named with what was rejected and why.
 *
 * Everything here reads only what `read.cjs` measured (level 1). Component geometry, hover/focus
 * states and responsive mapping need a live render — the tool says so rather than inventing them.
 *
 * Usage:
 *   node identity.cjs --extract=digests/a.json,digests/b.json [--out=<dir>]
 *   node identity.cjs --extract=digests/*.json --blend --intent="technical portfolio for a maker" \
 *        [--type-from=a] [--colour-from=b] [--layout-from=c] [--motion-from=d] [--out=<dir>]
 */
const fs = require("fs");
const path = require("path");
const { TOOLS, PROJECT, OUTROOT, inProject } = require("./_paths.cjs");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const has = (n) => process.argv.includes(`--${n}`);

/* ------------------------------------------------------------------ reading */

/** Split a digest's declared tokens by the axis they describe — tokens are where designers name intent. */
const TOKEN_AXES = {
  type: /font|type|weight|leading|track|size|step|scale|display|text-style/i,
  colour: /colou?r|bg|background|ink|fg|fore|accent|brand|surface|border|hairline|shade|tint/i,
  layout: /space|gap|gutter|grid|container|margin|pad|width|max|col|rhythm|shell/i,
  motion: /ease|easing|dur|duration|speed|transition|anim|curve|motion|delay|stagger/i,
  surface: /radius|round|blur|shadow|opacity|filter|blend|stroke|border-width/i,
};

function tokenAxis(name) {
  for (const [axis, re] of Object.entries(TOKEN_AXES)) if (re.test(name)) return axis;
  return null;
}

/**
 * Icon and utility faces are not type. MEASURED: the first blend picked `Font Awesome 6 Brands` as the
 * display face because the winning source shipped 34 font files across five icon families — a
 * count-based score rewards noise. Text families are what the type axis is about.
 */
const ICON_FONT = /font\s*awesome|material\s*(icons|symbols)|webflow-icons|swiper-icons|icomoon|glyphicons|lucide|feather|bootstrap-icons|remixicon|themify|dashicons|socicon|elementor-icons|ionicons|social\s*icons|slick/i;

/** A declared value with its property name stripped: "transition-duration:.8s" → ".8s". */
const cleanValue = (v) => String(v).replace(/^[a-z-]+\s*:\s*/i, "").trim();

/** Deterministic colour roles from frequency, without pretending to know which is "the brand". */
function colourRoles(colours) {
  const usable = colours.filter((c) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c.value));
  if (!usable.length) return { ground: null, ink: null, accents: [], paletteSize: 0, posture: "unknown" };
  const rgb = (hex) => {
    const h = hex.length === 4 ? hex.replace(/([0-9a-f])/gi, "$1$1") : hex;
    return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  };
  const lum = (hex) => {
    const [r, g, b] = rgb(hex).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const sat = (hex) => {
    const [r, g, b] = rgb(hex);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max === 0 ? 0 : (max - min) / max;
  };
  const total = usable.reduce((a, c) => a + c.count, 0) || 1;
  const withShare = usable.map((c) => ({ hex: c.value.toLowerCase(), count: c.count, share: c.count / total, lum: lum(c.value), sat: sat(c.value) }));
  const ground = withShare.slice().sort((a, b) => b.share - a.share)[0];
  const ink = withShare.slice().sort((a, b) => a.lum - b.lum)[0];
  const accents = withShare
    .filter((c) => c.hex !== ground.hex && c.hex !== ink.hex && c.sat >= 0.35 && c.share >= 0.005)
    .sort((a, b) => b.sat - a.sat)
    .slice(0, 4);
  const posture = ground.lum < 0.15 ? "dark-dominant" : ground.lum > 0.75 ? "light-dominant" : "mid-tone ground";
  return { ground: ground.hex, ink: ink.hex, accents: accents.map((a) => a.hex), paletteSize: usable.length, posture };
}

/** Beziers grouped into the family they actually feel like — the motion "voice" of a source. */
function easingCharacter(easings) {
  const out = [];
  for (const e of easings) {
    const m = String(e).match(/cubic-bezier\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/);
    if (!m) continue;
    const [, x1, y1, x2, y2] = m.map(Number);
    const overshoot = y1 > 1 || y2 > 1;
    const late = x2 - x1;
    const kind = overshoot ? "spring/overshoot" : y2 >= 0.95 ? "expo-out (fast start, long tail)" : x2 < 0.6 && y2 < 0.6 ? "ease-in (slow start)" : "in-out (symmetric)";
    out.push({ value: String(e), kind, sharpness: Math.round((1 - late) * 100) / 100 });
  }
  const kinds = Array.from(new Set(out.map((o) => o.kind)));
  return { samples: out.slice(0, 8), kinds, dominant: kinds[0] || "none declared" };
}

function extractIdentity(digest) {
  const tokens = digest.tokens || {};
  const byAxis = { type: [], colour: [], layout: [], motion: [], surface: [], unclassified: [] };
  for (const [name, values] of Object.entries(tokens)) {
    const axis = tokenAxis(name);
    (byAxis[axis] || byAxis.unclassified).push({ name, values: values.slice(0, 3) });
  }
  const faces = (digest.fonts && digest.fonts.faces) || [];
  const allFamilies = (digest.fonts && digest.fonts.families) || [];
  const iconFamilies = allFamilies.filter((f) => ICON_FONT.test(f));
  // Families actually used for text, ordered by whether a real type stack references them (body/h1
  // first) — so the first entry is the site's voice, not the alphabetically-first @font-face.
  const stacks = ((digest.fonts && digest.fonts.stacks) || []).join(" ");
  const textFamilies = allFamilies
    .filter((f) => !ICON_FONT.test(f))
    .sort((a, b) => {
      const used = (f) => (stacks.includes(f) ? 1 : 0);
      return used(b) - used(a);
    });
  const families = textFamilies;
  const weights = faces.filter((f) => !ICON_FONT.test(String(f.family))).map((f) => String(f.weight || "")).filter(Boolean);
  const variable = faces.filter((f) => !ICON_FONT.test(String(f.family)) && (/\s/.test(String(f.weight)) || f.variation));
  const sizes = ((digest.type && digest.type.sizes) || []).map((s) => String(s).replace(/^font-size:\s*/i, "").trim());
  const numeric = sizes.map((s) => parseFloat(s)).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => b - a);
  const ratios = [];
  for (let i = 1; i < Math.min(numeric.length, 10); i += 1) {
    const r = Math.round((numeric[i - 1] / numeric[i]) * 100) / 100;
    if (r > 1.05 && r < 2.5) ratios.push(r);
  }
  const motion = digest.motion || {};
  const layout = digest.layout || {};
  return {
    slug: digest.slug,
    title: digest.title || digest.slug,
    url: (digest.http && digest.http.finalUrl) || digest.url,
    stack: (digest.libs || []).slice(0, 8),
    type: {
      families,
      iconFamiliesExcluded: iconFamilies.length,
      faceCount: faces.length,
      weights: Array.from(new Set(weights)).slice(0, 8),
      variableFaces: variable.length,
      scaleRatios: ratios.slice(0, 6),
      clampCount: ((digest.type && digest.type.clamps) || []).length,
      trackingSamples: (digest.type && digest.type.variableFonts) || [],
      tokens: byAxis.type.slice(0, 10),
    },
    colour: {
      ...colourRoles(digest.colours || []),
      tokens: byAxis.colour.slice(0, 12),
    },
    layout: {
      gridSignatures: (layout.grids || []).slice(0, 5),
      breakpoints: (layout.mediaQueries || []).slice(0, 10),
      containerQueries: (layout.containerQueries || []).length,
      sticky: (layout.stickySnap || []).slice(0, 3).length > 0,
      tokens: byAxis.layout.slice(0, 12),
    },
    motion: {
      easings: (motion.easings || []).slice(0, 8),
      character: easingCharacter(motion.easings || []),
      durations: (motion.durations || []).slice(0, 8),
      keyframes: (motion.keyframes || []).map((k) => k.name).slice(0, 10),
      gsap: {
        scrollTrigger: (motion.motionConfig && motion.motionConfig.scrollTriggerBlocks) || [],
        scrub: (motion.motionConfig && motion.motionConfig.scrub) || [],
        stagger: (motion.motionConfig && motion.motionConfig.stagger) || [],
      },
      tokens: byAxis.motion.slice(0, 10),
    },
    surface: {
      blendAndFilters: (layout.blendAndFilters || []).slice(0, 10),
      textures: ((digest.assets && digest.assets.counts) || {}).texture || 0,
      videos: ((digest.assets && digest.assets.counts) || {}).video || 0,
      models: ((digest.assets && digest.assets.counts) || {}).model3d || 0,
      tokens: byAxis.surface.slice(0, 8),
    },
    unclassifiedTokens: byAxis.unclassified.slice(0, 6),
    gaps: [
      !(digest.type && digest.type.sizes && digest.type.sizes.length) && "no declared type sizes (JS-rendered or non-CSS)",
      !families.length && "no @font-face found — the type is not in the fetched bytes",
      !(digest.colours || []).length && "no colour literals",
      "component geometry, hover/focus states and responsive mapping need a live render (extract.cjs) — not in this identity",
    ].filter(Boolean),
  };
}

/* ------------------------------------------------------------------- scoring */

/** How much signal a source has for an axis — the default owner is the source that actually specifies it. */
function axisScore(identity, axis) {
  switch (axis) {
    case "type":
      // Text faces only: a source shipping icon fonts must not win the type axis on volume.
      return identity.type.families.length * 4 + identity.type.variableFaces * 3 + identity.type.tokens.length * 2 + identity.type.scaleRatios.length;
    case "colour":
      return identity.colour.tokens.length * 3 + Math.min(identity.colour.paletteSize, 12) + identity.colour.accents.length;
    case "layout":
      return identity.layout.tokens.length * 3 + identity.layout.gridSignatures.length * 2 + identity.layout.breakpoints.length / 2;
    case "motion":
      return identity.motion.tokens.length * 3 + identity.motion.easings.length * 2 + identity.motion.durations.length + identity.motion.keyframes.length;
    case "surface":
      return identity.surface.tokens.length * 2 + identity.surface.blendAndFilters.length * 2 + (identity.surface.textures > 5 ? 3 : 0);
    default:
      return 0;
  }
}

/** Clashes that make a blend incoherent if nobody decides. */
function detectClashes(identities, owners) {
  const clashes = [];
  const grounds = identities.map((i) => ({ slug: i.slug, posture: i.colour.posture, ground: i.colour.ground }));
  const postures = new Set(grounds.map((g) => g.posture));
  if (postures.size > 1) {
    clashes.push({
      axis: "colour",
      issue: `grounded differently: ${grounds.map((g) => `${g.slug} is ${g.posture} (${g.ground})`).join("; ")}`,
      decision: `owner is ${owners.colour}; the others contribute ACCENTS only, never their ground`,
    });
  }
  const displayFamilies = identities.flatMap((i) => i.type.families.map((f) => ({ slug: i.slug, family: f })));
  if (displayFamilies.length > 3) {
    clashes.push({
      axis: "type",
      issue: `${displayFamilies.length} families across the sources (${displayFamilies.map((f) => f.family).slice(0, 6).join(", ")}…)`,
      decision: `owner is ${owners.type}; keep at most two of its families (one display, one text) and drop the rest — a blend is not a font list`,
    });
  }
  const kinds = identities.map((i) => i.motion.character.dominant);
  if (new Set(kinds).size > 1) {
    clashes.push({
      axis: "motion",
      issue: `different motion voices: ${identities.map((i) => `${i.slug}=${i.motion.character.dominant}`).join("; ")}`,
      decision: `owner is ${owners.motion}; the others' easings may not be mixed in — one voice, or the page reads as assembled`,
    });
  }
  if (identities.some((i) => i.layout.sticky) && identities.some((i) => !i.layout.sticky)) {
    clashes.push({
      axis: "layout",
      issue: "some sources build on sticky/pinned layout, others are plain flow",
      decision: `owner is ${owners.layout}; decide explicitly whether the page pins — half-pinned is the worst outcome`,
    });
  }
  return clashes;
}

/* --------------------------------------------------------------------- blend */

function blend(identities, intent, forced) {
  const axes = ["type", "colour", "layout", "motion", "surface"];
  const owners = {};
  const rationale = [];
  for (const axis of axes) {
    if (forced[axis]) {
      const hit = identities.find((i) => i.slug === forced[axis]);
      if (!hit) {
        console.error(`blend: --${axis}-from=${forced[axis]} is not among the extracted sources (${identities.map((i) => i.slug).join(", ")})`);
        process.exit(1);
      }
      owners[axis] = hit.slug;
      rationale.push({ axis, owner: hit.slug, why: "explicitly requested", score: axisScore(hit, axis), rejected: identities.filter((i) => i.slug !== hit.slug).map((i) => i.slug) });
      continue;
    }
    const ranked = identities.map((i) => ({ slug: i.slug, score: axisScore(i, axis) })).sort((a, b) => b.score - a.score);
    owners[axis] = ranked[0].slug;
    rationale.push({
      axis,
      owner: ranked[0].slug,
      why: ranked[0].score > ranked[1].score ? `richest signal for this axis (${ranked[0].score} vs ${ranked[1].score})` : `tie on signal (${ranked[0].score}) — first source wins; override with --${axis}-from=`,
      score: ranked[0].score,
      rejected: ranked.slice(1).map((r) => r.slug),
    });
  }
  const by = (slug) => identities.find((i) => i.slug === slug);
  const clashes = detectClashes(identities, owners);
  const t = by(owners.type);
  const c = by(owners.colour);
  const l = by(owners.layout);
  const m = by(owners.motion);
  const s = by(owners.surface);

  const accentPool = Array.from(new Set(identities.flatMap((i) => i.colour.accents))).slice(0, 5);
  // The primary easing is the ENTRANCE curve (what content arrives on), not whatever came first in the
  // stylesheet: an exit curve as the house easing makes every entrance feel like it is leaving.
  const entrance =
    m.motion.character.samples.find((s) => /expo-out|spring/.test(s.kind)) ||
    m.motion.character.samples[0] || { value: "none measured", kind: "none declared" };
  const tokens = {
    "--font-display": t.type.families[0] || "system-ui",
    "--font-text": t.type.families[1] || t.type.families[0] || "system-ui",
    "--type-ratios": t.type.scaleRatios.join(" ") || "none measured",
    "--bg": c.colour.ground,
    "--ink": c.colour.ink,
    "--accent-1": accentPool[0] || c.colour.accents[0] || "none",
    "--accent-2": accentPool[1] || c.colour.accents[1] || "none",
    "--grid": cleanValue(l.layout.gridSignatures[0] || "none measured"),
    "--ease-entrance": entrance.value,
    "--ease-character": entrance.kind,
    "--dur-fast": cleanValue(m.motion.durations[0] || "none measured"),
    "--dur-slow": cleanValue(m.motion.durations[m.motion.durations.length - 1] || "none measured"),
    "--surface-sample": s.surface.blendAndFilters[0] || "none measured",
  };

  const md = [
    `# Identity blend — ${intent}`,
    "",
    `${identities.length} sources: ${identities.map((i) => `**${i.slug}**`).join(", ")}. One owner per axis; the rest contribute what the owner leaves open.`,
    "",
    "## Owner per axis",
    "",
    "| Axis | Owner | Why | Rejected |",
    "|---|---|---|---|",
    ...rationale.map((r) => `| ${r.axis} | ${r.owner} | ${r.why} | ${r.rejected.join(", ") || "—"} |`),
    "",
    "## Clashes and decisions",
    "",
    ...(clashes.length
      ? clashes.flatMap((x) => [`- **${x.axis}** — ${x.issue}`, `  - decision: ${x.decision}`])
      : ["- none: the sources agree on ground posture, motion voice and layout model"]),
    "",
    "## The blended system",
    "",
    ...(identities.some((i) => i.type.iconFamiliesExcluded)
      ? [
          `> Icon/utility faces excluded from the type axis: ${identities
            .filter((i) => i.type.iconFamiliesExcluded)
            .map((i) => `${i.slug} (${i.type.iconFamiliesExcluded})`)
            .join(", ")} — they are glyph sets, not the site's voice.`,
          "",
        ]
      : []),
    "```css",
    ":root {",
    ...Object.entries(tokens).map(([k, v]) => `  ${k}: ${v};`),
    "}",
    "```",
    "",
    "## What each source contributes",
    "",
    ...identities.map((i) => {
      const axes = Object.entries(owners).filter(([, slug]) => slug === i.slug).map(([a]) => a);
      const extras = [];
      if (owners.type !== i.slug && i.colour.accents.length && owners.colour !== i.slug) extras.push(`accent candidates ${i.colour.accents.join(", ")}`);
      if (owners.motion !== i.slug && i.motion.keyframes.length) extras.push(`keyframe ideas ${i.motion.keyframes.slice(0, 3).join(", ")}`);
      if (owners.surface !== i.slug && i.surface.blendAndFilters.length) extras.push(`surface ${i.surface.blendAndFilters.slice(0, 2).join(", ")}`);
      return `- **${i.slug}** — owns: ${axes.join(", ") || "(nothing)"}${extras.length ? `; contributes: ${extras.join("; ")}` : ""}`;
    }),
    "",
    "## Behaviour comes from the mechanism layer, not here",
    "",
    "Identity is the STYLE layer: type, colour, density, surface, motion voice. The behaviours that make it",
    "feel alive are composed separately from `mechanisms.json` (`compose.cjs --want=…`), which resolves the",
    "conflicts and the init order. A blend is not finished until both layers exist and agree.",
    "",
    "## Gaps in this identity (level 1 only)",
    "",
    ...identities.flatMap((i) => i.gaps.map((g) => `- ${i.slug}: ${g}`)),
    "",
    "Component geometry (padding, radius, border, shadow per component), hover/focus/active states and the",
    "responsive mapping between breakpoints are NOT in these digests — they need `extract.cjs` (a live",
    "render) or a CSS state-rule pass. Until then the identity describes the system, not the components.",
  ].join("\n");

  return { intent, owners, rationale, clashes, tokens, sources: identities.map((i) => i.slug), md };
}

/* ---------------------------------------------------------------------- main */

function main() {
  const extractList = (arg("extract", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!extractList.length) {
    console.error('identity: --extract=<digest.json[,digest.json]> is required (digests come from read.cjs)');
    process.exit(1);
  }
  const identities = [];
  for (const file of extractList) {
    const full = inProject(file);
    if (!fs.existsSync(full)) {
      console.error(`identity: no digest at ${file}`);
      process.exit(1);
    }
    identities.push(extractIdentity(JSON.parse(fs.readFileSync(full, "utf8"))));
  }
  const outDir = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "identity");
  fs.mkdirSync(outDir, { recursive: true });

  for (const id of identities) {
    fs.writeFileSync(path.join(outDir, `${id.slug}.identity.json`), JSON.stringify(id, null, 2), "utf8");
    console.log(
      `${id.slug.padEnd(24)} type[${id.type.families.length}f ${id.type.scaleRatios.length}r] colour[${id.colour.posture} ${id.colour.accents.length}a] ` +
        `layout[${id.layout.gridSignatures.length}g ${id.layout.breakpoints.length}bp] motion[${id.motion.character.dominant}] surface[${id.surface.blendAndFilters.length}]`,
    );
  }

  if (has("blend")) {
    const intent = arg("intent", "(no intent stated)");
    const forced = { type: arg("type-from", ""), colour: arg("colour-from", ""), layout: arg("layout-from", ""), motion: arg("motion-from", ""), surface: arg("surface-from", "") };
    const result = blend(identities, intent, forced);
    const slug = intent.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "blend";
    fs.writeFileSync(path.join(outDir, `${slug}.blend.json`), JSON.stringify(result, null, 2), "utf8");
    fs.writeFileSync(path.join(outDir, `${slug}.IDENTITY.md`), result.md, "utf8");
    console.log(`\nblended → ${path.relative(PROJECT, path.join(outDir, slug + ".IDENTITY.md"))}`);
    console.log(`  owners: ${Object.entries(result.owners).map(([a, s]) => `${a}=${s}`).join(" ")}`);
    console.log(`  clashes decided: ${result.clashes.length}`);
  }
}

main();
