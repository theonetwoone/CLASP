// HERMES-style todo tool: an in-memory per-run list the model rewrites
// wholesale. The full list is returned on every call; the loop injects it
// into the system prompt when non-empty (and re-injects after compaction).
// UI shows a compact PLAN card; mark done with "[x] " so check-off is visible.
// Completion marks are progress metadata, never a delivery gate.

import { Registry, ToolResult } from "./registry";

export interface PlanItem {
  text: string;
  done: boolean;
}

/** Model often writes "1. [x] …" because format() already numbers the list. */
const LEAD_NUM_RE = /^\d+[\).:\-]\s+/;
const DONE_RE = /^(?:\[x\]|☑|✅|✓|✔)\s+/i;
const OPEN_RE = /^(?:\[\s?\]|☐|⬜)\s+/;
const TRAIL_DONE_RE = /\s*(?:\((?:done|complete|completed|finished)\)|—\s*done|-\s*done)\s*$/i;

/** Strip leading list numbers the model echoed from the numbered prompt. */
export function stripLeadNumber(text: string): string {
  return String(text || "").trim().replace(LEAD_NUM_RE, "").trim();
}

/** Strip checkbox markers; detect done via [x]/☑/✓ or trailing (done). */
export function parsePlanItem(raw: string): PlanItem {
  let s = stripLeadNumber(String(raw ?? ""));
  if (!s) return { text: "", done: false };
  // Also allow "1. [x] …" after an outer strip missed nested forms.
  s = stripLeadNumber(s);
  let done = false;
  if (DONE_RE.test(s)) {
    s = s.replace(DONE_RE, "").trim();
    done = true;
  } else if (OPEN_RE.test(s)) {
    s = s.replace(OPEN_RE, "").trim();
  } else if (TRAIL_DONE_RE.test(s)) {
    s = s.replace(TRAIL_DONE_RE, "").trim();
    done = true;
  }
  // Number may sit between marker and text: "[x] 1. Add CSS"
  s = stripLeadNumber(s);
  return { text: s, done };
}

/** Compatibility for providers that wrap checklist text in a small object. */
export function coercePlanItem(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return String(raw ?? "");
  const item = raw as Record<string, unknown>;
  const text = String(item.text ?? item.item ?? item.task ?? item.title ?? "").trim();
  if (!text) return "";
  const status = String(item.status ?? "").toLowerCase();
  const done = item.done === true || ["done", "complete", "completed", "finished"].includes(status);
  return `${done ? "[x] " : ""}${text}`;
}

/** Canonical store form so UI + gates see stable [x] markers. */
export function serializePlanItem(item: PlanItem): string {
  const text = stripLeadNumber(item.text);
  if (!text) return "";
  return item.done ? `[x] ${text}` : text;
}

export function parsePlanItems(raw: unknown[]): PlanItem[] {
  return (Array.isArray(raw) ? raw : [])
    .map((i) => parsePlanItem(coercePlanItem(i)))
    .filter((i) => i.text.length > 0);
}

/** Normalize step text for matching across checkbox churn. */
export function normalizeTodoText(text: string): string {
  return stripLeadNumber(String(text || ""))
    .replace(DONE_RE, "")
    .replace(OPEN_RE, "")
    .replace(TRAIL_DONE_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Count newly completed steps (prev open → next done), matched by normalized text.
 */
export function countNewlyDoneSteps(
  prev: PlanItem[],
  next: PlanItem[],
): { newlyDone: number; newlyDoneTexts: string[] } {
  const prevDone = new Set(
    prev.filter((i) => i.done).map((i) => normalizeTodoText(i.text)),
  );
  const newlyDoneTexts: string[] = [];
  for (const item of next) {
    if (!item.done) continue;
    const key = normalizeTodoText(item.text);
    if (!key || prevDone.has(key)) continue;
    newlyDoneTexts.push(item.text);
  }
  return { newlyDone: newlyDoneTexts.length, newlyDoneTexts };
}

export interface TodoStepAdvanceResult {
  ok: boolean;
  message?: string;
  newlyDone: number;
}

/**
 * Progress assessment is advisory. Evidence belongs to task criteria, not checkbox rituals.
 */
export function assessTodoStepAdvance(
  prev: PlanItem[],
  next: PlanItem[],
  opts: { enforce: boolean; verifiedSinceLastStep: boolean },
): TodoStepAdvanceResult {
  void opts;
  const { newlyDone } = countNewlyDoneSteps(prev, next);
  return { ok: true, newlyDone };
}

export class TodoStore {
  private items: string[] = [];

  read(): string[] {
    return this.items.slice();
  }

  write(items: unknown[]): string[] {
    // Normalize: strip echoed "1." prefixes, canonicalize [x] so PLAN UI checkoffs work.
    this.items = parsePlanItems(items)
      .map(serializePlanItem)
      .filter(Boolean);
    return this.read();
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  /** Clear between runs so follow-ups don't inherit a finished prior plan. */
  clear(): void {
    this.items = [];
  }

  /** Numbered list for prompt injection. */
  format(): string {
    return this.items.map((item, i) => `${i + 1}. ${item}`).join("\n");
  }

  /** Structured view for UI / event payload. */
  snapshot(): { items: PlanItem[]; done: number; total: number } {
    const items = parsePlanItems(this.items);
    const done = items.filter((i) => i.done).length;
    return { items, done, total: items.length };
  }
}

/** One-line plan summary for event stream / UI header. */
export function formatPlanSummary(items: PlanItem[], peakTotal?: number): string {
  const total = Math.max(peakTotal ?? 0, items.length);
  const markedDone = items.filter((i) => i.done).length;
  // If the model deletes instead of [x], infer progress from peak shrinkage.
  const inferredDone = markedDone > 0 ? markedDone : Math.max(0, total - items.length);
  const done = Math.min(total, inferredDone);
  const next = items.find((i) => !i.done)?.text || items[items.length - 1]?.text || "";
  const short = next.length > 56 ? `${next.slice(0, 56)}…` : next;
  if (!total) return "plan empty";
  if (done >= total) return `plan ${done}/${total} done`;
  return short ? `plan ${done}/${total} · ${short}` : `plan ${done}/${total}`;
}

export interface TodoToolOptions {
  /** Legacy compatibility only; ignored. */
  enforceStepScope?: () => boolean;
  /** Legacy compatibility only; ignored. */
  verifiedSinceLastStep?: () => boolean;
  /** Called after a gated step mark is accepted. */
  onStepMarked?: (newlyDone: number) => void;
}

export function registerTodoTool(
  registry: Registry,
  store: TodoStore,
  opts: TodoToolOptions = {},
): void {
  registry.register(
    {
      name: "todo",
      description:
        "Track your plan as a numbered checklist. action=write replaces the whole " +
        "list; action=read returns it. Prefer marking finished steps with an '[x] ' " +
        "prefix and keeping them listed so progress is visible (do not delete the " +
        "whole plan). Keep each item short (one line) and update it when evidence changes. " +
        "Checkboxes report progress; they do not prove delivery or force a tool sequence.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", description: "'read' or 'write'" },
          items: {
            type: "array",
            items: {
              anyOf: [
                { type: "string" },
                {
                  type: "object",
                  properties: {
                    item: { type: "string" },
                    text: { type: "string" },
                    done: { type: "boolean" },
                    status: { type: "string" },
                  },
                },
              ],
            },
            description:
              "Full replacement checklist (write only). Prefer strings: '[x] done step' or 'open step'. Small {item|text, done|status} objects are accepted for provider compatibility.",
          },
        },
        required: ["action"],
      },
      handler: async (args): Promise<ToolResult> => {
        const action = String(args.action ?? "read").toLowerCase();
        let changed = false;
        if (action === "write") {
          const items = Array.isArray(args.items)
            ? (args.items as unknown[]).map(coercePlanItem).filter(Boolean)
            : [];
          const prev = store.snapshot().items;
          const next = parsePlanItems(items);
          changed = JSON.stringify(prev) !== JSON.stringify(next);
          const gate = assessTodoStepAdvance(prev, next, {
            enforce: opts.enforceStepScope?.() === true,
            verifiedSinceLastStep: opts.verifiedSinceLastStep?.() === true,
          });
          if (!gate.ok) {
            const snap = store.snapshot();
            const raw = store.read();
            return {
              ok: false,
              output: raw.length
                ? `todo unchanged (${raw.length} items):\n${store.format()}`
                : "todo list is empty",
              error: gate.message || "todo step gate failed",
              data: {
                items: snap.items,
                done: snap.done,
                total: snap.total,
                summary: formatPlanSummary(snap.items),
                stepGate: gate,
              },
            };
          }
          if (changed) store.write(items);
          if (gate.newlyDone > 0) {
            opts.onStepMarked?.(gate.newlyDone);
          }
        }
        const snap = store.snapshot();
        const raw = store.read();
        return {
          ok: true,
          output: raw.length
            ? `todo (${raw.length} items):\n${store.format()}`
            : "todo list is empty",
          data: {
            changed,
            items: snap.items,
            done: snap.done,
            total: snap.total,
            summary: formatPlanSummary(snap.items),
          },
        };
      },
      toolsets: ["core"],
    },
    { owner: "todo" },
  );
}
