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

function files(root: string, predicate: (name: string) => boolean, limit = 400): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= limit || depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (/^(?:node_modules|\.git|target|dist|build|\.clasp|vendor)$/i.test(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, depth + 1);
      else if (predicate(entry.name)) out.push(abs);
    }
  };
  walk(root, 0);
  return out;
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

function inferLens(root: string, task: string): { lens: DomainLensId; label: string; reason: string } {
  const t = String(task || "").toLowerCase();
  const html = files(root, (name) => /\.(?:html?|css|js|jsx|ts|tsx|vue|svelte)$/i.test(name), 40);
  const codeFiles = files(root, (name) => /\.(?:rs|go|cs|java|kt|py|c|cc|cpp|h|hpp)$/i.test(name), 80);
  const dataFiles = files(root, (name) => /\.(?:ipynb|csv|parquet|arrow|sql|db)$/i.test(name), 40);
  const docs = files(root, (name) => /\.(?:md|mdx|rst|txt)$/i.test(name), 40);
  const security = /\b(?:reverse[- ]?engineer|binary|disassembl|decompil|malware|exploit|apk|frida|ghidra|ida|shellcode)\b/i.test(t);
  if (security) return { lens: "security-re", label: "Security / reverse engineering", reason: "task names binary, APK, exploit or RE analysis" };
  if (html.length || /\b(?:website|web ?site|frontend|front-end|ui|visual|design|css|webgl|shader|landing page)\b/i.test(t)) {
    return { lens: "web-ui", label: "Web / UI delivery", reason: html.length ? "HTML/CSS/JS artifacts exist" : "task requests a visual web deliverable" };
  }
  if (dataFiles.length || /\b(?:data|dataset|ml|model|notebook|pandas|numpy|analysis|statistics)\b/i.test(t)) {
    return { lens: "data-ml", label: "Data / ML analysis", reason: dataFiles.length ? "data/notebook files exist" : "task names data/ML analysis" };
  }
  if (has(root, "Cargo.toml") || has(root, "go.mod") || codeFiles.length || /\b(?:rust|golang|systems|cli|compiler|kernel|binary)\b/i.test(t)) {
    return { lens: "systems", label: "Systems / compiled code", reason: has(root, "Cargo.toml") || has(root, "go.mod") ? "compiled project manifest exists" : "source files or systems task" };
  }
  if (has(root, "package.json") && /\b(?:api|server|backend|endpoint|database|auth)\b/i.test(t)) {
    return { lens: "backend-api", label: "Backend / API", reason: "server/API task in a Node project" };
  }
  if (docs.length && /\b(?:docs?|readme|guide|documentation|article|report)\b/i.test(t)) {
    return { lens: "docs-content", label: "Docs / content", reason: "documentation files and content task" };
  }
  return {
    lens: has(root, "package.json") || codeFiles.length ? "backend-api" : "generic",
    label: has(root, "package.json") || codeFiles.length ? "General code / API delivery" : "General task",
    reason: "no stronger domain-specific signal",
  };
}

function checksFor(lens: DomainLensId, root: string, hasBaseline: boolean): DomainEvalCheck[] {
  const build = projectCommand(root, "build");
  const test = projectCommand(root, "test");
  const lint = projectCommand(root, "lint");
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
}): DomainEvalPlan {
  const inferred = inferLens(input.root, input.task);
  const checks = checksFor(inferred.lens, input.root, input.hasBaseline);
  const lines = [
    `## DOMAIN EVALUATION — ${inferred.label.toUpperCase()}`,
    `Lens: ${inferred.lens}. Selected because: ${inferred.reason}.`,
    `Baseline: ${input.hasBaseline ? "present — preservation/parity is part of the evaluation" : "absent — judge against the task contract and domain evidence; do not require before/after parity"}.`,
    "This is a reviewer lens, not a rigid universal checklist. Use only the checks that apply to this task; a failed check is evidence to fix or state, not permission to hide it.",
    "Required evidence:",
    ...checks.map((check) => `- ${check.required ? "REQUIRED" : "optional"} ${check.label}: ${check.evidence}${check.command ? ` (project command: \`${check.command}\`)` : ""}`),
    "Before finish: run the applicable executable checks, inspect the actual result, and reconcile any skipped or unresolved check honestly in the assessment.",
  ];
  return {
    active: true,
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
