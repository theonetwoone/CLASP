// Native discovery, prompt disclosure and reference access from an unrelated
// project. Offline; use after npm run build. Optional --report=<absolute/path>.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const app = path.resolve(__dirname, "..");
const compiled = relative => require(path.join(app, "dist", "core", relative));
const { Registry } = compiled("tools/registry.js");
const { registerSkillTools } = compiled("tools/skills.js");
const { CheckpointStore } = compiled("tools/checkpoints.js");
const { compileContext } = compiled("context/compiler.js");
const { CapsuleStore } = compiled("memory/store.js");
const { loadConfig } = compiled("config.js");
const { listSkills, skillRoots, parseSkillMd, renderSkillIndex, loadSkill, builtinSkillsDir, saveSkill } = compiled("context/skills.js");
const { resolveWithin } = compiled("tools/fs.js");

async function main() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-visual-skills-"));
  const oldHome = process.env.CLASP_HOME;
  const oldBuiltin = process.env.CLASP_BUILTIN_SKILLS;
  const checks = [];
  const check = (name, verify) => { verify(); checks.push({ name, ok: true }); };
  const assetHashes = {};
  try {
    process.env.CLASP_HOME = path.join(fixture, "home");
    process.env.CLASP_BUILTIN_SKILLS = path.join(app, "assets", "skills");
    const root = path.join(fixture, "website");
    fs.mkdirSync(root);
    const registry = new Registry();
    registerSkillTools(registry);
    const ctx = { root, runId: "visual-skills-check", approval: async () => "allow", checkpoints: new CheckpointStore(root) };
    const skills = listSkills(skillRoots(root));
    const index = renderSkillIndex(skills);
    const compiledPrompt = compileContext({ root, task: "Build an interactive website with animated dashboard charts and scroll effects", store: new CapsuleStore(root), config: loadConfig(root) }).systemPrompt;
    const newNames = ["animata-components", "motion-animation"];
    for (const name of newNames) {
      const summary = skills.find(row => row.name === name);
      check(`${name}: builtin discovery`, () => {
        assert.ok(summary);
        assert.equal(summary.location, "builtin");
        assert.ok(summary.description.length > 0 && summary.description.length <= 60);
      });
      const skill = loadSkill(summary.path);
      const parsed = parseSkillMd(skill.raw);
      check(`${name}: native parser and on-demand prompt`, () => {
        assert.equal(parsed.name, name);
        assert.ok(skill.references.length >= 3);
        assert.ok(index.includes(`- ${name} — ${summary.description} [builtin]`));
        assert.ok(compiledPrompt.includes(`- ${name} — ${summary.description} [builtin]`));
        assert.ok(!compiledPrompt.includes(parsed.body));
        assert.ok(!index.includes(parsed.body));
        assert.ok(compiledPrompt.includes("capability_open skills"));
      });
      const loaded = await registry.dispatch("skill_load", { name }, ctx);
      check(`${name}: live tool loads instructions`, () => {
        assert.equal(loaded.ok, true, loaded.error);
        assert.equal(loaded.data.location, "builtin");
        assert.ok(loaded.output.includes(skill.raw));
        assert.ok(loaded.output.length <= 3500);
        assert.deepEqual(loaded.data.references, skill.references);
      });
      for (const file of ["SKILL.md", ...skill.references]) {
        const bytes = fs.readFileSync(path.join(summary.path, file));
        assetHashes[`${name}/${file}`] = crypto.createHash("sha256").update(bytes).digest("hex");
        if (file === "SKILL.md") continue;
        const res = await registry.dispatch("skill_load", { name, reference: file }, ctx);
        check(`${name}/${file}: reference outside project is fully readable`, () => {
          assert.throws(() => resolveWithin(root, path.join(summary.path, file)), /escapes/);
          assert.equal(res.ok, true, res.error);
          assert.equal(res.output, bytes.toString("utf8"));
          assert.equal(res.data.reference, file);
          // Fits the existing conservative local tool-result character window.
          assert.ok(res.output.length <= 3500);
        });
      }
    }
    for (const reference of ["../motion-animation/SKILL.md", "..\\motion-animation\\SKILL.md", "C:\\Windows\\win.ini", "missing.md", "SKILL.md", "", 42]) {
      const res = await registry.dispatch("skill_load", { name: "animata-components", reference }, ctx);
      check(`reference rejects ${JSON.stringify(reference)}`, () => assert.equal(res.ok, false));
    }
    const overrides = path.join(root, ".clasp", "skills");
    const folder = saveSkill(overrides, "animata-components", "Project override", "Project-specific procedure");
    fs.writeFileSync(path.join(folder, "local.md"), "Only the winning project's reference");
    const local = await registry.dispatch("skill_load", { name: "animata-components", reference: "local.md" }, ctx);
    const shadowed = await registry.dispatch("skill_load", { name: "animata-components", reference: "graphs.md" }, ctx);
    check("references follow project override precedence", () => {
      assert.equal(local.ok, true, local.error);
      assert.equal(local.data.location, "project");
      // Registry may append previously recorded operational observations.
      assert.ok(local.output.startsWith("Only the winning project's reference"));
      assert.equal(shadowed.ok, false);
    });
    fs.writeFileSync(path.join(folder, ".env"), "VISUAL_SKILL_TEST_TOKEN=fixture-only");
    const secret = await registry.dispatch("skill_load", { name: "animata-components", reference: ".env" }, ctx);
    check("reference access preserves secret-file refusal", () => assert.equal(secret.ok, false));
    const outside = path.join(fixture, "outside.md");
    fs.writeFileSync(outside, "Not a skill reference");
    const linkSkill = path.join(overrides, "nested-check");
    saveSkill(overrides, "nested-check", "Fixture", "Fixture procedure");
    fs.mkdirSync(path.join(linkSkill, "nested"));
    const res = await registry.dispatch("skill_load", { name: "nested-check", reference: "nested/outside.md" }, ctx);
    check("nested paths cannot become arbitrary file reads", () => assert.equal(res.ok, false));
    // A symlink escape is tested when supported; Windows may deny symlink
    // creation for an ordinary user. The main built-in and traversal tests
    // above do not depend on that privilege.
    try {
      fs.symlinkSync(outside, path.join(folder, "escape.md"));
      const escaped = await registry.dispatch("skill_load", { name: "animata-components", reference: "escape.md" }, ctx);
      check("symlink references cannot escape their skill folder", () => assert.equal(escaped.ok, false));
      fs.symlinkSync(path.join(folder, ".env"), path.join(folder, "secret-alias.md"));
      const alias = await registry.dispatch("skill_load", { name: "animata-components", reference: "secret-alias.md" }, ctx);
      check("reference aliases cannot bypass secret-file refusal", () => assert.equal(alias.ok, false));
    } catch (error) {
      if (!["EPERM", "EACCES"].includes(error.code)) throw error;
      checks.push({ name: "symlink fixture unavailable: Windows privilege", skipped: true });
    }
    const builtin = builtinSkillsDir();
    const now = Object.fromEntries(Object.keys(assetHashes).map(key => [key, crypto.createHash("sha256").update(fs.readFileSync(path.join(builtin, key))).digest("hex")]));
    check("load and rejection paths leave shipped assets unchanged", () => assert.deepEqual(now, assetHashes));
    const report = { passed: checks.filter(row => row.ok).length, skipped: checks.filter(row => row.skipped).length, checks, assetHashes };
    const reportArg = process.argv.find(arg => arg.startsWith("--report="));
    if (reportArg) {
      const target = path.resolve(reportArg.slice(9));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(report, null, 2) + "\n");
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (oldHome === undefined) delete process.env.CLASP_HOME; else process.env.CLASP_HOME = oldHome;
    if (oldBuiltin === undefined) delete process.env.CLASP_BUILTIN_SKILLS; else process.env.CLASP_BUILTIN_SKILLS = oldBuiltin;
    const target = path.resolve(fixture);
    if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith("clasp-visual-skills-")) throw new Error("Refusing fixture cleanup outside the expected temporary directory");
    fs.rmSync(target, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
