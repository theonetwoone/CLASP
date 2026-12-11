/**
 * ELEMENTS — read a design out of an IMAGE (plus an optional description) as ELEMENTS, not pixels.
 *
 * `image-dna.cjs` answers "what is on the screen and how big". This answers the design question:
 * what are the parts, what job does each do, how do they compose down the page, and which mechanisms
 * and identity would reproduce them. It works from the measurements (`<name>.dna.json`), so it adds no
 * new decoding — and it never claims to recognise something the measurements cannot support.
 *
 * Honesty rule: every element carries the measurements that produced it and a confidence. A classifier
 * that names a "card grid" out of two lines is lying; one that says "repeated equal-width items (3),
 * medium confidence" is usable.
 *
 * Usage:
 *   node elements.cjs shot.dna.json [--description="dark technical portfolio for a maker, cinematic"]
 *                                    [--out=<dir>]
 */
const fs = require("fs");
const path = require("path");
const { TOOLS, PROJECT, OUTROOT, inProject } = require("./_paths.cjs");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));

/* --------------------------------------------------- description → design intent */

const INTENT_WORDS = [
  { id: "cinematic", words: ["cinematic", "film", "immersive", "atmospheric", "dramatic"], allow: ["crt-overlay-stack", "scroll-scrub-pin", "duotone-video-plane"], note: "calls for a scroll-driven, surfaced experience" },
  { id: "editorial", words: ["editorial", "magazine", "print", "journal", "essay"], allow: ["line-mask-reveal", "fluid-type-scale"], note: "type-led; motion should serve reading" },
  { id: "quiet", words: ["quiet", "calm", "restrained", "minimal", "spare"], deny: ["crt-overlay-stack", "marquee-ticker", "splittext-chars-scramble"], note: "restraint: refuse spectacle" },
  { id: "technical", words: ["technical", "engineering", "developer", "systems", "infrastructure", "maker"], allow: ["marquee-ticker", "token-easing-library"], note: "precision reads as credibility" },
  { id: "playful", words: ["playful", "fun", "bold", "joyful", "expressive"], allow: ["splittext-chars-scramble", "custom-cursor-lerp", "sticky-deck"], note: "" },
  { id: "video", words: ["video", "footage", "film reel", "showreel"], allow: ["video-as-system", "duotone-video-plane"], note: "" },
  { id: "commerce", words: ["shop", "store", "e-commerce", "ecommerce", "product", "pricing"], allow: ["token-easing-library"], deny: ["scroll-scrub-pin"], note: "commerce needs to be read, not performed" },
  { id: "portfolio", words: ["portfolio", "showcase", "work", "case stud"], allow: ["sticky-deck", "custom-cursor-lerp"], note: "" },
  { id: "institutional", words: ["institutional", "corporate", "finance", "legal", "government", "bank"], deny: ["crt-overlay-stack", "splittext-chars-scramble", "custom-cursor-lerp"], note: "trust beats novelty" },
  { id: "accessib", words: ["accessible", "accessibility", "wcag", "screen reader"], deny: ["custom-cursor-lerp", "scroll-scrub-pin", "splittext-chars-scramble"], note: "explicit accessibility constraint" },
];

function readIntent(description) {
  const text = String(description || "").toLowerCase();
  const allow = new Set();
  const deny = new Set();
  const notes = [];
  const matched = [];
  for (const c of INTENT_WORDS) {
    if (!c.words.some((w) => text.includes(w))) continue;
    matched.push(c.id);
    for (const a of c.allow || []) allow.add(a);
    for (const d of c.deny || []) deny.add(d);
    if (c.note) notes.push(`${c.id}: ${c.note}`);
  }
  for (const d of deny) allow.delete(d);
  return { description: description || "", matched, allowedMechanisms: Array.from(allow), deniedMechanisms: Array.from(deny), notes };
}

/* --------------------------------------------------------------- classification */

const median = (xs) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);
const pct = (v, total) => Math.round((v / total) * 1000) / 10;

/**
 * COMPOSITIONAL VOCABULARY — roles, not web components.
 *
 * The classification decides structure (a row of separated label clusters at an edge is a structural
 * fact); what that structure MEANS depends on the artifact. A poster has a masthead where a site has a
 * nav, a packaging shot has a seal where a UI has a button. So the output names the structural role and
 * lists the common forms it takes across media — the tool never assumes the artifact is a web page.
 */
const VOCAB = {
  "navigation bar": {
    role: "edge label row",
    forms: ["web/UI: navigation or toolbar", "print/poster: masthead, running head, credit line", "packaging: brand band"],
    job: "a row of separated label clusters along one edge — orientation and attribution",
  },
  "display statement": {
    role: "display mass",
    forms: ["any medium: the dominant typographic element", "poster: headline", "UI: hero statement"],
    job: "the largest type in the composition — it carries the first reading",
  },
  "media / graphic block": {
    role: "texture field",
    forms: ["photograph", "3D render", "illustration", "pattern/material field", "video frame"],
    job: "a non-text area with internal structure — its subject is not readable from pixels",
  },
  "rule / divider": {
    role: "thin rule",
    forms: ["any medium: hairline, rule, seam", "print: column rule"],
    job: "structure: separating fields without adding mass",
  },
  "multi-column text": {
    role: "aligned text columns",
    forms: ["print: body columns", "web: multi-column copy", "UI: spec/description grid"],
    job: "the reading surface — text set in aligned columns",
  },
  "repeated items (grid/list)": {
    role: "repeated items",
    forms: ["list", "card grid", "gallery", "index", "swatch set"],
    job: "a set of similar units — repetition is the structure",
  },
  "solid element (button / chip)": {
    role: "small filled block",
    forms: ["UI: button or chip", "print: label, seal, stamp", "packaging: badge"],
    job: "a compact filled shape — an accent carrying minimal content",
  },
  "footer / closing band": {
    role: "closing band",
    forms: ["web: footer", "print: imprint / colophon", "packaging: legal line"],
    job: "the last band: small print, contact or sign-off",
  },
  "content block": {
    role: "text block",
    forms: ["paragraph group", "caption stack", "spec list"],
    job: "a small stack of text",
  },
  "spacer / empty band": {
    role: "quiet field",
    forms: ["any medium: deliberate emptiness", "poster: breathing room", "UI: section gap"],
    job: "emptiness used as structure — rhythm, not content",
  },
};

function classify(dna, intent) {
  const W = dna.size.width;
  const H = dna.size.height;
  const lines = dna.type.lines || [];
  const sections = dna.sections || [];
  const heights = lines.map((l) => l.height);
  const medLine = median(heights) || 1;
  const display = heights.length ? Math.max(...heights) : 0;
  const displayish = display >= medLine * 2;
  const sectionsWithLines = sections.map((s) => ({
    ...s,
    lines: lines.filter((l) => l.top >= s.top - 1 && l.top < s.top + s.height),
  }));

  const elements = [];
  for (const [i, s] of sectionsWithLines.entries()) {
    const shareH = pct(s.height, H);
    const topPct = pct(s.top, H);
    const tallest = Math.max(0, ...s.lines.map((l) => l.height));
    const multiBlock = s.lines.filter((l) => (l.blocks || 1) >= 2).length;
    const ev = {
      shareOfHeight: shareH,
      topPct,
      inkDensity: s.inkDensity,
      columns: s.columns,
      occupiedRuns: s.occupiedRuns,
      lines: s.lines.length,
      tallestLine: tallest,
      medianLine: medLine,
      multiBlockLines: multiBlock,
    };
    let name = "content block";
    let confidence = "low";
    let job = "flowing content";

    if (i === 0 && topPct < 15 && s.height <= H * 0.1 && s.lines.length >= 1 && multiBlock >= 1) {
      name = "navigation bar";
      confidence = "high";
      job = "wayfinding: a left and a right cluster on one row near the top";
    } else if (tallest >= medLine * 2 && tallest > 0) {
      name = "display statement";
      confidence = displayish ? "high" : "medium";
      job = "the page's headline — the largest type on the screen";
    } else if (s.height <= H * 0.02 && s.inkDensity >= 40) {
      name = "rule / divider";
      confidence = "high";
      job = "structure: separating bands";
    } else if (s.height <= H * 0.06 && s.columns <= 1 && s.inkDensity >= 6) {
      // Checked BEFORE the media case: a short filled band with no text is a control, not a picture.
      // A short full-bleed image strip is the false positive; confidence stays medium for that reason.
      name = "solid element (button / chip)";
      confidence = "medium";
      job = "a single filled control with a short label";
    } else if (s.lines.length === 0 && s.inkDensity >= 5) {
      name = "media / graphic block";
      confidence = "medium";
      job = "non-text content (image, canvas, video frame) — its subject is not readable from pixels";
    } else if (s.lines.length >= 4 && s.columns >= 2) {
      // Rows whose runs align one-per-column are text set in columns. A grid of cards does not align
      // its internal lines across columns, so alignment is the discriminator (widths are not: a line
      // box spans the whole row either way).
      const aligned = s.lines.filter((l) => (l.blocks || 1) === s.columns).length;
      if (aligned >= s.lines.length * 0.6) {
        name = "multi-column text";
        confidence = "high";
        job = "body copy set in columns — the reading surface";
      } else {
        name = "repeated items (grid/list)";
        confidence = "medium";
        job = `a set of similar units (${s.lines.length} rows measured across ${s.columns} columns) — cards, list rows or a gallery`;
      }
    } else if (s.lines.length === 0 && s.inkDensity < 5) {
      name = "spacer / empty band";
      confidence = "medium";
      job = "deliberate emptiness — rhythm, not content";
    } else if (i === sectionsWithLines.length - 1 && topPct > 80 && s.lines.length >= 1 && tallest <= medLine * 1.2) {
      name = "footer / closing band";
      confidence = "medium";
      job = "the last thing on the page: small print, contact or a sign-off";
    } else if (s.lines.length >= 2) {
      name = "content block";
      confidence = "medium";
      job = "text or a small stack";
    }

    // Internal `kind` drives the logic; `element` is the role the reader sees, with the forms that
    // role takes in different media — the tool names structure, never a domain's component.
    const vocab = VOCAB[name] || { role: name, forms: [], job };
    elements.push({
      order: i,
      kind: name,
      element: vocab.role,
      commonForms: vocab.forms,
      job: vocab.job,
      confidence,
      bbox: { top: s.top, height: s.height, topPct, shareOfHeight: shareH },
      evidence: ev,
      measurements: {
        columns: s.columns,
        gutters: (s.gutters || []).length,
        lines: s.lines.length,
        lineHeights: Array.from(new Set(s.lines.map((l) => l.height))).slice(0, 6),
        blocks: s.lines.map((l) => l.blocks || 1).slice(0, 6),
        contrast: Array.from(new Set(s.lines.map((l) => l.contrast).filter((c) => typeof c === "number"))).slice(0, 4),
      },
    });
  }

  const skeleton = elements.filter((e) => e.kind !== "spacer / empty band");
  const has = (kind) => elements.some((e) => e.kind === kind);
  const roleOf = (kind) => (elements.find((e) => e.kind === kind) || {}).element || kind;

  // --- mechanism candidates from what is actually there, filtered by the description.
  const candidates = [];
  const add = (id, why, from) => {
    if (intent.deniedMechanisms.includes(id)) candidates.push({ id, why, from, verdict: "refused by the description" });
    else candidates.push({ id, why, from, verdict: intent.allowedMechanisms.includes(id) ? "supported by the description" : "possible" });
  };
  if (has("display statement")) {
    add("line-mask-reveal", "a display mass needs an arrival that respects its line structure", roleOf("display statement"));
    add("splittext-chars-scramble", "only if the display mass is short and the subject tolerates wit", roleOf("display statement"));
  }
  if (has("media / graphic block")) add("duotone-video-plane", "a texture field that must join the palette rather than sit beside it", roleOf("media / graphic block"));
  if (has("repeated items (grid/list)")) add("sticky-deck", "repeated units can stack rather than scroll past (only where the artifact is scrollable)", roleOf("repeated items (grid/list)"));
  if (has("multi-column text")) add("fluid-type-scale", "aligned columns need a scale that holds at every width", roleOf("multi-column text"));
  if (has("navigation bar")) add("page-transition-curtain", "a label row at an edge usually implies destinations — where the artifact HAS destinations", roleOf("navigation bar"));
  add("token-easing-library", "every motion decision above must share one voice — only meaningful if the artifact moves at all", "whole composition");
  add("custom-cursor-lerp", "only if the artifact is pointer-led and not touch-first", "whole composition");

  return {
    skeleton,
    elements,
    candidates,
    measured: {
      viewport: `${W}×${H}`,
      ground: dna.roles.ground,
      ink: dna.roles.ink,
      accents: dna.roles.accents,
      columns: dna.grid.columns,
      margins: dna.grid.margins,
      medianLineHeight: medLine,
      displayLineHeight: display,
      leading: dna.type.medianLeading,
      contrast: dna.contrast,
      inkOfContent: dna.density.inkOfContent,
      hairlines: dna.density.hairlineRules,
    },
    gaps: [
      "Colour roles come from frequency: a full-bleed photograph will dominate them — mask the image region before trusting `ground`.",
      "Components (padding, radius, border, shadow per control) and hover/focus states are NOT readable from a static image.",
      "Motion is zero-information in a still; every mechanism above is a candidate to confirm against the source, not a finding.",
    ],
  };
}

/* ------------------------------------------------------------------------ output */

function main() {
  if (!files.length) {
    console.error('elements: give one or more image-dna measurement files, e.g. elements.cjs shot.dna.json --description="…"');
    process.exit(1);
  }
  const intent = readIntent(arg("description", ""));
  const outDir = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "elements");
  fs.mkdirSync(outDir, { recursive: true });

  for (const file of files) {
    const full = inProject(file);
    const dna = JSON.parse(fs.readFileSync(full, "utf8"));
    const result = classify(dna, intent);
    const base = path.basename(file).replace(/\.dna\.json$|\.json$/, "");
    fs.writeFileSync(path.join(outDir, `${base}.elements.json`), JSON.stringify({ ...result, intent }, null, 2), "utf8");

    const md = [
      `# Elements — ${base}${intent.description ? ` — "${intent.description}"` : ""}`,
      "",
      `Measured from pixels: ${result.measured.viewport} · ground ${result.measured.ground} · ink ${result.measured.ink} · ${result.measured.columns} column(s) · margins ${result.measured.margins.left}/${result.measured.margins.right} · leading ${result.measured.leading}px · contrast ${result.measured.contrast.min}–${result.measured.contrast.max}`,
      "",
      "## The page, as elements",
      "",
      "| # | Element | Job | Share of height | Confidence | What it was read from |",
      "|---|---|---|---|---|---|",
      ...result.skeleton.map(
        (e, i) =>
          `| ${i + 1} | **${e.element}** | ${e.job} | ${e.bbox.shareOfHeight}% | ${e.confidence} | ${e.evidence.lines} line(s), tallest ${e.evidence.tallestLine}px vs median ${e.evidence.medianLine}px, ${e.evidence.columns} column(s), ink ${e.evidence.inkDensity}% |`,
      ),
      "",
      "## What the measurements say about the design",
      "",
      `- Type: median line ${result.measured.medianLineHeight}px, largest ${result.measured.displayLineHeight}px${result.measured.displayLineHeight >= result.measured.medianLineHeight * 2 ? " — a real display/body contrast, not one scale" : " — a single scale, so hierarchy is carried elsewhere"}`,
      `- Layout: ${result.measured.columns} column(s), container inset ${result.measured.margins.left}/${result.measured.margins.right}px`,
      `- Density: content is ${result.measured.inkOfContent}% ink — ${result.measured.inkOfContent < 8 ? "very spare" : result.measured.inkOfContent < 15 ? "restrained" : "dense"}`,
      `- Structure: ${result.measured.hairlines} hairline rule(s) detected`,
      `- Colour: ${result.measured.accents.length} accent(s) ${result.measured.accents.join(", ") || "(none)"}`,
      "",
      "## Mechanism candidates",
      "",
      "| Mechanism | From | Verdict | Why |",
      "|---|---|---|---|",
      ...result.candidates.map((c) => `| \`${c.id}\` | ${c.from} | ${c.verdict} | ${c.why} |`),
      "",
      intent.matched.length ? `Description read as: **${intent.matched.join(", ")}**` : "No description given — candidates are unweighted.",
      ...intent.notes.map((n) => `- ${n}`),
      "",
      "## Next step — turn this into a build",
      "",
      "```sh",
      `# 1. behaviour: compose the mechanisms this plan accepts (see REPORT.md before coding)`,
      `node "$DNA/compose.cjs" --want=${result.candidates.filter((c) => c.verdict !== "refused by the description").map((c) => c.id).slice(0, 4).join(",")} --stack=react --intent="${intent.description || base}"`,
      "",
      `# 2. style: extract identities from real sources and blend one for this subject`,
      `node "$DNA/identity.cjs" --extract=<digests…> --blend --intent="${intent.description || base}"`,
      "```",
      "",
      "## What pixels cannot give you",
      "",
      ...result.gaps.map((g) => `- ${g}`),
    ].join("\n");
    fs.writeFileSync(path.join(outDir, `${base}.PLAN.md`), md, "utf8");

    console.log(`${base}: ${result.skeleton.length} element(s) — ${result.skeleton.map((e) => e.element).join(" → ")}`);
    console.log(`  candidates: ${result.candidates.map((c) => `${c.id}${c.verdict === "refused by the description" ? "(refused)" : ""}`).join(", ")}`);
    console.log(`  → ${path.relative(PROJECT, path.join(outDir, base + ".PLAN.md"))}`);
  }
}

main();
