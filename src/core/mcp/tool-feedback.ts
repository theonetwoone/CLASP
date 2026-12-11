/**
 * Actionable feedback for a failed MCP tool call.
 *
 * A bare `MCP error -32001: Request timed out` made a local model replay the
 * same analysis call for eight iterations until the user cancelled. An error
 * the model receives must say WHAT failed, whether retrying the same call can
 * help, and which next tool is the right one.
 */
export function mcpFailureHint(server: string, tool: string, error: string, durationMs: number): string {
  const message = String(error || "");
  const elapsed = durationMs > 0 ? `${(durationMs / 1000).toFixed(1)}s` : "the call budget";
  const identity = `${server}/${tool}`;
  if (/timed out|timeout|-32001|RequestTimeout/i.test(message)) {
    return (
      `${identity} exceeded ${elapsed}. ` +
      (/(?:rea|ghidra|ida)__/i.test(tool)
        ? "A first Ghidra/JADX analysis can legitimately take 2-5 minutes. Do NOT replay the identical call; " +
          "wait for that analysis to finish, then call binary_session/list_procedures (native) or " +
          "inspect_android_package (APK) to reuse the cached result. If it fails again, run unified_status and " +
          "report the backend status instead of guessing."
        : "The backend did not answer in time. Check unified_status/mcp_list, then retry once with a smaller " +
          "request or a different tool; do not repeat the identical call unchanged.")
    );
  }
  if (/abort|cancel/i.test(message)) {
    return `${identity} was aborted (run cancellation or a superseding signal). This is not proof the tool or backend is missing; do not retry while the run is cancelled.`;
  }
  if (/unknown tool|not found|schema changed|disappeared/i.test(message)) {
    return `${identity} is no longer in the server's current schema. Refresh the MCP server (mcp_refresh/mcp_list), then use a tool name from the refreshed list; do not call the stale name again.`;
  }
  if (/connect|econn|spawn|enoent|offline|unreachable|not running/i.test(message)) {
    return `${identity} could not reach the MCP backend. Run unified_status (or mcp_list) to name the unavailable backend, fix/reconnect it, and only then retry; an unavailable backend is not a tool-schema problem.`;
  }
  return `${identity} failed. Read the error above, change the call or tool rather than replaying it unchanged, and report the backend state if it persists.`;
}
