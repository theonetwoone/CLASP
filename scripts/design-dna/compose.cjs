/**
 * COMPOSE — turn mechanism SPECS into an implementable, combinable plan.
 *
 * The gap this closes: a snippet library gives you instance code that works in the source's DOM with
 * the source's library versions on the source's subject. Implementing "in any other or combined way"
 * needs the contract underneath: what the mechanism is, the invariant that makes it read correctly,
 * its parameters, what must exist for it to run, what it fights with, when it is the wrong answer,
 * and a portable implementation. Those are the specs in `mechanisms.json`; this tool selects them,
 * resolves their conflicts and ordering, injects the cross-cutting guards, and emits a scaffold the
 * implementer fills from the portable blocks — plus the report that justifies every decision.
 *
 * Usage:
 *   node compose.cjs --validate                 # spec integrity (schema + every referenced id exists)
 *   node compose.cjs --list [--family=scroll]   # what is available
 *   node compose.cjs --doc=line-mask-reveal     # one spec, rendered
 *   node compose.cjs --want=line-mask-reveal,smooth-scroll-lenis --stack=vanilla --intent="quiet editorial portfolio"
 *
 * Output: <project>/.clasp/design-dna/compositions/<slug>/{index.html,styles.css,main.js,REPORT.md,PORTABLE.md}
 */
const fs = require("fs");
const path = require("path");
const { TOOLS, PROJECT, OUTROOT, inProject } = require("./_paths.cjs");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const has = (n) => process.argv.includes(`--${n}`);
const SPEC_FILE = path.join(TOOLS, "mechanisms.json");

const REQUIRED = ["id", "name", "family", "perceived", "invariant", "parameters", "requires", "composesWith", "conflictsWith", "avoidWhen", "portable", "evidence", "verify", "guards"];

/** Init order that respects the real dependencies (scroll smoothing before anything reading scroll). */
const FAMILY_ORDER = { tokens: 0, layout: 1, surface: 2, text: 3, cursor: 4, media: 5, scroll: 6, transition: 9 };

/**
 * Ordering is a DEPENDENCY question, not a family question: a text reveal that measures the page must
 * initialise after the thing that owns the scroll position. `initAfter` in the specs carries that.
 */
function orderMechanisms(chosen) {
  const present = new Set(chosen.map((m) => m.id));
  const pending = chosen.slice().sort((a, b) => (FAMILY_ORDER[a.family] ?? 5) - (FAMILY_ORDER[b.family] ?? 5));
  const out = [];
  const placed = new Set();
  let guard = 0;
  while (pending.length && guard < 200) {
    guard += 1;
    const ready = pending.findIndex((m) => (m.initAfter || []).filter((d) => present.has(d) && !placed.has(d)).length === 0);
    if (ready < 0) break; // a cycle: leave the rest in family order rather than looping
    out.push(pending[ready]);
    placed.add(pending[ready].id);
    pending.splice(ready, 1);
  }
  return out.concat(pending);
}

function load() {
  const catalogue = JSON.parse(fs.readFileSync(SPEC_FILE, "utf8"));
  return { catalogue, byId: new Map(catalogue.mechanisms.map((m) => [m.id, m])) };
}

/** Spec integrity: the abstraction layer is only usable if every spec is complete and every id resolves. */
function validate() {
  const { catalogue, byId } = load();
  let problems = 0;
  for (const m of catalogue.mechanisms) {
    for (const field of REQUIRED) {
      if (m[field] === undefined || (Array.isArray(m[field]) && m[field].length === 0 && field !== "conflictsWith" && field !== "composesWith")) {
        console.log(`MISSING ${m.id}.${field}`);
        problems += 1;
      }
    }
    for (const id of m.composesWith || []) {
      if (!byId.has(id) && !id.includes(" ")) {
        console.log(`DANGLING ${m.id}.composesWith → ${id}`);
        problems += 1;
      }
    }
    for (const c of m.conflictsWith || []) {
      if (!byId.has(c.id)) {
        console.log(`DANGLING ${m.id}.conflictsWith → ${c.id}`);
        problems += 1;
      }
      // A conflict without a resolution is a dead end for an implementer.
      if (byId.has(c.id) && !byId.get(c.id).conflictsWith.some((x) => x.id === m.id)) {
        console.log(`ASYMMETRIC ${m.id} → ${c.id} (the other spec does not list it back)`);
        problems += 1;
      }
    }
    if (!m.portable || !m.portable.vanilla || !m.portable.react) {
      console.log(`INCOMPLETE ${m.id}.portable (needs both vanilla and react)`);
      problems += 1;
    }
    if (!(m.parameters || []).every((p) => p.name && p.default !== undefined && p.effect)) {
      console.log(`PARAM ${m.id}: every parameter needs name, default and effect`);
      problems += 1;
    }
  }
  console.log(`\n${catalogue.mechanisms.length} specs checked — ${problems ? problems + " problem(s)" : "clean"}`);
  process.exit(problems ? 1 : 0);
}

function list(family) {
  const { catalogue } = load();
  for (const m of catalogue.mechanisms.filter((x) => !family || x.family === family)) {
    console.log(`\n${m.id}  [${m.family}]  ${m.name}`);
    console.log(`  ${m.perceived}`);
    console.log(`  invariant: ${m.invariant}`);
    console.log(`  parameters: ${m.parameters.map((p) => `${p.name}=${p.default}`).join(", ")}`);
    console.log(`  avoids: ${m.avoidWhen[0]}`);
  }
}

function doc(id) {
  const { byId } = load();
  const m = byId.get(id);
  if (!m) {
    console.error(`no mechanism "${id}" — try --list`);
    process.exit(1);
  }
  console.log(`# ${m.name} (${m.id}) [${m.family}]\n`);
  console.log(`PERCEIVED: ${m.perceived}\n`);
  console.log(`INVARIANT: ${m.invariant}\n`);
  console.log("PARAMETERS");
  for (const p of m.parameters) console.log(`  ${p.name} = ${p.default}  (${p.range}) — ${p.effect}`);
  console.log(`\nREQUIRES: ${m.requires}`);
  console.log(`COMPOSES WITH: ${(m.composesWith || []).join(", ")}`);
  for (const c of m.conflictsWith || []) console.log(`CONFLICTS: ${c.id} — ${c.why} → resolve: ${c.resolve}`);
  console.log("AVOID WHEN");
  for (const a of m.avoidWhen) console.log(`  - ${a}`);
  console.log(`\nPORTABLE (vanilla)\n${m.portable.vanilla}\n\nPORTABLE (react)\n${m.portable.react}`);
  console.log("\nVERIFY");
  for (const v of m.verify) console.log(`  - ${v}`);
  console.log("\nGUARDS");
  for (const g of m.guards) console.log(`  - ${g}`);
  console.log("\nEVIDENCE");
  for (const e of m.evidence) console.log(`  - ${e.source}: ${e.where}`);
}

/** Which mechanisms must exist alongside this one for its composition notes to be satisfiable. */
function companions(m, wanted) {
  const out = [];
  for (const note of m.composesWith || []) {
    const first = String(note).split(" ")[0];
    if (first.includes("(") || first.includes("/")) continue; // prose note, not an id
    out.push({ id: first, note });
  }
  return out.filter((c) => wanted.has(c.id));
}

function compose() {
  const { byId, catalogue } = load();
  const want = (arg("want", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const stack = arg("stack", "vanilla");
  const intent = arg("intent", "(no intent stated)");
  if (!want.length) {
    console.error('compose: --want=<id,id> is required (see --list). Example: --want=line-mask-reveal,smooth-scroll-lenis');
    process.exit(1);
  }
  const missing = want.filter((id) => !byId.has(id));
  if (missing.length) {
    console.error(`compose: unknown mechanism(s): ${missing.join(", ")} — run --list for the catalogue`);
    process.exit(1);
  }

  const chosen = want.map((id) => byId.get(id));
  const wanted = new Set(want);

  // --- conflicts: either resolved in the spec, or this composition is refused with the reason.
  const blocking = [];
  const resolutions = [];
  for (const m of chosen) {
    for (const c of m.conflictsWith || []) {
      if (!wanted.has(c.id)) continue;
      resolutions.push({ pair: [m.id, c.id], why: c.why, resolve: c.resolve });
      if (!c.resolve) blocking.push(`${m.id} × ${c.id}: ${c.why}`);
    }
  }
  if (blocking.length) {
    console.error("compose: REFUSED — these mechanisms cannot be combined without a resolution:");
    for (const b of blocking) console.error(`  - ${b}`);
    process.exit(1);
  }

  // --- guards: dedupe the cross-cutting obligations across the chosen mechanisms.
  const guardSet = new Map();
  for (const m of chosen) for (const g of m.guards) guardSet.set(g.toLowerCase().slice(0, 40), { guard: g, from: m.id });

  // --- init order: dependency order (initAfter), then family order among independents.
  const ordered = orderMechanisms(chosen);

  // --- CSS variable block from the declared parameters. Every parameter becomes a named token, so the
  // composition's numbers are visible and overridable in one place — including parameters the source
  // expressed as JS options (they get a derived --<mechanism>-<param> name).
  const varLines = [":root {"];
  for (const m of chosen) {
    varLines.push(`  /* ---- ${m.id} ---- */`);
    for (const p of m.parameters) {
      const name = /^--/.test(p.name) ? p.name : `--${m.id}-${String(p.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
      const value = String(p.default);
      if (value.length <= 48 && !/[\n]/.test(value)) {
        varLines.push(`  /* ${p.effect} */`);
        varLines.push(`  ${name}: ${value};`);
      } else {
        varLines.push(`  /* ${name}: ${value} — ${p.effect} */`);
      }
    }
  }
  varLines.push("}");

  const slug = arg("name", "") || (intent !== "(no intent stated)" ? intent : want.join("-")).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
  const root = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "compositions");
  const dir = path.join(root, slug || "composition");
  fs.mkdirSync(dir, { recursive: true });

  const styles = [
    "/* Composition: " + slug + " */",
    "/* Tokens first — every mechanism consumes these. */",
    "*,*::before,*::after{box-sizing:border-box}",
    "html{-webkit-text-size-adjust:100%}",
    varLines.join("\n"),
    "",
    "/* Cross-cutting guards (injected from the specs) */",
    "@media (prefers-reduced-motion: reduce) {",
    "  *,*::before,*::after{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important;scroll-behavior:auto !important}",
    "}",
    "",
    "/* Per-mechanism CSS: take the portable block from PORTABLE.md, then delete this note. */",
    ...ordered.map((m) => `/* [[${m.id}]] ${m.name} — see PORTABLE.md */`),
  ].join("\n");

  const main = [
    "/* Composition: " + slug + " */",
    "/* Init order follows the dependency order, not the order you listed the mechanisms in. */",
    "const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;",
    "const FINE_POINTER = matchMedia('(pointer: fine)').matches;",
    "",
    ...ordered.map((m, i) => `/* [[${m.id}]] ${m.name} — ${m.perceived} */\n// STEP ${i + 1}: paste the portable (${stack}) block from PORTABLE.md here.`),
    "",
    "/* Guards checked at runtime, from the specs: */",
    ...Array.from(guardSet.values()).map((g) => `// - ${g.from}: ${g.guard}`),
  ].join("\n");

  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${slug}</title>`,
    '  <link rel="stylesheet" href="./styles.css">',
    "</head>",
    "<body>",
    ...ordered.map((m) => `  <!-- [[${m.id}]] ${m.name}: expected structure — ${m.requires} -->`),
    '  <script src="./main.js" type="module"></script>',
    "</body>",
    "</html>",
  ].join("\n");

  const portable = [
    "# Portable implementations (from the specs)",
    "",
    "These are the SPEC implementations, written to be dropped into your own structure — not the source",
    "site's instance code, which is only evidence (see each spec's `evidence`).",
    "",
    ...ordered.flatMap((m) => [
      `## ${m.name} — \`${m.id}\``,
      "",
      `Invariant: ${m.invariant}`,
      "",
      "```js",
      m.portable.vanilla,
      "```",
      "",
      "React shape:",
      "",
      "```jsx",
      m.portable.react,
      "```",
      "",
      `Guards: ${m.guards.join(" · ")}`,
      "",
      `Verify: ${m.verify.join(" · ")}`,
      "",
    ]),
  ].join("\n");

  const report = [
    `# Composition — ${intent}`,
    "",
    `Stack: **${stack}** · ${chosen.length} mechanism(s) · generated by \`compose.cjs\` from \`mechanisms.json\`.`,
    "",
    "## What each mechanism contributes",
    "",
    ...ordered.flatMap((m) => [
      `### ${m.name} \`${m.id}\` [${m.family}]`,
      `- perceived: ${m.perceived}`,
      `- invariant: ${m.invariant}`,
      `- requires: ${m.requires}`,
      `- parameters: ${m.parameters.map((p) => `${p.name}=${p.default}`).join(", ")}`,
      `- not appropriate when: ${m.avoidWhen.join("; ")}`,
      "",
    ]),
    "## Init order (dependency order, not your list order)",
    "",
    ...ordered.map((m, i) => {
      const deps = (m.initAfter || []).filter((d) => wanted.has(d));
      return `${i + 1}. \`${m.id}\` — ${m.family}${deps.length ? ` (must init after: ${deps.join(", ")})` : ""}`;
    }),
    "",
    "Why this order: mechanisms that measure or trigger on the page must initialise after the mechanism",
    "that owns the scroll position. Where a mechanism declares `initAfter`, that dependency wins over",
    "family order; the rest fall back to family order (tokens → layout → surface → text → cursor →",
    "media → scroll → transition).",
    "",
    "## Conflicts detected",
    "",
    ...(resolutions.length
      ? resolutions.map((r) => `- **${r.pair[0]} × ${r.pair[1]}** — ${r.why}\n  - resolution: ${r.resolve}`)
      : ["- none among the chosen mechanisms"]),
    "",
    "## Guards injected",
    "",
    ...Array.from(guardSet.values()).map((g) => `- ${g.guard}  _(from ${g.from})_`),
    "",
    "## What to verify before claiming done",
    "",
    ...ordered.flatMap((m) => m.verify.map((v) => `- ${m.id}: ${v}`)),
    "",
    "## Evidence behind the specs",
    "",
    ...ordered.flatMap((m) => m.evidence.map((e) => `- ${m.id} ← ${e.source}: ${e.where}`)),
    "",
    "## Files",
    "",
    "- `index.html` — the expected structure per mechanism",
    "- `styles.css` — tokens from the specs' parameter defaults + reduced-motion guard",
    "- `main.js` — init order + runtime guards",
    "- `PORTABLE.md` — the portable implementation of each mechanism to paste in",
  ].join("\n");

  fs.writeFileSync(path.join(dir, "index.html"), html, "utf8");
  fs.writeFileSync(path.join(dir, "styles.css"), styles, "utf8");
  fs.writeFileSync(path.join(dir, "main.js"), main, "utf8");
  fs.writeFileSync(path.join(dir, "PORTABLE.md"), portable, "utf8");
  fs.writeFileSync(path.join(dir, "REPORT.md"), report, "utf8");

  console.log(`composed ${chosen.length} mechanism(s) → ${path.relative(PROJECT, dir)}`);
  console.log(`  order: ${ordered.map((m) => m.id).join(" → ")}`);
  if (resolutions.length) console.log(`  conflicts resolved: ${resolutions.map((r) => r.pair.join("×")).join(", ")}`);
  console.log(`  guards: ${guardSet.size}`);
  console.log(`  read ${path.join(path.relative(PROJECT, dir), "REPORT.md")} before writing any code`);
}

if (has("validate")) validate();
else if (has("list")) list(arg("family", ""));
else if (arg("doc", "")) doc(arg("doc"));
else compose();
