# CLASP: remaining gaps and implementation priorities

> Historical audit. For the current implementation and the September 11 captured runs, see [the September 12 scoped improvement plan](gaps-2026-09-12-plan.md). Several findings below now have implementations; do not implement this older list blindly.

Reviewed: 2026-09-09. This is a code-backed gap assessment, not a claim of live reliability. No runtime changes, tests, provider calls, installations or desktop/browser workloads were performed for this review. The snippets below are implementation sketches, not drop-in replacements.

## Bottom line

CLASP has useful building blocks, but several guarantees are still weaker than their names suggest. The next improvement should be **fewer conflicting owners, stronger mechanical contracts, durable incremental work, and evidence-backed recovery**—not a bigger system prompt, another agent framework, or more obligatory judging calls.

The implementation checklist records that features were wired and compiled. It must not be interpreted as proof that every invariant has been enforced across every caller.

| Priority | Gap | Main consequence |
| --- | --- | --- |
| P0 | Incomplete canonical tool validation | A tool can advertise a constraint that its host does not enforce |
| P0 | Incomplete transactional capability ownership | Failed activation can leak effects; registrations can replace tools |
| P0 | Weak durable-event integrity | Damaged or competing ledger writers can undermine recovery |
| P0 | Completion trusts status and reference presence | A syntactically populated criterion is not necessarily supported |
| P1 | Ingest phase recovery is still coarse | Expensive useful work can be repeated after a small failure |
| P1 | Reasoning/output allocation is not phase-specific | Small extraction/repair work can spend excessive reasoning tokens |
| P1 | Semantic candidate retrieval is recency-limited | Old but highly relevant approved knowledge may never be considered |
| P1 | Reconstruction remains tool-free | Explained competence is not demonstrated executable competence |
| P1 | Provider capability facts are largely assumptions | Budget/modality choices may not match the actual runtime |
| P1 | Prompt provenance is incomplete | Host-generated guidance still enters outside the main assembler |
| P2 | Incident scope/fingerprints weaken learning continuity | Model switching or unrelated builds can hide relevant failures |
| P2 | Repair outcomes conflate execution and bookkeeping | A reporting failure can obscure an already completed action |

“P0” here means foundational correctness, not evidence that a particular security exploit occurred.

## 1. Enforce the complete canonical tool schema

**Confirmed:** [registry.ts](../src/core/tools/registry.ts), `validateArgs` / `validateSchemaValue`, implements a partial JSON Schema interpreter. It checks selected types, enum, required fields, arrays and some bounds, but not the full semantics of `$ref`, `oneOf`, `const`, conditional schemas, patterns and other supported schema vocabulary. The top-level `anyOf` shortcut checks required-key presence rather than validating each full alternative. Nested nulls can skip validation.

**Impact:** Provider schema translation is not enough. An LLM can supply input the advertised schema rejects while the host accepts it, or receive vague errors that do not identify the exact correction. Some handlers perform stronger Zod validation, but that is not a universal guarantee.

**Change:** Compile validators from the owning canonical schemas once at registration. Use the existing MCP validator infrastructure where appropriate; explicitly support the schema dialect being used. Never coerce values, remove fields, fetch remote `$ref`s automatically, or mutate model arguments to make them pass. Translate a copy for providers; validate against the full host schema. Return structured errors with instance path, keyword, expected shape and whether execution occurred.

```ts
// Conceptual registry seam: one canonical schema, cached compiled validation.
const registered = {
  definition: freezeDefinition(definition),
  validate: schemaOwner.compile(definition.parameters),
  registrationId: crypto.randomUUID(),
};
const result = registered.validate(args);
if (!result.valid) {
  return {
    ok: false, executed: false,
    error: { kind: "invalid-input", issues: result.issues },
  };
}
// Only now consider authority, preparation and dispatch.
```

Resource: [Ajv schema compilation and caching](https://ajv.js.org/guide/managing-schemas.html). Reusing compiled validators avoids repeatedly interpreting or compiling the same schema. MCP's owning [tool contract](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) is also relevant to structured outputs and error status.

**Done when:** Every production tool follows the same validation boundary, including nested capsule payloads and provider-compatible schema reductions. Unknown fields are rejected, not silently discarded.

**Smoke:** `tool schema validation`

## 2. Make capability activation genuinely transactional

**Confirmed:** [capabilities.ts](../src/core/kernel/capabilities.ts), `activate`, calls `definition.activate()` before the rollback `try`. It adds `contribution.dispose` only after mounting other contributions and activating tools. An activation that creates an effect and then fails—or a subsequent mount failure before its disposer is registered—can escape cleanup. The `mount` method primarily records contribution IDs/refcounts; those records alone do not prove a real process/listener/integration lease exists.

Also, [Registry.register](../src/core/tools/registry.ts) still exposes `{ overwrite: true }`. Production callers remain in `agent/finish.ts`, `tools/todo.ts`, `tools/custom.ts` and `integrations/instatic/tools.ts`. Deep-freezing a replacement does not protect the original owner from replacement.

**Change:** Introduce an owner-scoped activation transaction whose APIs register their disposer immediately. Separate pure preflight from effectful commit. Track tool exposure by registration identity, not only name. Migrate legitimate finish/todo rebinding to explicit owned lifecycle replacement; remove public overwrite. Do not simply delete the option and break those callers.

```ts
// Sketch: creation and cleanup registration must be one operation.
await activationTransaction(async tx => {
  tx.preflight(manifest, requestedAuthority);
  await tx.acquireIntegration(requiredIntegration);
  tx.registerTool(toolDefinition); // owns an exact registration ID
  tx.subscribe(eventSource, handler);
  return tx.commit();             // lease releases in reverse order
});
// Any exception before commit unwinds everything already acquired.
```

**Done when:** Missing dependencies, duplicate names and partial activation cannot leave tools, processes or observers behind. A failed capability does not disable the general agent.

**Smoke:** `capability activation transaction`

## 3. Strengthen ledger corruption handling and single-writer ownership

**Confirmed:** [run-ledger.ts](../src/core/kernel/run-ledger.ts) silently skips malformed/invalid event lines and returns `[]` on read failure. Each `RunLedger` instance owns an independent sequence counter initialized from disk. Multiple retained instances can assign overlapping sequence numbers. `sanitizeLedgerData` only filters top-level key names; nested secret-bearing structures are not covered by that function.

**Impact:** A damaged ledger can look like a valid smaller history. Recovery, compaction cursors and claims about reproducibility may then be misleading. This is a code-path risk, not a finding that a user ledger has actually lost data.

**Change:** One append owner per canonical run path. Distinguish a recoverable incomplete final line from malformed committed middle records and unreadable files. Preserve original bytes and enter explicit repair mode. Store sequence and integrity receipts under that owner. Persist public event projections rather than arbitrary nested objects; keep provider-native private transport state in its appropriate store.

```ts
type LedgerRead =
  | { status: "ready"; events: RunEvent[] }
  | { status: "recoverable-tail"; events: RunEvent[]; tailRef: string }
  | { status: "repair-required"; lastGoodSequence: number; evidenceRef: string };

// A repair-required result must not be converted to an empty successful run.
```

**Done when:** App, ingest and headless writers share the same sequence owner. Recovery makes corruption visible without deleting the original data or silently replaying uncertain mutations.

**Smoke:** `run ledger integrity`

## 4. Bind completion to resolvable evidence—not just reference strings

**Confirmed:** [CoreKernel.assessCompletion](../src/core/kernel/core-kernel.ts) filters required user criteria, then checks `status === "satisfied"` and a nonempty `evidenceRefs` array. It does not itself resolve those references, verify their kind/currentness, detect unsuperseded negative evidence, or reject an empty required-user-criterion set. Upstream auditing may supply these checks, but the advertised final owner is not independently enforcing them.

**Change:** Keep semantic assessment model-owned. Make the kernel validate the assessment receipt and the evidence it cites. Explicitly represent supersession, artifact revision and criterion ID. A screenshot remains visual evidence, never interaction proof. An empty contract requires clarification or an explicitly recorded no-deliverable contract; it must not pass vacuously.

```ts
// Mechanical admissibility, NOT a deterministic semantic quality judge.
const support = evidence.resolveAll(criterion.evidenceRefs);
if (support.some(item => !item.exists || item.stale || !item.allowedForCriterion)) {
  return unknown("Current supporting evidence is missing or inadmissible");
}
if (support.some(item => item.negative && !item.supersededBy)) {
  return unsatisfied("Contradictory evidence remains unresolved");
}
return verifyAssessmentReceipt(criterion, assessment, support);
```

**Done when:** Fake/bare/stale references cannot authorize completion, and benchmark criteria still cannot replace the user's task.

**Smoke:** `completion evidence admissibility`

## 5. Make useful ingest work durable at finer phase boundaries

**Confirmed:** [researchIngestPass](../src/core/tools/ingest.ts) still runs several expensive substeps inside one host call. The caller commits the notebook after research and relationship consolidation. The latest citation repair preserves valid observations on its handled gap path, but a provider failure during the repair/consolidation call can still prevent that notebook commit. Full response caching helps; it is not the same as a durable, independently resumable observation/audit state machine.

[ingest-invocation.ts](../src/core/memory/ingest-invocation.ts) keys caches by the full request, including runtime/messages. Unrelated changes can miss a useful completed response. [setIngestJobControl](../src/core/memory/ingest-job.ts) resets `estimatedTokensUsed` on resume/retry and Retry requeues all failed/unresolved/deferred sources. That obscures lifetime cost and is broader than a single-gap retry.

**Change:** Persist draft observations, citation corrections, semantic audit and relationship consolidation separately before advancing. Each phase should have input artifact hashes, policy/schema version, provider receipt, output reference and explicit validation state. Commit grounded partial observations as unverified—not approved knowledge. Resume exactly the failed phase, with a user-visible option for retrying one source versus all gaps. Keep lifetime usage separate from the newly granted resume budget.

```ts
interface IngestPhaseReceipt {
  sourceId: string;
  phase: "observations" | "anchors" | "audit" | "relations";
  inputHashes: string[];
  implementationHash: string;
  outputRef?: string;
  state: "prepared" | "complete" | "needs-repair" | "uncertain";
  providerReceiptRef?: string;
}
// Persist observations before calling an auxiliary repair/judge.
// Reuse only complete compatible receipts; never partial streams as results.
```

**Done when:** A failed citation repair cannot require researching the page again; a failed relationship pass cannot erase audited observations; one unavailable source does not obscure the rest of the queue.

**Smoke:** `ingest phase durability`

## 6. Allocate reasoning and context per phase without silently changing user settings

**Confirmed:** Ingest still passes canonical `reasoning` alongside legacy `thinking: true` / `reasoningEffort` fields in several calls. Some auxiliary functions pass only legacy fields. The research call includes both the source evidence ledger and the current source pack, which can duplicate substantial material. Output reserves are learned as a maximum per runtime in [ingest-invocation.ts](../src/core/memory/ingest-invocation.ts), not separately for extraction, citation repair, drafting and judging.

**Risk:** One expensive reasoning response can inflate later small passes. Duplicate source material and global task detail make the model's job harder without adding evidence. A bigger output allowance may prevent truncation but does not, by itself, improve progress.

**Change:** Use one canonical reasoning configuration everywhere. Show phase-specific cost/latency assumptions. Offer a user-approved auxiliary-phase reasoning policy rather than silently lowering their chosen level. Pass coherent source material once with an ID index, relevant prior observations and the actual phase objective. Learn bounded phase-specific usage estimates; retain a hard final request allocation. Compare useful committed work to cost, not visible reasoning length.

Do not remove all bounds: output windows and safety limits remain necessary. Do not mistake UI display caps for source destruction; investigate whether each cap has a durable reopening path before changing it.

**Done when:** Changing provider does not change the meaning of a phase's settings, and trivial citation correction cannot inherit an arbitrary maximum from a previous long draft.

**Smoke:** `canonical reasoning config`

## 7. Retrieve across the whole approved memory—not only recent candidates

**Confirmed:** [rankCapsulesSemantically](../src/core/search/capsule-embedding.ts) sorts eligible capsules by `updatedAt` and caps ordinary candidates at 512 before semantic scoring. This is not corpus-wide semantic retrieval. Exact-link/lexical routes elsewhere may recover some excluded capsules, but an older capsule cannot win this semantic path if it never enters the candidate set.

**Change:** Separate indexing from querying. Search persisted per-plane vectors across the approved global/project corpus, then fuse lexical, exact-link and metadata candidates. Batch or use an indexed vector search as scale requires; do not embed the entire memory on every request. Reuse a query embedding when the transport's input preparation is identical rather than regenerating it unnecessarily for every plane. Retain scoped IDs, endpoint hashes and model fingerprints.

Resource/owners: [capsule-embedding.ts](../src/core/search/capsule-embedding.ts), [capsule-planes.ts](../src/core/memory/capsule-planes.ts), and the existing vector-sidecar owner imported by the search module.

**Done when:** An older capsule with no keyword overlap can be retrieved, unchanged planes are not re-embedded, and embeddings nominate relevance—not truth, approval or relationship meaning.

**Smoke:** `corpus-wide retrieval`

## 8. Move from described reconstruction toward optional demonstrated application

**Confirmed:** [reconstruction-runner.ts](../src/core/memory/reconstruction-runner.ts) deliberately runs receivers without tools and records execution as not executed. This is honest, but a capsule can explain a procedure convincingly while failing when applied. Receiver and judge can also share a runtime. Repair rounds remain capped at at most three; a count is a resource bound, not evidence of sufficient quality.

**Change:** Keep cheap source-isolated reasoning probes as the default. Add an explicitly authorized, source-appropriate execution lane: changed-example code compilation, artifact generation, data transformation, or a native-application task, depending on the capsule claim. Receiver inputs remain capsule plus probe only; source-aware auditing stays separate. Record tools, artifacts, environment, limits and observed outcome. Do not force executable probes on stories or conceptual knowledge.

Continue repairs while there is measurable new evidence and authorized budget; checkpoint on repeated equivalent/regressive results. Reuse successful probes and preserve untouched bands. The new missing-edge repair is implemented, but its semantic effectiveness remains unvalidated.

**Done when:** Receipts clearly distinguish explanation, simulated application and executed application. Cross-domain transfer is demonstrated for selected user-relevant claims, not assumed from a PASS label.

**Smoke:** `demonstrated reconstruction`

## 9. Make runtime capability facts reflect actual evidence

**Confirmed:** [providers/runtime.ts](../src/core/providers/runtime.ts) reconstructs capability facts largely from config/fallback values, and captures some values once when wrapping the provider. It does not preserve all potential richer runtime facts from the raw adapter. The entire build source hash is included in the runtime fingerprint, including unrelated modules.

**Change:** Merge facts by explicit provenance/recency rules: valid runtime observation, supported descriptor, user override and unknown fallback. Invalidate only when relevant model/adapter/template/endpoint identity changes. Keep model limits and modality assumptions visible; do not infer verified vision from a provider family. Make installed build identity easy to compare with session receipts so users can identify which copied checkout/app produced a run.

**Done when:** Unknown support stays unknown, stronger observations are not overwritten by fallback labels, and a renderer-only edit does not invalidate all provider incident/cache compatibility.

**Smoke:** `runtime capability facts`

## 10. Finish prompt ownership and distinguish host evidence from user instructions

**Confirmed:** [agent/loop.ts](../src/core/agent/loop.ts) still appends host-generated instructional messages through direct `messages.push`, including browser/vision failure guidance and artifact comparison instructions. These paths are outside the central prompt-section composition, and some use the `user` role even though the user did not author them.

**Change:** Route every model-visible host addition through a typed owner with provenance, activation scope, priority and expiration. Evidence should remain evidence; an adapter fallback must not manufacture a new user requirement. Extend the existing assembler rather than introducing another prompt system. Keep native assistant/tool boundaries intact.

**Done when:** A request receipt can explain every instruction the model saw. No inactive domain guidance, old failure workaround or tool-output instruction becomes silently privileged context.

**Smoke:** `prompt provenance`

## 11. Preserve relevant incident learning across models and projects

**Confirmed:** [incidents.ts](../src/core/kernel/incidents.ts) stores even framework-scoped incidents under the project index. A capture marks other non-resolved records for the same operation obsolete when their runtime fingerprint differs. Alternating between two still-valid models can therefore obsolete useful records. Automatic matching is exact-fingerprint-based. Broad build fingerprints further reduce continuity.

**Change:** Keep project incidents project-scoped and add a real framework incident index under CLASP-owned storage, containing sanitized operational facts only. Separate environment identity from compatibility: another model's existence does not make an incident obsolete. Retrieve by operation plus compatible relevant owner/version/configuration; label related-but-unverified cases as hypotheses. Review only after new evidence, not after every repeat. Never turn a guessed fix into approved memory automatically.

**Done when:** CLASP can avoid a known mechanical failure in another project without importing session history, and switching models does not erase the usefulness of the first model's incident record.

**Smoke:** `incident continuity`

## 12. Separate repair execution from telemetry failure

**Confirmed:** [ImprovementStore.apply](../src/core/kernel/improvements.ts) writes an action result, then updates incidents and the ledger inside the same `try`. A later bookkeeping exception enters the catch path and can change an already executed repair to uncertain. Conservative uncertainty is safer than replay, but it can misidentify which part failed.

**Change:** Distinguish `executionOutcome` from `recordingOutcome`. Once a confirmed action result is committed, an incident-index failure must not overwrite that evidence. Queue the bookkeeping repair independently. Keep uncertain actions non-replayable and require a new inspected proposal where needed. User-reported success remains a labelled observation, not a causal proof that the harness improved.

**Done when:** A successful restart with a damaged incident index is reported as “restart completed; incident update needs repair,” not as an unexplained uncertain restart.

**Smoke:** `repair bookkeeping separation`

## Validation debt—not proof of missing implementations

Native Windows control, MCP installation/OAuth, generated media, provider modality transport and the new capsule repairs are implemented, but compilation cannot establish their real behavior. Do not describe them as absent merely because live validation has not happened; equally, do not advertise them as proven reliable.

Highest-value user validation, when authorized:

- One cross-application Windows task with a file dialog, non-English text, DPI changes, cancellation and user takeover.
- One MCP reconnect/schema-change workflow with typed images/resources and a denied action.
- A mixed-source ingest interrupted after useful observations, then resumed without re-analysis.
- A capsule retrieved from older memory and applied to a changed problem.
- A provider comparison using the same small tool/vision task and explicit requested/resolved reasoning.

Reference: [Microsoft UI Automation threading guidance](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-threading). OS interaction needs real environment validation; threading and integrity restrictions cannot be proved away by prompt instructions.

## Recommended implementation order

1. Full tool validation and completion evidence admissibility.
2. Transactional ownership and single-writer ledger integrity.
3. Fine-grained ingest commits, targeted resume and lifetime cost accounting.
4. Canonical phase reasoning/request composition and accurate runtime facts.
5. Corpus-wide retrieval, then optional demonstrated reconstruction.
6. Compatible incident learning and independently recoverable repair bookkeeping.

Finish each bounded scope, migrate its callers, and compile before the next. Prepare user validation cases, but do not execute them without the user's authorization. Keep this file updated with evidence when a gap closes; do not mark an item solved solely because an interface or toggle exists.

## Changes that would make the harness worse

- More globally injected domain instructions or compulsory tool sequences.
- Automatically replaying failed actions to hide uncertainty.
- Equating longer reasoning, more judge calls or more capsules with progress.
- Relaxing citation/permission checks just to get a PASS.
- Treating similarity as semantic truth or a capsule approval signal.
- Importing old sessions by default to simulate memory continuity.
- Unrestricted self-modification, arbitrary gate code or another replaceable-core harness.
- Replacing valid existing implementations wholesale before tracing their actual callers.

The target is a general agent with reliable mechanics and selectively mounted expertise—not a collection of deterministic domain workflows.
