// Research hologram tools — propose/approve sources, write/query research capsules.

import { Registry, ToolContext, ToolResult } from "./registry";
import {
  effectiveFetchAllowlist,
  normalizeResearchGate,
  ResearchGate,
  ResearchCapsuleRow,
  ResearchHologram,
  splitLegacyResearchExactPins,
} from "../research/hologram";
import {
  findSimilarResearchCapsules,
  RESEARCH_SIMILARITY_THRESHOLD,
} from "../research/capsule-similarity";
import { Capsule, CapsuleKind } from "../memory/capsule";
import { classifyEvidenceSource } from "../research/satisfaction";
import { CapsuleStore, MergedCapsuleStore } from "../memory/store";

export interface ResearchHologramToolOpts {
  getGate: () => ResearchGate;
  getConfigAllowlist: () => string[];
  /** Optional: mirror approved research capsules into reconstructive memory. */
  memoryStore?: CapsuleStore | MergedCapsuleStore;
  /** SETUP researchServeTokens for peel rewrite on close. */
  getServeTokens?: () => number;
}

export function researchToMemoryCapsule(row: ResearchCapsuleRow): Capsule {
  const now = Date.now();
  return {
    id: `mem_${row.id}`,
    kind: "memory" as CapsuleKind,
    title: row.title,
    trigger: row.cue,
    essence: row.grasp,
    procedure: row.enact,
    context: "",
    experience: row.scar,
    evidence: row.anchor || `research:${row.id}`,
    baseDependencies: [],
    relatedIds: [],
    confidence: row.confidence,
    uses: row.uses,
    wins: row.wins,
    createdAt: now,
    updatedAt: now,
    // A research-hologram approval proves only that the exact research card
    // may serve in that store. Canonical memory requires its own capsule-only
    // reconstruction receipt, so mirrors always enter as pending.
    status: "pending",
    sourceSchema: "research",
    sourceHash: row.id,
    exactAtoms: row.exactAtoms.map((value) => ({
      kind: "constant" as const,
      value,
      sourceRef: row.anchor || `research:${row.id}`,
    })),
  };
}

function mirrorResearchToMemory(
  store: CapsuleStore | MergedCapsuleStore | undefined,
  row: ResearchCapsuleRow,
): void {
  if (!store) return;
  const cap = researchToMemoryCapsule(row);
  const existing = store.get(cap.id);
  // Never demote a canonical capsule that already carries valid approval
  // evidence. Otherwise refresh only this exact mirror; wording similarity
  // cannot authorize mutation of another capsule.
  if (existing?.status === "approved" && existing.reconstructionReceipt) return;
  store.putById({
    ...cap,
    createdAt: existing?.createdAt || cap.createdAt,
    relatedIds: existing?.relatedIds || cap.relatedIds,
    baseDependencies: existing?.baseDependencies || cap.baseDependencies,
  });
}

function formatSource(s: {
  id: string;
  url: string;
  host: string;
  title: string;
  status: string;
  notes: string;
}): string {
  return `- ${s.id} [${s.status}] ${s.title}\n  ${s.url}${s.notes ? `\n  notes: ${s.notes}` : ""}`;
}

function formatCapsule(c: {
  id: string;
  title: string;
  cue: string;
  grasp: string;
  enact: string;
  exactAtoms?: string[];
  anchor: string;
  status: string;
  question: string;
}): string {
  return [
    `### ${c.title} [${c.id} · ${c.status}]`,
    `- cue: ${c.cue}`,
    `- grasp: ${c.grasp}`,
    c.enact ? `- enact: ${c.enact}` : null,
    c.exactAtoms?.length ? `- exact: ${c.exactAtoms.join(" · ")}` : null,
    c.anchor ? `- anchor: ${c.anchor}` : null,
    c.question ? `- question: ${c.question}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export function registerResearchHologramTools(
  registry: Registry,
  opts: ResearchHologramToolOpts,
): void {
  const closeH = (h: ResearchHologram): void => {
    const tok = opts.getServeTokens?.();
    if (typeof tok === "number" && Number.isFinite(tok)) {
      h.persist(tok);
    }
    h.close();
  };
  registry.register({
    name: "research_source_propose",
    description:
      "Propose a meaningful web source for deep research (URL). Lands PENDING until the human " +
      "approves via research_source_set_status or SETUP. In gated research mode, fetch/research_brief " +
      "only deep-reads approved hosts. Prefer primary sources that teach the ask (docs, technique writeups).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "https URL" },
        title: { type: "string", description: "short label" },
        notes: { type: "string", description: "why this source matters" },
      },
      required: ["url"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const url = String(args.url ?? "");
        const h = await ResearchHologram.open(ctx.root);
        const row = h.proposeSource({
          url,
          title: String(args.title ?? ""),
          notes: String(args.notes ?? ""),
        });
        closeH(h);
        return {
          ok: true,
          output:
            `Proposed research source ${row.id} [${row.status}]\n` +
            `${row.title}\n${row.url}\n` +
            (row.status === "pending"
              ? "Await human approve: research_source_set_status(id, approved) or SETUP Research sources."
              : ""),
          data: { source: row },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    toolsets: ["core", "web"],
    tier: "network",
  });

  registry.register({
    name: "research_source_list",
    description:
      "List research sources in the hologram (.clasp/research.sqlite). Filter by status.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "pending | approved | rejected | omit for all",
        },
      },
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const h = await ResearchHologram.open(ctx.root);
      const st = String(args.status ?? "").trim().toLowerCase();
      const status =
        st === "pending" || st === "approved" || st === "rejected" ? st : undefined;
      const rows = h.listSources(status);
      closeH(h);
      if (!rows.length) {
        return {
          ok: true,
          output: "No research sources yet. Propose with research_source_propose after web_search.",
          data: { sources: [] },
        };
      }
      return {
        ok: true,
        output: [`# RESEARCH SOURCES (${rows.length})`, ...rows.map(formatSource)].join("\n"),
        data: { sources: rows },
      };
    },
    toolsets: ["core", "web"],
    tier: "read",
  });

  registry.register({
    name: "research_source_set_status",
    description:
      "Approve/reject a research source (human gate). Approved hosts become deep-fetchable in gated mode.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        status: { type: "string", description: "approved | rejected | pending" },
      },
      required: ["id", "status"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const status = String(args.status ?? "").trim().toLowerCase();
      if (status !== "approved" && status !== "rejected" && status !== "pending") {
        return { ok: false, output: "", error: "status must be approved|rejected|pending" };
      }
      const id = String(args.id ?? "").trim();
      // Resolve the target before opening an approval request. This prevents a
      // phantom "approve connection" card when the model guessed or omitted an id.
      const preflight = await ResearchHologram.open(ctx.root);
      const existing = preflight.getSource(id);
      closeH(preflight);
      if (!existing) {
        return {
          ok: false,
          output: "",
          error: `source not found: ${id || "(missing id)"}. Call research_source_propose first and use its returned source.id.`,
        };
      }
      if (existing.status === status) {
        return {
          ok: true,
          output: `Source ${existing.id} is already ${existing.status}\n${existing.url}`,
          data: { source: existing, unchanged: true },
        };
      }
      if (status === "approved" || status === "rejected") {
        const decision = await ctx.approval({
          tool: "research_source_set_status",
          args: { id, status },
          summary: `${status} research source ${id}`,
          reason: "approve or reject a research source for gated deep fetch",
        });
        if (decision === "deny") {
          return { ok: false, output: "", error: "denied by user" };
        }
      }
      const h = await ResearchHologram.open(ctx.root);
      const row = h.setSourceStatus(id, status as "approved" | "rejected" | "pending");
      closeH(h);
      if (!row) return { ok: false, output: "", error: `source not found: ${args.id}` };
      return {
        ok: true,
        output: `Source ${row.id} → ${row.status}\n${row.url}`,
        data: { source: row },
      };
    },
    toolsets: ["core", "web"],
    tier: "memory",
  });

  registry.register({
    name: "research_capsule_write",
    description:
      "Store a source-grounded research finding as a 4+2 capsule (B0 cue, B1 grasp, optional B2 enact, B3 calibration, Exact evidence, and archive anchor). " +
      "Lands PENDING until research_capsule_set_status(approved). Prefer after fetch/research_brief on approved sources. " +
      "Near-duplicates of an existing capsule are NOT written — you get the existing id back; reuse it " +
      "(research_query / memory_read) instead of re-researching. " +
      "Name the slice of the resource this card owns (section/heading/technique). " +
      "B2 may be empty for a fact or concept with no honest procedure. exactPins[] is the separate lossless Exact plane; " +
      "do not flatten Exact pins into enact or manufacture quantities merely to satisfy a count.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        cue: { type: "string", description: "when this fires (B0)" },
        grasp: { type: "string", description: "do/decide/avoid (B1)" },
        enact: {
          type: "string",
          description:
            "how (B2) — performable technique steps, without the separate Exact list",
        },
        exactPins: {
          type: "array",
          items: { type: "string" },
          description:
            "durable measures/rules/citations from the deep-read (stored in the Exact plane)",
        },
        sliceIdentity: {
          type: "string",
          description:
            "which source section or semantic slice this capsule owns",
        },
        calibration: {
          type: "string",
          description: "B3 boundaries, variants, failure modes, counterexamples, and epistemic uncertainty",
        },
        scar: { type: "string", description: "legacy alias for an actually lived B3 recovery" },
        anchor: { type: "string", description: "source URL / hash" },
        sourceId: { type: "string", description: "research source id if any" },
        question: { type: "string", description: "research question answered" },
      },
      required: ["title", "cue", "grasp"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const lifted = splitLegacyResearchExactPins(String(args.enact ?? ""));
        let enact = lifted.enact;
        const pins = [...lifted.exactAtoms, ...(Array.isArray(args.exactPins)
          ? args.exactPins.map((p) => String(p).trim()).filter(Boolean)
          : [])];
        const sliceIdentity = String(args.sliceIdentity ?? "").trim();
        if (sliceIdentity && !/owns capability|slice:/i.test(enact)) {
          enact = `Slice: ${sliceIdentity}\n${enact.trim()}`;
        }
        const anchor = String(args.anchor ?? "").trim();
        if (anchor && !/^https?:\/\//i.test(anchor) && !/^file:/i.test(anchor)) {
          return {
            ok: false,
            output: "",
            error:
              "research_capsule_write refused: anchor must be a source URL (https://…) from the brief, " +
              "or omit anchor if you truly have none.",
          };
        }
        if (!anchor) {
          return {
            ok: false,
            output: "",
            error:
              "research_capsule_write refused: set anchor to the primary URL you deep-read. " +
              "Capsules without a source teach the next run to invent from vibes.",
          };
        }
        /**
         * A CAPSULE IS COMPILED FROM A SOURCE, NOT FROM A LIST OF SOURCES. An index, gallery, round-up or
         * empty shell states nothing about the subject, so anchoring a capsule to one would teach the next
         * run a claim whose only support is a page that pointed somewhere else. The class is decided
         * mechanically (research/satisfaction.ts), and the refusal names what to open instead.
         */
        const anchorClass = classifyEvidenceSource(anchor, {
          title: String(args.title ?? ""),
        });
        if (anchorClass.class === "aggregator" || anchorClass.class === "unusable") {
          return {
            ok: false,
            output: "",
            error:
              `research_capsule_write refused: the anchor ${anchor} is ${anchorClass.class.toUpperCase()} ` +
              `(${anchorClass.reason}). A capsule must be anchored to the source that states the fact — ` +
              "open the primary page (or a second independent source) it points at, deep-read it, and use " +
              "that URL as the anchor. Compiling a capsule from a listing teaches the next run an " +
              "unsupported claim.",
          };
        }
        const h = await ResearchHologram.open(ctx.root);
        const draft = {
          title: String(args.title ?? ""),
          cue: String(args.cue ?? ""),
          grasp: String(args.grasp ?? ""),
          enact,
          exactAtoms: pins,
          scar: String(args.calibration ?? args.scar ?? ""),
          anchor,
          sourceId: String(args.sourceId ?? ""),
          question: String(args.question ?? ""),
        };
        const existing = findSimilarResearchCapsules(draft, h.listCapsules({ status: "active" }));
        const hit = existing[0];
        if (hit && hit.score >= RESEARCH_SIMILARITY_THRESHOLD) {
          closeH(h);
          return {
            ok: true,
            output: `already known as ${hit.capsule.id}`,
            data: { duplicateOf: hit.capsule.id, capsule: hit.capsule },
          };
        }
        const row = h.writeCapsule(draft);
        const similar = findSimilarResearchCapsules(row, h.listCapsules({ status: "active" }));
        closeH(h);
        const similarNote = similar.length
          ? `\n\nLEXICAL/STRUCTURAL CANDIDATES ONLY — these may be complementary, conflicting, specialized, or genuinely duplicate. ` +
            `They are navigation hints only and never merge, replace, reject, or approve another capsule. ` +
            `Use semantic mapping to classify their relationship:\n` +
            similar
              .map(
                (s) =>
                  `- ${s.capsule.id} [${s.capsule.status}] ${(s.score * 100).toFixed(0)}% · ${s.capsule.title} (${s.why})`,
              )
              .join("\n")
          : "";
        return {
          ok: true,
          output:
            `Wrote research capsule ${row.id} [pending]\n` +
            formatCapsule(row) +
            similarNote +
            "\nApprove with research_capsule_set_status to serve in RESEARCH MEMORY.",
          data: {
            capsule: row,
            // The class of the anchor the capsule was compiled from, so the run's record says what kind of
            // source this capsule stands on (primary = the subject's own page; secondary = a written page
            // about it). Aggregators and stubs never get this far — they are refused above.
            anchorClass: anchorClass.class,
            anchorReason: anchorClass.reason,
            similar: similar.map((s) => ({
              id: s.capsule.id,
              title: s.capsule.title,
              score: s.score,
              why: s.why,
            })),
          },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    toolsets: ["core", "web"],
    tier: "memory",
  });

  registry.register({
    name: "research_capsule_set_status",
    description:
      "Approve/reject an exact research capsule. Approval serves it in ## RESEARCH MEMORY; its canonical-memory mirror remains pending until reconstruction-tested separately.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        status: { type: "string", description: "approved | rejected | pending" },
      },
      required: ["id", "status"],
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const status = String(args.status ?? "").trim().toLowerCase();
      if (status !== "approved" && status !== "rejected" && status !== "pending") {
        return { ok: false, output: "", error: "status must be approved|rejected|pending" };
      }
      const h = await ResearchHologram.open(ctx.root);
      const incoming = h.getCapsule(String(args.id ?? ""));
      if (!incoming) {
        closeH(h);
        return { ok: false, output: "", error: `capsule not found: ${args.id}` };
      }

      if (status === "pending") {
        const row = h.setCapsuleStatus(incoming.id, "pending");
        closeH(h);
        return {
          ok: true,
          output: `Research capsule ${row?.id} → ${row?.status}`,
          data: { capsule: row },
        };
      }

      if (status === "rejected") {
        const decision = await ctx.approval({
          tool: "research_capsule_set_status",
          args: { id: args.id, status },
          summary: `reject research capsule ${incoming.title}`,
          reason: "reject research finding in the hologram",
        });
        if (decision === "deny") {
          closeH(h);
          return { ok: false, output: "", error: "denied by user" };
        }
        const row = h.setCapsuleStatus(incoming.id, "rejected");
        closeH(h);
        return {
          ok: true,
          output: `Research capsule ${row?.id} → ${row?.status}`,
          data: { capsule: row },
        };
      }

      const decision = await ctx.approval({
        tool: "research_capsule_set_status",
        args: { id: incoming.id, status: "approved" },
        summary: `approve research capsule ${incoming.title}`,
        reason:
          "Approve this exact research finding into the research hologram. " +
          "Its canonical-memory mirror remains pending until a separate capsule-only reconstruction validates it.",
      });
      if (decision === "deny") {
        closeH(h);
        return { ok: false, output: "", error: "denied by user" };
      }

      const row = h.setCapsuleStatus(incoming.id, "approved");
      if (row) mirrorResearchToMemory(opts.memoryStore, row);
      closeH(h);
      return {
        ok: true,
        output:
          `Research capsule ${row?.id} → ${row?.status}.\n` +
          `Canonical mirror mem_${row?.id} remains PENDING until reconstruction-tested memory approval. ` +
          `Potential relationships belong in semantic mapping, not lexical merge/replace.`,
        data: {
          capsule: row,
          conflictAction: "approve_exact",
          memoryMirrorStatus: "pending",
        },
      };
    },
    toolsets: ["core", "web"],
    tier: "memory",
  });

  registry.register({
    name: "research_query",
    description:
      "Query the research hologram (.clasp/research.sqlite) by keyword. Default: approved capsules only. " +
      "Use when you need prior researched facts before inventing or re-fetching.",
    parameters: {
      type: "object",
      properties: {
        q: { type: "string", description: "keyword / phrase" },
        status: {
          type: "string",
          description: "approved (default) | pending | rejected | any",
        },
        limit: { type: "integer", description: "max rows (default 12)" },
      },
    },
    handler: async (args, ctx: ToolContext): Promise<ToolResult> => {
      const h = await ResearchHologram.open(ctx.root);
      const st = String(args.status ?? "approved").trim().toLowerCase();
      const status =
        st === "pending" || st === "rejected" || st === "any" || st === "approved"
          ? (st as "approved" | "pending" | "rejected" | "any")
          : "approved";
      const rows = h.queryCapsules({
        q: String(args.q ?? ""),
        status,
        limit: Number(args.limit) || 12,
      });
      const gate = normalizeResearchGate(opts.getGate());
      const hosts = h.approvedHosts();
      closeH(h);
      const header = [
        `# RESEARCH QUERY`,
        `gate=${gate} · approved_hosts=[${hosts.join(", ") || "none"}] · hits=${rows.length}`,
        "",
      ];
      if (!rows.length) {
        return {
          ok: true,
          output: header.join("\n") + "No matching research capsules.",
          data: { capsules: [], gate, approvedHosts: hosts },
        };
      }
      return {
        ok: true,
        output: [...header, ...rows.map(formatCapsule)].join("\n\n"),
        data: { capsules: rows, gate, approvedHosts: hosts },
      };
    },
    toolsets: ["core", "web"],
    tier: "read",
  });

  // Expose allowlist helper for other registrations via closure — used by research.ts wrappers.
  void effectiveFetchAllowlist;
}
