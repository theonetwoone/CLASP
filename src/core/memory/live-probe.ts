import type { Capsule } from "./capsule";
import type { Provider, ChatOpts } from "../providers/types";
import { assessAndRepairReconstruction, type CapsuleSourceMap } from "./reconstruction";
import { makeReconstructionReceipt } from "./reconstruction-receipt";

export interface LiveProbeResult { ok: boolean; detail: string; receipt?: Capsule["reconstructionReceipt"] }

/** Promotion uses the same probe owner as ingest, with all populated bands.
 * Legacy capsules without retained source can demonstrate consistency only. */
export async function liveReconstructionProbe(provider: Provider, capsule: Capsule,
  options: { judgeProvider?: Provider; reasoning?: ChatOpts["reasoning"]; signal?: AbortSignal; sourceMap?: CapsuleSourceMap; sourceContract?: string } = {}): Promise<LiveProbeResult> {
  if (!provider || typeof provider.chat !== "function" || provider.name === "unconfigured") {
    return { ok: false, detail: "Configure a semantic provider before reconstruction." };
  }
  try {
    const result = await assessAndRepairReconstruction({ provider, ...options, draft: { ...capsule, edges: capsule.bandEdges },
      sourceContract: options.sourceContract || "Assess the capsule's declared reusable meaning. Original source is unavailable unless separately retained; do not claim source fidelity.",
      maxRepairRounds: 0, signal: options.signal || AbortSignal.timeout(180000) });
    return { ok: result.ok, detail: result.detail, ...(result.ok ? { receipt: makeReconstructionReceipt(result) } : {}) };
  } catch (error) { return { ok: false, detail: `Reconstruction unavailable: ${error instanceof Error ? error.message : String(error)}` }; }
}
