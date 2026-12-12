# CLASP general-agent kernel

This document describes the production ownership boundaries introduced by the general-agent refactor. It supplements the original CLASP reports; it does not replace their capsule, trigger, storage, or receiver theory.

## Invariant core

`CoreKernel` alone owns user-instruction precedence, task authority, honest evidence, current-run isolation, provider contracts, capsule reconstruction rules, permissions, and completion semantics. A capability can register tools, context providers, evidence adapters, prompt fragments, and managed integrations, but cannot replace those invariants. Registrations are versioned and reversible; a run composition releases every activated contribution when the run ends.

Every entrypoint uses the same loop:

1. Understand a `TaskContract`.
2. Select the next required criterion that is unknown or unsatisfied.
3. Activate the smallest useful capability and act.
4. Record durable evidence in the run ledger.
5. Assess the criterion against its acceptable evidence kinds.
6. Iterate, pause with a checkpoint, report a concrete blocker, or finish after a fresh audit.

Planning is proportional and optional. Artifact inspection, Goal Mode, reasoning level, and domain capabilities are independent controls. Benchmark criteria are labelled separately and never replace or silently expand user criteria.

## Run state and context

The append-only, versioned `RunLedger` records contracts, capability leases, model requests, complete assistant/tool boundaries, evidence, criterion changes, compaction, goal checkpoints, integration leases, errors, and completion. Temporary listeners are not facts and do not enter model context.

The active context target is 48K tokens, clamped to the selected model after output and tool margins. The contract, unresolved criteria, active goal, and recent evidence are locked. Remaining context is selected by semantic boundaries. Large sources are hierarchically indexed and reopened through stable references rather than destructively shortened.

Ordinary workspace discovery excludes `.clasp` session stores, dependencies, caches, generated artifacts, and test output. Earlier sessions remain readable only through an explicit history import. They do not automatically enter new-run context or semantic indexes.

## Reasoning and provider integrity

The composer owns one `ReasoningConfig`: `off | low | mid | xhigh`, plus optional user guidance. Provider adapters resolve it to native transport fields and expose both requested and resolved states before execution. Unsupported values resolve visibly to a documented nearest level or guidance-only behavior.

Messages remain ordered typed content parts. Text, images, reasoning metadata, citations, tool calls/results, call IDs, Gemini thought signatures, Anthropic thinking blocks, and unknown provider metadata survive streaming, persistence, compaction, retry, and replay without being flattened into one string. CLASP records transport diagnostics, never hidden reasoning text or secrets.

## Capsules and retrieval

Ingest is a source-reading capability and cannot mutate the target workspace. It creates a global evidence ledger and source map, classifies CLASP bands and band edges, drafts a capsule, then invokes a fresh receiver that sees the capsule only. A separate semantic judge compares the reconstruction with the source contract. Only deficient bands or relations are repaired. Length, compression, keyword, and section heuristics are warnings rather than acceptance gates.

A successful reconstruction produces a versioned receipt that survives proposal promotion and later approval. Legacy shape heuristics may still warn about terse or unusual capsules, but cannot reject a semantically reconstructed capsule; corrupt serialization, dishonest steering, and local-path dependence remain hard failures.

Project and global capsule stores are reconciled as one scoped coalition graph. Strong cross-scope correlations require an explicit wire, an exact shared `capsuleHint`, or an unambiguous shared `sourceHash`; ambiguity is reported rather than guessed. The project endpoint persists each cross-scope link, while reciprocal spine/depth edges are materialized in the merged holographic serving view. This prevents project ids from contaminating reusable global capsules. Reconciliation runs on store startup, approval, update/delete, import, global promotion/deduplication, and sanitize. MEMORY → RECONCILE LINKS runs it on demand; selecting exactly one project card and one global card then choosing LINK SELECTED resolves an ambiguous pair explicitly. The `memory_reconcile` capability exposes the same inspected/bulk/manual paths to an authorized run. An explicit relation-only link preserves established parents. Structural cleanup removes dangling wires and impossible band edges, but missing semantic B0→B1→B2→B3 relationships are flagged for receiver reconstruction rather than mechanically invented.

Hybrid retrieval combines exact-file access, path/symbol metadata, lexical scoring, and optional managed embeddings. Vectors remain separated by B0/B1/B2/B3, evidence, metadata, and archive planes. Embeddings propose candidates; the architect classifies relationships and receiver probes validate recoverability. Lexical/structural fallback reports reduced semantic coverage visibly.

## Artifact evidence and delivery

`inspect_artifact` replaces deterministic `verify_ui` gating. A reviewer receives the original contract, criterion state, relevant source, current render, browser state/action trace, and prior evidence. A screenshot supports visual claims only. Interaction claims require browser action/state evidence; implementation claims require code or tool evidence.

Inspection observations point to criteria and propose the smallest useful next action. Deterministic checks may reject corrupt or impossible artifacts, but screenshot quotas, mutation counts, filename assumptions, style regexes, and fixed navigation sequences cannot declare semantic success or failure. Final delivery requires adequate evidence for every required user criterion; otherwise CLASP returns a resumable partial result with exact remaining criteria.

## Managed integrations

All framework-owned binaries, models, environments, and services live under `CLASP_HOME/integrations/<id>/<version>`. Workspaces contain references, user outputs, indexes/caches, and evidence only. Install uses atomic staging, pinned checksums, immutable versions, an active pointer, and rollback retention. Services bind to loopback with per-launch credentials, start on first lease, idle-stop after five minutes, and shut down with ownership checks on exit.

The optional catalog contains Qwen3 Embedding, Nomic Embed, Tesseract, LibreTranslate, media helpers, llama.cpp, and Instatic. Qwen/Nomic install checksum-pinned GGUFs and acquire a pinned managed llama.cpp dependency; Tesseract has a pinned Windows x64 package and exports `ocr_extract`. Unsupported platform/component combinations are shown as unavailable with a repair action. CLASP does not substitute an unpinned `latest`, global package-manager install, or project-local environment. LibreTranslate stays disabled until its complete Python runtime and transitive wheel set can be checksum-locked; the AGPL service is never approximated with a global or project-local pip install.

Tesseract installation is accepted only when the managed executable plus `tessdata/eng.traineddata` and `tessdata/osd.traineddata` are present. OCR explicitly resolves that managed tessdata directory, and a damaged installation disables OCR with an uninstall/reinstall repair action.

The benchmark pack no longer contains a Task-Brain on/off treatment. The invariant contract/evidence loop is present in every benchmark condition; capsule and research treatments cannot turn core completion semantics off.

Scriberr, SearXNG, Vane, Khoj, Activepieces, OpenHands, and DeepSeek Harness are not bundled. Activepieces may later be reached through the generic explicit MCP connector, and SearXNG may later implement the research-provider seam. DeepSeek Harness supplied inspiration for typed events, scoped registries, provider/consumer seams, and reversible effects only; CLASP retains its privileged kernel and theory.
