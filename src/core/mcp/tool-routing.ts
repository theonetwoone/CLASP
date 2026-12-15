import type { Registry, ToolSemantics } from "../tools/registry";
import type { ToolSpec } from "../providers/types";
import type { McpClientServer, McpRemoteToolInfo } from "./client-store";

export interface McpCandidate {
  server: McpClientServer;
  remote: McpRemoteToolInfo;
  spec: ToolSpec;
  semantics: ToolSemantics;
}

interface McpRoutingOptions {
  enabled: boolean;
  local: boolean;
  task: string;
  messageLimitTokens: number;
  estimateTokens: (text: string) => number;
}

// Each run owns a registry. A search in one run must never retarget another,
// including a delegated run sharing the same MCP client manager.
const routes = new WeakMap<Registry, McpToolRoute>();
export function configureMcpRouting(registry: Registry, options: McpRoutingOptions): void {
  routes.set(registry, new McpToolRoute(options));
}
export function mcpRouting(registry: Registry): McpToolRoute | undefined {
  return routes.get(registry);
}

function terms(value: string): Set<string> {
  const words = value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return new Set(words.filter(word => word.length > 1 && !/^(?:the|to|is|of|in|it|on|at|an|and|for|with|this|that|from|use|tool|mcp)$/.test(word)));
}

function score(candidate: McpCandidate, query: string, words: Set<string>): number {
  if (query === candidate.spec.name || query === candidate.remote.name.toLowerCase()) return 10000;
  const name = terms(candidate.remote.name);
  const description = terms((candidate.remote.description || "").slice(0, 512));
  let total = 0;
  for (const word of words) total += name.has(word) ? 8 : description.has(word) ? 1 : 0;
  return total;
}

/** Ranks only live, already granted tools. It cannot grant a server or call a tool. */
export class McpToolRoute {
  private readonly costs = new Map<string, { hash: string; cost: number }>();
  private readonly taskWords: Set<string>;
  private readonly budget: number;
  focus?: { query: string; server?: string };
  constructor(readonly options: McpRoutingOptions) {
    this.taskWords = terms(options.task.slice(0, 8192));
    this.budget = Math.min(options.local ? 8192 : 16384, Math.floor(options.messageLimitTokens * 0.1));
  }

  private cost({ spec, remote }: McpCandidate): number {
    const known = this.costs.get(spec.name);
    if (known && known.hash === remote.schemaHash) return known.cost;
    const cost = Math.max(1, this.options.estimateTokens(JSON.stringify(spec)) + 1);
    if (remote.schemaHash) this.costs.set(spec.name, { hash: remote.schemaHash, cost });
    return cost;
  }

  select(candidates: McpCandidate[]) {
    const query = this.focus?.query.trim().toLowerCase() || "";
    const words = terms(query);
    const ranked = candidates.map(candidate => {
      const focused = query && (!this.focus?.server || candidate.server.name === this.focus.server)
        ? score(candidate, query, words) : 0;
      const relevant = score(candidate, "", this.taskWords);
      // Browser inspection often needs navigation and a first observation even
      // when the user only names the final measurement.
      const setup = /^(?:browser_navigate|browser_snapshot)$/.test(candidate.remote.name) ? 12 : 0;
      return { candidate, focused, priority: relevant + setup };
    }).sort((a, b) => b.focused - a.focused || b.priority - a.priority);
    const selected: McpCandidate[] = [];
    const matches: string[] = [];
    let remaining = this.budget;
    for (const { candidate, focused } of ranked) {
      if (selected.length >= (this.options.local ? 16 : 32)) break;
      const cost = this.cost(candidate);
      if (cost > remaining) continue;
      remaining -= cost;
      selected.push(candidate);
      if (focused && matches.length < 8) matches.push(candidate.spec.name);
    }
    return { selected, matches, matched: ranked.some(item => item.focused > 0), budget: this.budget };
  }
}
