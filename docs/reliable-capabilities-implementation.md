# Reliable capabilities implementation checklist

Status is implementation status, not live-behavior validation.

- [x] Scope 1: typed result/evidence transport, runtime facts, shared allocation and request receipts; build and offline assertions passed.
- [x] Scope 2: native Windows helper, managed lifecycle, five tools, permissions, composer UI, encrypted credential references, emergency stop; compiled and offline assertions passed. Live behavior remains unverified.
- [x] Scope 3: typed bidirectional MCP, paginated tools/resources/prompts, explicit OAuth, vault references, healthy scoped schemas, approved managed catalog/npm/Python/HTTP installs, rollback and owned Windows process trees. Compilation/offline mechanics passed; live services and installations are unverified.
- [x] Scope 4: durable paginated folder inventory, explicit exclusions/modality gaps, per-file canonical storage, cached acquisition/phase responses, coverage-preserving semantic partitions, and themed source/group inspection. Compilation and narrow offline assertions passed; real mixed-source ingestion remains unverified.
- [x] Scope 5: capsule-only application/transfer/causal/diagnosis probes, source-aware independent judge selection, typed demonstrations and limitations, same-probe surgical regression checks, endpoint-hashed stale relations, exact-content vector reuse and themed receipt inspection. Build and narrow mechanical assertions passed; semantic quality remains for user validation.
- [x] Scope 6: provider-independent failed-tool/provider/output/completion incidents, scoped searchable index, redaction/deduplication, recovery observations, new-evidence-only review, pending-only remedies, and themed Memory controls. Build and narrow offline checks passed; real failure/recovery behavior remains unverified.
- [x] Scope 7: compile-generated actual module/schema/RPC provenance, incident-to-owner inspection, approval-bound operational repairs, pending memory patches and themed proposal/outcome controls. Compilation passed; live behavior is unverified.

## Verification policy

Compile after each scope. Only narrow offline assertions and renderer syntax checks;
no live providers, desktop/browser execution, downloads, installs, real embeddings,
calibration, broad suites or packaging. Latest user instruction narrows remaining
checks to compilation only; no additional offline assertions were executed for Scope 7.

## Implementation notes

- `npm run build` now compiles TypeScript and the first-party Windows helper on Windows.
- The helper was compiled, never launched during implementation checks.
- `node dist/scripts/reliable-capabilities-check.js` exercises content/budget/ownership/schema checks only; it does not use desktop automation or providers.
- All seven implementation scopes are wired. Earlier offline mechanical results are recorded below; they do not establish real-world reliability or semantic quality.
- Startup: the window now opens before optional MCP connections; unavailable emergency shortcut registration cannot abort startup. Fatal boot errors show a dialog and write `%TEMP%/clasp-startup.log`. The user confirmed the app opens again.
- Managed MCP v1 package installation supports Windows x64, copying a fingerprinted installed Node.js/npm or Python/ensurepip runtime into CLASP-owned storage after approval. Missing runtimes require selecting/installing a suitable runtime; there is no pretend download button. Python packages require wheels and a module entrypoint; package build hooks remain disabled.
- New controls use existing composer/settings panels and theme classes. MCP installs and schema refresh can expose the actual tools in the current explicitly MCP-enabled run. Remote prompts are selected source material only.
- `node dist/scripts/mcp-reliability-check.js` checks startup ordering, typed content, pagination, unavailable/stale schemas, repair-mode preservation, runtime copy hashes, proposal binding, and mocked HTTP-install rollback/uninstall. It executes no real installation, server, provider or native helper.
- Native Windows v1 limitations are explicit: visible-pixel captures can be occluded, UAC/secure desktop are unavailable, and an interrupted or user-taken-over session requires renewed control in a new run.
- Scope 4 removes the legacy folder collector and its 400-file/3-PDF/depth-6 ceilings. Legacy folder ingest delegates to the compound job; optional estimates use the same inventory and disclose unprobed media costs.
- Folder inventory stores immutable pages and a resumable frontier; copied CLASP stores, dependencies, junctions, and inaccessible paths receive explicit records. Audio/unsupported binaries remain typed deferred work items when no compatible ingest adapter exists, not falsely processed text.
- Large text keeps original bytes plus paginated storage sections; job manifests retain references rather than duplicated source bodies. PDF continuation fields now match the runner, and full extracted text survives independently of a coverage pack. Zero capacity checkpoints without inventing a minimum payload.
- Oversized draft/reconstruction groups invoke model-owned split/merge/defer/request-evidence decisions. Every slice must remain assigned or explicitly deferred; stale hashes, coverage loss, and equivalent partitions are rejected. Cross-group links and parent receipts survive. Proposals committed before interruption can be recovered by source/run identity.
- Completed acquisition and native model responses are reused on resume. Explicit Retry gap can refresh a failed cached response without reacquiring finished sources. Dynamic documentation coverage accounts for descendants rather than treating finalized landing pages as complete trees.
- Memory now has paginated sources/groups, inspectable canonical sections, gaps, and existing pause/resume/retry controls. Buttons reuse the category's theme/animation classes; composer toggles share transitions and reduced-motion rules.
- `node dist/scripts/ingest-scale-check.js` and `node dist/scripts/ingest-job-check.js` passed. Fixtures cover 405 text files, seven unparsed PDF work items, depth ten, inventory interruption, source isolation, 60K+ retained text, section resume, zero capacity, partition coverage, stale slices, and legacy notebook/proposal mechanics. No live media or semantic evaluation was run.

## User acceptance (not executed)

- Native application/file-dialog workflow, Unicode, multi-monitor DPI and takeover.
- Task grants and full-access grant reset on new/resumed runs.
- Native image results and honest unsupported-modality notices per provider.
- Catalog/custom MCP installation, OAuth, cancellation and owned-process cleanup.
- Large mixed-source ingest, interruption and coverage-preserving resume.
- Cross-domain reconstruction and non-regressive band repair.
- Changed-plane-only embedding and affected-edge repair.
- Failed-run incident recovery and measured remedy outcomes.
- Evidence-backed Evolve diagnosis and approval-bound repair.

## Reconstruction and latest ingest corrections

Scope 5 changes are implemented and compile:

- Source-aware judges select and reopen relevant evidence from paginated indexes through the shared budget owner; source text stays out of receiver context.
- Capsule receipt writers preserve demonstrated scope, probes, runtime fingerprints, observations and execution limitations. Legacy receipts remain readable without retroactive execution claims.
- The existing `peelJudgeProvider` setting supplies an optional independent judge through shared cancellation, token accounting and durable phase caching.
- Per-plane content-hash reuse includes unchanged planes of new revisions. Relations retain endpoint hashes; affected edges become stale without rewriting approved capsules or the entire graph.
- The old sampled/keyword judge map and promotion-only 900-token receiver were removed from production. All populated bands and exact atoms enter the common applied-probe owner. The secondary judge reuses existing settings and compound accounting. Pending review and capsule cards display observed responses, fingerprints, source hashes and execution limitations.
- The example-workspace run produced no capsule: two 12K responses were reasoning-only. Compound invocation now distinguishes output exhaustion from semantic failure, retains native responses, learns an output reserve per runtime, allows only one bounded tool-free capacity retry and otherwise checkpoints. `ingest-output-check` passed offline; no user session was changed.
- `reconstruction-mechanics-check` passed: source/receiver isolation, honest unexecuted receipts, untouched-band preservation, stale patch rejection, relevant-plane-only link invalidation and legacy receipt compatibility. Build and renderer syntax passed.
- The newest example-workspace run acquired the first MDN page, then timed out in source analysis after 180 seconds while still labelled acquire. Native streaming now publishes real returned progress/reasoning, distinguishes analysis/audit phases, uses a bounded inactivity watchdog and retains interrupted output without treating it as a completed response. Composer and Memory-started jobs share these callbacks. Timeout incidents are captured even when the outer compound tool returns a resumable checkpoint.
- Unchanged status receipts no longer reset progress. A durable coverage/findings/proposal hash ignores timestamps and retry labels. A repeated unchanged compound failure checkpoints the outer run instead of alternating status/resume/retry indefinitely.

## Scope 7 delivery and boundaries

- `npm run build` generates actual source/module hashes, AST-derived tool/schema/RPC owner locations and compiled hashes. Git is optional; this checkout reports revision unavailable, not a invented working-tree revision.
- Evolve's paginated snapshot includes implementation owners, active contributions, provider runtime facts, dependency health, prompt provenance and explicitly selected incident references. `self_validate` checks actual available runtime hashes and registry parity, and explicitly does not claim a build or live test was run.
- `self_diagnose` supplies incident evidence references and exact source/compiled owner excerpts to the model. `self_propose` preserves observed facts versus hypotheses, expected capability change, validation, compatibility and rollback in an immutable approval-bound plan.
- `framework-repair` exposes `self_apply` only in Evolve Mode. Preparation and post-approval rechecks bind build and target identity. Allowed operations reconnect a selected existing MCP server, restart an idle owned service, reindex selected approved capsule planes, or invoke existing source-aware surgical pending capsule repair. No arbitrary RPC, shell recipe, new authority or core hot patch is accepted.
- Active service users prevent repairs from interrupting other owners. Service startup is single-flight. UI repairs have cancellation and block workspace changes while active; shutdown cancels them. Uncertain/failed attempts cannot be replayed as the same proposal.
- Memory's Incidents / Learning and Evolve / Improvement Proposals disclosures use existing theme and button classes. Users can diagnose an incident, inspect/approve an exact proposal, cancel, dismiss and record whether the original task improved. Operational completion is labelled applied-unverified; incident outcomes remain evidence, not automatically approved memory.
- Core source proposals produce a development brief for a separately authorized normal task in a CLASP checkout. Applying/restarting core code is deliberately unavailable inside packaged Evolve Mode. A proposal is not reported as an implemented source improvement.
- Final checks: TypeScript and bundled C# helper compilation only after the latest user instruction. No helper/application launch, provider call, actual embedding, installation or packaging was performed.

## Follow-up reliability closures

- Capsule repair can now add a genuinely missing band relationship identified by the source-aware auditor. The gap names exact endpoints, relation type and retained source slices; additions are hash-guarded, non-duplicating and run the same reconstruction/regression checks. Existing unrelated bands and edges remain unchanged. Previously, repair could only modify/delete an existing hashed edge and could not represent an absent link.
- Selected MCP schemas refresh automatically at model-request boundaries, including after reconnects. Schema/name validation precedes registration changes; unhealthy/stale tools are excluded. The capability leases stable MCP control tools, while dynamically discovered remote tools own their exposure references, avoiding obsolete names in sealed manifests. Refresh hooks belong to the registry rather than long-lived external listeners.
- These follow-up changes were compiled only; no live semantic, embedding or MCP checks were executed.
