import type { Registry } from "../tools/registry";
import { getPinterestApiToken, renderPinterestPins, searchPinterestPins } from "../research/pinterest-api";

/** Official Pinterest API search. Only served when the user supplied a token. */
export function registerPinterestTool(registry: Registry): void {
  registry.register({
    name: "pinterest_search",
    description:
      "Search Pinterest through the official API using the user's own developer token. Use for visual/design inspiration only. " +
      "Requires SETUP → AGENT DEFAULTS → PINTEREST API; this is not scraping and does not read Pinterest cookies or passwords.",
    availability: () => !!getPinterestApiToken(),
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What visual direction, subject, style or technique to look up" },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Number of pins to fetch (default 12)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    toolsets: ["core", "web"],
    tier: "network",
    semantics: {
      purpose: "Official Pinterest API pin search for user-authorized visual inspiration.",
      prerequisites: ["a locally stored Pinterest developer API token"],
      authority: ["read", "network"],
      evidenceType: ["render"],
      sideEffects: [],
      resultShape: "pin metadata + image URLs + source attribution",
    },
    handler: async (args, ctx) => {
      const query = String(args.query || "").trim();
      const limit = Number(args.limit) || 12;
      if (!query) return { ok: false, output: "", error: "query is required" };
      const result = await searchPinterestPins(query, limit, ctx.signal);
      if (!result.ok) return { ok: false, output: "", error: result.error };
      return {
        ok: true,
        output: renderPinterestPins(query, result.pins),
        data: { query, pins: result.pins },
      };
    },
  });
}
