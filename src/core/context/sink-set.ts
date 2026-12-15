/**
 * NEVER-EVICTED SINK SET — the context that compaction may not drop or compress.
 *
 * WHY THIS EXISTS
 * ---------------
 * `docs/harness-deepseek-architecture-spec.md` §2: "Invariants/CORE/STANDARD form
 * a never-evicted sink set." Compaction currently treats every message outside the
 * hot tail as distillable, so the authoritative bar — the CORE invariant block,
 * the served STANDARD and the active task contract — is only safe by accident of
 * position (it happens to sit in the head or a system block).
 *
 * WHAT IS WIRED HERE IS THE REAL OBJECT
 * -------------------------------------
 * Nothing in this file re-types a bar. The entries are produced by the modules
 * that already own them:
 *   - CORE + INSTRUCTION PRECEDENCE  → `renderCoreInvariants()` (`context/core-invariants.ts`)
 *   - STANDARD                       → `renderStandardBlock()` / `STANDARD_HEADER` (`context/standards.ts`),
 *                                      or the exact served body when the caller has it
 *   - ACTIVE TASK CONTRACT           → `renderTaskRunContract(contract, effort)` (`agent/task-controller.ts`)
 *                                      from the live `TaskRunContract` object
 * Structural markers used to recognise a *carrier* message are DERIVED from those
 * rendered blocks and their real constants, never written as new literals.
 *
 * HOW A MESSAGE IS RECOGNISED
 * ----------------------------
 * A message is a sink carrier when its content contains a sink block exactly
 * (`matchedBy: "exact"`), or — for a block re-rendered for another dose or another
 * standard body — when it carries every derived marker of the entry
 * (`matchedBy: "marker"`). The receipt records which, because "exact" text and a
 * structural marker are different strengths of evidence.
 */
import { createHash } from "crypto";
import type { ChatMessage } from "../providers/types";
import type { ModelDose } from "../memory/field";
import { renderCoreInvariants } from "./core-invariants";
import { STANDARD_HEADER, loadStandards, renderStandardBlock, type Standard } from "./standards";
import { renderTaskRunContract, type TaskRunContract } from "../agent/task-controller";

export type SinkKind = "core-invariants" | "standard" | "task-contract";

export interface SinkEntry {
  kind: SinkKind;
  /** The real producer of this text, named for the receipt. */
  source: string;
  text: string;
  sha256: string;
  chars: number;
  /** Derived structural markers. A carrier must contain ALL of them. */
  markers: string[];
  /** True when the entry came from a live renderer rather than a caller-supplied body. */
  live: boolean;
}

export interface SinkSetInput {
  /** The live task contract from the loop. Not a copy of its text. */
  contract?: TaskRunContract | null;
  effort?: ModelDose;
  /** The exact served STANDARD body, when the compiler already has it. */
  standardText?: string | null;
  /** Loaded standard records, rendered with the real renderer. */
  standards?: Standard[];
  /** Project root; loads the real standard from disk when nothing else is supplied. */
  root?: string;
}

export interface SinkSet {
  entries: SinkEntry[];
  kinds: SinkKind[];
  /** Short labels for a receipt line. */
  labels: string[];
}

export interface SinkCarrier {
  /** 0-based index in the history that was classified. */
  messageIndex: number;
  kind: SinkKind;
  matchedBy: "exact" | "marker";
  markers?: string[];
}

export interface SinkAudit {
  set: SinkSet;
  carriers: SinkCarrier[];
  /** Message indexes reserved verbatim by the sink set. */
  exemptIndexes: number[];
}

function sha256(text: string): string {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

/** Heading lines of a rendered block, in order — the block's own structure. */
function headingLines(text: string): string[] {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^#{2,3}\s+\S/.test(line));
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function entryFor(
  kind: SinkKind,
  source: string,
  text: string,
  markers: string[],
  live: boolean,
): SinkEntry | null {
  const body = String(text || "");
  if (!body.trim()) return null;
  return {
    kind,
    source,
    text: body,
    sha256: sha256(body),
    chars: body.length,
    markers: dedupe(markers),
    live,
  };
}

export function buildSinkSet(input: SinkSetInput = {}): SinkSet {
  const entries: SinkEntry[] = [];

  const coreText = renderCoreInvariants();
  const core = entryFor(
    "core-invariants",
    "src/core/context/core-invariants.ts:renderCoreInvariants",
    coreText,
    headingLines(coreText),
    true,
  );
  if (core) entries.push(core);

  let standardText = String(input.standardText || "");
  let standardLive = Boolean(input.standardText);
  let standardSource = "src/core/context/standards.ts:served-standards-body";
  if (!standardText && input.standards && input.standards.length) {
    standardText = renderStandardBlock(input.standards);
    standardLive = true;
    standardSource = "src/core/context/standards.ts:renderStandardBlock";
  }
  if (!standardText && input.root) {
    try {
      // Same set the compiler serves: project standards over a promoted global bar (compiler.ts).
      const loaded = loadStandards(input.root, { includeGlobal: true });
      if (loaded.length) {
        standardText = renderStandardBlock(loaded);
        standardLive = true;
        standardSource = "src/core/context/standards.ts:renderStandardBlock(loadStandards)";
      }
    } catch {
      // A missing/unreadable standard directory is not a sink entry; the receipt
      // simply reports that STANDARD was not in the sink set this pass.
      standardText = "";
    }
  }
  if (standardText.trim()) {
    // `## STANDARD` is always the block's first line and `STANDARD_HEADER` is the
    // real constant the compiler puts above a served standard, so both hold for a
    // re-rendered body; the named `### section` headings do not, so they are not
    // markers.
    const standard = entryFor(
      "standard",
      standardSource,
      standardText,
      [headingLines(standardText)[0], STANDARD_HEADER],
      standardLive,
    );
    if (standard) entries.push(standard);
  }

  if (input.contract) {
    const rendered = renderTaskRunContract(input.contract, input.effort ?? "compact");
    const headings = headingLines(rendered);
    const prefix = (headings[0] || "").split("(")[0].trim();
    // The heading carries the effort dose ("(compact effort)"), which changes with
    // the run's dose; the prefix before the parenthesis is the stable marker.
    const contract = entryFor(
      "task-contract",
      "src/core/agent/task-controller.ts:renderTaskRunContract",
      rendered,
      [prefix],
      true,
    );
    if (contract) entries.push(contract);
  }

  return {
    entries,
    kinds: entries.map((entry) => entry.kind),
    labels: entries.map((entry) => `${entry.kind}:${entry.sha256.slice(0, 12)}`),
  };
}

/** True when this message carries any sink block. */
export function sinkCarrierFor(message: ChatMessage, set: SinkSet): SinkCarrier | undefined {
  const content = String(message.content || "");
  if (!content) return undefined;
  for (const entry of set.entries) {
    if (content.includes(entry.text)) {
      return { messageIndex: -1, kind: entry.kind, matchedBy: "exact" };
    }
  }
  for (const entry of set.entries) {
    if (!entry.markers.length) continue;
    const matched = entry.markers.filter((marker) => content.includes(marker));
    if (matched.length === entry.markers.length) {
      return { messageIndex: -1, kind: entry.kind, matchedBy: "marker", markers: matched };
    }
  }
  return undefined;
}

/** Classify a whole history in one pass (message indexes are 0-based, as given). */
export function auditSinkSet(messages: ChatMessage[], set: SinkSet): SinkAudit {
  const carriers: SinkCarrier[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const carrier = sinkCarrierFor(messages[index], set);
    if (carrier) carriers.push({ ...carrier, messageIndex: index });
  }
  return {
    set,
    carriers,
    exemptIndexes: [...new Set(carriers.map((carrier) => carrier.messageIndex))].sort((a, b) => a - b),
  };
}
