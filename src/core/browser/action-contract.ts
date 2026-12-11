// The browser action contract — one source of truth for the parser and for the
// Electron executor.
//
// These rules used to exist twice: the model-facing parser refused an unknown
// verb or a missing field, while the executor coerced an unknown verb into a
// click and silently skipped anything without a selector. Two copies drift, and
// the executor's copy hid mistakes instead of reporting them. The rules now live
// here, so a refusal is a refusal on both sides.

import type { CaptureAction } from "../tools/registry";

export const ACTION_TYPES: ReadonlySet<CaptureAction["type"]> = new Set([
  "click",
  "scroll",
  "hover",
  "type",
  "press",
  "select",
  "waitFor",
]);

/** Verbs that address an element. `press` may be page-level and `waitFor` may
 *  key on text, so both are exempt from the selector requirement. */
export const NEEDS_SELECTOR: ReadonlySet<CaptureAction["type"]> = new Set([
  "click",
  "scroll",
  "hover",
  "type",
  "select",
]);

export const ACTION_TYPE_LIST = [...ACTION_TYPES].join(" | ");

/** Canonical spelling per lower-cased name. `waitFor` must survive a
 *  lower-casing caller, so the lookup returns the declared verb, not the input. */
const CANONICAL_TYPE = new Map<string, CaptureAction["type"]>(
  [...ACTION_TYPES].map((type) => [type.toLowerCase(), type]),
);

/**
 * Verb normalisation.
 *
 * An absent verb means `click` (the schema default). A verb that is present but
 * not supported returns undefined — never a substitute: running a different
 * action than the caller asked for is worse than refusing it.
 */
export function normalizeActionType(raw: unknown): CaptureAction["type"] | undefined {
  const text = String(raw ?? "").trim();
  if (!text) return "click";
  return CANONICAL_TYPE.get(text.toLowerCase());
}

export interface ActionFields {
  selector?: string;
  text?: string;
  key?: string;
  value?: string;
  untilText?: string;
}

/**
 * Why this action cannot run, or undefined when it can.
 *
 * Only the verb's own required field is demanded: a `type` without text cannot
 * be guessed, but a `press` without a selector is legitimately page-level.
 */
export function actionIssue(type: string, fields: ActionFields): string | undefined {
  const selector = String(fields.selector ?? "").trim();
  const text = String(fields.text ?? "");
  const key = String(fields.key ?? "").trim();
  const value = String(fields.value ?? "");
  const untilText = String(fields.untilText ?? "").trim();
  if (NEEDS_SELECTOR.has(type as CaptureAction["type"]) && !selector) {
    return `${type} needs a selector`;
  }
  if (type === "type" && !text) return "type needs text to enter";
  if (type === "press" && !key) return 'press needs a key (e.g. "Enter")';
  if (type === "select" && !value) return "select needs the option value to choose";
  if (type === "waitFor" && !selector && !untilText) {
    return "waitFor needs a selector or untilText";
  }
  return undefined;
}

export interface ParsedActions {
  actions: CaptureAction[];
  /** Reasons a declared action was refused. Never silently coerced: an unknown
   *  verb used to become a `click`, which ran a different action than the caller
   *  asked for and hid the mistake. */
  rejected: string[];
}

/** Hard cap per call: a long action list is a batch, not a session. */
export const MAX_ACTIONS = 8;

/**
 * Parse declared browser actions.
 *
 * Rejects rather than coerces (plans rule 3: never mutate model arguments to make
 * them pass). Each verb carries the fields it needs; a `waitFor` without a
 * selector or text, or a `type` without text, is refused with a reason the model
 * can act on in one turn. Every entry point — the tool schema path, the executor,
 * and auto-reveal suggestions — reads this one function.
 */
export function parseActionsDetailed(raw: unknown): ParsedActions {
  if (!Array.isArray(raw)) return { actions: [], rejected: [] };
  const actions: CaptureAction[] = [];
  const rejected: string[] = [];
  for (const item of raw.slice(0, MAX_ACTIONS)) {
    if (!item || typeof item !== "object") {
      rejected.push("action must be an object");
      continue;
    }
    const o = item as Record<string, unknown>;
    const typeRaw = String(o.type ?? "").trim();
    const type = normalizeActionType(typeRaw);
    if (!type) {
      rejected.push(`unknown action type "${typeRaw}" (use ${ACTION_TYPE_LIST})`);
      continue;
    }
    const selector = String(o.selector ?? "").trim();
    const text = o.text === undefined ? "" : String(o.text);
    const key = String(o.key ?? "").trim();
    const value = o.value === undefined ? "" : String(o.value);
    const untilText = String(o.untilText ?? "").trim();
    const timeoutMs = Number.isFinite(Number(o.timeoutMs))
      ? Math.max(0, Math.min(60_000, Number(o.timeoutMs)))
      : undefined;
    const issue = actionIssue(type, { selector, text, key, value, untilText });
    if (issue) {
      rejected.push(issue);
      continue;
    }
    actions.push({
      type,
      selector,
      why: o.why ? String(o.why) : undefined,
      ...(type === "type" ? { text } : {}),
      ...(type === "press" ? { key } : {}),
      ...(type === "select" ? { value } : {}),
      ...(type === "waitFor" && untilText ? { untilText } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }
  if (raw.length > MAX_ACTIONS) {
    rejected.push(`${raw.length - MAX_ACTIONS} action(s) beyond the ${MAX_ACTIONS}-action cap were not run`);
  }
  return { actions, rejected };
}
