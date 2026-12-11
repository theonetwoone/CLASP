import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

import { claspHome } from "../paths";
import { GateModuleManifestSchema, type GateHook, type GateModuleManifest } from "./contracts";

export interface GateAssessment {
  gateId: string;
  hook: GateHook;
  status: "matched" | "not-matched" | "unknown";
  effect?: GateModuleManifest["effect"];
  rationale: string;
}

export interface GateLease {
  manifest: GateModuleManifest;
  release(): void;
}

const HOOK_ROOTS: Record<GateHook, string[]> = {
  "capability.beforeActivate": ["capability", "run", "userGrant"],
  "tool.beforeExecute": ["tool", "args", "run", "authority"],
  "evidence.afterRecord": ["evidence", "criterion", "run"],
  "criterion.beforeAssess": ["criterion", "evidence", "run"],
  "completion.beforeAccept": ["contract", "criteria", "evidence", "run"],
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function gateContentHash(value: Omit<GateModuleManifest, "contentHash" | "approvedHash"> | Record<string, unknown>): string {
  const input = { ...(value as Record<string, unknown>) };
  delete input.contentHash;
  delete input.approvedHash;
  return crypto.createHash("sha256").update(canonical(input)).digest("hex");
}

function predicateStats(predicate: GateModuleManifest["predicate"], depth = 1): { rules: number; depth: number } {
  if (predicate.op === "all" || predicate.op === "any") {
    return predicate.items.reduce((acc, item) => {
      const child = predicateStats(item, depth + 1);
      return { rules: acc.rules + child.rules, depth: Math.max(acc.depth, child.depth) };
    }, { rules: 1, depth });
  }
  if (predicate.op === "not") {
    const child = predicateStats(predicate.item, depth + 1);
    return { rules: child.rules + 1, depth: Math.max(depth, child.depth) };
  }
  return { rules: 1, depth };
}

function predicatePaths(predicate: GateModuleManifest["predicate"]): string[] {
  if (predicate.op === "all" || predicate.op === "any") return predicate.items.flatMap(predicatePaths);
  if (predicate.op === "not") return predicatePaths(predicate.item);
  return ["path" in predicate ? predicate.path : ""];
}

function getPath(facts: Record<string, unknown>, dotted: string): unknown {
  let current: unknown = facts;
  for (const segment of dotted.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current) || !(segment in current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function evaluatePredicate(predicate: GateModuleManifest["predicate"], facts: Record<string, unknown>): boolean {
  if (predicate.op === "all") return predicate.items.every((item) => evaluatePredicate(item, facts));
  if (predicate.op === "any") return predicate.items.some((item) => evaluatePredicate(item, facts));
  if (predicate.op === "not") return !evaluatePredicate(predicate.item, facts);
  if (!("path" in predicate)) return false;
  const actual = getPath(facts, predicate.path);
  if (predicate.op === "exists") return actual !== undefined && actual !== null;
  if (predicate.op === "eq") return actual === predicate.value;
  if (predicate.op === "in") return predicate.values.includes(actual as never);
  if (predicate.op === "path-within") {
    if (typeof actual !== "string" || !predicate.value) return false;
    const candidate = path.resolve(actual);
    const parent = path.resolve(predicate.value);
    return candidate === parent || candidate.startsWith(parent + path.sep);
  }
  if (predicate.op === "number") {
    const value = Number(actual);
    if (!Number.isFinite(value)) return false;
    return predicate.compare === "lt" ? value < predicate.value : predicate.compare === "lte" ? value <= predicate.value : predicate.compare === "gt" ? value > predicate.value : value >= predicate.value;
  }
  return false;
}

export class GateManager {
  private readonly active = new Map<string, GateModuleManifest>();
  constructor(private readonly runId: string, private readonly onEvent?: (kind: "gate.proposed" | "gate.approved" | "gate.activated" | "gate.evaluated" | "gate.released", data: Record<string, unknown>) => void) {}

  root(): string { return path.join(claspHome(), "gates"); }
  private file(id: string, version: string): string { return path.join(this.root(), id, version, "manifest.json"); }

  validate(input: unknown): GateModuleManifest {
    const manifest = GateModuleManifestSchema.parse(input);
    const expected = gateContentHash(manifest);
    if (manifest.contentHash !== expected) throw new Error(`gate content hash mismatch: expected ${expected}`);
    const stats = predicateStats(manifest.predicate);
    if (stats.depth > manifest.limits.maxDepth || stats.rules > manifest.limits.maxRules) throw new Error("gate predicate exceeds declared depth/rule limits");
    const roots = HOOK_ROOTS[manifest.hook];
    const invalidPath = predicatePaths(manifest.predicate).find((item) => !roots.includes(item.split(".")[0]));
    if (invalidPath) throw new Error(`gate predicate path is unavailable at ${manifest.hook}: ${invalidPath}`);
    return manifest;
  }

  propose(input: Omit<GateModuleManifest, "contentHash" | "approvedHash">): GateModuleManifest {
    const candidate = this.validate({ ...input, contentHash: gateContentHash(input) });
    const file = this.file(candidate.id, candidate.version);
    if (fs.existsSync(file)) throw new Error(`gate version already exists: ${candidate.id}@${candidate.version}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(candidate, null, 2), { encoding: "utf8", flag: "wx" });
    this.onEvent?.("gate.proposed", { gateId: candidate.id, version: candidate.version, contentHash: candidate.contentHash, scope: candidate.scope });
    return candidate;
  }

  load(id: string, version: string): GateModuleManifest {
    const file = this.file(id, version);
    return this.validate(JSON.parse(fs.readFileSync(file, "utf8")));
  }

  approve(id: string, version: string, expectedHash: string): GateModuleManifest {
    const manifest = this.load(id, version);
    if (manifest.contentHash !== expectedHash) throw new Error("gate changed after approval preview");
    const approved = this.validate({ ...manifest, approvedHash: manifest.contentHash });
    const file = this.file(id, version);
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(approved, null, 2));
    fs.renameSync(temp, file);
    this.onEvent?.("gate.approved", { gateId: id, version, contentHash: approved.contentHash });
    return approved;
  }

  activate(id: string, version: string): GateLease {
    const manifest = this.load(id, version);
    if (manifest.approvedHash !== manifest.contentHash) throw new Error("gate is not approved for this exact content hash");
    const key = `${id}@${version}`;
    if (this.active.has(key)) throw new Error(`gate already active: ${key}`);
    this.active.set(key, manifest);
    this.onEvent?.("gate.activated", { gateId: id, version, hook: manifest.hook, scope: manifest.scope });
    let released = false;
    return { manifest, release: () => {
      if (released) return;
      released = true;
      this.active.delete(key);
      this.onEvent?.("gate.released", { gateId: id, version });
    } };
  }

  release(id: string, version: string): void {
    const key = `${id}@${version}`;
    if (!this.active.delete(key)) return;
    this.onEvent?.("gate.released", { gateId: id, version });
  }

  releaseAll(): void { for (const key of [...this.active.keys()]) { const [id, version] = key.split("@"); this.release(id, version); } }
  activeManifests(): GateModuleManifest[] { return [...this.active.values()]; }

  evaluate(hook: GateHook, facts: Record<string, unknown>): GateAssessment[] {
    return [...this.active.values()].filter((gate) => gate.hook === hook).map((gate) => {
      let assessment: GateAssessment;
      try {
        const matched = evaluatePredicate(gate.predicate, facts);
        assessment = { gateId: gate.id, hook, status: matched ? "matched" : "not-matched", ...(matched ? { effect: gate.effect } : {}), rationale: matched ? gate.effect.message : "predicate did not match" };
      } catch (error) {
        assessment = { gateId: gate.id, hook, status: "unknown", effect: { kind: "checkpoint", message: `gate evaluation failed: ${error instanceof Error ? error.message : String(error)}` }, rationale: "gate error blocks only this affected action until disabled or repaired" };
      }
      this.onEvent?.("gate.evaluated", { gateId: gate.id, hook, status: assessment.status, effect: assessment.effect?.kind });
      return assessment;
    });
  }
}
