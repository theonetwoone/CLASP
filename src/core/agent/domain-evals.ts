/**
 * Domain evaluation lenses — the reviewer's per-domain understanding.
 *
 * The task contract answers "what did the user ask"; a lens answers "what does
 * evidence look like in this domain". A web deliverable needs a rendered page,
 * console state, responsive check and (when a baseline exists) preservation;
 * a systems deliverable needs build/test evidence; a data task needs invariants
 * and reproducibility. This is a planning/review block, not a rigid universal
 * checklist and not a replacement for the task contract.
 *
 * Baseline is an input to the lens, never the definition of quality:
 *   · baseline present  → preservation/parity + requested delta
 *   · baseline absent   → task criteria + domain's executable evidence
 */
import * as fs from "fs";
import * as path from "path";

export type DomainLensId =
  | "web-ui"
  | "systems"
  | "backend-api"
  | "data-ml"
  | "security-re"
  | "docs-content"
  | "generic";

export interface DomainEvalCheck {
  id: string;
  label: string;
  evidence: string;
  required: boolean;
  /** A project-owned command or method; never a hard-coded universal command. */
  command?: string;
}

export interface DomainEvalPlan {
  active: boolean;
  lens: DomainLensId;
  label: string;
  reason: string;
  hasBaseline: boolean;
  checks: DomainEvalCheck[];
  prompt: string;
}

function read(root: string, rel: string): string {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return "";
  }
}

function has(root: string, rel: string): boolean {
  try {
    return fs.existsSync(path.join(root, rel));
  } catch {
    return false;
  }
}

function packageJson(root: string): Record<string, unknown> | null {
  try {
    return JSON.parse(read(root, "package.json")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function projectCommand(root: string, kind: "build" | "test" | "lint"): string | undefined {
  const pkg = packageJson(root);
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? (pkg.scripts as Record<string, unknown>) : {};
  const preferred = kind === "test"
    ? ["test", "test:unit", "check"]
    : kind === "lint"
      ? ["lint", "typecheck", "type-check"]
      : ["build", "compile", "check"];
  for (const name of preferred) {
    if (typeof scripts[name] === "string") return `npm run ${name}`;
  }
  if (has(root, "Cargo.toml")) return kind === "test" ? "cargo test" : "cargo check";
  if (has(root, "go.mod")) return kind === "test" ? "go test ./..." : "go build ./...";
  if (has(root, "pyproject.toml") || has(root, "requirements.txt")) return kind === "test" ? "pytest" : "python -m compileall .";
  if (has(root, "pom.xml")) return kind === "test" ? "mvn test" : "mvn package -DskipTests";
  if (has(root, "build.gradle") || has(root, "build.gradle.kts")) return kind === "test" ? "gradle test" : "gradle build";
  if (has(root, "global.json") || fs.readdirSync(root).some((name) => /\.(?:csproj|sln)$/i.test(name))) {
    return kind === "test" ? "dotnet test" : "dotnet build";
  }
  return undefined;
}

function inferLens(task: string, uiOutcome?: boolean): { lens: DomainLensId; label: string; reason: string } {
  const t = String(task || "").toLowerCase();
  const security = /\b(?:reverse[- ]?engineer|binary|disassembl|decompil|malware|exploit|apk|frida|ghidra|ida|shellcode)\b/i.test(t);
  if (security) return { lens: "security-re", label: "Security / reverse engineering", reason: "task names binary, APK, exploit or RE analysis" };
  // The host's current artifact/interaction contract is stronger than language
  // hints. A neighbouring project, script or dataset says nothing about this task.
  if (uiOutcome === true) return { lens: "web-ui", label: "Web / UI delivery", reason: "active UI target or interaction evidence" };
  const hints: {lens:DomainLensId;label:string;reason:string}[] = [];
  if (/\b(?:website|web ?site|frontend|front-end|ui|css|webgl|landing page)\b|\.(?:html?|css|tsx|jsx|vue|svelte)\b/i.test(t))
    hints.push({ lens: "web-ui", label: "Web / UI delivery", reason: "web surface in the request" });
  if (/\b(?:dataset|ml|notebook|pandas|numpy|statistics)\b|\.(?:ipynb|csv|tsv|parquet|arrow|xlsx)\b/i.test(t))
    hints.push({ lens: "data-ml", label: "Data / ML analysis", reason: "data evidence in the request" });
  if (/\b(?:rust|golang|systems|cli|compiler|kernel)\b|\.(?:rs|go|cpp|cs|java|kt)\b/i.test(t))
    hints.push({ lens: "systems", label: "Systems / compiled code", reason: "systems scope in the request" });
  if (/\b(?:api|server|backend|endpoint|database|auth)\b/i.test(t))
    hints.push({ lens: "backend-api", label: "Backend / API", reason: "service interface in the request" });
  if (/\b(?:docs?|readme|documentation|article|report)\b|\.(?:md|mdx|rst|docx|pdf)\b/i.test(t))
    hints.push({ lens: "docs-content", label: "Docs / content", reason: "document in the request" });
  if (hints.length === 1) return hints[0];
  return {lens:"generic",label:"Task-specific evidence",reason:hints.length ? "multiple domains, use each requested outcome" : "no specific surface established"};
}

function checksFor(lens: DomainLensId, root: string, hasBaseline: boolean): DomainEvalCheck[] {
  const program = lens === "systems" || lens === "backend-api" || lens === "web-ui";
  const build = program && projectCommand(root, "build");
  const test = program && projectCommand(root, "test");
  const lint = program && projectCommand(root, "lint");
  const base: DomainEvalCheck[] = [];
  if (build) base.push({ id: "build", label: "project builds", evidence: "build command exit 0", required: true, command: build });
  if (test) base.push({ id: "tests", label: "project tests", evidence: "test command exit 0, or a stated no-tests result", required: true, command: test });
  if (lint) base.push({ id: "lint", label: "static checks", evidence: "lint/typecheck exit 0", required: false, command: lint });
  const lensChecks: Record<DomainLensId, DomainEvalCheck[]> = {
    "web-ui": [
      { id: "render", label: "renders without runtime errors", evidence: "inspect_artifact/browse_page runtime block: 0 console errors, 0 uncaught, 0 failed loads", required: true },
      { id: "responsive", label: "responsive states", evidence: "wide + narrow screenshot evidence", required: true },
      { id: "interaction", label: "requested interactions exercise real state", evidence: "action trace or state test for the named interactions", required: false },
      { id: "a11y", label: "accessible structure", evidence: "semantic landmarks, labels, focus states, readable contrast", required: false },
      ...(hasBaseline
        ? [{ id: "baseline", label: "baseline parity", evidence: "labelled BEFORE/AFTER comparison; preservation and requested delta both evidenced", required: true }]
        : []),
    ],
    systems: [
      { id: "behavior", label: "target behavior", evidence: "reproducible command/test demonstrating the requested behavior", required: true },
      { id: "errors", label: "error paths", evidence: "invalid input or failure path observed", required: false },
      ...(hasBaseline ? [{ id: "baseline", label: "baseline behavior preserved", evidence: "same command/state before and after edit", required: true }] : []),
    ],
    "backend-api": [
      { id: "api-path", label: "real API path", evidence: "request/response or test hitting the actual route, not only source inference", required: true },
      { id: "auth-errors", label: "auth and error paths", evidence: "unauthorized/invalid input behavior tested or explicitly out of scope", required: false },
      { id: "schema", label: "schema/contract", evidence: "response shape validated against the documented contract", required: false },
      ...(hasBaseline ? [{ id: "compat", label: "compatibility", evidence: "existing request/response contract preserved", required: true }] : []),
    ],
    "data-ml": [
      { id: "invariants", label: "data invariants", evidence: "row/column/schema invariants and an explicit sanity result", required: true },
      { id: "repro", label: "reproducibility", evidence: "seed/version/environment recorded when results depend on it", required: false },
      { id: "metrics", label: "result validity", evidence: "metric computed from the actual data, not a template number", required: false },
    ],
    "security-re": [
      { id: "tool-backed", label: "claims are tool-backed", evidence: "addresses/symbols/strings quoted from RE tool output", required: true },
      { id: "coverage", label: "coverage limits stated", evidence: "what was not analyzed and why", required: false },
    ],
    "docs-content": [
      { id: "claims", label: "claims traceable", evidence: "sources/quotes for factual claims", required: true },
      { id: "links", label: "links/examples valid", evidence: "no invented endpoints; examples compile or are explicitly illustrative", required: false },
    ],
    generic: [
      { id: "task", label: "task-specific evidence", evidence: "the criterion's own named evidence, not a generic assertion", required: true },
    ],
  };
  return [...base, ...lensChecks[lens]].slice(0, 12);
}

export function buildDomainEvalPlan(input: {
  task: string;
  root: string;
  hasBaseline: boolean;
  uiOutcome?: boolean;
  analysisOnly?: boolean;
}): DomainEvalPlan {
  const inferred = inferLens(input.task, input.uiOutcome);
  const checks = checksFor(inferred.lens, input.root, input.hasBaseline)
    .filter(c => !input.analysisOnly || !c.command)
    .map(c => {
      // Commands and comparison pairs are conditional, never proof of an unrelated task.
      const conditional = c.command || input.analysisOnly || c.id === "baseline" || c.id === "compat" ||
        (inferred.lens === "web-ui" && input.uiOutcome === false);
      return conditional ? { ...c, required: false } : c;
    });
  const lines = [
    `## DOMAIN EVALUATION — ${inferred.label.toUpperCase()}`,
    `Lens: ${inferred.lens}. Selected because: ${inferred.reason}.`,
    `Baseline: ${input.hasBaseline ? "present — compare only for requested preservation or parity. A quality reference supplies no layout, style or content requirements" : "absent — judge against the task contract and domain evidence; do not require before/after parity"}.`,
    "This is a reviewer lens, not a rigid universal checklist. Use only the checks that apply to this task; a failed check is evidence to fix or state, not permission to hide it.",
    "Use the task contract first. Omit unrelated project commands and checks. For mixed work, check each outcome separately. Distinguish observed facts from unknowns.",
    ...checks.map((check) => `- ${check.required ? "REQUIRED" : "optional"} ${check.label}: ${check.evidence}${check.command ? ` (project command: \`${check.command}\`)` : ""}`),
    "Before finish: run the applicable executable checks, inspect the actual result, and reconcile any skipped or unresolved check honestly in the assessment.",
  ];
  return {
    active: !(input.analysisOnly && inferred.lens === "generic"),
    lens: inferred.lens,
    label: inferred.label,
    reason: inferred.reason,
    hasBaseline: input.hasBaseline,
    checks,
    prompt: lines.join("\n"),
  };
}

export function renderDomainEvalPrompt(plan: DomainEvalPlan): string {
  return plan.active ? plan.prompt : "";
}
