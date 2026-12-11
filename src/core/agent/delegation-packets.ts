/**
 * A DELEGATION WHOSE TARGET IS NOT ONE OF THE UNCOVERED UNITS IS NOT A UNIT PACKET.
 *
 * WHY THIS MODULE EXISTS
 *
 * MEASURED — live user run `run_murejt47_hbk8i1`, 2026-10-02T20:15:46Z (read from its own ledger). The
 * parent's progress record chose `delegate` with `target = portfolio-inspiration-research` and stated the
 * evidence it needed, verbatim: "Per-unit briefs: award-winning technical/portfolio sites (e.g. Awwwards
 * SOTD winners) that match the asked criteria — brutalist editorial layout, extreme restraint, strong
 * guided flow, clear commercial UX — with specific interaction mechanisms NordFix could adopt, each cited
 * to the source site." The need is EXTERNAL SOURCES. The host then bought two `analyze` packets over the
 * five units the run had INSPECTED — `src/app/page.tsx, package.json` and
 * `src/components/HomePage.tsx, http://localhost:4323/, src/app/globals.css` — each goal reading "Analyze
 * the inspected units … one result per unit for exactly those N units". Nothing in the path ever asked a
 * child to open a source, so no child could satisfy the need it was bought for: pkg1 stopped `incomplete`
 * on the claim-support audit and pkg2 finished with its own criterion satisfied yet was stamped
 * unverified, `delegate_tasks` answered `ok:false` with 2 of 2 unusable, and the parent said it in its own
 * words next turn: "The delegation misfired … the packages I formed targeted local files I've already
 * inspected rather than the real open gap (external award-design research)."
 *
 * WHAT THIS DOES, AND WHAT IT DELIBERATELY DOES NOT
 *
 * `buildAnalyzePackages` partitions whatever unit list it is handed, so the units decide the packet. When
 * the decision's TARGET is not one of those units, the units cannot answer the decision and the packet
 * must describe the target instead: `buildResearchDelegationPacket` states a per SOURCE bar ("one brief
 * per source, each naming the URL you read it from"), keeps the parent's own evidence requirement as
 * labelled context, and gives the packet an EMPTY scope — read-only across the project, which is what an
 * `analyze` child already is (it holds the browse/fetch tools and is denied mutation by
 * `delegatedDenyTools`). The count comes from the need, not from `inspected.length`: one packet for the
 * survey, because the need names sources rather than slices of a unit list.
 *
 * It is NOT a gate, a refusal or a score. A unit packet is built exactly as before whenever the target IS
 * one of the units, or names no research at all. `CLASP_REVERT_RESEARCH_DELEGATION_PACKET=1` is read
 * INSIDE `isResearchDelegationPacket` (the production function) and restores the unit-only builder
 * exactly.
 *
 * WHAT IT DOES NOT FIX (recorded so the next reader does not over-read it): the parent's sufficiency entry
 * for such a decision is still opened over UNITS by the fan-out writer, so a research packet resolves no
 * units and the entry stays open. Re-framing that need per SOURCE is the next increment; this one stops
 * the packet from being unsatisfiable by construction and stops the ~200k-token void.
 */

import type { ProgressDecision } from "../kernel/contracts";

/**
 * The revert switch for this module's ONE behaviour. Read inside the production function below, never at
 * a call site — the same shape every other switch in this repo uses.
 */
export const REVERT_RESEARCH_DELEGATION_PACKET_ENV = "CLASP_REVERT_RESEARCH_DELEGATION_PACKET";

/** One package as `delegate_tasks` receives it, narrowed to what this module authors. */
export interface DelegationPacket {
  goal: string;
  context: string;
  role: "analyze";
  scope: string[];
}

/** The target itself names research: a survey, sources, references, prior art, a landscape. */
const RESEARCH_TARGET_WORDS =
  /\b(research|researching|inspiration|references?|sources?|survey|landscape|benchmarks?|prior art|state of the art|competitors?|exemplars?)\b/i;

/** The parent's own evidence requirement asks for SOURCES rather than for the units it lists. */
const SOURCE_EVIDENCE_WORDS =
  /source site|per[- ]source|each cited to|cited to the source|primary sources?|award-winning|awwwards|sources? that|sites? that|web ?sites?/i;

/**
 * Whether the decision's target is a research target rather than one of the units the host would
 * partition. Both inputs are the run's own facts: the target the progress record named, the units the
 * host holds, and the evidence requirement that record stated.
 *
 * A unit target wins: if the target IS one of the units (or names one of them), this is a unit packet
 * however the wording reads, because the unit list can answer it.
 */
export function isResearchDelegationPacket(input: {
  target: string;
  units: readonly string[];
  evidence?: string;
}): boolean {
  if (process.env[REVERT_RESEARCH_DELEGATION_PACKET_ENV] === "1") return false;
  const target = String(input.target || "").trim();
  if (!target) return false;
  const units = (input.units || []).map((unit) => String(unit || "").trim()).filter(Boolean);
  if (
    units.some(
      (unit) => unit === target || unit.endsWith(`/${target}`) || target.endsWith(`/${unit}`),
    )
  ) {
    return false;
  }
  const evidence = String(input.evidence || "");
  return RESEARCH_TARGET_WORDS.test(target) || SOURCE_EVIDENCE_WORDS.test(evidence);
}

/**
 * The research packet itself. ONE deliverable sentence for the bar, exactly like the unit builder, because
 * the child's contract compiler derives one criterion per instruction-shaped sentence it is handed (the
 * rule `loop.ts`'s `buildAnalyzePackages` records from `run_mubag64l_v9lw1r`). The parent's requirement
 * rides in the context, labelled for what it is.
 */
export function buildResearchDelegationPacket(input: {
  target: string;
  decision?: Pick<ProgressDecision, "criterionId" | "expectedEvidence" | "rationale" | "nextCheckpoint">;
  /** The units the host held, so the context can say plainly what this packet is NOT about. */
  units?: readonly string[];
}): DelegationPacket {
  const target = String(input.target || "").trim();
  const criterion = String(input.decision?.criterionId || "").trim() || "the active criterion";
  const evidence = String(input.decision?.expectedEvidence || "").replace(/\s+/g, " ").trim();
  const rationale = String(input.decision?.rationale || "").replace(/\s+/g, " ").trim();
  const checkpoint = String(input.decision?.nextCheckpoint || "").replace(/\s+/g, " ").trim();
  const units = (input.units || []).map((unit) => String(unit || "").trim()).filter(Boolean);

  const goal = [
    `Research the sources the open need names for criterion ${criterion} — target: ${target}.`,
    `Acceptance bar: one brief per source, each naming the URL you read it from and what you observed on ` +
      `that page, and the packet is complete when every brief you report is cited to a source you actually ` +
      `opened; a brief that cites no source you opened does not satisfy it.`,
  ].join(" ");

  const context = [
    "PARENT-LEVEL CONTEXT — NOT THIS PACKAGE'S ACCEPTANCE BAR.",
    "This packet's units are SOURCES YOU OPEN, not files in the project: the parent asked for work no " +
      "project file can answer, so nothing here is a per-file result.",
    ...(units.length
      ? [
          `The parent's own inspected units (${units.length}) are NOT this packet's scope and reading them ` +
            `is not the work: ${units.join(", ")}.`,
        ]
      : []),
    evidence ? `Parent's evidence requirement, verbatim: ${evidence}` : "",
    rationale ? `Why the parent routed this work to fresh child contexts: ${rationale}` : "",
    checkpoint ? `Parent checkpoint: ${checkpoint}` : "",
    `Parent decision target: ${target}.`,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    goal: goal.slice(0, 3_600),
    context: context.slice(0, 3_600),
    role: "analyze",
    scope: [],
  };
}
