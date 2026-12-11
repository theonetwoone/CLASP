// Context Capsule board — snapshot shape + sticky notes on disk.
// Sticky notes are human-editable between runs and compile into ## CONTEXT NOTES.

import * as fs from "fs";
import * as path from "path";
import { estimateTokens } from "../providers/types";

export type ContextMessageOutline = {
  role: string;
  chars: number;
  tokens: number;
  preview: string;
  /** Body for rich expand (may be truncated). */
  text: string;
  truncated: boolean;
};

export type ContextDistilledView = {
  kind: string;
  title: string;
  cue: string;
  grasp: string;
  enact: string;
  scar: string;
  exact: Array<{ kind?: string; value?: string; label?: string }>;
  tokens?: number;
};

export type ContextLogEntry = {
  t: number;
  message: string;
};

export type ContextUsage = {
  /** Tokens currently in the live / preview context. */
  used: number;
  /** Provider context window limit. */
  window: number;
  /** used / window * 100 */
  pct: number;
  /** provider last-prompt vs local estimate */
  source: "provider" | "estimate";
  breakdown: {
    system: number;
    messages: number;
    stickyNotes: number;
  };
};

export type ContextCapsuleSnapshot = {
  running: boolean;
  runId: string | null;
  phase: "idle" | "running";
  task: string;
  usage: ContextUsage;
  blocks: Array<{ name: string; text: string; tokens: number }>;
  servedMemory: Array<{
    id: string;
    depth: number;
    salience: number;
    serveIntent?: string;
    facets?: string[];
  }>;
  messages: ContextMessageOutline[];
  distilled: ContextDistilledView[];
  stickyNotes: string;
  log: ContextLogEntry[];
  canManualCompact: boolean;
  lastCompactAt: number | null;
  proposalId: string | null;
};

const MSG_TEXT_CAP = 14000;

export function contextNotesPath(root: string): string {
  return path.join(root, ".clasp", "context-notes.md");
}

export function loadStickyNotes(root: string): string {
  try {
    const p = contextNotesPath(root);
    if (!fs.existsSync(p)) return "";
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

export function saveStickyNotes(root: string, text: string): { ok: boolean; error?: string } {
  try {
    const dir = path.join(root, ".clasp");
    fs.mkdirSync(dir, { recursive: true });
    const body = String(text ?? "");
    const p = contextNotesPath(root);
    if (!body.trim()) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } else {
      fs.writeFileSync(p, body, "utf8");
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function outlineMessages(
  messages: Array<{ role: string; content: string }>,
): ContextMessageOutline[] {
  return messages.map((m) => {
    const content = String(m.content ?? "");
    const truncated = content.length > MSG_TEXT_CAP;
    const text = truncated ? content.slice(0, MSG_TEXT_CAP) : content;
    return {
      role: String(m.role || "unknown"),
      chars: content.length,
      tokens: estimateTokens(content),
      preview: content.replace(/\s+/g, " ").trim().slice(0, 180),
      text,
      truncated,
    };
  });
}

export function emptyUsage(partial?: Partial<ContextUsage>): ContextUsage {
  const breakdown = {
    system: 0,
    messages: 0,
    stickyNotes: 0,
    ...(partial?.breakdown || {}),
  };
  return {
    used: partial?.used ?? 0,
    window: partial?.window ?? 32768,
    pct: partial?.pct ?? 0,
    source: partial?.source ?? "estimate",
    breakdown,
  };
}

export function emptyContextSnapshot(partial?: Partial<ContextCapsuleSnapshot>): ContextCapsuleSnapshot {
  return {
    running: partial?.running ?? false,
    runId: partial?.runId ?? null,
    phase: partial?.phase ?? "idle",
    task: partial?.task ?? "",
    usage: emptyUsage(partial?.usage),
    blocks: partial?.blocks ?? [],
    servedMemory: partial?.servedMemory ?? [],
    messages: partial?.messages ?? [],
    distilled: partial?.distilled ?? [],
    stickyNotes: partial?.stickyNotes ?? "",
    log: partial?.log ?? [],
    canManualCompact: partial?.canManualCompact ?? false,
    lastCompactAt: partial?.lastCompactAt ?? null,
    proposalId: partial?.proposalId ?? null,
  };
}

/** Build usage from blocks + messages + sticky, optionally preferring provider used. */
export function buildContextUsage(opts: {
  window: number;
  blocks: Array<{ tokens: number }>;
  messages: Array<{ role: string; content: string }>;
  stickyNotes: string;
  /** Prefer this when > 0 (last provider prompt tokens). */
  providerUsed?: number;
}): ContextUsage {
  const window = Math.max(1, opts.window || 32768);
  const system = opts.blocks.reduce((n, b) => n + (b.tokens || 0), 0);
  const messagesJoined = opts.messages.map((m) => String(m.content || "")).join("\n");
  const messages = opts.messages.length ? estimateTokens(messagesJoined) : 0;
  const stickyNotes = estimateTokens(opts.stickyNotes || "");

  let used: number;
  let source: ContextUsage["source"] = "estimate";
  if (opts.providerUsed && opts.providerUsed > 0) {
    used = opts.providerUsed;
    source = "provider";
  } else if (opts.messages.length > 0) {
    used = messages;
  } else {
    used = system;
  }

  return {
    used,
    window,
    pct: Math.min(100, (used / window) * 100),
    source,
    breakdown: { system, messages, stickyNotes },
  };
}
