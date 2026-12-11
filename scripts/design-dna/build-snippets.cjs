/**
 * BUILD-SNIPPETS — compile the transferable primitives out of the site teardowns.
 *
 * Each teardown marks its verbatim code with:
 *   <!-- snippet: <slug>/<mechanism> | css|js|glsl|html | transferable: yes|no -->
 * followed by a fenced block. This collects them into one library, grouped by the mechanism's job,
 * keeping the source report and URL so every primitive stays traceable to where it was measured.
 *
 * Usage: node scripts/design-dna/build-snippets.cjs
 * Output: research/design-dna/SNIPPETS.md + snippets.json
 */
const fs = require("fs");
const path = require("path");

const { TOOLS, PROJECT: ROOT, OUTROOT, inProject } = require("./_paths.cjs");
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const SITES = arg("from")
  ? inProject(arg("from"))
  : fs.existsSync(path.join(OUTROOT, "sites"))
    ? path.join(OUTROOT, "sites")
    : path.join(ROOT, "research", "design-dna", "sites");
const OUT_MD = path.join(path.dirname(SITES), "SNIPPETS.md");
const OUT_JSON = path.join(path.dirname(SITES), "snippets.json");

/** Mechanism name → the family a builder actually shops in. */
const FAMILIES = [
  ["text-reveal", /(reveal|split|mask|line|char|word|text|scramble|typewriter|headline|type-?ramp|font|letter)/i, "Text reveal, type & type systems"],
  ["scroll", /(scroll|scrub|pin|sticky|parallax|smooth|lenis|progres|snap|marquee|reveal-footer|fixed)/i, "Scroll model, pinning, parallax & marquee"],
  ["page-transition", /(transition|barba|swup|loader|preload|route|curtain|intro|barba|flash|enter|exit)/i, "Page transitions, loaders & route changes"],
  ["cursor", /(cursor|pointer|magnet|hover|drag)/i, "Cursor, hover & drag behaviour"],
  ["media", /(video|image|media|plane|poster|duotone|glb|asset|photo)/i, "Image, video & media handling"],
  ["shader", /(shader|glsl|frag|webgl|noise|grain|crt|scanline|vignette|glitch|displace|distort|postprocess|bloom|fluid|simulation)/i, "Shaders, WebGL & procedural surface"],
  ["layout", /(grid|layout|container|fluid|clamp|spacing|section|cell|column|module|radius|hole|clip|geometry|dial|orbit|panel)/i, "Grid, layout, geometry & fluid sizing"],
  ["tokens", /(token|palette|colou?r|scale|easing|ease|duration|theme|var|ramp|colourway|system)/i, "Design tokens, scale systems & easings"],
  ["interaction", /(interaction|accordion|menu|nav|form|toggle|state|button|card|deck|expansion|morph)/i, "Component interaction, state & menus"],
  ["motion-engine", /(gsap|timeline|defaults|context|engine|playcanvas|three|config|options|choreograph|attribute)/i, "Motion engine wiring & declarative choreography"],
  ["other", /.*/, "Other transferables"],
];

function familyOf(name) {
  for (const [id, re] of FAMILIES) if (re.test(name)) return id;
  return "other";
}
const FAMILY_TITLES = Object.fromEntries(FAMILIES.map(([id, , title]) => [id, title]));

function parseReport(file) {
  const text = fs.readFileSync(file, "utf8");
  const slug = path.basename(file, ".md");
  const out = [];
  const markerRe = /<!--\s*snippet:\s*([^\s|]+)\s*\|\s*([a-z]+)\s*\|\s*transferable:\s*(yes|no)\s*-->\s*\n+```([a-z]*)\n([\s\S]*?)```/gi;
  for (const m of text.matchAll(markerRe)) {
    const id = m[1];
    const lang = (m[2] || m[4] || "").toLowerCase();
    const transferable = m[3].toLowerCase() === "yes";
    const code = m[5].replace(/\s+$/, "");
    if (!code.trim()) continue;
    out.push({ id, mechanism: id.includes("/") ? id.split("/").slice(1).join("/") : id, slug, lang, transferable, code, report: `sites/${slug}.md` });
  }
  return out;
}

function main() {
  const files = fs.existsSync(SITES) ? fs.readdirSync(SITES).filter((f) => f.endsWith(".md")).sort() : [];
  const all = [];
  for (const f of files) all.push(...parseReport(path.join(SITES, f)));

  const transferable = all.filter((s) => s.transferable);
  const byFamily = {};
  for (const s of transferable) {
    const fam = familyOf(s.mechanism);
    (byFamily[fam] = byFamily[fam] || []).push(s);
  }

  const lines = [];
  lines.push("# Snippet library — look & feel primitives, measured from real sites", "");
  lines.push(
    `${transferable.length} transferable primitives compiled from ${files.length} teardowns (${all.length} snippets total; ${all.length - transferable.length} marked non-transferable and excluded — those are content or brand-specific).`,
    "",
    "Every entry is verbatim code read from the source site (or a value confirmed against it), with the report it came from. Nothing here was invented or reconstructed from memory.",
    "",
    "**Read the parameters, not just the code.** The reusable part is usually the timing pair, the easing, the stagger, the mask geometry — not the specific colours or copy.",
    "",
    "> Honour the sources: this is evidence for learning mechanisms, not a licence to copy another studio's site, text, imagery or models. Reimplement the mechanism on your own subject.",
    "",
  );

  // index
  lines.push("## Index", "");
  for (const [fam, items] of Object.entries(byFamily).sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`- **${FAMILY_TITLES[fam] || fam}** — ${items.length} · ${Array.from(new Set(items.map((i) => i.mechanism))).slice(0, 6).join(", ")}`);
  }
  lines.push("");

  for (const [fam, items] of Object.entries(byFamily).sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`## ${FAMILY_TITLES[fam] || fam}`, "");
    // one block per unique mechanism, first occurrence wins, but list every source that has it
    const byMech = new Map();
    for (const it of items) {
      const key = it.mechanism.toLowerCase();
      if (!byMech.has(key)) byMech.set(key, { ...it, sources: [it.slug] });
      else byMech.get(key).sources.push(it.slug);
    }
    for (const it of byMech.values()) {
      lines.push(`### \`${it.mechanism}\``);
      lines.push(`Source: [${it.sources.join(", ")}](${it.report})${it.sources.length > 1 ? ` (also in ${it.sources.slice(1).length} other teardown(s))` : ""}`);
      lines.push("");
      lines.push("```" + (it.lang || ""));
      lines.push(it.code);
      lines.push("```");
      lines.push("");
    }
  }

  fs.writeFileSync(OUT_MD, lines.join("\n"), "utf8");
  fs.writeFileSync(
    OUT_JSON,
    JSON.stringify(
      {
        compiledAt: new Date().toISOString(),
        reports: files.length,
        total: all.length,
        transferable: transferable.length,
        snippets: transferable,
        excluded: all.filter((s) => !s.transferable).map((s) => ({ slug: s.slug, mechanism: s.mechanism, lang: s.lang, report: s.report })),
      },
      null,
      2,
    ),
    "utf8",
  );

  const excluded = all.filter((s) => !s.transferable);
  console.log(`snippets: ${transferable.length} transferable of ${all.length} across ${files.length} reports`);
  if (excluded.length) console.log(`  excluded as content/brand-specific: ${excluded.map((s) => `${s.slug}/${s.mechanism}`).join(", ")}`);
  for (const [fam, items] of Object.entries(byFamily).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${String(items.length).padStart(3)}  ${FAMILY_TITLES[fam]}`);
  }
}

main();
