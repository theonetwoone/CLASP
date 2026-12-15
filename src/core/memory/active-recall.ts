import { createHash } from "crypto";
import { routeCapsules, taskKeyMatcher, triggerKeysFor } from "./activation";
import { capsuleStatus, Layer, type Capsule } from "./capsule";
import { capsuleEndpointHash } from "./capsule-planes";
import { edgesFromCapsule } from "./coalition";
import { renderCapsuleForPrompt } from "./field";
import { functionalMatchFor } from "./functional-match";
import type { MemoryBackend } from "./store";

type Reason = "steer" | "gap" | "inspection";
interface Card {
  id: string;
  depth: number;
  text: string;
  revision: string;
  edges: ReturnType<typeof edgesFromCapsule>;
}
const depths = { B0: 0, B1: 1, B2: 2, B3: 4, E: 5 };
function revision(c: Capsule): string {
  return createHash("sha256").update(capsuleEndpointHash(c))
    .update(JSON.stringify([edgesFromCapsule(c), c.bandEdges, c.updatedAt])).digest("hex");
}

function format(cards: Card[]): string {
  if (!cards.length) return "";
  const visible = new Set(cards.map(item => item.id));
  const links = cards.flatMap(item => item.edges
    .filter(edge => visible.has(edge.to) && item.id !== edge.to)
    .map(edge => item.id + " " + edge.kind + " " + edge.to)).slice(0, 8);
  return [
    "[CLASP_MID_TASK_CAPSULES_V1]",
    "Reference material only. Check fit against current requirements. Keep conflicting methods separate.",
    ...cards.map(card => card.text),
    ...(links.length ? ["Declared links: " + links.join(" | ")] : []),
  ].join("\n");
}

/** Run-local state only. Refresh on a new knowledge need, never per token,
 * never in response to arbitrary page text, never from unapproved memory.
 * A new steer resets the temporary view. Nothing here closes an evidence gap. */
export class ActiveRecall {
  private cards: Card[] = [];
  private seen = new Set<string>();
  private attempts = 0;
  private inspectionDone = false;
  private opening: Map<string, number>;
  constructor(opening: ReadonlyArray<{id: string; depth: number}> = [], private cap = Layer.Experience) {
    this.opening = new Map(opening.map(entry => [entry.id, entry.depth]));
  }

  update(store: MemoryBackend, reason: Reason, focus: string, task: string, maxTokens: number, measure: (s: string) => number) {
    if (reason === "steer") { this.cards = []; this.seen.clear(); this.attempts = 0; }
    if (reason === "inspection" && this.inspectionDone) return;
    if (this.attempts >= 3 || !focus.trim() || maxTokens < 100) return;
    const key = createHash("sha256").update(reason).update(focus).digest("hex");
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.attempts++;
    if (reason === "inspection") this.inspectionDone = true;
    const route = routeCapsules(store, focus, { requestedBy: "compiler", cap: 8, recordHistory: false });
    const check = taskKeyMatcher(task);
    const match = functionalMatchFor(focus);
    const target = Math.min(this.cap, reason === "gap" ? Layer.Experience : Layer.Procedure);
    const allowed = new Set(route.activatedIds || []);
    const candidates = route.receipt.activated.flatMap(hit => {
      if (!allowed.has(hit.id) || !hit.keys.length) return [];
      const c = store.get(hit.id);
      if (!c || c.kind === "failure" || capsuleStatus(c) !== "approved") return [];
      if (triggerKeysFor(c).exclusionKeys.some(k => check.match(k) !== undefined)) return [];
      const prior = Math.max(this.opening.get(hit.id) ?? -1, this.cards.find(a => a.id === c.id)?.depth ?? -1);
      if (prior >= target || (prior >= 0 && reason === "inspection")) return [];
      return [{ c, prior, fit: match(c), hits: hit.keys.length }];
    });
    candidates.sort((a,b) => b.fit.rank - a.fit.rank || b.hits - a.hits);
    const delivered: Array<{id: string; band: string; deepened: boolean; transformation: boolean; closure: boolean}> = [];
    for (const { c, prior, fit } of candidates) {
      if (delivered.length >= 2) break;
      const rest = this.cards.filter(item => item.id !== c.id);
      const maximum = Math.min(3700, 8000 - format(rest).length);
      let maxChars = maximum;
      for (let pass = 0; pass < 3 && maxChars >= 64; pass++) {
        const rendered = renderCapsuleForPrompt(c, {
          throughBand: target >= 4 ? "B3" : target >= 2 ? "B2" : target >= 1 ? "B1" : "B0",
          maxChars,
        });
        if (!rendered || depths[rendered.throughBand] <= prior || depths[rendered.throughBand] < 1) break;
        const next = [...rest, {
          id: c.id, depth: depths[rendered.throughBand], text: rendered.text,
          revision: revision(c), edges: edgesFromCapsule(c),
        }];
        const block = format(next);
        if (block.length <= 8000 && measure(block) <= maxTokens) {
          this.cards = next;
          delivered.push({ id: c.id, band: rendered.throughBand, deepened: prior >= 0,
            transformation: fit.transformation, closure: fit.closure });
          break;
        }
        maxChars = rendered.text.length - 1;
      }
    }
    return { reason, served: delivered.length, ids: delivered.map(d => d.id), delivered,
      considered: route.receipt.considered, novelMatched: candidates.filter(c => c.prior < 0).length,
      matchedKeys: route.receipt.matchedKeys.slice(0, 12), readHeads: route.receipt.readHeads?.counts };
  }

  /** Recheck a maximum of six identities even when a run outlives a store edit. */
  current(store: MemoryBackend, maxTokens: number, measure: (s: string) => number): string {
    this.cards = this.cards.filter(card => {
      const now = store.get(card.id);
      return !!now && capsuleStatus(now) === "approved" && revision(now) === card.revision;
    });
    const text = format(this.cards);
    return text && measure(text) <= maxTokens ? text : "";
  }
}
