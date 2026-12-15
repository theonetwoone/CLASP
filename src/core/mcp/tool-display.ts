/** Human-facing identity of a locally registered MCP tool (`mcp_<server>_<tool>`). */
export interface McpToolDisplay {
  server: string;
  tool: string;
  label: string;
  longRunning: boolean;
}

export function parseMcpLocalToolName(name: string): McpToolDisplay | null {
  const raw = String(name || "");
  if (raw === "mcp_find_tools") return null; // Local schema search has no server or transport.
  const match = /^mcp_([a-z0-9][a-z0-9-]*)_(.+)$/i.exec(raw);
  if (!match) return null;
  const server = match[1];
  const tool = match[2];
  return {
    server,
    tool,
    label: `${server}/${tool}`,
    longRunning: /^(?:rea|ghidra|ida)__/i.test(tool),
  };
}

export function isMcpLocalToolName(name: string): boolean {
  return parseMcpLocalToolName(name) !== null;
}
