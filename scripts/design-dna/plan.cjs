/**
 * PLAN — one entry point for the whole capability.
 *
 * Two requirements that are really one workflow:
 *   (A) understand a design well enough to rebuild it somewhere else, or blend several into one; and
 *   (B) abstract the design ELEMENTS out of an image (± a description).
 *
 * So: image (± description) → elements; source digests → identity, blended; both → a build plan with the
 * style system, the behaviours, their order and their guards — in ONE document, with the exact commands
 * that produced it, and an explicit list of what none of these instruments can see.
 *
 * Chains the existing tools rather than re-implementing them: image-dna → elements → identity → compose.
 *
 * Usage:
 *   node plan.cjs --image=shot.png [--description="…"] [--sources=digests/a.json,digests/b.json]
 *                 [--intent="…"] [--stack=react] [--out=<dir>] [--name=<slug>]
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { TOOLS, PROJECT, OUTROOT, inProject } = require("./_paths.cjs");

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const IMAGE = arg("image", "");
const DESCRIPTION = arg("description", "");
const INTENT = arg("intent", DESCRIPTION || "untitled");
const STACK = arg("stack", "react");
const SOURCES = (arg("sources", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const NAME = arg("name", "") || INTENT.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "plan";
const OUT = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "plans");
const DIR = path.join(OUT, NAME);

function run(script, args) {
  const res = spawnSync(process.execPath, [path.join(TOOLS, script), ...args], { cwd: PROJECT, stdio: ["ignore", "pipe", "inherit"] });
  if (res.status !== 0) {
    console.error(`plan: ${script} failed`);
    process.exit(1);
  }
  return String(res.stdout || "");
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const exists = (p) => fs.existsSync(p);

function main() {
  if (!IMAGE && !SOURCES.length) {
    console.error('plan: give --image=<shot.png|shot.dna.json> and/or --sources=<digest.json,…>');
    process.exit(1);
  }
  fs.mkdirSync(DIR, { recursive: true });
  const steps = [];
  const sections = [];

  /* ---------------------------------------------- 1. image → measurements → elements */
  let elements = null;
  let elementPlan = "";
  if (IMAGE) {
    let dnaPath = inProject(IMAGE);
    if (/\.png$/i.test(IMAGE)) {
      run("image-dna.cjs", [IMAGE, `--out=${path.relative(PROJECT, path.join(DIR, "measure"))}`]);
      const base = path.basename(IMAGE).replace(/\.png$/i, "");
      dnaPath = path.join(DIR, "measure", `${base}.dna.json`);
      steps.push(`image-dna.cjs ${IMAGE} → measure/${base}.dna.json + overlay`);
    }
    if (!exists(dnaPath)) {
      console.error(`plan: no measurements at ${path.relative(PROJECT, dnaPath)}`);
      process.exit(1);
    }
    const elementOut = path.join(DIR, "elements");
    run("elements.cjs", [path.relative(PROJECT, dnaPath), `--description=${DESCRIPTION}`, `--out=${path.relative(PROJECT, elementOut)}`]);
    const base = path.basename(dnaPath).replace(/\.dna\.json$|\.json$/, "");
    elements = readJson(path.join(elementOut, `${base}.elements.json`));
    elementPlan = fs.readFileSync(path.join(elementOut, `${base}.PLAN.md`), "utf8");
    steps.push(`elements.cjs → elements/${base}.elements.json (${elements.skeleton.length} elements)`);

    sections.push(
      [
        "## 1. The design, as elements (read from the image" + (DESCRIPTION ? " + description" : "") + ")",
        "",
        ...elements.skeleton.map(
          (e, i) => `${i + 1}. **${e.element}** — ${e.job} · ${e.bbox.shareOfHeight}% of the page · confidence ${e.confidence}`,
        ),
        "",
        `Measured: ${elements.measured.viewport} · ground \`${elements.measured.ground}\` · ink \`${elements.measured.ink}\` · ${elements.measured.columns} column(s) · leading ${elements.measured.leading}px · contrast ${elements.measured.contrast.min}–${elements.measured.contrast.max} · ${elements.measured.inkOfContent}% ink${elements.measured.hairlines ? ` · ${elements.measured.hairlines} hairline(s)` : ""}`,
        "",
      ].join("\n"),
    );
  }

  /* ------------------------------------------- 2. sources → identity, blended */
  let blend = null;
  if (SOURCES.length) {
    const idOut = path.join(DIR, "identity");
    const out = run("identity.cjs", [`--extract=${SOURCES.join(",")}`, "--blend", `--intent=${INTENT}`, `--out=${path.relative(PROJECT, idOut)}`]);
    const blendFile = fs.readdirSync(idOut).find((f) => f.endsWith(".blend.json"));
    blend = readJson(path.join(idOut, blendFile));
    steps.push(`identity.cjs --extract=${SOURCES.length} source(s) --blend → identity/${blendFile}`);
    const idMd = fs.readFileSync(path.join(idOut, blendFile.replace(".blend.json", ".IDENTITY.md")), "utf8");
    const owners = idMd.slice(idMd.indexOf("## Owner per axis"), idMd.indexOf("## Clashes"));
    const clashes = idMd.slice(idMd.indexOf("## Clashes"), idMd.indexOf("## The blended system"));
    sections.push(["## 2. The style system (blended from " + SOURCES.length + " sources)", "", owners.trim(), "", clashes.trim(), ""].join("\n"));
    if (out.trim()) steps.push(out.trim().split("\n")[0]);
  } else if (elements) {
    sections.push(
      [
        "## 2. The style system",
        "",
        "No source digests were given, so this plan has no identity layer: the palette and metrics above are the",
        "only style evidence. Add `--sources=<digests>` to blend a real type/colour/layout/motion system from",
        "measured references.",
        "",
      ].join("\n"),
    );
  }

  /* ------------------------------------------- 3. mechanisms → composition */
  let composeReport = "";
  const accepted = elements ? elements.candidates.filter((c) => c.verdict !== "refused by the description") : [];
  const want = accepted.map((c) => c.id).slice(0, 5);
  if (want.length) {
    const compOut = path.join(DIR, "composition");
    run("compose.cjs", [`--want=${want.join(",")}`, `--stack=${STACK}`, `--intent=${INTENT}`, `--out=${path.relative(PROJECT, compOut)}`]);
    const compDir = path.join(compOut, NAME);
    composeReport = exists(path.join(compDir, "REPORT.md")) ? fs.readFileSync(path.join(compDir, "REPORT.md"), "utf8") : "";
    steps.push(`compose.cjs --want=${want.join(",")} → composition/${NAME}/REPORT.md`);
    const order = composeReport.slice(composeReport.indexOf("## Init order"), composeReport.indexOf("## Conflicts"));
    const conflicts = composeReport.slice(composeReport.indexOf("## Conflicts"), composeReport.indexOf("## Guards"));
    const guards = composeReport.slice(composeReport.indexOf("## Guards"), composeReport.indexOf("## What to verify"));
    sections.push(
      [
        "## 3. The behaviours (composed, ordered, guarded)",
        "",
        `Chosen from the elements above${DESCRIPTION ? " and filtered by the description" : ""}: ${want.map((w) => `\`${w}\``).join(", ")}.`,
        elements && elements.candidates.some((c) => c.verdict === "refused by the description")
          ? `Refused by the description: ${elements.candidates.filter((c) => c.verdict === "refused by the description").map((c) => `\`${c.id}\``).join(", ")}.`
          : "",
        "",
        order.trim(),
        "",
        conflicts.trim(),
        "",
        guards.trim(),
        "",
      ]
        .filter((l) => l !== "")
        .join("\n"),
    );
  } else {
    sections.push("## 3. The behaviours\n\nNo mechanism candidates survived (no image, or every candidate was refused by the description).\n");
  }

  /* ------------------------------------------- 4. verification + the honest gaps */
  const verify = composeReport ? composeReport.slice(composeReport.indexOf("## What to verify"), composeReport.indexOf("## Evidence behind the specs")) : "";
  sections.push(
    [
      "## 4. Verify before claiming done",
      "",
      verify.trim() || "- nothing composed, so nothing to verify yet",
      elements ? "- Re-measure the BUILD against the image: `image-dna.cjs build.png --compare=<reference.png>` must return MATCH on margins, columns, type ladder, leading and density." : "",
      elements ? "- Re-measure identity: the build's digest must contain the blended tokens, not approximations." : "",
      "",
      "## 5. What none of these instruments can see",
      "",
      ...(elements ? elements.gaps.map((g) => `- ${g}`) : []),
      "- Component geometry (padding, radius, border, shadow per control), hover/focus/active states and the",
      "  responsive mapping between breakpoints are NOT in a source read or a static image. They need",
      "  `extract.cjs` (a live render) or a CSS state-rule pass — until then a clone is a system, not a pixel copy.",
      "- \"Feels exactly like\" cannot be verified here: static geometry and palette can be compared, motion cannot.",
      "  Exercise the build in a browser.",
      "",
      "## Reproduce this plan",
      "",
      "```sh",
      ...steps.map((s) => `# ${s}`),
      "```",
    ]
      .filter((l) => l !== "")
      .join("\n"),
  );

  const md = [
    `# Build plan — ${INTENT}`,
    "",
    `Inputs: ${IMAGE ? `image \`${IMAGE}\`` : "no image"}${DESCRIPTION ? ` · description "${DESCRIPTION}"` : ""}${SOURCES.length ? ` · ${SOURCES.length} source digest(s)` : ""}`,
    `Stack target: ${STACK}`,
    "",
    "This plan is derived from measurements and specs, not from taste. Every claim below traces to a",
    "measurement or a spec field; the refusal list is part of the design.",
    "",
    ...sections,
  ].join("\n");

  fs.writeFileSync(path.join(DIR, "MASTER-PLAN.md"), md, "utf8");
  console.log(`plan → ${path.relative(PROJECT, path.join(DIR, "MASTER-PLAN.md"))}`);
  console.log(`  elements: ${elements ? elements.skeleton.length : 0} · sources blended: ${SOURCES.length} · mechanisms: ${want.length}`);
  console.log(`  modules: ${[elements && "elements", SOURCES.length && "identity", want.length && "composition"].filter(Boolean).join(" + ")}`);
}

main();
