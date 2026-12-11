/**
 * PIPELINE — one command: ask → constraints → candidates → distilled brief.
 *
 * This is the capability in a single entry point. It runs the finder for the ask, reads the
 * candidates the finder chose, and writes ONE brief holding what a build actually needs: the
 * constraints that were used, the venue mix and its honesty notes, and per candidate the measured
 * stack, typefaces, declared tokens, easings, keyframes, motion parameters and asset inventory —
 * each with the provenance of how that candidate was found.
 *
 * It does not judge quality and it does not write a teardown: that is the model's work under
 * `look-and-feel-transfer`. This supplies the evidence so the judgment starts from facts.
 *
 * Usage:
 *   node scripts/design-dna/pipeline.cjs --ask="<the design need>" [--limit=6] [--kind=website]
 *                                        [--pages=2] [--venues=a,b] [--briefs=<dir>]
 *
 * Output: research/design-dna/briefs/<ask-slug>.md (+ the candidate JSON and digests it used)
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const { TOOLS, PROJECT: ROOT, OUTROOT, inProject } = require("./_paths.cjs");
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const ask = (arg("ask", "") || "").trim();
const limit = arg("limit", "6");
const pages = arg("pages", "1");
const kind = arg("kind", "");
const venues = arg("venues", "");
const BRIEFS = arg("briefs") ? inProject(arg("briefs")) : path.join(OUTROOT, "briefs");

const slugify = (v) =>
  String(v || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "ask";

/** Framework plumbing is not a design token — the same trap the method records as scar 7.12. */
const PLUMBING = /^(--tw-|--wp--|--rk-|--toastify|--brlbs|--swiper|--f-|--bs-)/;
const PLUMBING_VALUES = /^(initial|inherit|unset|none|auto|revert)$/;

function run(script, args) {
  const res = spawnSync(process.execPath, [path.join(__dirname, script), ...args], {
    cwd: ROOT,
    stdio: ["ignore", "inherit", "inherit"],
  });
  return res.status === 0;
}

function declaredTokens(digest) {
  const out = [];
  for (const [name, values] of Object.entries(digest.tokens || {})) {
    if (PLUMBING.test(name)) continue;
    const clean = values.filter((v) => !PLUMBING_VALUES.test(String(v).trim()) && !/^var\(/.test(String(v).trim()));
    if (clean.length) out.push([name, clean.slice(0, 3)]);
  }
  return out.slice(0, 28);
}

function candidateSection(d) {
  const L = [];
  const disc = d.discovery || {};
  L.push(`### ${d.title || d.slug} — ${d.http && d.http.finalUrl ? d.http.finalUrl : d.url}`);
  L.push("");
  L.push(
    `Found via **${disc.foundVia || "?"}**${disc.score != null ? ` (score ${disc.score})` : ""}` +
      (disc.galleryUrl ? ` · gallery: ${disc.galleryUrl}` : "") +
      (disc.galleryTags && disc.galleryTags.length ? ` · gallery tags: ${disc.galleryTags.join(", ")}` : ""),
  );
  if (disc.why && disc.why.length) L.push(`Why it matched: ${disc.why.filter((w) => /match|awarded/.test(w)).join("; ")}`);
  if (disc.conflicts && disc.conflicts.length) L.push(`Conflicts with the ask: ${disc.conflicts.join("; ")}`);
  if (disc.why && disc.why.length) L.push(`> ${disc.why[0]}`);
  L.push("");

  const h = d.http || {};
  L.push(
    `**Served bytes** ${h.status} · ${h.server || ""}${h.cdn ? `/${h.cdn}` : ""} · html ${h.htmlBytes}B · css ${h.cssBytes}B · js ${h.jsBytes}B [SOURCE]`,
  );
  L.push("");
  L.push(`**Stack (presence in fetched bytes — confirm use before repeating it):** ${d.libs && d.libs.length ? d.libs.join(", ") : "none fingerprinted"}`);
  const three = Object.entries((d.engine && d.engine.threeSignals) || {}).slice(0, 6);
  if (three.length) L.push(`WebGL signals: ${three.map(([k, v]) => `${k}×${v}`).join(", ")}`);
  const scroll = Object.entries((d.engine && d.engine.scrollSignals) || {}).slice(0, 6);
  if (scroll.length) L.push(`Scroll/RAF signals: ${scroll.map(([k, v]) => `${k}×${v}`).join(", ")}`);
  L.push("");

  const fams = (d.fonts && d.fonts.families) || [];
  const faces = ((d.fonts && d.fonts.faces) || []).slice(0, 8);
  if (fams.length) {
    L.push(`**Typefaces:** ${fams.join(", ")}`);
    for (const f of faces) L.push(`- \`${f.family}\` weight ${f.weight || "?"} ${f.style || ""} ${f.src && f.src[0] ? `— ${String(f.src[0]).split("/").pop()}` : ""}`.trim());
  } else {
    L.push("**Typefaces:** none declared in the fetched CSS (system stack or type loaded elsewhere) — [UNOBSERVED]");
  }
  const sizes = ((d.type && d.type.sizes) || []).slice(0, 16);
  if (sizes.length) L.push(`Scale: ${sizes.map((s) => s.replace(/^font-size:\s*/, "")).join(" · ")}`);
  L.push("");

  const toks = declaredTokens(d);
  L.push(toks.length ? `**Declared tokens (${toks.length}):**` : "**Declared tokens:** none that are not framework plumbing");
  for (const [name, values] of toks) L.push(`- \`${name}\`: ${values.join(" | ")}`);
  const colours = ((d.colours || []) || []).slice(0, 10).map((c) => `${c.value}×${c.count}`);
  if (colours.length) L.push(`Colour literals by frequency: ${colours.join(", ")}`);
  L.push("");

  const m = d.motion || {};
  if ((m.easings || []).length) L.push(`Easings: ${m.easings.slice(0, 10).join(" · ")}`);
  if ((m.durations || []).length) L.push(`Durations: ${m.durations.slice(0, 10).map((s) => s.replace(/^[a-z-]+:\s*/i, "")).join(" · ")}`);
  if ((m.keyframes || []).length) {
    L.push("Keyframes:");
    for (const k of m.keyframes.slice(0, 5)) L.push(`- \`${k.name}\`: ${k.body.slice(0, 160)}`);
  }
  const cfg = m.motionConfig || {};
  for (const [key, values] of Object.entries(cfg)) {
    if (Array.isArray(values) && values.length) L.push(`Motion config \`${key}\`: ${values.slice(0, 4).join(" · ")}`);
  }
  const gsap = (d.engine && d.engine.gsapSamples) || [];
  if (gsap.length) {
    L.push("GSAP/site calls found verbatim:");
    for (const g of gsap.slice(0, 5)) L.push(`- \`${g.slice(0, 190)}\``);
  }
  L.push("");

  const grids = ((d.layout && d.layout.grids) || []).slice(0, 5);
  if (grids.length) L.push(`Grids: ${grids.join(" · ")}`);
  const pads = ((d.layout && d.layout.blendAndFilters) || []).slice(0, 6);
  if (pads.length) L.push(`Surface treatments: ${pads.join(" · ")}`);
  const counts = (d.assets && d.assets.counts) || {};
  if (Object.keys(counts).length) {
    L.push(`Assets: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    const models = (((d.assets || {}).byKind || {}).model3d) || [];
    if (models.length) L.push(`3D models: ${models.slice(0, 4).join(", ")}`);
  }
  L.push("");
  L.push(
    `**Gaps:** this is a level-1 read of shipped bytes. Computed styles, scroll behaviour, GPU output, video and sound are [UNOBSERVED] — run \`extract.cjs\` from a desktop session to measure them.`,
  );
  L.push("");
  return L;
}

function main() {
  if (!ask) {
    console.error('pipeline: --ask="..." is required (the design need, in your own words)');
    process.exit(1);
  }
  const slug = slugify(ask);
  console.log(`\n=== 1/2  finding candidates ===\n`);
  const findArgs = [`--ask=${ask}`, `--limit=${limit}`, `--pages=${pages}`];
  if (kind) findArgs.push(`--kind=${kind}`);
  if (venues) findArgs.push(`--venues=${venues}`);
  if (!run("find.cjs", findArgs)) {
    console.error("pipeline: candidate discovery failed");
    process.exit(1);
  }
  const candidateFile = path.join(OUTROOT, "candidates", `${slug}.json`);
  if (!fs.existsSync(candidateFile)) {
    console.error(`pipeline: expected ${path.relative(ROOT, candidateFile)} — did the ask slug change?`);
    process.exit(1);
  }
  const shortlist = JSON.parse(fs.readFileSync(candidateFile, "utf8"));

  console.log(`\n=== 2/2  reading the candidates it chose ===\n`);
  run("read.cjs", [`--from=${path.relative(ROOT, candidateFile)}`, "--concurrency=2"]);

  const digestDir = path.join(OUTROOT, "digests");
  const digests = [];
  for (const c of shortlist.shortlist || []) {
    const url = c.siteUrl || c.url || "";
    if (!/^https?:/i.test(url)) continue;
    const guess = fs
      .readdirSync(digestDir)
      .map((f) => f.replace(/\.json$/, ""))
      .find((s) => s !== "_read" && fs.readFileSync(path.join(digestDir, `${s}.json`), "utf8").includes(`"${url}"`));
    if (guess) digests.push(JSON.parse(fs.readFileSync(path.join(digestDir, `${guess}.json`), "utf8")));
  }

  const L = [];
  L.push(`# Design brief — ${ask}`);
  L.push("");
  L.push(`Generated ${new Date().toISOString()} by \`scripts/design-dna/pipeline.cjs\` (find → read).`);
  L.push("");
  L.push("This is EVIDENCE, not a verdict. A gallery listing is a lead; a `libs` entry is presence in the fetched bytes, not proof of use. Judge and re-measure before committing to a mechanism.");
  L.push("");
  L.push(`## Constraints read from the ask`);
  L.push("");
  L.push(`- **Artefact kind:** ${(shortlist.kinds || []).join(", ")} — venues were chosen for that kind, not for a house default.`);
  for (const c of shortlist.constraints || []) L.push(`- \`${c.id}\` → [${c.tags.join(", ")}] — ${c.why}${c.matchedWords && c.matchedWords.length ? ` (matched: ${c.matchedWords.join(", ")})` : ""}`);
  if ((shortlist.exclusions || []).length) {
    L.push("");
    L.push(`**Excluded by the ask** (scored against, so the shortlist is not full of what was ruled out):`);
    for (const e of shortlist.exclusions) L.push(`- ${e.tags.join(" / ")} — ${e.why}`);
  }
  L.push("");
  L.push(`## Where it looked`);
  L.push("");
  L.push(`| Venue | Candidates found | Note |`);
  L.push(`|---|---|---|`);
  for (const v of shortlist.venuesConsulted || []) L.push(`| ${v.venue} | ${v.found} | ${(v.notes && v.notes[0]) || "ok"} |`);
  L.push("");
  L.push(`Shortlist spread: ${Object.entries(shortlist.venueMix || {}).map(([k, n]) => `${k} ${n}`).join(", ")} across ${shortlist.distinctHosts} distinct hosts.`);
  if (shortlist.diversityWarning) L.push(`**Diversity warning:** ${shortlist.diversityWarning}`);
  L.push("");
  L.push(`## The shortlist`);
  L.push("");
  L.push(`| # | Candidate | Site | Gallery tags | Score |`);
  L.push(`|---|---|---|---|---|`);
  for (const c of shortlist.shortlist || []) L.push(`| ${c.rank} | ${c.title} | ${c.siteUrl || "_(unresolved — gallery page is not a source)_"} | ${(c.tags || []).join(", ")} | ${c.score} |`);
  L.push("");
  L.push(`## What each candidate measures`);
  L.push("");
  if (!digests.length) L.push("_No candidate could be read (all unresolved or unreachable)._");
  for (const d of digests) L.push(...candidateSection(d));

  // Say what could NOT be distilled. A candidate that failed to fetch, or that never resolved off the
  // gallery page, must not look like one that was read and found empty.
  const readResults = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(digestDir, "_read.json"), "utf8")).results || [];
    } catch {
      return [];
    }
  })();
  const host = (u) => {
    try {
      return new URL(u).host.replace(/^www\./, "");
    } catch {
      return "";
    }
  };
  const readHosts = new Set(digests.map((d) => host((d.http && d.http.finalUrl) || d.url)).filter(Boolean));
  const notDistilled = [];
  for (const c of shortlist.shortlist || []) {
    const url = c.siteUrl || c.url || "";
    if (!/^https?:/i.test(url)) {
      notDistilled.push({ title: c.title, url: "(none)", reason: "never resolved off the gallery page — a listing is a lead, not a source" });
      continue;
    }
    if (readHosts.has(host(url))) continue;
    const failure = readResults.find((r) => r.url && host(r.url) === host(url) && r.ok === false);
    notDistilled.push({ title: c.title, url, reason: failure ? `read failed: ${failure.error}` : "read produced no digest" });
  }
  if (notDistilled.length) {
    L.push(`### Not distilled (${notDistilled.length})`);
    L.push("");
    for (const n of notDistilled) L.push(`- **${n.title}** — ${n.url} — ${n.reason}`);
    L.push("");
    L.push(`A failed read is a gap in this brief, not a fact about the site: retry it, open it by hand, or run \`extract.cjs\` from a desktop session.`);
    L.push("");
  }

  L.push("---");
  L.push("");
  L.push(`## Next step`);
  L.push("");
  L.push(`1. Reject the candidates that do not serve the ask — say which and why (the shortlist is ranked by venue tags, not by judgment).`);
  L.push(`2. Write one teardown per surviving candidate under the \`look-and-feel-transfer\` skill / TEMPLATE.md contract, using the digest values above.`);
  L.push(`3. Where a fact is unobserved, either run \`extract.cjs\` from a desktop session or say so — do not fill the gap with prose.`);

  fs.mkdirSync(BRIEFS, { recursive: true });
  const out = path.join(BRIEFS, `${slug}.md`);
  fs.writeFileSync(out, L.join("\n"), "utf8");
  console.log(`\nbrief → ${path.relative(ROOT, out)}  (${digests.length} candidate(s) distilled, ${(shortlist.venuesConsulted || []).length} venue(s) consulted)`);
}

main();
