/**
 * VERIFY-INTEGRATION — does CLASP actually work with this capability, or does it only sit in the repo?
 *
 * Runs the app's OWN compiled modules against the exact commands and skill files this capability
 * documents:
 *   1. the shell classifier (`classifyCommand`) — a command that comes back risky/blocked stalls an
 *      unattended run, and a command that escapes the project root is refused outright;
 *   2. the shell timeout (`deriveTimeoutSeconds`) — a network-bound pipeline killed at the default
 *      budget is a silent failure;
 *   3. the context compiler's skills index (`listSkills` + `renderSkillIndex`) — if the skills are not
 *      in the served block, the model never learns they exist.
 *
 * Usage: node scripts/design-dna/verify-integration.cjs
 * Exits non-zero when a documented command would not run unattended.
 */
const path = require("path");
const fs = require("fs");

const { APP_ROOT: ROOT } = require("./_paths.cjs");

/** Every command the skills and corpus tell a model to run. Keep in sync with instruments.md. */
const COMMANDS = [
  ["pipeline (ask → candidates → brief)", 'node scripts/design-dna/pipeline.cjs --ask="warm editorial e-commerce for a ceramics studio, no webgl"'],
  ["find candidates", 'node scripts/design-dna/find.cjs --ask="dark cinematic portfolio, webgl" --limit=6'],
  ["find, non-website kind", 'node scripts/design-dna/find.cjs --ask="low-poly modular 3d models of furniture, glb" --kind=asset-3d'],
  ["read a finder shortlist", "node scripts/design-dna/read.cjs --from=research/design-dna/candidates/x.json"],
  ["read explicit URLs", "node scripts/design-dna/read.cjs --urls=https://a.example/,https://b.example/"],
  ["measure a screenshot", "node scripts/design-dna/image-dna.cjs research/design-dna/shots/shot.png"],
  ["compare build vs reference", "node scripts/design-dna/image-dna.cjs build.png --compare=reference.png"],
  ["screenshot diagnostic", "node scripts/design-dna/image-dna.cjs shot.png --debug-rows=280,360"],
  ["regression fixture", "node scripts/design-dna/make-test-fixture.cjs"],
  ["gallery metadata", "node scripts/design-dna/mine-awwwards.cjs"],
  ["compile snippets", "node scripts/design-dna/build-snippets.cjs"],
  ["verify skills", "node scripts/design-dna/verify-skills.cjs"],
  ["level-2 live render (electron)", "node_modules/.bin/electron scripts/design-dna/extract.cjs --manifest=scripts/design-dna/sites.json --out=research/design-dna/raw --only=edolus"],
];

function load(rel) {
  const file = path.join(ROOT, "dist", rel);
  if (!fs.existsSync(file)) return null;
  return require(file);
}

function main() {
  const shell = load("core/tools/shell.js");
  const skills = load("core/context/skills.js");
  if (!shell || !skills) {
    console.log('SKIP: dist is missing or stale — run "npm run build" (or "npx tsc") first.');
    process.exit(0);
  }

  let failures = 0;
  console.log("## 1. Shell classification (would CLASP run it unattended?)\n");
  for (const [label, cmd] of COMMANDS) {
    const res = shell.classifyCommand(cmd, ROOT);
    const ok = res.level === "safe";
    if (!ok) failures += 1;
    console.log(`${ok ? "ok  " : "RISK"} ${label.padEnd(38)} → ${res.level}${res.reason ? ` (${res.reason})` : ""}`);
    const timeout = shell.deriveTimeoutSeconds ? shell.deriveTimeoutSeconds(cmd) : null;
    const background = /pipeline|find\.cjs|read\.cjs|mine-awwwards|extract\.cjs/.test(cmd);
    const note = timeout !== null ? `timeout ${timeout}s` : "no timeout derived";
    console.log(`      ${note}${background && timeout !== null && timeout < 60 ? "  ← network-bound; may need run_in_background or a raised budget" : ""}`);
  }

  console.log("\n## 2. Skills index served to the model (the ## SKILLS block)\n");
  const roots = skills.skillRoots(ROOT);
  const listed = skills.listSkills(roots);
  const block = skills.renderSkillIndex(listed);
  const expected = ["look-and-feel-transfer", "candidate-discovery", "asset-sourcing"];
  for (const name of expected) {
    const found = listed.find((s) => s.name === name);
    const inBlock = block.includes(`- ${name} —`);
    const ok = !!found && inBlock;
    if (!ok) failures += 1;
    console.log(`${ok ? "ok  " : "MISS"} ${name.padEnd(24)} ${found ? `[${found.location}] "${found.description}"` : "NOT LISTED"}`);
  }
  const refs = expected.map((n) => {
    const found = listed.find((s) => s.name === n);
    if (!found) return `${n}: ?`;
    const loaded = skills.loadSkill(found.path);
    return `${n}: ${loaded ? loaded.references.join(", ") : "unreadable"}`;
  });
  console.log(`\nReference files discoverable by skill_load:\n  ${refs.join("\n  ")}`);

  console.log("\n## 3. Does the compiler actually serve the block?\n");
  const compilerSrc = fs.readFileSync(path.join(ROOT, "src/core/context/compiler.ts"), "utf8");
  const serves = /renderSkillIndex\(skills\)/.test(compilerSrc) && /push\("skills"/.test(compilerSrc);
  if (!serves) failures += 1;
  console.log(`${serves ? "ok  " : "MISS"} compiler.ts pushes renderSkillIndex into the compiled context`);

  console.log(`\n${failures ? `${failures} problem(s) found` : "no integration problems found — every documented command is safe to run and the skills are served"}`);
  process.exit(failures ? 1 : 0);
}

main();
