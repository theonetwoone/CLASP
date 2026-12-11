# CLASP Architecture

This is a release-level architecture map. It names the actual components and the
invariants that matter; it is not an exhaustive API reference.

---

## 1. Process layout

```text
┌────────────────────────────────────────────────────────────────────┐
│ Electron main                                                       │
│                                                                    │
│  EngineHost ───── IPC / permissions / dialogs / windows             │
│      │                                                             │
│      ├─ EngineSession ── provider + project + one active run        │
│      ├─ IdeHost ─────── IDE workbench bridge                        │
│      └─ integrationManager ─ managed runtimes/services              │
└───────────────────────────────┬────────────────────────────────────┘
                                │ events / RPC
┌───────────────────────────────▼────────────────────────────────────┐
│ Renderer (sandboxed)                                                │
│  classic app.js / screens.js / widgets.js                           │
│  shared model-manager.js                                            │
│  IDE ide/main.js + editor/explorer/search/git/terminal/agent        │
└────────────────────────────────────────────────────────────────────┘
```

The renderer never owns run truth. It submits RPCs and renders engine events.

---

## 2. Engine session

`src/main/engine-session.ts` owns:

- the configured provider and project root;
- one active run at a time;
- run setup, steer/cancel;
- prior-run continuity and artifact carry;
- model/ollama/llama operations;
- integrations, MCP clients and toolchain status;
- the engine event stream.

The session is also the boundary that knows app-session truth: whether the next
run is NEW or a continuation, which prior run it continues, and which exact steers
belong to the session.

---

## 3. Agent loop

`src/core/agent/loop.ts` is the universal loop. It is not replaced by plan mode or
goal mode; those are controls on it.

Responsibilities:

- build the initial working task and task contract;
- assemble context and tools;
- call the provider;
- validate tool arguments;
- dispatch tools with permission;
- record evidence;
- update the working set;
- handle context pressure and compaction;
- evaluate finish proposals against host gates;
- emit events and produce the run result.

### Finish path

```text
finish proposal
  → tool validation
  → host finish gates
  → pre-finish craft review (visible local delivery)
  → task audit / evidence reconciliation
  → accepted / refused / continued
```

The host, not the model, decides whether a claim is supported.

---

## 4. Task contract

`src/core/agent/task-controller.ts`

A contract contains criteria with:

- id and statement;
- kind (deliverable, constraint, etc.);
- required flag;
- evidence requirements and acceptable evidence kinds;
- status and linked evidence ids;
- provenance: opening ask, live steer, carried from an earlier ask.

Contract persistence allows a goal/resumed run to continue the same criteria. It
is deliberately separate from a chat summary.

---

## 5. Working set

`src/core/agent/working-set.ts` + `src/core/kernel/contracts.ts`

The run's bounded durable state:

- active criterion;
- current artifact identity (sha256, bytes, lines, outline);
- inspected files/findings/hypothesis;
- duplicate-action and novelty tracking;
- expected evidence / next action / next checkpoint;
- notebook (model-authored observations);
- exact-edit scratchpad;
- exact user steers.

It is re-rendered into the request so compaction cannot silently remove the
authoritative facts.

---

## 6. Context compiler

`src/core/context/compiler.ts` builds the request prompt from macro blocks:

- personality and task;
- environment (run-start snapshot);
- project commands and standards;
- research/design references;
- skills, memory and know-how;
- available tools / capability lease;
- working set and artifact identity;
- expectation/baseline bar;
- domain evaluation lens;
- constraints and finish contract.

`src/core/context/context-plan.ts` declares block order, halves and reuse. A block
that is present but empty is not emitted.

---

## 7. Tool layer

`src/core/tools/*` registers tools with:

- JSON schema parameters;
- permission/danger level;
- toolsets/capabilities;
- mutating flag;
- handler returning `{ ok, output, error?, data? }`.

Tool results become evidence only after host execution. The model-facing text is
bounded; the engine keeps the structured identity needed for gates.

Important groups:

- filesystem: read/write/edit/append/list/search/delete, attachments;
- shell: `run_command`, project tests, tool command intent classification;
- browser/render/inspection: browse, screenshots, runtime state;
- evidence/artifact: record and inspect;
- research/web;
- memory/skills/standards;
- MCP;
- model/integration management;
- Git and project info;
- Windows desktop.

---

## 8. Providers

`src/core/providers/openai.ts` is the OpenAI-compatible adapter used for:

- local llama.cpp;
- LM Studio;
- hosted OpenAI-compatible endpoints.

Provider-specific safeguards include:

- local-only argument budgets and early abort before malformed tool JSON;
- native tool-call parsing with argument validation;
- text-mode fallback only when native tools fail repeatedly;
- usage/accounting from provider responses;
- reasoning transport reporting.

---

## 9. llama.cpp integration

`src/core/integrations/llamacpp/*`

- catalog of pinned GGUF sources;
- HF tree/search/download helpers;
- LM Studio publisher/model layout;
- local GGUF scan and sibling-mmproj resolution;
- hardware fit and auto-tune;
- quick-run snapshots;
- llama-server install/start/stop/status;
- portable profile build/import planning;
- model manager RPCs.

The catalog's current top pick is Qwen4 35B-A3B Uncensored AD Q4_K_M.

---

## 10. IDE mode

`src/renderer/ide/*`

- explorer/editor/search/git/terminal modules;
- command palette and overlay stack;
- live reasoning and preview views;
- assistant pane that drives `window.ClaspApp` (same run controller);
- status bar with workspace, branch, agent, terminal, reasoning, preview, split,
  **MODELS** and **STOP LLAMA**.

IDE mode is a workbench, not a second engine.

---

## 11. Invariants

1. Only one active run per engine session.
2. A mutating tool must pass path/permission guards before execution.
3. A finish claim without matching evidence can be refused.
4. Current artifact identity beats the run-start environment snapshot.
5. Exact user steers are not replaced by model summaries.
6. Compaction preserves the bounded continuity fields it claims to preserve.
7. Tool failures are surfaced as failures or classified observations; they are
   never silently converted into proof.
8. Portable profiles contain no HF token or provider API key.
9. Model downloads land in a deterministic publisher/model layout.
10. Hardware launch values are recomputed per machine.
