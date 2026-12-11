// Research tools — provider-agnostic web search + structured brief.
// Any tool-calling LLM can research without native browser/search support.

import * as fs from "fs";
import * as path from "path";
import { buildResearchBrief, researchBriefCapsuleFooter } from "../research/brief";
import { runDeepResearch } from "../research/deep-research";
import { runRenderedResearchWalk } from "../research/rendered-walk";
import type { Provider } from "../providers/types";
import { webSearch } from "../research/web-search";
import { normalizeResearchGate, ResearchGate } from "../research/hologram";
import { resolveFetchAllowlist } from "./fetch";
import { Registry, ToolContext, ToolResult } from "./registry";

/**
 * Seed a cited-source audit from a local text report named in the ask. This is
 * evidence routing only: URLs are extracted mechanically, while entailment
 * and sufficiency remain model-owned. Paths are confined to the project root.
 */
export function inferCitedResearchUrls(
  root: string,
  task: string,
  question = "",
  maxUrls = 16,
): string[] {
  const combined = `${task || ""}\n${question || ""}`;
  if (
    !/\b(?:audit|verify|validate|check)\b/i.test(combined) ||
    !/\b(?:cited|primary|source|documentation|commit)\b/i.test(combined)
  ) {
    return [];
  }
  const candidates = new Set<string>();
  const addPath = (value: string): void => {
    const cleaned = String(value || "")
      .trim()
      .replace(/^[`'"(\[]+|[`'"),\]]+$/g, "")
      .replace(/\\/g, "/");
    if (cleaned) candidates.add(cleaned);
  };
  for (const match of combined.matchAll(/`([^`]+\.(?:md|txt|html?))`/gi)) {
    addPath(match[1]);
  }
  for (const match of combined.matchAll(
    /(?:^|\s)((?:[\w.()-]+[\\/])+[\w.() -]+\.(?:md|txt|html?))(?=\s|$|[),.;:])/gi,
  )) {
    addPath(match[1]);
  }
  for (const match of combined.matchAll(/\b([\w.-]+\.(?:md|txt|html?))\b/gi)) {
    addPath(match[1]);
  }

  const projectRoot = path.resolve(String(root || ""));
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (urls.length >= Math.max(1, maxUrls)) break;
    try {
      const abs = path.resolve(projectRoot, candidate);
      const rel = path.relative(projectRoot, abs);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 750_000) continue;
      const body = fs.readFileSync(abs, "utf8");
      for (const raw of body.match(/https?:\/\/[^\s<>"'`]+/gi) || []) {
        const url = raw.replace(/[)\],.;:]+$/g, "");
        if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
        seen.add(url);
        urls.push(url);
        if (urls.length >= Math.max(1, maxUrls)) break;
      }
    } catch {
      // Missing/non-text paths simply do not contribute seeds.
    }
  }
  return urls;
}

export function mergeCitedResearchUrls(
  supplied: string[] | undefined,
  inferred: string[],
  frozenCorpus: boolean,
): string[] {
  return [
    ...new Set([
      ...(supplied ?? []).filter((url) => /^https?:\/\//i.test(String(url))),
      ...(frozenCorpus ? [] : inferred).filter((url) => /^https?:\/\//i.test(String(url))),
    ]),
  ];
}

export function registerResearchTools(
  registry: Registry,
  opts?: {
    allowlist?: string[];
    getGate?: () => ResearchGate;
    getRoot?: () => string;
    /** SETUP researchBriefMaxPages (default 5, max 8). */
    getBriefMaxPages?: () => number;
    /** Active session provider for the opt-in model-planned deep-research pass. */
    getProvider?: () => Provider | null;
  },
): void {
  const allowlist = opts?.allowlist ?? [];
  const getGate = opts?.getGate;
  const getRoot = opts?.getRoot;
  const getBriefMaxPages = opts?.getBriefMaxPages;
  const getProvider = opts?.getProvider;

  registry.register({
    name: "research_walk",
    description:
      "Model-directed rendered-site research for interactive or visual sources. " +
      "Starts at one observed/search-selected URL, renders the live page, exposes a generic action map, " +
      "records measured scroll/motion stages and animation data, " +
      "lets the active model choose bounded evidence-bearing GET links/sections, inspects screenshots when vision is available, " +
      "and runs a fresh adversarial audit. Pass assisted=true to let the user click focused elements into the context for each exact page URL. Use for galleries, dashboards, docs with meaningful internal navigation, " +
      "or when text fetches cannot select/understand visual candidates. Never use for login/forms/purchases or blind crawling.",
    parameters: {
      type: "object",
      properties: {
        goal: { type: "string", description: "the concrete research question this site walk must close" },
        url: { type: "string", description: "observed/search-selected http(s) starting URL" },
        effort: {
          type: "string",
          enum: ["compact", "standard", "detailed"],
          description: "walk and audit depth",
        },
        maxSteps: {
          type: "integer",
          description: "bounded rendered pages (1-12; effort supplies a lower default)",
        },
        allowExternal: {
          type: "boolean",
          description:
            "follow an observed external GET link (default true when no source allowlist is configured; false when one is)",
        },
        assisted: {
          type: "boolean",
          description:
            "Open a visible inspect surface on each rendered page. The user can click focused elements; they are captured with measured styles and crops, tagged to that page's URL, and returned with the walk.",
        },
        assistedTimeoutMs: {
          type: "integer",
          minimum: 15000,
          maximum: 300000,
          description: "assisted mode: wait per page for the user, default 120000ms.",
        },
      },
      required: ["goal", "url"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const provider = getProvider?.() ?? null;
      if (!provider) {
        return { ok: false, output: "", error: "research_walk requires the active model provider" };
      }
      if (!ctx.browsePage) {
        return { ok: false, output: "", error: "research_walk requires rendered browser support" };
      }
      const goal = String(args.goal ?? "").trim();
      const url = String(args.url ?? "").trim();
      let host = "";
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
        host = parsed.hostname.toLowerCase();
      } catch {
        return { ok: false, output: "", error: `research_walk url must be valid http(s): ${url}` };
      }
      const list = await resolveFetchAllowlist({ allowlist, getGate, getRoot });
      const gate = normalizeResearchGate(getGate?.() ?? "ungated");
      if (gate === "gated" && (!list.length || !list.includes(host))) {
        return {
          ok: false,
          output: "",
          error:
            `host ${host} is not approved for gated rendered research. ` +
            "Propose and approve the source before research_walk.",
        };
      }
      const effortRaw = String(args.effort ?? ctx.getEffort?.() ?? "standard").toLowerCase();
      const effort = effortRaw === "compact" || effortRaw === "detailed"
        ? effortRaw
        : "standard";
      const maxStepsRaw = Number(args.maxSteps);
      const maxSteps = Number.isFinite(maxStepsRaw)
        ? Math.max(1, Math.min(12, Math.floor(maxStepsRaw)))
        : undefined;
      /**
       * FOLLOWING AN OBSERVED EXTERNAL CANDIDATE IS THE POINT OF A GALLERY WALK, SO IT DEFAULTS ON.
       *
       * MEASURED (live `run_mus2zgiw_kjzeyo`, the NORDFIX redesign): the only automatic multi-page
       * loop in the harness was `research_walk`, and it BROKE at the first cross-origin link —
       * `allowExternal` defaulted to false, so a walk that started on a gallery index stopped exactly
       * where the useful candidate began and handed back a seed the caller then had to spend another
       * arc on. The owner's report: *"it looked up recent.design?ref=godly ... but i also need to make
       * sure it actually then understand how to interpret what it sees and browse around for the
       * best, not just the first or random thing."*
       *
       * The default now follows the run's own configuration rather than a constant:
       *
       *  · a GATED run has an explicit approved host list — that list is the user's authority, so
       *    external following stays off unless asked for, and `allowedHosts` still bounds every hop;
       *  · an UNGATED run has no such list, and the model already chose the start URL; the walk may
       *    follow what the page actually offers, still bounded by `maxSteps`, by
       *    `forbiddenResearchTarget` (no login/submit/checkout/account targets), and by GET-only
       *    observed links. The tool's own approval prompt states the resolved value before anything
       *    navigates, so the decision is visible where it is made.
       *
       * An explicit `allowExternal` always wins in both directions.
       */
      const allowExternal =
        typeof args.allowExternal === "boolean" ? args.allowExternal : gate !== "gated";
      const decision = await ctx.approval({
        tool: "research_walk",
        args: { goal, url, effort, maxSteps, allowExternal },
        summary:
          `read-only rendered research walk from ${url} ` +
          `(${maxSteps || effort} bounded page${maxSteps === 1 ? "" : "s"})`,
        reason:
          "navigates only observed HTTP GET links/sections; no forms, login, purchase, or mutation controls",
      });
      if (decision === "deny") {
        return { ok: false, output: "", error: "research_walk denied by user" };
      }
      const outDir = path.join(
        ctx.root,
        ".clasp",
        "runs",
        ctx.runId,
        "research-walk",
        String(Date.now()),
      );
      try {
        const result = await runRenderedResearchWalk({
          goal,
          startUrl: url,
          effort,
          provider,
          browsePage: ctx.browsePage,
          outDir,
          allowExternal,
          allowedHosts: gate === "gated" ? list : undefined,
          maxSteps,
          signal: ctx.signal,
          ...(args.assisted === true ? { assisted: true } : {}),
          ...(typeof args.assistedTimeoutMs === "number"
            ? { assistedTimeoutMs: Math.max(15000, Math.min(300000, Math.floor(args.assistedTimeoutMs))) }
            : {}),
        });
        if (!result.ok) {
          return { ok: false, output: "", error: result.error || "research_walk failed" };
        }
        return {
          ok: true,
          output: result.report,
          data: {
            sufficient: result.sufficient,
            pages: result.pages.map((page) => ({
              url: page.url,
              title: page.title,
              actionCount: page.actions?.length || 0,
            })),
            findings: result.findings,
            gaps: result.gaps,
            shots: result.pages.flatMap((page) => page.shots),
            outDir,
          },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: `research_walk failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    toolsets: ["core", "web"],
    tier: "network",
  });

  registry.register({
    name: "web_search",
    description:
      "CHEAP discovery: ranked title/url/snippet hits when you lack URLs. " +
      "Locate only — next: brain-shortlist 2–5 hits that teach THIS ask (drop unrelated), " +
      "then research_brief (preferred) or fetch_url. " +
      "Do not jump to browse screenshots from SERP alone; use mode=shot later only if visual craft needs pixels. " +
      "Chromium SERP first (Electron), then DDG/Bing HTML fallback. " +
      "In gated mode: propose meaningful hits with research_source_propose, get them approved, " +
      "then research_brief/fetch_url. Search ranking is discovery evidence only; the active model judges relevance.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "search query" },
        maxResults: {
          type: "integer",
          description: "max hits (default 8, max 15)",
        },
      },
      required: ["query"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const query = String(args.query ?? "").trim();
      const maxRaw = Number(args.maxResults);
      const maxResults = Number.isFinite(maxRaw) ? Math.floor(maxRaw) : 8;
      const res = await webSearch(query, {
        maxResults,
        browserSearch: ctx.webSearchBrowser,
      });
      if (!res.hits.length) {
        return {
          ok: false,
          output: "",
          error: res.error || "no search hits",
          data: {
            hits: [],
            query,
            provider: res.provider,
            seedUrls: res.seedUrls || [],
          },
        };
      }
      const gate = normalizeResearchGate(getGate?.() ?? "ungated");
      const hits = res.hits;
      const providerNote =
        res.provider === "chromium"
          ? "\n\n(search via local Chromium — no API key)"
          : res.provider === "bing"
            ? "\n\n(search via Bing HTML fallback)"
            : res.provider === "duckduckgo"
              ? "\n\n(search via DuckDuckGo HTML)"
              : "";

      const lines = hits.map(
        (h, i) =>
          `${i + 1}.${h.sourceKind === "listing" ? " [LISTING — discovery, not evidence]" : h.sourceKind === "reference" ? " [single-site page]" : ""} ${h.title}\n` +
          `   ${h.url}\n   ${h.snippet || "(no snippet)"}`,
      );
      const listingHits = hits.filter((h) => h.sourceKind === "listing");
      const minedCandidates = hits.filter(
        (h) => h.sourceKind === "reference" && /open this candidate/i.test(h.title),
      );
      /**
       * The NEXT line states the discovery rule at the moment the model is holding a hit list — the
       * exact moment the failed NORDFIX run treated a gallery index as its research.
       */
      const discoveryHint = listingHits.length
        ? "\n\nNEXT: hits marked [LISTING …] are DISCOVERY SURFACES — they name candidates and are not " +
          "evidence about any design. Mine them for specific candidate sites, then OPEN 2–4 of those " +
          "candidates with browse_page (mode=both when the behaviour matters) and for each state the " +
          "type scale, palette/contrast, layout/grid, how motion behaves, and one verbatim quote from " +
          "that page. A preview image on an index is not an observation of a design."
        : minedCandidates.length
          ? "\n\nNEXT: the hits marked \"open this candidate\" are LIVE SITES mined from the measured " +
            "gallery indexes. OPEN 2–4 of them with browse_page (mode=both when the behaviour matters) " +
            "and for each state the type scale, palette/contrast, layout/grid, how motion behaves, and " +
            "one verbatim quote from that page — a search snippet is not a finding."
          : "";
      const gatedHint =
        gate === "gated"
          ? "\n\n(GATED) Propose the best primary sources with research_source_propose, " +
            "await approve, then research_brief/fetch_url. Distill with research_capsule_write."
          : "\n\nNEXT: judge which hits actually bear on the active criterion, then deep-read only the useful sources. " +
            "Use browse_page when direct fetch cannot observe the needed source state. Store lasting findings only after source-grounded reconstruction." +
            discoveryHint;
      return {
        ok: true,
        output: [
          `# WEB SEARCH: ${query}`,
          `Hits: ${hits.length}`,
          "",
          ...lines,
          gatedHint,
          providerNote,
        ].join("\n"),
        data: {
          query,
          hits,
          gate,
          provider: res.provider,
        },
      };
    },
    toolsets: ["core", "web"],
    tier: "network",
  });

  registry.register({
    name: "research_brief",
    description:
      "MAIN deep-read workhorse (mid cost): web_search or seed urls → fetch pages → structured brief with sources/gaps. " +
      "Prefer this after a brain shortlist of related hits — not after dumping every SERP URL. " +
      "When bare HTTP is an empty/SPA shell, auto-falls back to Chromium text (no screenshots). " +
      "Escalate to browse_page mode=text if brief evidence is still thin on a specific URL; " +
      "mode=shot + vision when visual/UI craft remains the gap (one best related page). " +
      "Does not invent claims when fetch+browse both fail. " +
      "Gated mode only fetches approved hosts — propose+approve sources first. " +
      "Source breadth is chosen from the question and uncertainty, not a fixed domain/page quota. " +
      "After a useful brief, preserve durable findings only when they are reconstructable and source-grounded.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "what you need to learn" },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "optional seed URLs (skips search when provided)",
        },
        maxPages: {
          type: "integer",
          description: "max pages to fetch (default from SETUP TOKEN BUDGETS, max 8)",
        },
      },
      required: ["question"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const question = String(args.question ?? "").trim();
      const urls = Array.isArray(args.urls)
        ? args.urls.map((u) => String(u))
        : undefined;
      const configured = getBriefMaxPages?.();
      const fallback =
        typeof configured === "number" && Number.isFinite(configured)
          ? Math.max(1, Math.min(8, Math.floor(configured)))
          : 5;
      const maxRaw = Number(args.maxPages);
      const maxPages = Number.isFinite(maxRaw)
        ? Math.max(1, Math.min(8, Math.floor(maxRaw)))
        : fallback;
      const list = await resolveFetchAllowlist({
        allowlist,
        getGate,
        getRoot,
      });
      const gate = normalizeResearchGate(getGate?.() ?? "ungated");
      if (gate === "gated" && list.length === 0 && !(urls && urls.length)) {
        return {
          ok: false,
          output: "",
          error:
            "research is GATED with no approved hosts. web_search → research_source_propose → " +
            "research_source_set_status(approved), then research_brief again (or pass approved seed urls).",
        };
      }
      const browseTextFn = ctx.browsePage
        ? async (pageUrl: string) => {
            const outDir = path.join(
              ctx.root,
              ".clasp",
              "runs",
              ctx.runId,
              "brief-browse",
              String(Date.now()),
            );
            fs.mkdirSync(outDir, { recursive: true });
            const page = await ctx.browsePage!({
              url: pageUrl,
              outDir,
              viewports: [],
              captureShots: false,
            });
            return { text: page.text || "", title: page.title };
          }
        : undefined;
      const brief = await buildResearchBrief({
        question,
        urls,
        maxPages,
        allowlist: list,
        browserSearch: ctx.webSearchBrowser,
        browseTextFn,
        expandThinSeeds: true,
      });
      if (!brief.ok) {
        return {
          ok: false,
          output: "",
          error: brief.error || "research_brief failed",
          data: { gaps: brief.gaps, hits: brief.hits, gate },
        };
      }
      const footer = researchBriefCapsuleFooter(brief.brief, {
        visualAsk: false,
        fetchedUrls: brief.fetchedUrls,
        gaps: brief.gaps,
      });
      const depthNote =
        brief.pagesFetched < 2 && maxPages >= 2
          ? "\n\n## DEPTH WARNING\nOnly " +
            brief.pagesFetched +
            " page(s) yielded evidence. Call research_brief again with more related urls " +
            "(catalog seeds or SERP primaries) or browse_page/fetch_url a second primary before inventing."
          : "";
      return {
        ok: true,
        output: brief.brief + footer + depthNote,
        data: {
          pagesFetched: brief.pagesFetched,
          hits: brief.hits,
          gaps: brief.gaps,
          fetchedUrls: brief.fetchedUrls,
          gate,
          briefUseful: brief.pagesFetched > 0,
          visualEscalate: false,
        },
      };
    },
    toolsets: ["core", "web"],
    tier: "network",
  });

  registry.register({
    name: "deep_research",
    description:
      "OPT-IN high-reliability research loop: decomposes the question with the active model, " +
      "searches and fetches multiple evidence lanes, synthesizes a claim/evidence ledger, validates cited URLs " +
      "against pages actually fetched, and performs a bounded follow-up pass when effort permits. " +
      "Use when LOOK UP=DEEP or when the user explicitly asks for deep research. " +
      "Prefer one complete call over manually repeating shallow searches. When the task audits a named local text report " +
      "against its cited sources, cited HTTP URLs are automatically used as seeds if urls is omitted. Preserve contradictions and gaps.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "the decision or question to resolve" },
        effort: {
          type: "string",
          enum: ["compact", "standard", "detailed"],
          description: "research breadth and gap-closing effort",
        },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "optional trusted seed URLs for the first evidence lane",
        },
        frozenCorpus: {
          type: "boolean",
          description:
            "true only when URLs are a deliberately fixed/reproducible evidence packet; " +
            "default false allows bounded gap-closing follow-up research",
        },
      },
      required: ["question"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const provider = getProvider?.() ?? null;
      if (!provider) {
        return {
          ok: false,
          output: "",
          error: "deep_research requires the active model provider; use research_brief if unavailable",
        };
      }
      const question = String(args.question ?? "").trim();
      const effortRaw = String(args.effort ?? ctx.getEffort?.() ?? "standard").toLowerCase();
      const effort =
        effortRaw === "compact" || effortRaw === "detailed" ? effortRaw : "standard";
      const suppliedUrls = Array.isArray(args.urls)
        ? args.urls.map((url) => String(url)).filter((url) => /^https?:\/\//i.test(url))
        : undefined;
      const task = String(ctx.getTask?.() || question);
      const frozenCorpus = args.frozenCorpus === true;
      const inferredUrls = frozenCorpus
        ? []
        : inferCitedResearchUrls(ctx.root, task, question);
      // A weak/local model may pass only the first few URLs it saw. For a
      // non-frozen cited-source audit, merge the mechanically recovered report
      // citations so omitted primary commits/docs do not become false gaps.
      const mergedUrls = mergeCitedResearchUrls(
        suppliedUrls,
        inferredUrls,
        frozenCorpus,
      );
      const urls = mergedUrls.length ? mergedUrls : undefined;
      const list = await resolveFetchAllowlist({ allowlist, getGate, getRoot });
      const gate = normalizeResearchGate(getGate?.() ?? "ungated");
      if (gate === "gated" && list.length === 0 && !(urls && urls.length)) {
        return {
          ok: false,
          output: "",
          error:
            "deep research is GATED with no approved hosts. Approve sources first or pass approved seed URLs.",
        };
      }
      const browseTextFn = ctx.browsePage
        ? async (pageUrl: string) => {
            const outDir = path.join(
              ctx.root,
              ".clasp",
              "runs",
              ctx.runId,
              "deep-research-browse",
              String(Date.now()),
            );
            fs.mkdirSync(outDir, { recursive: true });
            const page = await ctx.browsePage!({
              url: pageUrl,
              outDir,
              viewports: [],
              captureShots: false,
            });
            return { text: page.text || "", title: page.title };
          }
        : undefined;
      const result = await runDeepResearch({
        question,
        // The run's ask, so the declared research needs are proportional to what the task requires.
        ...(task && task.trim() !== question ? { ask: task } : {}),
        urls,
        frozenCorpus,
        effort,
        provider,
        allowlist: list,
        browserSearch: ctx.webSearchBrowser,
        browseTextFn,
      });
      if (!result.ok) {
        return {
          ok: false,
          output: "",
          error: result.error || "deep_research failed",
          data: {
            pagesFetched: result.pagesFetched,
            fetchedUrls: result.fetchedUrls,
            gaps: result.gaps,
            gate,
            // Even a failed run states which needs are open: "nothing fetchable" must never be
            // presented as "nothing to find".
            needs: result.needs,
            satisfaction: result.satisfaction,
            rounds: result.rounds,
            stopReason: result.satisfaction.stopReason,
          },
        };
      }
      return {
        ok: true,
        output: result.report,
        data: {
          pagesFetched: result.pagesFetched,
          fetchedUrls: result.fetchedUrls,
          gaps: result.gaps,
          claims: result.claims,
          contradictions: result.contradictions,
          sufficient: result.sufficient,
          questions: result.questions,
          nextQueries: result.nextQueries,
          frozenCorpus,
          inferredSeedUrls: inferredUrls,
          gate,
          briefUseful: result.pagesFetched > 0,
          // The satisfaction bar is the run's own record of what was closed and what is still open.
          needs: result.needs,
          satisfaction: result.satisfaction,
          rounds: result.rounds,
          stopReason: result.satisfaction.stopReason,
        },
      };
    },
    toolsets: ["core", "web"],
    tier: "network",
  });
}
