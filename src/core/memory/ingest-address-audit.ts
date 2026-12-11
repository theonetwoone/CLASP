/**
 * Phase 8a — THE INGEST ACCEPTANCE READS ADDRESSES, NOT A BOOLEAN.
 *
 * WHY THIS EXISTS
 *
 * `planChunkPhasePass` decides "complete" from POSITIONS: every chunk 1..N has an entry in the phase
 * receipt (`ingest-phase-receipt.ts:369-379`). An entry is a record that work happened; it is not the
 * retained text. If the corpus loses a chunk — a truncated write, a partially evicted store, a
 * hand-deleted row — the receipt still says `complete`, and every reader that trusts the boolean
 * reports a source as done that can no longer be reopened. Phase 8's target is exactly this: the
 * acceptance must read `ingest://<corpusHash>#chunk=<n>` ADDRESSES, and the plan's own acceptance is
 * "deleting one evidence row must fail the ingest check".
 *
 * WHAT IT DOES
 *
 * For every chunk position 1..N it asks the SAME resolver `evidence_open` uses
 * (`resolveCorpusAddress`) whether that address still opens, and reports which ones do not, with the
 * resolver's own error rather than a generic "missing". A position the receipt does not record is
 * reported too — the two halves are different facts ("it was never processed" vs "it was processed and
 * the text is gone") and the summary keeps them apart.
 */

import { parseCorpusAddress, resolveCorpusAddress } from "../media/corpus-address";

export interface IngestAddressAudit {
  corpusHash: string;
  totalChunks: number;
  /** Positions that are recorded in the receipt AND still open as an address. */
  present: number[];
  missing: Array<{ chunk: number; reason: string }>;
  /** True only when N > 0 and every position passed BOTH halves. */
  complete: boolean;
  summary: string;
}

/**
 * THE REVERT PROOF'S OWN EXIT lives here, inside the function the checks drive:
 * `CLASP_REVERT_INGEST_ADDRESS_AUDIT=1` skips the address resolution entirely and falls back to the
 * receipt's positions — the pre-8 behaviour, where a boolean decided acceptance. A switch at the
 * caller would be unreachable by a check, which is the §5c defect.
 */
export function auditIngestAddresses(opts: {
  projectRoot: string;
  corpusHash: string;
  totalChunks: number;
  /** Chunk positions the phase receipt claims were processed. Empty means "no receipt to compare". */
  receiptChunks?: number[];
}): IngestAddressAudit {
  const total = Math.max(0, Math.floor(Number(opts.totalChunks) || 0));
  const claimed = new Set(
    (opts.receiptChunks || [])
      .map((value) => Math.floor(Number(value) || 0))
      .filter((value) => value > 0),
  );
  const checkAddresses = process.env.CLASP_REVERT_INGEST_ADDRESS_AUDIT !== "1";
  const present: number[] = [];
  const missing: Array<{ chunk: number; reason: string }> = [];

  for (let chunk = 1; chunk <= total; chunk += 1) {
    if (claimed.size && !claimed.has(chunk)) {
      missing.push({ chunk, reason: "the phase receipt records no work for this chunk" });
      continue;
    }
    if (checkAddresses) {
      const address = parseCorpusAddress(`ingest://${opts.corpusHash}#chunk=${chunk}`);
      if (!address) {
        missing.push({ chunk, reason: "the corpus hash does not form a valid ingest address" });
        continue;
      }
      const resolved = resolveCorpusAddress(opts.projectRoot, address);
      if (!resolved.ok) {
        missing.push({
          chunk,
          reason: String(resolved.error || "the address did not open and the resolver gave no reason").slice(0, 240),
        });
        continue;
      }
    }
    present.push(chunk);
  }

  const complete = total > 0 && missing.length === 0;
  const lostText = missing.filter((entry) => !/records no work/.test(entry.reason));
  const neverProcessed = missing.length - lostText.length;
  const summary = complete
    ? `address audit: all ${total} chunk address(es) reopen (${checkAddresses ? "resolved" : "positions only"})`
    : `address audit: ${missing.length} of ${total} chunk address(es) do NOT reopen ` +
      `(${lostText.length} retained text unreachable, ${neverProcessed} never recorded) — the pass is not complete; ` +
      `first: #chunk=${missing[0]?.chunk} ${missing[0]?.reason}`;

  return { corpusHash: opts.corpusHash, totalChunks: total, present, missing, complete, summary };
}
