/**
 * BLOCK-FIRST indexer — coarse to fine over the COLD tier.
 *
 * The spec's order (`docs/harness-deepseek-architecture-spec.md` §2) is "blocks
 * (packs/sections), then evidence blocks, then spans — coarse-to-fine, matching
 * candidate→index order", and its acceptance test asks for "indexer scoring cost
 * ≤ Z% of full-read cost". So this module must be able to say what it cost.
 *
 * LEVELS
 * ------
 *   1. pack            one evicted message (the whole unit that left the prompt)
 *   2. evidence-block  a `## READ n/m:` section inside that message
 *   3. span            a bounded line window inside a surviving evidence block
 *
 * Levels 1 and 2 are scored from the cold index's trigger-key postings only: no
 * evicted body is read. Only the surviving evidence blocks are read, once, to cut
 * spans — which is what makes the cost ratio meaningfully below 100%.
 *
 * THE COST NUMBER, DEFINED EXACTLY
 * --------------------------------
 * `scoredChars` = (characters of every key examined against a task token at levels
 * 1 and 2) + (characters of the surviving evidence blocks read at level 3).
 * `corpusChars` = characters of ALL evicted text. `costRatio = scoredChars /
 * corpusChars`, a deterministic character-work proxy — NOT wall-clock, and the
 * receipt says so. Wall-clock for both paths is measured alongside it but is not
 * claimed as a guarantee.
 *
 * Task tokens come from `taskTokensFor` and keys are matched with `termHit` — the
 * same primitives `routeCapsules` uses. There is no second tokenizer or matcher.
 */
import { termHit } from "../memory/capsule";
import { taskTokensFor } from "../memory/activation";
import { triggerKeysForBlock, type ColdAnchor, type ColdIndex } from "./cold-index";

export type IndexLevel = "pack" | "evidence-block" | "span";

export interface IndexCandidate {
  id: string;
  level: IndexLevel;
  parentId?: string;
  score: number;
  keyHits: number;
  specificity: number;
  matchedKeys: string[];
  chars: number;
  firstLine: string;
  anchor?: ColdAnchor;
  /** Exact text resolved from the cold index for this candidate, when read. */
  text?: string;
}

export interface IndexLevelCost {
  level: IndexLevel;
  candidates: number;
  scored: number;
  kept: number;
  charsScored: number;
}

export interface BlockFirstIndexResult {
  order: IndexLevel[];
  levels: IndexLevelCost[];
  selected: IndexCandidate[];
  /** Spans whose exact text was re-materialised through the cold index. */
  rematerialised: Array<{ id: string; chars: number }>;
  queryTokens: number;
  cost: {
    scoredChars: number;
    corpusChars: number;
    /** scoredChars / corpusChars, or "unknown" when the corpus was empty. */
    costRatio: number | "unknown";
    scoringMs: number;
    fullReadMs: number;
    method: string;
  };
  /** Set when the indexer could not rank at all (empty query or empty corpus). */
  skipped?: "no-query-tokens" | "empty-corpus";
}

export interface BlockFirstOptions {
  /** Packs kept after level 1. */
  packTopK?: number;
  /** Evidence blocks kept after level 2. */
  blockTopK?: number;
  /** Spans kept after level 3. */
  spanTopK?: number;
  /** Lines per span. */
  spanLines?: number;
}

const DEFAULTS = { packTopK: 8, blockTopK: 12, spanTopK: 16, spanLines: 12 };

function scoreKeys(keys: string[], tokens: string[]): { score: number; hits: number; specificity: number; matched: string[]; charsScored: number } {
  let score = 0;
  let hits = 0;
  let specificity = 0;
  let charsScored = 0;
  const matched: string[] = [];
  for (const key of keys) {
    for (const token of tokens) {
      charsScored += key.length + token.length;
      if (!termHit(key, token)) continue;
      hits += 1;
      score += key.length;
      specificity = Math.max(specificity, key.length);
      matched.push(key);
      break;
    }
  }
  return { score, hits, specificity, matched, charsScored };
}

function spansOf(text: string, spanLines: number): Array<{ id: string; text: string; firstLine: string }> {
  const lines = String(text ?? "").split(/\r?\n/);
  const size = Math.max(1, Math.floor(spanLines));
  const spans: Array<{ id: string; text: string; firstLine: string }> = [];
  for (let start = 0; start < lines.length; start += size) {
    const body = lines.slice(start, start + size).join("\n");
    if (!body.trim()) continue;
    spans.push({ id: `L${start + 1}-${Math.min(lines.length, start + size)}`, text: body, firstLine: body.split("\n", 1)[0]?.trim() || "" });
  }
  return spans;
}

export function blockFirstIndex(index: ColdIndex, query: string, opts: BlockFirstOptions = {}): BlockFirstIndexResult {
  const config = {
    packTopK: Math.max(1, Math.floor(opts.packTopK ?? DEFAULTS.packTopK)),
    blockTopK: Math.max(1, Math.floor(opts.blockTopK ?? DEFAULTS.blockTopK)),
    spanTopK: Math.max(1, Math.floor(opts.spanTopK ?? DEFAULTS.spanTopK)),
    spanLines: Math.max(1, Math.floor(opts.spanLines ?? DEFAULTS.spanLines)),
  };
  const order: IndexLevel[] = ["pack", "evidence-block", "span"];
  const tokens = taskTokensFor(String(query || ""));
  const corpusChars = index.packs.reduce((sum, pack) => sum + pack.chars, 0);
  const started = Date.now();

  const emptyLevels: IndexLevelCost[] = order.map((level) => ({ level, candidates: 0, scored: 0, kept: 0, charsScored: 0 }));
  if (!tokens.length || !index.entries.length) {
    return {
      order,
      levels: emptyLevels,
      selected: [],
      rematerialised: [],
      queryTokens: tokens.length,
      cost: {
        scoredChars: 0,
        corpusChars,
        costRatio: "unknown",
        scoringMs: 0,
        fullReadMs: 0,
        method: "char-work proxy: key characters examined + surviving block bodies read",
      },
      skipped: tokens.length ? "empty-corpus" : "no-query-tokens",
    };
  }

  // ---- Levels 1-2: the postings scan, each distinct key examined once per token.
  // No evicted body is read here; this is what "scored from the index" costs. -----
  const matchedByEntry = new Map<string, { hits: number; specificity: number; matchedKeys: string[] }>();
  let keyCharsScored = 0;
  for (const [key, ids] of index.postings) {
    for (const token of tokens) {
      keyCharsScored += key.length + token.length;
      if (!termHit(key, token)) continue;
      for (const id of ids) {
        const current = matchedByEntry.get(id) ?? { hits: 0, specificity: 0, matchedKeys: [] };
        current.hits += 1;
        current.specificity = Math.max(current.specificity, key.length);
        current.matchedKeys.push(key);
        matchedByEntry.set(id, current);
      }
    }
  }

  const packCandidates: IndexCandidate[] = [];
  for (const pack of index.packs) {
    const keys = new Set<string>();
    let hits = 0;
    let specificity = 0;
    for (const id of pack.entryIds) {
      const scored = matchedByEntry.get(id);
      if (!scored) continue;
      hits += scored.hits;
      specificity = Math.max(specificity, scored.specificity);
      for (const key of scored.matchedKeys) keys.add(key);
    }
    if (!hits) continue;
    packCandidates.push({
      id: pack.id,
      level: "pack",
      score: [...keys].reduce((sum, key) => sum + key.length, 0),
      keyHits: keys.size,
      specificity,
      matchedKeys: [...keys],
      chars: pack.chars,
      firstLine: pack.text.split(/\r?\n/, 1)[0]?.trim() || "",
    });
  }
  packCandidates.sort((a, b) => b.keyHits - a.keyHits || b.specificity - a.specificity || a.id.localeCompare(b.id));
  const keptPacks = packCandidates.slice(0, config.packTopK);
  const keptPackIds = new Set(keptPacks.map((pack) => pack.id));

  // ---- Level 2: evidence blocks inside surviving packs (same postings, no new read)
  const blockCandidates: IndexCandidate[] = [];
  for (const entry of index.entries) {
    if (!keptPackIds.has(entry.packId)) continue;
    const scored = matchedByEntry.get(entry.id);
    if (!scored) continue;
    blockCandidates.push({
      id: entry.id,
      level: "evidence-block",
      parentId: entry.packId,
      score: scored.matchedKeys.reduce((sum, key) => sum + key.length, 0),
      keyHits: scored.hits,
      specificity: scored.specificity,
      matchedKeys: scored.matchedKeys,
      chars: entry.chars,
      firstLine: entry.firstLine,
      anchor: entry.anchor,
    });
  }
  blockCandidates.sort((a, b) => b.keyHits - a.keyHits || b.specificity - a.specificity || a.id.localeCompare(b.id));
  const keptBlocks = blockCandidates.slice(0, config.blockTopK);

  // ---- Level 3: spans, the only level that reads surviving bodies -----------
  const spanCandidates: IndexCandidate[] = [];
  const rematerialised: Array<{ id: string; chars: number }> = [];
  let spanCharsScored = 0;
  for (const block of keptBlocks) {
    const text = index.resolve(block.id);
    if (text === null) continue; // A block that cannot be re-materialised is skipped, not guessed.
    spanCharsScored += text.length;
    rematerialised.push({ id: block.id, chars: text.length });
    for (const span of spansOf(text, config.spanLines)) {
      // Span keys come from the span's own text through the cold index's existing
      // key derivation (`triggerKeysForBlock`), never a new tokenizer.
      const spanKeys = triggerKeysForBlock(`${block.id}#${span.id}`, span.text);
      const scored = scoreKeys(spanKeys, tokens);
      if (!scored.hits) continue;
      spanCandidates.push({
        id: `${block.id}#${span.id}`,
        level: "span",
        parentId: block.id,
        score: scored.score,
        keyHits: scored.hits,
        specificity: scored.specificity,
        matchedKeys: scored.matched,
        chars: span.text.length,
        firstLine: span.firstLine,
        anchor: block.anchor,
        text: span.text,
      });
    }
  }
  spanCandidates.sort((a, b) => b.keyHits - a.keyHits || b.specificity - a.specificity || a.id.localeCompare(b.id));
  const keptSpans = spanCandidates.slice(0, config.spanTopK);
  const scoringMs = Date.now() - started;

  // Full-read baseline: touch every evicted body end to end, once.
  const fullReadStart = Date.now();
  let touched = 0;
  for (const pack of index.packs) touched += pack.text.length;
  const fullReadMs = Date.now() - fullReadStart;
  if (touched !== corpusChars) {
    throw new Error(`cold index corpus accounting mismatch: touched=${touched} corpusChars=${corpusChars}`);
  }

  const scoredChars = keyCharsScored + spanCharsScored;
  const levels: IndexLevelCost[] = [
    // Level 2 adds no scoring characters: it reads the same postings scan, narrowed
    // to the packs level 1 kept. Only level 3 touches evicted bodies.
    { level: "pack", candidates: index.packs.length, scored: packCandidates.length, kept: keptPacks.length, charsScored: keyCharsScored },
    { level: "evidence-block", candidates: index.entries.length, scored: blockCandidates.length, kept: keptBlocks.length, charsScored: 0 },
    { level: "span", candidates: keptBlocks.reduce((sum, block) => sum + Math.ceil(block.chars / 40), 0), scored: spanCandidates.length, kept: keptSpans.length, charsScored: spanCharsScored },
  ];

  return {
    order,
    levels,
    selected: [...keptPacks, ...keptBlocks, ...keptSpans],
    rematerialised,
    queryTokens: tokens.length,
    cost: {
      scoredChars,
      corpusChars,
      costRatio: corpusChars > 0 ? scoredChars / corpusChars : "unknown",
      scoringMs,
      fullReadMs,
      method: `char-work proxy: distinct trigger-key chars examined once per task token at levels 1-2 (${keyCharsScored}) + surviving block bodies read at level 3 (${spanCharsScored}); a full read touches all ${corpusChars} evicted chars`,
    },
  };
}
