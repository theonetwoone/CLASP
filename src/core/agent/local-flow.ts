import type { ChatMessage } from "../providers/types";
import { labelHostEvidence } from "../context/prompt-assembler";
import * as fs from "fs";
import * as path from "path";

/** Cheap cache identity for explicit file reads. Commands and mutation receipts
 * invalidate the broader caches separately. A changed/deleted external file
 * must never be advertised as an unchanged read. */
export function readCacheFingerprint(root: string, tool: string, args: Record<string, unknown>): string | undefined {
  const paths = tool === "read_file" ? [args.path] : tool === "read_files" && Array.isArray(args.files)
    ? args.files.map(item => item && typeof item === "object" ? (item as Record<string, unknown>).path : undefined) : null;
  if (!paths) return undefined;
  return JSON.stringify(paths.map(value => {
    if (typeof value !== "string") return null;
    try {
      const stat = fs.statSync(path.resolve(root, value.trim()), { bigint: true });
      return [value, String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs), String(stat.ino)];
    } catch { return [value, "unavailable"]; }
  }));
}

const PROGRESS_MARKER = "[CLASP_WORKING_SET_UPDATE_V1]";

/** Replace the wrapped host record, never quoted markers in the user's task.
 * Local requests already carry the current notebook at the tail of the wire. */
export function replaceProgressRecord(messages: ChatMessage[], record: string, local: boolean): ChatMessage[] {
  const prefix = labelHostEvidence(PROGRESS_MARKER) + "\n";
  const next = messages.filter(message => !(message.role === "user" &&
    (message.content.startsWith(prefix) || message.content.startsWith(PROGRESS_MARKER + "\n"))));
  if (!local) next.push({ role: "user", content: labelHostEvidence(`${PROGRESS_MARKER}\nPublic evidence-backed progress record; not a new user instruction.\n${record}`) });
  return next;
}

/** Drop only complete, superseded no-effect exchanges. The ledger keeps every
 * attempt; successful acquisitions, mutations and mixed tool batches stay. */
export function pruneStalledExchanges(messages: ChatMessage[], supersededIds: Set<string>): ChatMessage[] {
  const removable = new Set<string>();
  const answered = new Set(messages.filter(message => message.role === "tool").map(message => message.toolCallId));
  for (const message of messages) {
    if (message.role === "assistant" && message.toolCalls?.length &&
        message.toolCalls.every(call => supersededIds.has(call.id)) &&
        message.toolCalls.every(call => answered.has(call.id))) {
      for (const call of message.toolCalls) removable.add(call.id);
    }
  }
  return messages.filter(message => message.role === "assistant"
    ? !message.toolCalls?.length || !message.toolCalls.every(call => removable.has(call.id))
    : message.role !== "tool" || !removable.has(message.toolCallId || ""));
}

/** One review per unchanged episode. A provider that ignores both feedback and
 * removal of its replay history cannot consume an unbounded run allowance. */
export class LocalStallRecovery {
  attempts = 0;
  private reviewed = false;
  private readonly previousIds = new Set<string>();
  reset(): void { this.attempts = 0; this.reviewed = false; this.previousIds.clear(); }
  claimReview(): boolean {
    if (this.reviewed) return false;
    this.reviewed = true;
    return true;
  }
  observe(callId: string): { supersededIds: Set<string>; checkpoint: boolean } {
    this.attempts += 1;
    const supersededIds = new Set(this.previousIds);
    this.previousIds.add(callId);
    return { supersededIds, checkpoint: this.attempts >= 6 };
  }
  /**
   * Count an unchanged action that arrives in the SAME assistant turn as one this
   * episode already counted: prune its replay history but do not spend another
   * attempt on it.
   *
   * MEASURED (`run_mwvxkcpc_py4lrm`, 2026-11-25): the 27B emitted eight identical
   * `run_notes` calls in ONE assistant message. The per-call observe() incremented
   * once per call, so one degenerate turn reached the checkpoint threshold and
   * ended the run at iteration 2 — the model never got a turn to respond to the
   * recovery instruction. A batch is one model decision, so it is one attempt.
   */
  observeReplayOnly(callId: string): { supersededIds: Set<string>; checkpoint: boolean } {
    const supersededIds = new Set(this.previousIds);
    this.previousIds.add(callId);
    return { supersededIds, checkpoint: false };
  }
}

/** Bookkeeping is useful once, but replaying unchanged notes/plans is not
 * acquisition or production. Pause only that tool until fresh evidence arrives. */
export class BookkeepingRecovery {
  private readonly unchanged = new Map<string, number>();
  private readonly paused = new Set<string>();
  reset(): void { this.unchanged.clear(); this.paused.clear(); }
  isPaused(tool: string): boolean { return this.paused.has(tool); }
  observe(tool: string, changed: unknown): boolean {
    if (!["run_notes", "todo"].includes(tool)) return false;
    if (changed === true) { this.unchanged.delete(tool); return false; }
    if (changed !== false) return false;
    const count = (this.unchanged.get(tool) || 0) + 1;
    this.unchanged.set(tool, count);
    if (count < 2 || this.paused.has(tool)) return false;
    this.paused.add(tool);
    return true;
  }
}

/** Compiler stacks often put the useful import trace between long repeated
 * webpack frames. Retain diagnostics before applying the ordinary head/tail cap. */
export function diagnosticModelView(output: string): string {
  const lines = output.split(/\r?\n/);
  const retained: string[] = [];
  let trace = false;
  const seen = new Set<string>();
  for (const line of lines) {
    if (/Import trace for requested module:/i.test(line)) trace = true;
    else if (trace && !line.trim()) trace = false;
    const diagnostic = /error TS\d+|Module (?:not found|build failed)|Can't resolve|UnhandledSchemeError|^(?:\w*Error:|node:)/i.test(line);
    if ((diagnostic || trace) && !/^\s*at\s/.test(line)) {
      const compact = line.length > 350 ? line.slice(0, 350) + " …" : line;
      if (!seen.has(compact)) { seen.add(compact); retained.push(compact); }
    }
  }
  if (!retained.length) return output;
  return "COMMAND DIAGNOSTICS (full output retained in evidence):\n" + retained.join("\n") + "\n\n" + output;
}

/** Small, bounded controller replies. Full evidence remains in the run store. */
export const PROGRESS_JSON_SCHEMA: Record<string, unknown> = {
  type: "object", additionalProperties: false,
  properties: {
    decision: { type: "string", enum: ["missing-fact", "edit", "verify", "finish", "checkpoint", "delegate"] },
    criterionId: { type: "string" }, target: { type: "string" },
    missingFact: { type: "string" }, expectedEvidence: { type: "string" },
    nextCheckpoint: { type: "string" }, rationale: { type: "string" },
    evidenceRefs: { type: "array", items: { type: "string" } },
    summary: { type: "string" }, verified: { type: "string" },
    noWorkspaceChange: { type: "boolean" }, bands: { type: "object" },
  },
  required: ["decision", "rationale"],
};

export function reflectionOutputTokens(local: boolean, thinking: boolean, allowance: number): number {
  return local ? Math.min(allowance, thinking ? 4096 : 1536) : allowance;
}

/** Scope the counter to a progress episode: ordinary novel reads are useful work. */
export function shouldReviewObservations(input: {
  local: boolean; observations: number; mutations: boolean; priorDecision?: string;
}): boolean {
  if (!input.local) return input.observations >= 3;
  // Review once after a substantial acquisition sweep, then let the model act.
  // Failed edits, failed verification, repeated evidence and closure still have
  // their own immediate reviews; none is delayed by this quiet-read policy.
  return input.observations >= 6 && !input.mutations && !input.priorDecision;
}
