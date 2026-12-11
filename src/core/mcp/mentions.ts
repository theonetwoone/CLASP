import { safeMcpServerName, type McpClientServer } from "./client-store";

/** The subset of a server the mention surface needs; keeps callers from fabricating a full record. */
export type McpMentionServer = Pick<McpClientServer, "name" | "scope" | "status" | "tools">;

/**
 * Servers granted by `@name` or `@mcp:name` in the ask.
 *
 * Quoted @"workspace/path" tags and email addresses are separate namespaces, so only bare
 * mentions are read here. A tag is the grant: the run loads that server's tool surface and
 * nothing else, which is what keeps a 224-tool server out of ordinary coding turns.
 */
export function extractMcpMentions(text: string, servers: McpMentionServer[]): string[] {
  const known = new Set(servers.map((s) => s.name));
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s([{])@(?:mcp:)?([A-Za-z][A-Za-z0-9_.-]*)(?=$|[\s)\]},;:!?])/g)) {
    const name = safeMcpServerName(match[1]);
    if (name && known.has(name)) found.add(name);
  }
  return [...found];
}

/** Picker rows for installed MCP servers. Inserted as `@<name>` — the dash form round-trips
 *  through `safeMcpServerName`, so what the user picks is exactly what grants the server. */
export function mcpMentionItems(servers: McpMentionServer[], query: string) {
  const needle = query.toLowerCase().replace(/^mcp:/, "").replace(/-/g, "_");
  return servers
    .filter((s) => !needle || s.name.includes(needle))
    .slice(0, 12)
    .map((s) => ({
      path: s.name.replace(/_/g, "-"),
      name: s.name,
      kind: "mcp" as const,
      detail:
        `MCP · ${s.scope} · ${s.status} · ${s.tools.length} tools` +
        (s.status === "enabled" ? " · @tag loads them" : " · not connected"),
    }));
}
