// 6a — COMPACTION BECOMES ADDRESSABLE (P0-8, M11).
//
// WHY THIS EXISTS
//
// `context.compacted` carried COUNTS: how many messages, how many capsules, how many exact anchors.
// Counts cannot be reopened. So when the program's own M11 asked "are compacted spans reopenable?",
// the honest answer was **0%** — the run could say it had dropped twelve messages and could not say
// which twelve, what was in them, or let anyone read them again. A reader of the ledger, and the
// model in a later turn, had no address to ask.
//
// This module produces the receipt that makes a pass addressable: `preserved[]` (what survived, with
// a digest and a prefix), `dropped[]` (what did not), and the dropped bytes themselves, which the
// caller stores under `evidence://<runId>/compaction-<n>` and names in the ledger row.
//
// WHAT IS DELIBERATELY NOT CLAIMED
//
// A dropped message being *readable again* is not the same as the run still having it in context, and
// this receipt does not pretend otherwise: it is evidence a reader can open, which is exactly what
// M11 measures. Nor does it commit the conversation anywhere private — it records what left the
// window, verbatim, so the drop is auditable rather than silent.

import * as crypto from "crypto";
import type { ChatMessage } from "../providers/types";

/** One message that left the window, with enough of it to recognise and reopen. */
export interface CompactionDroppedEntry {
  index: number;
  role: string;
  bytes: number;
  /** First 200 characters of the message, verbatim. */
  prefix: string;
  sha256: string;
}

/** One message that stayed, named the same way, so the two lists can be compared. */
export interface CompactionPreservedEntry {
  index: number;
  role: string;
  bytes: number;
  sha256: string;
}

export interface CompactionReceipt {
  schemaVersion: "clasp.compaction-receipt.v1";
  /** 1-based pass number within the run; the evidence id is `compaction-<n>`. */
  pass: number;
  preserved: CompactionPreservedEntry[];
  dropped: CompactionDroppedEntry[];
  /** Bytes that left the window this pass. */
  droppedBytes: number;
  /** Messages in, messages out — so a reader can check the arithmetic without the transcript. */
  before: number;
  after: number;
}

/**
 * The evidence id for a pass. Extracted so the receipt, the ledger row and any later reader cannot
 * disagree about the address — M11's whole claim is that the span RESOLVES.
 */
export function compactionEvidenceId(pass: number): string {
  return `compaction-${Math.max(1, Math.floor(Number(pass) || 1))}`;
}

function textOf(message: ChatMessage): string {
  return String(message?.content ?? "");
}

function digestOf(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Compare the window before and after a pass.
 *
 * MATCHING IS BY DIGEST, NOT BY IDENTITY, and that is deliberate: `maybeCompact` rebuilds its arrays,
 * so an untouched message can be a different object with identical text. Identity matching would
 * report every message as dropped, which is the one answer worse than the counts it replaces.
 * A message whose text appears the same number of times before and after is preserved; a
 * duplication that survives in part is reported as preserved, because the bytes are still there.
 */
export function compactionReceipt(input: {
  before: ChatMessage[];
  after: ChatMessage[];
  pass: number;
}): { receipt: CompactionReceipt; body: string } {
  // THE REVERT PROOF'S OWN EXIT for 6a's addressable receipt (target (i) / M11): with this on, a
  // pass carries no receipt at all — the pre-6a state, where the ledger could name a count and
  // nothing else. Checks (a)1 and (a)2 redden; nothing else reads this function.
  if (process.env.CLASP_REVERT_COMPACTION_RECEIPT === "1") {
    return {
      receipt: {
        schemaVersion: "clasp.compaction-receipt.v1",
        pass: Math.max(1, Math.floor(Number(input.pass) || 1)),
        preserved: [],
        dropped: [],
        droppedBytes: 0,
        before: input.before.length,
        after: input.after.length,
      },
      body: "",
    };
  }
  const remaining = new Map<string, number>();
  input.after.forEach((message) => {
    const key = digestOf(textOf(message));
    remaining.set(key, (remaining.get(key) || 0) + 1);
  });

  const preserved: CompactionPreservedEntry[] = [];
  const dropped: CompactionDroppedEntry[] = [];
  input.before.forEach((message, index) => {
    const text = textOf(message);
    const digest = digestOf(text);
    const left = remaining.get(digest) || 0;
    if (left > 0) {
      remaining.set(digest, left - 1);
      preserved.push({ index, role: String(message.role || ""), bytes: text.length, sha256: digest });
      return;
    }
    dropped.push({
      index,
      role: String(message.role || ""),
      bytes: text.length,
      prefix: text.slice(0, 200),
      sha256: digest,
    });
  });

  const receipt: CompactionReceipt = {
    schemaVersion: "clasp.compaction-receipt.v1",
    pass: Math.max(1, Math.floor(Number(input.pass) || 1)),
    preserved,
    dropped,
    droppedBytes: dropped.reduce((sum, entry) => sum + entry.bytes, 0),
    before: input.before.length,
    after: input.after.length,
  };
  return { receipt, body: renderCompactionReceipt(receipt, input.before) };
}

/**
 * The readable receipt. It carries the DROPPED BYTES VERBATIM — that is what makes the pass
 * reopenable rather than merely described — and it lists what survived so a reader can see the
 * arithmetic instead of trusting a count.
 */
export function renderCompactionReceipt(receipt: CompactionReceipt, before: ChatMessage[]): string {
  const lines: string[] = [
    `COMPACTION RECEIPT — pass ${receipt.pass} (${receipt.before} message(s) in, ${receipt.after} kept)`,
    `dropped: ${receipt.dropped.length} message(s), ${receipt.droppedBytes} bytes`,
    "",
    "PRESERVED (still in the window):",
    ...(receipt.preserved.length
      ? receipt.preserved.map((entry) => `  [${entry.index}] ${entry.role} · ${entry.bytes}b · ${entry.sha256}`)
      : ["  (none)"]),
    "",
    "DROPPED (verbatim, in full):",
  ];
  if (!receipt.dropped.length) {
    lines.push("  (none)");
  } else {
    for (const entry of receipt.dropped) {
      const original = textOf(before[entry.index]);
      lines.push(
        `--- [${entry.index}] ${entry.role} · ${entry.bytes}b · ${entry.sha256} ---`,
        original,
        `--- end [${entry.index}] ---`,
      );
    }
  }
  return lines.join("\n");
}
