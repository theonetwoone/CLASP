import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

import { claspHome } from "../paths";
import { GoalRecord, GoalRecordSchema, TaskContract } from "../kernel/contracts";

function projectKey(root: string): string {
  return crypto.createHash("sha256").update(path.resolve(root).toLowerCase()).digest("hex").slice(0, 20);
}

export function sameProjectRoot(a: string, b: string): boolean {
  try {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  } catch {
    return false;
  }
}

function evidencePathHead(detail: string): string {
  return String(detail || "")
    .split(" - ", 1)[0]
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function claimedDeliverableRels(goal: GoalRecord): Set<string> {
  const claimed = new Set<string>();
  const deleted = new Set<string>();
  for (const target of goal.contract.artifactTargets || []) {
    const rel = String(target || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (rel) claimed.add(rel);
  }
  for (const entry of goal.evidence || []) {
    if (!entry.ok) continue;
    const head = evidencePathHead(entry.detail);
    if (!head || head.includes("..") || path.isAbsolute(head)) continue;
    if (entry.tool === "delete_file") {
      deleted.add(head.toLowerCase());
      claimed.delete(head);
      continue;
    }
    if (entry.tool !== "write_file" && entry.tool !== "edit_file") continue;
    if (!/\.(html?|css|js|mjs|cjs|tsx?|jsx?)$/i.test(head)) continue;
    if (deleted.has(head.toLowerCase())) continue;
    claimed.add(head);
  }
  return claimed;
}

/** Files the resumed goal claims to have written that are not on this disk. */
export function missingGoalDeliverables(projectRoot: string, goal: GoalRecord): string[] {
  const root = path.resolve(projectRoot);
  const missing: string[] = [];
  for (const rel of claimedDeliverableRels(goal)) {
    const abs = path.resolve(root, rel);
    const relToRoot = path.relative(root, abs);
    if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) continue;
    if (!fs.existsSync(abs)) missing.push(rel);
  }
  return missing;
}

/** True when the goal claimed files and none of them are on disk — empty/wiped folder. */
export function goalDeliverablesWiped(projectRoot: string, goal: GoalRecord): boolean {
  const claimed = claimedDeliverableRels(goal);
  if (!claimed.size) return false;
  return missingGoalDeliverables(projectRoot, goal).length === claimed.size;
}

export class GoalStore {
  private readonly dir: string;

  constructor(private readonly projectRoot: string) {
    this.dir = path.join(claspHome(), "goals", projectKey(projectRoot));
  }

  create(contract: TaskContract, id: string = crypto.randomUUID()): GoalRecord {
    const now = new Date().toISOString();
    const goal: GoalRecord = {
      version: 1,
      id,
      projectRoot: path.resolve(this.projectRoot),
      status: "active",
      contract,
      checkpoints: [],
      remainingCriteria: contract.criteria.filter((item) => item.required && item.status !== "satisfied").map((item) => item.id),
      nextActions: [],
      evidenceRefs: [],
      evidence: [],
      createdAt: now,
      updatedAt: now,
    };
    this.save(goal);
    return goal;
  }

  load(id: string): GoalRecord | null {
    try {
      const parsed = GoalRecordSchema.safeParse(JSON.parse(fs.readFileSync(this.pathFor(id), "utf8")));
      if (!parsed.success) return null;
      if (!sameProjectRoot(parsed.data.projectRoot, this.projectRoot)) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }

  list(statuses: GoalRecord["status"][] = ["active", "paused"]): GoalRecord[] {
    try {
      if (!fs.existsSync(this.dir)) return [];
      const allowed = new Set(statuses);
      return fs.readdirSync(this.dir)
        .filter((name) => name.endsWith(".json"))
        .flatMap((name) => {
          try {
            const parsed = GoalRecordSchema.safeParse(
              JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")),
            );
            return parsed.success && allowed.has(parsed.data.status) && sameProjectRoot(parsed.data.projectRoot, this.projectRoot)
              ? [parsed.data]
              : [];
          } catch {
            return [];
          }
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    } catch {
      return [];
    }
  }

  abandon(id: string): GoalRecord {
    return this.checkpoint(id, { status: "abandoned", nextActions: [] });
  }

  save(input: GoalRecord): GoalRecord {
    const goal = GoalRecordSchema.parse({ ...input, updatedAt: new Date().toISOString() });
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this.pathFor(goal.id);
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(goal, null, 2), "utf8");
    fs.renameSync(temp, file);
    return goal;
  }

  checkpoint(id: string, update: Partial<Pick<GoalRecord, "status" | "remainingCriteria" | "nextActions" | "evidenceRefs" | "evidence">>, checkpointRef?: string): GoalRecord {
    const current = this.load(id);
    if (!current) throw new Error(`goal not found: ${id}`);
    return this.save({
      ...current,
      ...update,
      checkpoints: checkpointRef
        ? [...new Set([...current.checkpoints, checkpointRef])]
        : current.checkpoints,
    });
  }

  private pathFor(id: string): string {
    const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.dir, `${safe}.json`);
  }
}
