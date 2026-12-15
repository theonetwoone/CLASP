import { instructionText } from "./task-input";

/**
 * Determine the requested product from the instruction, never from a topic in the source.
 * "make a high quality global capsule of this effect" and "... of this CSS button" request
 * identical workflows. A creation verb near a quoted brief or a compound noun does not.
 */
export function isIngestAsk(task: string): boolean {
  const t = instructionText(String(task || "")).toLowerCase().trim();
  if (!t) return false;
  const command = t.replace(/^(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?/, "");
  if (/^(?:ingest|digest|capsuli[sz]e)\b/.test(command)) return true;
  // Preserve the established direct composer shortcut with a named source.
  if (/^capsule(?:\s+ingest\b|[-:]|$|\s+(?:this|the|these|that|my|https?:\/\/|path\s*=|[a-z]:\\|["“]|[^\s]+\.(?:pdf|md|txt|docx?|epub)\b))/.test(command)) return true;

  // Anchor the grammatical object. Do not scan explanatory text for words that veto
  // a clear request, or accept words inside URLs, quotes, filenames or a second clause.
  // A supplied path or URL can itself precede "as/into a capsule". Keep the
  // destination visible without treating any word in the path as an instruction.
  const clause = command
    .replace(/https?:\/\/\S+|(?:[a-z]:\\|\/(?:home|users)\/)\S+/g, "source")
    .replace(/["“][^"”\n]*["”]/g, "source");
  const object = clause.match(/^(?:make|create|build|write|author|produce|craft|generate|save|distill|turn|store)\s+([^\n"'“”\x60:;.!?]{0,100}?)\bcapsules?\b(.*)/);
  if (object) {
    const prefix = object[1].trim();
    const tail = object[2].trim();
    const modifiers = prefix.split(/\b(?:into|as)\b/).pop()!.trim();
    const direct = !/\b(?:the|this|my|our|that|existing|of|about|for|using|with|from|on|to|and|or|in|by|like|without)\b/.test(modifiers);
    const sourceFollows = /^(?:$|[.,:;!?]|https?:\/\/|(?:of|from|for|about|on|that|to|using|based|so|with|into|in|covering|explaining|describing|called|named)\b)/.test(tail);
    if (direct && sourceFollows) return true;
  }
  // "distill" alone often means DISTILL STANDARD — only count with capsule/memory wording.
  if (
    /^(?:please\s+)?distill\b/.test(t.trim()) &&
    /\b(capsule|memory|ingest|pdf|book|folder)\b/.test(t) &&
    !/\b(standard|baseline|quality checklist)\b/.test(t)
  ) {
    return true;
  }
  if (/^(learn from|remember (this|the|it)|put (this|it) in memory)\b/.test(command)) {
    return true;
  }
  return false;
}

/**
 * Shell "find the PDF/book" cheats — ingest already takes absolute paths.
 * Refuse these instead of opening a permission gate the model can farm.
 */
export function isIngestFileHuntCommand(command: string): boolean {
  const cmd = String(command || "");
  if (!cmd.trim()) return false;
  const listing =
    /\b(dir|ls|ll|Get-ChildItem|gci|find|where\.exe|where\b|locate|forfiles|tree)\b/i.test(
      cmd,
    );
  if (!listing) return false;
  if (/\*\.(pdf|epub|md|txt|docx?|html?|pptx?)\b/i.test(cmd)) return true;
  if (
    /\b(pdf|epub|docx?)\b/i.test(cmd) &&
    /(\.\.|[A-Za-z]:\\|\/Users\/|\/home\/|Downloads|Documents|recur|\/s\b|-Recurse)/i.test(cmd)
  ) {
    return true;
  }
  // Parent / outside walk while listing files during ingest.
  if (/\.\.[/\\]/.test(cmd)) return true;
  return false;
}

/** Absolute path the MEMORY DIGEST UI put in the task (if any). */
export function ingestPathFromTask(task: string): string {
  const m = String(task || "").match(/\bpath\s*=\s*("(?:\\.|[^"\\])*")/i);
  if (!m) return "";
  try {
    return JSON.parse(m[1]) as string;
  } catch {
    return "";
  }
}

export function ingestNoShellHuntMessage(task?: string): string {
  const p = ingestPathFromTask(task || "");
  return (
    "refused: do not hunt for the source with run_command / dir / ls / Get-ChildItem. " +
    "Call the ingest tool with the absolute path already given" +
    (p ? ` (path=${JSON.stringify(p)})` : " in the task") +
    ". Ingest may read outside the project; shell may not."
  );
}

export const INGEST_MEMORY_REQUIRED_MESSAGE =
  "finish not accepted yet: this was an ingest/digest ask but no reconstruction-tested capsule proposal passed. " +
  "Call capsule_ingest once with the complete supplied source set, or resume its durable job id. The host advances extraction, notebooks, coverage, grouping, reconstruction, repair, and pending proposals. " +
  "Do not manually replay ingest, ingest_note, browsing, or memory_propose choreography. " +
  "The fresh receiver and semantic judge must pass, or the exact deficient bands/edges must remain reported. " +
  "Do not finish on 'already digested' when memory_read is empty — that means a hollow registry entry, not success. " +
  "Resume or retry the exact job gap; use capsule_repair only for judge-named deficient bands or edges.";


/**
 * Authoritative source-acquisition routing for ingest runs.
 * The point is to prevent route oscillation and source-feature hallucination.
 */
export function ingestSourceRoutingConstraint(): string {
  return [
    "## INGEST SOURCE ROUTING",
    "Pass the whole mixed source list or discovery topic to capsule_ingest once. Its host-owned runner chooses rendered HTML, structured direct responses, local files, or media adapters; switches a weak route once; stores full canonical content; and advances from durable hashes.",
    "Supplied sources stay authoritative. Discovery is used only for a topic-only request. Missing features remain absent/unknown rather than being invented.",
  ].join("\n");
}

export const CAPSULE_INGEST_CANCEL_DESCRIPTION =
  "Cancel a mistaken capsule-ingest start in this chat and restore ordinary tools. " +
  "Use it when ingest isolation began because the model called capsule_ingest, or because the chat was classified as ingest, but the user's actual ask is not ingest. " +
  "Cancels only ingest jobs owned by this chat run, then lifts source isolation so workspace/research tools can be opened. " +
  "Do not use this in Memory-section Capsule Ingest (direct mode): those jobs are host-owned — pause/abort them from the MEMORY ingest panel. " +
  "This is not a substitute for finishing a real ingest; it is the escape hatch when ingest was the wrong workflow.";

export const INGEST_ISOLATION_RELEASED_MESSAGE =
  "Capsule ingest for this chat was cancelled as a mistaken start. Source isolation is lifted. " +
  "The original user ask is still the task. Use the restored tools (workspace, research, inspection) as that ask requires. " +
  "Do not resume capsule_ingest unless the user explicitly asks to ingest.";

export const MEMORY_SECTION_INGEST_CANCEL_REFUSAL =
  "capsule_ingest_cancel is unavailable in Memory-section Capsule Ingest (direct mode). " +
  "That session was started from MEMORY on purpose. Pause or abort the job from the MEMORY ingest panel.";

/** Subsequent provider calls need the objective and durable job receipt, not a
 * repeated wall of source URLs. The exact list remains in TaskContract/job JSON. */
export function compactIngestPromptTask(task: string): string {
  const urls = String(task || "").match(/https?:\/\/[^\s)\]}>'\"]+/gi) || [];
  if (urls.length < 4) return task;
  const without = urls.reduce((value, url) => value.replace(url, ""), String(task || ""));
  return `${without.replace(/\n{3,}/g, "\n\n").trim()}\n\n[${urls.length} supplied source URLs are retained in the durable ingest job; call capsule_ingest once rather than replaying them.]`;
}
