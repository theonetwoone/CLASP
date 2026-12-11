// Engine event contract + mascot activity annotation.
//
// Every event the loop emits is stamped with the canonical MascotActivity so
// any client surface (TUI, desktop mascot) renders the same semantic state.
// Ported from claspide/mascot_activity.py — same 14 states, same sticky
// timings, same "unknown active work never looks idle" priority.

/** The 14-state semantic activity contract shared by all client surfaces. */
export enum MascotActivity {
  Idle = "idle",
  Planning = "planning",
  Inspecting = "inspecting",
  Researching = "researching",
  Remembering = "remembering",
  Tooling = "tooling",
  Editing = "editing",
  Verifying = "verifying",
  Consulting = "consulting",
  Waiting = "waiting",
  Success = "success",
  Degraded = "degraded",
  Error = "error",
  Cancelled = "cancelled",
}

export type EngineEventType =
  | "run"
  | "thought"
  /** Live reasoning/thinking deltas while a response streams (not archived). */
  | "reasoning"
  | "token"
  | "tool_call"
  | "tool_result"
  | "status"
  | "error"
  | "result"
  | "permission";

export interface EngineEvent {
  type: EngineEventType;
  timestamp: number;
  data: Record<string, unknown>;
  mascotActivity: MascotActivity;
  /** Ms the mascot should hold this state; -1 = hold until replaced. */
  mascotStickyMs: number;
  mascotStatus: string;
}

/** How long terminal-ish activities stay on screen before reverting. */
const STICKY_MS: Partial<Record<MascotActivity, number>> = {
  [MascotActivity.Success]: 1800,
  [MascotActivity.Error]: 2500,
  [MascotActivity.Degraded]: 900,
  [MascotActivity.Cancelled]: -1,
};

const STATUS_VERBS: Record<MascotActivity, string> = {
  [MascotActivity.Idle]: "ready",
  [MascotActivity.Planning]: "planning",
  [MascotActivity.Inspecting]: "inspecting the project",
  [MascotActivity.Researching]: "researching",
  [MascotActivity.Remembering]: "compiling and remembering",
  [MascotActivity.Tooling]: "using a tool",
  [MascotActivity.Editing]: "editing",
  [MascotActivity.Verifying]: "verifying",
  [MascotActivity.Consulting]: "consulting the optional reviewer",
  [MascotActivity.Waiting]: "waiting for permission",
  [MascotActivity.Success]: "finished successfully",
  [MascotActivity.Degraded]: "correcting after a tool refusal",
  [MascotActivity.Error]: "encountered a runtime error",
  [MascotActivity.Cancelled]: "cancelled",
};

/** Gate / edit misses / finish bounce — not app crashes. */
export function isCorrectiveToolFailure(message: string): boolean {
  const msg = String(message || "").toLowerCase();
  if (!msg.trim()) return false;
  return (
    /finish not accepted yet/.test(msg) ||
    /not accepted yet/.test(msg) ||
    /verify_ui refused/.test(msg) ||
    /oldtext not found/.test(msg) ||
    /denied by user/.test(msg) ||
    /coveragepartialack/.test(msg) ||
    /assessment must/.test(msg) ||
    /skill_save denied/.test(msg) ||
    /no project files were changed this run/.test(msg)
  );
}

// Tool-name → activity. Substring rules catch families (memory_*, fetch_*).
const INSPECT_TOOLS = new Set([
  "read_file",
  "read_files",
  "list_files",
  "search_files",
  "project_info",
  "git_status",
  "git_diff",
  "git_log",
]);
const EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "create_dir",
  "delete_file",
  "git_commit",
]);
/**
 * Tools that map to `MascotActivity.Verifying`.
 *
 * `verify_states` is listed even though the `/test|verify|lint|typecheck/` fallback below would already
 * catch its name: the fallback is a regex over the NAME, and this set is the file's own record of which
 * tools verify. A tool that declares `evidenceType: ["render","browser-state"]` and is not named
 * `verify*` would be silently Inspecting here — the declared class is the real answer, and this set is
 * a NAME LIST with no registry handle in scope at the event mapper (`activityForEvent(type, data)` is
 * called from the UI bridge with no composition). Recorded as a deliberate gap, not silently fixed.
 */
const VERIFY_TOOLS = new Set(["run_tests", "inspect_artifact", "verify_ui", "verify_states"]);
const PREVIEW_TOOLS = new Set(["open_preview"]);
const RESEARCH_TOOLS = new Set([
  "fetch_url",
  "web_search",
  "research_brief",
  "research_walk",
  "browse_page",
  "research_page",
  "research_source_propose",
  "research_source_list",
  "research_source_set_status",
  "research_capsule_write",
  "research_capsule_set_status",
  "research_query",
]);
const BASELINE_TOOLS = new Set(["baseline_list", "baseline_read"]);

function activityForTool(tool: string): MascotActivity {
  const t = tool.toLowerCase();
  if (t === "finish") return MascotActivity.Success;
  if (t === "todo") return MascotActivity.Planning;
  if (t.startsWith("custom_") || t === "tool_propose" || t === "tool_list_custom") {
    return MascotActivity.Tooling;
  }
  if (PREVIEW_TOOLS.has(t)) return MascotActivity.Tooling;
  if (RESEARCH_TOOLS.has(t) || /browser|fetch|research|ingest/.test(t)) {
    return MascotActivity.Researching;
  }
  if (VERIFY_TOOLS.has(t) || /test|verify|lint|typecheck/.test(t)) {
    return MascotActivity.Verifying;
  }
  if (EDIT_TOOLS.has(t)) return MascotActivity.Editing;
  if (t.startsWith("memory") || /memory|compact|distill/.test(t)) {
    return MascotActivity.Remembering;
  }
  if (BASELINE_TOOLS.has(t) || t.startsWith("baseline")) {
    return MascotActivity.Inspecting;
  }
  if (INSPECT_TOOLS.has(t) || /read|list|search|inspect/.test(t)) {
    return MascotActivity.Inspecting;
  }
  return MascotActivity.Tooling;
}

/** Resolve the mascot activity for an event. Error > waiting > degraded >
 *  cancelled > terminal result > tool mapping > planning > idle. */
export function activityForEvent(
  type: EngineEventType,
  data: Record<string, unknown> = {},
): MascotActivity {
  if (type === "error") return MascotActivity.Error;
  if (type === "permission") {
    const state = String(data.state ?? "requested").toLowerCase();
    if (state === "requested" || state === "pending" || state === "waiting") {
      return MascotActivity.Waiting;
    }
    return data.decision === "deny" ? MascotActivity.Degraded : MascotActivity.Tooling;
  }
  if (type === "result") {
    const stop = String(data.stopReason ?? "");
    if (stop === "cancelled") return MascotActivity.Cancelled;
    if (stop === "error") return MascotActivity.Error;
    if (stop === "budget" || stop === "incomplete") return MascotActivity.Degraded;
    return MascotActivity.Success;
  }
  if (type === "tool_call") {
    const tool = String(data.tool ?? data.name ?? "");
    // A finish *attempt* still has to pass the delivery/craft/task gates. Show
    // verification until its tool_result confirms acceptance; otherwise the UI
    // flashes a false success state immediately before a corrective denial.
    if (tool.toLowerCase() === "finish") return MascotActivity.Verifying;
    return activityForTool(tool);
  }
  if (type === "tool_result") {
    const tool = String(data.tool ?? data.name ?? "");
    const msg = `${data.error ?? ""}\n${data.output ?? ""}`;
    if (
      tool === "finish" &&
      (data.blocked === true || /run ended incomplete:\s*blocked/i.test(msg))
    ) {
      return MascotActivity.Degraded;
    }
    // finish gate bounce returns ok:true with corrective text — not Success.
    if (tool === "finish" && /not accepted yet/i.test(msg)) {
      return MascotActivity.Degraded;
    }
    if (data.ok === false) {
      return isCorrectiveToolFailure(msg)
        ? MascotActivity.Degraded
        : MascotActivity.Error;
    }
    // Legacy: some callers put error text with ok omitted.
    if (data.error && isCorrectiveToolFailure(String(data.error))) {
      return MascotActivity.Degraded;
    }
    if (data.error) return MascotActivity.Error;
    return activityForTool(tool);
  }
  if (type === "status" && data.degraded) return MascotActivity.Degraded;
  if (type === "status") {
    const hint = String(data.mascotHint || data.activity || "").toLowerCase();
    if (hint === "idle" || data.mcpIdle) return MascotActivity.Idle;
    if (hint === "inspecting") return MascotActivity.Inspecting;
    if (hint === "researching") return MascotActivity.Researching;
    if (hint === "remembering") return MascotActivity.Remembering;
    if (hint === "verifying") return MascotActivity.Verifying;
    if (hint === "tooling") return MascotActivity.Tooling;
    if (hint === "success") return MascotActivity.Success;
    if (hint === "error") return MascotActivity.Error;
    if (data.mcp) return MascotActivity.Tooling;
    const msg = String(data.message || "").toLowerCase();
    if (/^capability (active|released):/.test(msg)) {
      if (/\bmemory\b/.test(msg)) return MascotActivity.Remembering;
      if (/\bresearch\b/.test(msg)) return MascotActivity.Researching;
      return MascotActivity.Planning;
    }
    if (/context compiled|waiting for first token|keep-alive|calling /.test(msg)) {
      return MascotActivity.Planning;
    }
    if (/structure|inventor|project map|pass 0|pass a/i.test(msg)) {
      return MascotActivity.Inspecting;
    }
    if (/\b(distill|serving capsules|compiling standard)\b/i.test(msg)) {
      return MascotActivity.Remembering;
    }
    if (/estimate|research|download/i.test(msg)) return MascotActivity.Researching;
    return MascotActivity.Planning;
  }
  if (type === "run" || type === "thought" || type === "reasoning" || type === "token") {
    return MascotActivity.Planning;
  }
  return MascotActivity.Idle;
}

/** Stamp mascot semantics onto raw event data, producing a full EngineEvent. */
export function annotateEvent(
  type: EngineEventType,
  data: Record<string, unknown> = {},
): EngineEvent {
  const activity = activityForEvent(type, data);
  const mcpMsg = data.mcp && data.message != null ? String(data.message).trim() : "";
  return {
    type,
    timestamp: Date.now(),
    data: { ...data },
    mascotActivity: activity,
    mascotStickyMs: STICKY_MS[activity] ?? 0,
    mascotStatus: mcpMsg || "Clasp is " + STATUS_VERBS[activity] + ".",
  };
}

export type EventListener = (event: EngineEvent) => void;

/** Minimal synchronous emitter — the loop pushes, clients subscribe. */
export class Emitter {
  private listeners: EventListener[] = [];

  on(listener: EventListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  emit(type: EngineEventType, data: Record<string, unknown> = {}): EngineEvent {
    const event = annotateEvent(type, data);
    for (const listener of this.listeners.slice()) {
      try {
        listener(event);
      } catch {
        // A broken client listener must never take the engine down.
      }
    }
    return event;
  }
}
