# Compound ingest: user validation (not executed)

Implementation checks are restricted to TypeScript compilation, renderer/extraction syntax parsing, and the narrow offline `check:ingest` script. No live providers, browser runs, embeddings, downloads, or calibration are part of these checks.

## End-to-end acceptance

- Paste the original multi-source request in Run. Confirm one job retains every supplied URL before the compound tool runs; no shortened URL list becomes the source queue.
- Paste mixed sources or a topic in Memory. Confirm the UI starts a durable job directly and exposes its source statuses and exact gaps.
- Use a document longer than 60K characters. Inspect its canonical file, semantic sections and notebook; check middle sections, code indentation, tables, and disclosures against the original.
- Pause during acquisition, analysis, and drafting. Resume and check that finalized source hashes and completed documentation-planning batches are reused. Closing the app should leave an inspectable/resumable checkpoint.
- Include an inaccessible source beside independent accessible sources. Check that failure is explicit and does not certify coverage or erase the successful notebooks.
- Check documentation coverage against the requested goal. A landing page must not certify unvisited references, and inaccessible children must remain gaps rather than completed coverage.
- Inspect source grouping and cross-source relationships. Unrelated domains should remain independent; complementary sources may join a coalition based on the semantic placement decision.
- Force an incomplete reconstruction, then use Retry gaps. Confirm the pending proposal is retained, only deficient bands are patched, and failed or regressive patches do not replace the current best capsule.
- Edit a previously approved capsule through repair. Confirm a pending revision is created and the approved original remains active. Inspect before/after receiver and coalition receipts.
- Approve a validated proposal and inspect incremental whole-capsule/layer embedding and mapping receipts. Verify unchanged vectors are reused and unavailable embeddings leave a visible retry instead of blocking approval.
- Verify source-only ingest does not expose unrelated Evolve, asset-generation, delivery, or workspace-mutation tools.
- Check Gemini/DeepSeek/other configured providers with the native tools. Malformed DeepSeek arguments should produce a non-executed tool error and retain the exact payload for recovery, not lose the run's research.

## Recovered failed session

`recovery/run_mtmmlxzj_2shh90/` contains exact copies of 14 notebooks, acquisition artifacts and source maps, plus a readable research report (78 observations). No `memory_propose` tool call reached execution in that session. These are **unvalidated research**, not recovered approved capsules. No memory was promoted and the original session was not changed.

## Important limits to verify

Compilation does not establish semantic quality. In particular, dynamic documentation widgets that load content only after interaction, large coalition context limits, and cross-provider recovery need the real-world scenarios above. Explicit checkpoints remain preferable to claiming inaccessible material or untested reconstructions passed.
