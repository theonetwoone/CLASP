/**
 * Domain evaluation lenses: selection + baseline/no-baseline evidence plans.
 * These are review/planning lenses, not hard universal gates.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildDomainEvalPlan, renderDomainEvalPrompt } from "../core/agent/domain-evals";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const webRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-domain-web-"));
fs.writeFileSync(path.join(webRoot, "package.json"), JSON.stringify({
  scripts: { build: "vite build", test: "vitest run" },
}));
fs.writeFileSync(path.join(webRoot, "index.html"), "<!doctype html><canvas></canvas>");

const webNoBaseline = buildDomainEvalPlan({ task: "make the landing page more visually impressive", root: webRoot, hasBaseline: false });
check("web task selects the web/UI lens", webNoBaseline.lens === "web-ui", webNoBaseline.lens);
check("web lens names build + render + responsive evidence", webNoBaseline.checks.some((c) => c.id === "build") && webNoBaseline.checks.some((c) => c.id === "render") && webNoBaseline.checks.some((c) => c.id === "responsive"), JSON.stringify(webNoBaseline.checks));
check("no-baseline plan does not demand before/after parity", !webNoBaseline.checks.some((c) => c.id === "baseline") && !/Baseline: present/i.test(webNoBaseline.prompt), webNoBaseline.prompt);

const webBaseline = buildDomainEvalPlan({ task: "make the landing page more visually impressive", root: webRoot, hasBaseline: true });
check("baseline plan adds preservation/parity", webBaseline.checks.some((c) => c.id === "baseline") && /Baseline: present/.test(webBaseline.prompt), webBaseline.prompt);

const systemsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-domain-systems-"));
fs.writeFileSync(path.join(systemsRoot, "Cargo.toml"), "[package]\nname='x'\n");
const systems = buildDomainEvalPlan({ task: "fix the Rust parser bug", root: systemsRoot, hasBaseline: false });
check("Rust project selects the systems lens", systems.lens === "systems", systems.lens);
check("systems lens requires a behavior check", systems.checks.some((c) => c.id === "behavior") && systems.checks.some((c) => c.id === "build" && c.command === "cargo check"), JSON.stringify(systems.checks));

const security = buildDomainEvalPlan({ task: "reverse engineer this malware binary and find the C2 string", root: systemsRoot, hasBaseline: false });
check("RE task selects security/RE lens and demands tool-backed claims", security.lens === "security-re" && security.checks.some((c) => c.id === "tool-backed"), JSON.stringify(security.checks));
check("rendered plan is explicit about the lens, not a universal checklist", /DOMAIN EVALUATION/.test(renderDomainEvalPrompt(security)) && /not a rigid universal checklist/i.test(renderDomainEvalPrompt(security)), renderDomainEvalPrompt(security).slice(0, 400));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
