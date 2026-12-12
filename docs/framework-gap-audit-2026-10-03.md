# CLASP framework gap audit — 3 October 2026

This audit changes no framework code. It examines the current checkout and the actual NordFix artifacts at `C:/Users/fotog/Desktop/Ny mappe (16)/Ny mappe/nordfix-/.clasp`. Recommendations below are proposed changes, not completed fixes.

Several source files changed during this audit independently of this audit. Consequently, historical failures, current implementation, and demonstrated fixes are distinguished below. Source links describe the inspected version; line numbers may move with subsequent edits.

## What actually happened

The main redesign run was `run_mus2zgiw_kjzeyo`, 09:39–10:06 Copenhagen time. The follow-up was `run_mus4225z_s26u0a`.

| Measurement | Observed result |
|---|---|
| Parent step allowance / steps used | 500 / 39 |
| Delegation | Three batches of three children; children within each batch started concurrently |
| Child outcomes | Seven stopped on token budget; two finished |
| Child token allowance | 240,000 per package in this run |
| Child consumption recorded across their ledgers | 1,740,587 prompt + completion tokens |
| Parent consumption recorded in its own ledger | 4,432,475 prompt + completion tokens |
| Combined recorded consumption | 6,173,062 tokens; these are cumulative input/output tokens, not unique context tokens or monetary cost |
| Candidate accounting | 25 listed, 3 opened, 22 unopened; the final account describes two actual design references |
| Initial task contract | Fallback; one 800-character outcome criterion; no recorded deliverables or constraints |
| Final visual review | `reviewed: true`, `pass: false`, `parityOk: false` |
| Final run state | `finished` despite the failed visual review |

The first batch began at 09:39:36.847, 09:39:36.964 and 09:39:37.036. Parallelism was real. The 500-step ceiling did not stop this run. Child token exhaustion, incomplete recovery, weak decomposition and non-binding quality review did.

The original prompt explicitly requested a redesign, research-grounded interaction, brutalist editorial design, restraint, commercial clarity and guided flow. Its spelling did not make its intended outcome ambiguous.

## 1. Completion can contradict the quality evidence — highest priority

The ledger's `craft.verdict` says the supplied frame shows the existing hero, the central new portfolio has no pixel evidence, important sections remain unjudged, and interaction is asserted rather than observed. It returns `pass: false`. The next terminal row nevertheless says `stopReason: finished`.

This is intentional current wiring: `src/core/agent/loop.ts`, around 6460–6533, runs the craft reviewer at the terminal boundary and explicitly says that nothing reads its verdict to refuse completion. This reviewer is a receipt annotation, not a correction loop. The ordinary criterion audit had already accepted code/DOM evidence and described absent mid-page pixels as a non-disqualifying caveat.

**Improve:** evaluate task-required visual and interaction evidence before completion. Translate a failed review into specific remaining obligations and affordable corrective actions. Distinguish completed, incomplete, unavailable verification and blocked results. Do not turn every aesthetic preference into an unconditional gate: bind the review to the user's requested outcome, and distinguish reviewer/tool failure from a negative review.

**Proof of improvement:** this recorded run cannot become completed while its redesign remains unseen. A tool failure produces an explicit verification gap rather than a fabricated visual failure or a success.

## 2. The original task is saved but its requirements are weakened

`fallbackTaskRunContract` in `src/core/agent/task-controller.ts:376` truncates the normalized task to 800 characters and uses that text as the fallback deliverable criterion. In the actual run this ends at “The ”, losing the later requirements about ten-second clarity, deeper discovery and the website demonstrating NordFix's ability. `originalTask` retains all 1,475 bytes, but the acceptance contract does not represent those requirements separately.

Live steering also moves `workingSet.activeCriterionId` to the new steer (`src/core/agent/loop.ts:4901`). In this run the reminder “remember its should be an impressive and interactive portfolio!” becomes ST1, and subsequent host-generated packages focus on ST1. This does not delete C1, but it changes the working focus.

Across runs the gap is stronger: the follow-up's persisted `originalTask`, `objective` and only criterion are all “continue then, also make sure it FEELS impressive”. `src/main/engine-session.ts`, around 1401, carries a bounded prior receipt explicitly labelled context-only. Around 3102 it deliberately passes no prior transcript. A prior receipt is useful context, but is not an inherited active contract. Once the previous audit marked C1 met, its obligations were absent from `remainingCriteria` as well.

The current source now chooses optional model contract drafting for long/research/plan-worthy asks (`src/main/engine-session.ts:1372`). That is an improvement over the historical run, but does not by itself solve continuation-contract inheritance or fallback truncation.

**Improve:** maintain a durable task identity containing the full original request, explicit outcome requirements, preservation constraints, public decisions with evidence, remaining work and steer deltas. A reminder extends that task; only explicit replacement retires its obligations. Reconcile decomposition against the full request before execution and completion. Preserve decision rationale and evidence; there is no need to persist private model reasoning.

**Plan/goal modes:** planning can make decomposition more deliberate; goal mode already has a durable contract mechanism. Neither mode fixes wrong screenshot state or a non-binding visual review. Ordinary multi-message work should retain the same task semantics too.

## 3. Delegation is often scheduled from what was read instead of what is missing

The original model-issued batch correctly named the shell, homepage sections and business facts, although its seven-to-nine-unit packages were large. All three stopped on budget.

The later automatic batches partitioned already-inspected units. Batch two included `package.json`, `src/app/page.tsx`, `src/lib/seo.ts`, galleries, globals and the homepage wrapper. Its contextual rationale said Services, Process, SpamTeaser and Contact still needed inspection, yet those component bodies were not in the generated package scopes. A successful child then returned literal file inventories rather than the missing design decisions.

`buildAnalyzePackages`, `src/core/agent/loop.ts:5568`, slices the inspected list into packages. A research-target routing exception exists, but does not replace the general inspected-unit scheduler. Its own module, `src/core/agent/delegation-packets.ts`, documents that the remaining sufficiency entry can still be framed around units rather than sources.

The status “high confidence · 12 pin(s)” meant that the **child's narrow package** was accepted and auditor-verified with exact pins (`src/core/agent/depth-handle.ts:819`). It did not mean the overall redesign or reference selection was strong.

**Improve:** schedule from unmet task obligations and dependencies. Each package should name the question, necessary sources/components, expected decision output, evidence requirements and relation to the parent outcome. Track coverage by requirement and source state rather than just file-path membership. Label confidence with its scope.

## 4. Child work persists, but useful findings can become stranded

The seven failed children did not disappear: their ledgers, evidence files and depth handles remain on disk. However, preservation of bytes is not preservation of a usable conclusion.

For the first failed child, `child-bands.json` contains B1 equal to the budget-stop message, B2 equal to its unit list, B3 equal to stop/audit/token status and `exact: []`. Its normal cheap query-back therefore has no meaningful conclusion to reconstruct. The run never called `ask_child`.

`ask_child` exists, but is a bounded question/answer mechanism: the cheap tier reads bands without tools; the fetch tier can reopen units through a limited read-only tool pass (`src/main/engine-session.ts`, around 2185). This is useful retrieval, not general continuation of the original child execution.

**Improve:** publish findings incrementally after each completed unit or source observation. Always return those findings as usable partial receipts, with verification status. Trigger salvage while a closing report is still affordable. Resume the same unfinished obligation from a checkpoint, rather than rebuying a whole package. Let the parent consume partial valid work even when the batch is not fully accepted.

## 5. Prompt growth and compaction explain the budget failures better than step limits

The children stopped before projected token overshoot, often after only seven to twelve completed model calls. Estimated prompts grew from roughly 8,000 tokens to tens of thousands; one late child request estimated 67,343 input tokens and the terminal projection named a 73,719-token next prompt. These are cumulative-budget stops, not exhausted context windows.

The first failed child's closing compaction targeted 7,111 tokens with 11,852 left. Its next compaction receipt reported **zero dropped messages/bytes**, and the terminal projected a 35,372-token prompt. The recovery target was stated but not achieved. Its compaction run-state fields for current task/goal and decisions were also empty. Retrieval anchors being reconstructable does not prove task state is useful or a closing turn is affordable.

Current child sizing is approximately units × 90,000 with a 180,000 work cap and 60,000 conclusion reserve. Once the work cap is reached, larger packages get the same allowance. All packages in a batch are sized using the largest package's unit count. Per-child steps default to 20 and are tool-clamped to 8–50; wall time is token-derived but clamped to 3–15 minutes. These controls remain fixed approximations of need.

**Improve:** budget from actual request size, output reserve, expected work and recent provider measurements. Limit replay of raw tool bodies; serve durable evidence references and compact incremental findings. When compaction misses its target, shrink the retained tail/system overhead or switch to a dedicated small reporting context. Reserve synthesis before work spends it. Extend a task only where progress justifies continued effort, retaining cancellation and stall detection.

**Accounting gap:** the current host calls `delegateChildBudget(maxRunTokens, ...)` with the configured run cap, not a shared remaining allowance. Parent and child usage are reported separately in the inspected run. Implement a shared spend/reservation ledger if the UI promises a total task cap, and present parent, children and total separately. Cached input, cumulative input, context occupancy and money are distinct measurements.

## 6. The Live sandbox is not the browser session being controlled

The research browser uses a hidden per-session `BrowserWindow` (`src/main/browse-page.ts:164`). After browsing and actions complete, `browse_page` opens the URL through `ctx.openPath` (`src/core/tools/browse.ts:324`). The Live viewer is a separate window. `showOrReloadLive`, `src/main/viewer-window.ts:428`, reloads an existing matching URL or opens it anew.

No action-state/session handle is passed into that mirror. Thus the user can see the same URL while the model interacted with a different scroll position, opened menu, filled field or navigated state. Multiple child browsers can also replace one shared Live viewer. A successful `mirrored` flag proves URL presentation, not identical browser state.

**Improve:** expose the actual controlled browser session in Live, with one selectable tab/session per agent and a labelled action trace. If a separate preview is retained, state that distinction explicitly and do not describe it as a state mirror. Preserve history, scroll, page state and supported navigation contexts.

## 7. Screenshot coverage and interaction capture still conflict

The historical top-only screenshots are a real tooling issue. The saved wide frame was inspected directly during this audit and shows only the hero, not the redesigned case register.

The current browse code adds a default full-document capture by resizing the window to document height, capped at 6,400 pixels. This is a useful coverage attempt, but resizing changes viewport-height-dependent layout, sticky behavior and scroll-trigger geometry. It is not a full-page capture at the original viewport. It also cannot cover a longer document beyond its cap without continuation.

More directly, `src/main/browse-page.ts:1094` unconditionally calls `resetCaptureScroll` after actions/focus and before capture. Passing `fullPage: false` does not skip that reset. A section-focused/hovered observation can therefore still be shot at the top. The local renderer does the same in `src/main/capture-html.ts:1283`. The new `verify_states` tool's remote pass does not pass `fullPage: false`, so a section-labelled shot defaults to the full-document path as well. The existence of a section/state filename does not prove the pixels depict that state.

**Improve:** separate current-state viewport capture, targeted element/section capture and tiled full-page capture. Only a deliberate hero request should reset to the top. Keep viewport dimensions unchanged for behavioral evidence; return actual scroll offsets, crop bounds, selector bounds, viewport, state and source version with every frame. Preserve before/after pairs where the task requires comparison. A per-call image/memory limit is reasonable; retain remaining coverage as explicit work rather than silently limiting total task coverage.

## 8. Browser actions are broader than before, but not universally reliable

Navigation, CSS/DOM extraction, real-pointer click/hover, scroll and waits are implemented and passed into children. However, typing assigns DOM values and dispatches events; keypresses are synthetic. `press Enter` also calls `requestSubmit` after dispatching keyboard handlers, creating a possible duplicate submission when a handler already submits. These are limitations for native editing, controlled inputs and keyboard-driven flows.

`dispatchPointer`, `src/main/browser-actions.ts:172`, attempts both Electron input and CDP input even when the first succeeds. The latter is described as a fallback but is not conditional. This risks duplicate click delivery. This is a source-confirmed risk, not a reproduced live double-click in this audit.

The model-facing API has no general tab/popup switching, cross-origin frame traversal, shadow-root targeting, drag or upload flow. Extracting `iframe[srcdoc]` panes is not interactive frame support.

**Improve:** use native input with one delivery channel and a conditional fallback; evaluate outcomes separately from “action submitted”. Add robust locators and explicit frame/tab/history support, then the other interaction primitives as needed. Test menu toggles, controlled fields, SPA navigation, iframe content and keyboard flows against known outcomes.

## 9. Research effort is still partly governed by arbitrary counts

The literal “OPEN 2–4” guidance is still in `src/core/tools/research.ts`, `src/core/research/discovery.ts` and `src/core/research/design-research-brain.ts:442`. It encourages a quota, not a sufficiency decision.

Current `research_walk` accepts up to 12 requested steps at the tool boundary, but `src/core/research/rendered-walk.ts:404` reclamps them to effort defaults of 2/4/6. Therefore a request for 12 detailed steps still gets six. The external-navigation default has now been changed to allow following observed external candidates, addressing an earlier gallery-navigation blocker.

`research_brief` still fetches `hits.slice(0, maxPages)` with a ceiling of eight; deep research has fixed question/page/follow-up counts. The UI research arc budget now adds unopened candidate breadth but caps that addition at eight, and after a UI write still blocks most new research unless there is a finish denial. `browse_page` remains exempt from that thrash block. These are not a total prohibition on continued browsing, but different routes impose inconsistent effort rules.

The candidate ledger is advisory. Domain-catalog ranking is not a semantic comparison against the current design task. `RESEARCH_GATE_ENFORCES = false` also leaves important research-depth checks inactive. In this run, 22 unopened candidates were recorded, but that alone does not prove all 22 were relevant or should have been opened.

**Improve:** retain bounded batches, but govern the overall loop by unresolved design questions, relevance, evidence quality, novelty and diminishing returns. Compare candidates against the brief; record why they are accepted, rejected or unexplored. Replace weak early sources and change queries when results fail. Stop when the required decisions are supported, not when a fixed number of pages has been opened. Detect genuine repeated/no-progress work without classifying every later research call as thrash.

## 10. Design observation needs a structured connection to decisions

The browser already reads live fonts, colors, layout declarations, transitions and effects. Current source now includes a contrast probe in `src/core/research/design-contrast.ts` wired into `browse-page.ts`; the older root-cause report's “no contrast implementation” statement is stale.

However, `browse_page` still places `designProbe` in formatted output while omitting it from the returned `data` object (`src/core/tools/browse.ts:422`). Downstream `extractDesignFacts` parses tool prose with regexes. Declared transition/animation values do not establish timing, trigger, smoothness or perceived interaction. First-node samples can miss the defining mid-page element.

**Improve:** return typed observations containing URL, selector, viewport, computed values, screenshot/state reference and uncertainty. Separate declared behavior, submitted action and observed outcome. Add time/frame observations when motion matters. Bind each design decision to the relevant observation and the NordFix requirement it serves. Read DOM, CSS, linked assets and available source maps when useful; public bundles are not necessarily original authoring source. Code supports visual understanding but cannot replace it.

## 11. Parallelism needs resource-aware scheduling, not unlimited fan-out

Analyze packages already run via `Promise.all` (`src/main/engine-session.ts:2161`). The tool permits up to five per batch; implementation is limited to one package and cannot be mixed into an analysis batch (`src/core/tools/delegate.ts`). Nested delegation is mechanically unavailable to children. There are also fixed batch/empty-batch brakes intended to stop repeat analysis.

Cloud model inference is governed mainly by provider throughput, quotas and task cost, while local inference additionally depends on model slots, RAM/VRAM, context and measured latency. Local browser capture/build activity can still consume significant machine resources with a cloud model. The delegation path inspected here does not choose its concurrency from that combined resource state.

**Improve:** schedule independent research/analysis adaptively within configured provider and host capacity. Queue local inference against actual server slots and memory pressure. Parallel implementation requires isolated changes, dependency awareness and conflict/integration checks; same-file writes should remain coordinated. Replace blanket package/batch limits with progress/cost-aware admission where possible, keeping meaningful cancellation and repeat-work protection.

## 12. Command quoting is fixed in the inspected compiled code; runtime provenance needs care

The `C:\src\...` error was consistent with Windows command-line quoting, not simply a wrong working directory. The current implementation uses `cmd /d /s /c` with `windowsVerbatimArguments`, preserving interior quotes (`src/core/tools/shell.ts:592`). The existing live quoting harness successfully reproduced relative-path resolution and the exact piped `findstr` form under the fixed implementation.

Keep shell, cwd, exit code, stdout and stderr visible in structured receipts. Empty output and a no-match exit should be distinguishable from failure to launch or quoting corruption. Prefer file tools for routine source reads.

The run's declared build identity matches the manifest generated at 09:38:30. That manifest now disagrees with several source files and omits the new contrast module, while compiled output contains newer fixes. This audit does not prove which patches an already-running Electron process has loaded. Update build provenance atomically with compilation/launch and show the loaded identity with diagnostics, so “fixed in source” is not mistaken for “fixed in the active app”.

## Recommended implementation order

1. Preserve the complete active task and reconcile completion with task-required visual/interaction review.
2. Repair state-preserving screenshots and expose the actual controlled browser session in Live.
3. Make child findings incremental and recoverable; schedule packages from unmet obligations.
4. Fix prompt growth, achieved compaction targets, shared budget accounting and child resume behavior.
5. Replace research quotas with relevance/sufficiency decisions and structured design observations.
6. Expand browser primitives and implement provider/host-aware concurrency.

Keep each change independently reviewable. Reuse this run as a regression scenario: retain the full brief through steering and “continue”; reach and inspect the requested sections; recover useful child findings after a budget stop; reject a falsely completed redesign; and ensure Live shows the browser state being acted on. Pair it with small fixtures for single-click delivery, controlled input and fixed-viewport capture.

## Verification and limits of this audit

- Read the real parent/child ledgers, contracts, depth bands, session outputs, exported context and saved wide screenshot.
- Inspected current source wiring rather than relying on the existing root-cause report, which contains superseded findings.
- `node dist/scripts/check-command-quoting.js`: deterministic checks and both live Windows command checks passed.
- `node node_modules/typescript/bin/tsc --noEmit --incremental false`: passed at the time run.
- No framework source was edited, no rebuild/relaunch was performed, and no fresh Electron browsing interaction was executed. Browser limitations inferred from source are identified as such; newer browser/contract patches still need end-to-end validation in the loaded app.
