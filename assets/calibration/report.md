# CLASP — Identity Report

> **Historical diagnostic snapshot — not runtime authority.** This report describes an older iteration and retains legacy names such as `verify_ui` for provenance. Current behavior is defined by the invariant core, task contract, capability manifests, run ledger, reconstruction-tested 4+2 capsule architecture, and criterion-linked artifact inspection. Do not inject this file into a run unless the user explicitly imports historical design material.

**What CLASP is, what it should be, what it solves, and what it does.**

---

## One-line identity

**CLASP** is a model-driven coding agent — an Electron desktop harness that makes *any* model more capable by serving the **right layered context**, **shown standards**, and a **free, self-verified agent loop** — therapy for models, not a phase machine that constrains them.

---

## What CLASP is

CLASP (product name; Electron app `it.cystyle.clasp`) is:

1. **An autonomous senior engineer persona** for *real* codebases — backends, CLIs, services, libraries, scripts, infra-in-repo, and frontends alike. It is explicitly *not* a single-file HTML toy and *not* a frontend-only agent.
2. **A free agent loop** — the model plans → calls tools → observes → decides when done via `finish`. There is no fixed phase machine and no scoring ruler that grades output. Iteration budget (+ one grace call) and honesty gates are the hard walls; quality comes from the loop.
3. **A memory-and-standards support system** — capsules, skills, research hologram, baseline → `## STANDARD`, and craft/brain judgment that equalize weaker models toward frontier behavior without replacing the model’s judgment.
4. **Provider-agnostic** — Anthropic, OpenAI-compatible (including managed local llama.cpp), Gemini. Configure a real provider; missing credentials fail visibly (no silent mock success).

Internally it presents itself to the model as:

> You are CLASP, an autonomous senior software engineer for real codebases…  
> You run inside CLASP: a free agent loop (you plan → tool → observe → finish).

Working cadence: **find → say one finding → next** — like a sharp investigator, not a ritual machine.

---

## What CLASP should be (north star)

CLASP **should** be the harness that:

| Should | Should not |
|--------|------------|
| Support the model with memory, standards, and honest feedback | Constrain the model with brittle phase machines |
| Serve the *right* context at the right depth | Dump “more context” and hope |
| Show the craft bar (`## STANDARD`) before finish | Grade/parse quality with a hidden ruler |
| Let the model own taste and composition judgment (brain-first) | Grow keyword ban lists and redesign rituals that teach the next twin |
| Demand evidence (tools, `verify_ui`, re-run failing checks) | Accept “I researched” / “looks good” theater |
| Equalize weaker models via capsules + dosing | Pretend capsules replace thinking |
| Honor the user’s ask shape (strip vs dashboard, live vs fake) | Abandon the ask for a recycled showcase template |
| Prefer deliberate correct steps on builds | Rush shallow retries after every finish denial |

**Therapy for models** (from the product thesis): weak models get more support (deeper peel, denser constraints); strong models get out of the way (compact dose). The harness stops being a cage and starts being a scaffold.

**Brain-first craft** (framework rule): composition and rename-thrash judgment belong to the craft brain (`judgeCraft`). Mechanical honesty gates (assessment, verify, thrash counts, attachment fidelity, live-data honesty, research depth) are fine. Rigid brand/technique keyword schemas as the main fix are poison — they prime the next template thrash.

---

## The thesis (what it solves)

Any model becomes more capable when you give it three things:

1. **The right layered context** — not more context; the *right* context, served at the depth the moment calls for (holographic memory / research peel by salience and serve intent).
2. **Shown standards** — the bar for “good,” visible to the model *before* it claims done (`## STANDARD` / expectations / craft floor).
3. **Verified iteration** — a free loop where the model acts, checks its own work, and decides itself when finished (`finish`, `verify_ui`, tests, honest denials).

### Problems this is aimed at

| Problem in the wild | CLASP’s answer |
|---------------------|----------------|
| Agent frameworks that over-constrain with phases / score gates | Free loop; model calls `finish`; standards shown, not graded |
| Context stuffing without ranking | Capsule field + peel intents (spark → perform → harden → audit) |
| Weak local models collapsing into slop | Capsules + dosing + text tool-parse salvage + craft honesty |
| “Research” as SERP theater / gallery mood boards | Cost ladder: memory → search → brief → browse → one vision shot; catalog-first primaries; techniques not brand clones |
| Generic SaaS / dashboard chrome when the ask was a strip | Ask-shape + craft brain vs the user ask; invent original subject |
| Fake “LIVE” data / claim without evidence | Live-data honesty + verify after write |
| Plan and build conflated | Plan mode: read-only explore + deep `plan_write`; build later |
| Keyword “taste fixes” that teach the next twin | Brain-first judgment; soft heuristics only as fallback |
| Cursor-class agents without project memory | Capsules, research hologram, skills, MCP bridge *into* Cursor |

CLASP is not marketed as “better than Cursor.” It borrows good patterns (plan vs build, skills) and adds **memory physics**, **shown standards**, and **honesty gates**. Cursor can also *use* CLASP via the local MCP bridge.

---

## What CLASP does (capabilities)

### Free agent loop

- Tool dispatch, approvals, steering, compaction, honest token accounting.
- Run controls: STEPS (iterations), TOKENS (cumulative run budget or NO CAP), DETAIL/effort, research stance, intent clarify, brain judgment, plan mode, capsules on/off.
- After finish denials: think-first nudges, effort bump, longer timeouts — builds should deliberate, not thrash.

### Memory (capsules)

- Unit of knowledge: **capsule** (trigger → essence → procedure / Exact pins; failure scars).
- **Holographic serve**: rank by salience; render depth by serve intent; empty store → empty text (never invent memory).
- **Ingest**: model-driven (“fold, don’t stir”) — survey sources, distill into capsules/skills; not a silent pipeline that pretends success.
- Project store: `.clasp/memory.sqlite`; global: `~/.clasp/memory.sqlite`.
- Purpose: **equalize weaker models** with technique/subject context — inputs to invent, not skins to paste.

### Research hologram

- Soft research judgment (auto / eager / off) — not a fixed research phase.
- Ladder: in-repo → `web_search` (catalog-first when lanes match) → `research_brief` / `fetch_url` → `browse_page` (± vision) → `research_capsule_write`.
- Persist techniques in `.clasp/research.sqlite`; peel as `## RESEARCH MEMORY`.
- Depth honesty: multi-page briefs; subject-fit (marine/charts ≠ award galleries only).

### Skills & plans

- Skills: progressive disclosure (`SKILL.md`); index served, bodies on `skill_load`.
- Plan mode: separate thinking from doing — explore + `plan_write` only; multi-file / Vite plans allowed; BUILD with plan mode off.

### Craft & delivery honesty

- `## STANDARD` (from DISTILL) = portable craft contract when served.
- Baseline corpus = post-write quality bar, not a mood board / brand to clone.
- Finish gates: workspace delivery, verify_ui after write, research honesty, ask-shape, live-data, attachment fidelity, thrash / rewrite policy.
- Craft brain judges **composition vs the ask**; heuristics are spare tire only.

### Verify & shell safety

- `verify_ui`: headless screenshot proof — model judges; not an interactive browser; thrash-capped.
- Shell: blocked / risky (approval) / safe; mutating FS checkpointed under `.clasp/checkpoints/`.

### Local & cloud models

- Anthropic / OpenAI / Gemini; managed **llama.cpp** (GGUF, context sync, optional vision mmproj).
- Text tool-call fallback for weak local models (think-tag salvage, JSON repair).

### Desktop product

- Brutalist UI; clasp mascot mirrors real engine state (planning, tooling, verifying…) — motion never invents run state.
- SETUP: providers, token budgets, tool access, peel, research gate, MCP, TTS assistant, etc.

---

## Operating identity (how it behaves)

```text
Triage ask (INTENT) → use served blocks → pull gaps → act →
state one finding → verify → finish(summary = real answer)
```

Ask playbooks (smallest honest path):

- **Q&A** — answer + `finish(noWorkspaceChange)`
- **Open** — `open_preview`
- **Debug** — reproduce → search/trace → patch → re-run same check
- **Build/edit** — map owners → edit → project checks
- **Open UI** — ground (memory/research) → lock subject from ask → write → `verify_ui` → fix named denial
- **Clone/attach** — attachments are ground truth first
- **Ingest** — capsules, not UI showcase
- **Plan** — scope only; build later

When the user rejects a delivery: name the failure, deepen help if needed, amend STANDARD with a *specific* lived lesson, revise the failing step — optional pending failure capsule until approve.

---

## What “good CLASP” feels like

- **On a normal question:** fast, small path, finish with a real answer.
- **On a build:** deliberate — think before write; secure materials; match ask shape; live data when claimed; one intentional vision shot when pixels matter; no dashboard chrome when the ask locked a strip.
- **After a denial:** slow down, reason, one honest fix — not another full-page twin.
- **With weak models:** peel + capsules + denser dose make them useful without turning the harness into a keyword jail.
- **With strong models:** compact peel; get out of the way; still enforce honesty (evidence, verify, no fake live).

---

## Architecture sketch

```text
┌─────────────────────────────────────────────────────────┐
│  Electron UI (RUN / SETUP / Memory / Research / …)      │
└──────────────────────────┬──────────────────────────────┘
                           │ IPC
┌──────────────────────────▼──────────────────────────────┐
│  Engine host + session                                   │
│  compile context → runAgent(loop) → events / finish      │
└──┬──────────────┬──────────────┬──────────────┬─────────┘
   │              │              │              │
   ▼              ▼              ▼              ▼
 Providers    Tools+policy   Memory/Research  Checkpoints
 (cloud/llama)  verify_ui     capsules/hologram  shots
               browse/fetch   skills/standard
```

Core lives under `src/core/` (provider-agnostic). UI under `src/renderer/` and `src/main/`.

---

## Non-goals / anti-identity

CLASP is **not**:

- A phase-orchestrated “research then design then code” state machine
- A hidden judge that auto-scores beauty and rewrites the model’s answer
- A gallery mood-board agent that replaces the user’s subject with Awwwards chrome
- A mock/demo stack that returns fake success when APIs are missing
- A frontend-only landing-page generator (though it can build UI well when asked)

---

## Summary

| Question | Answer |
|----------|--------|
| **What is it?** | Model-driven Electron coding agent: free loop + memory + standards + honesty |
| **What should it be?** | Therapy/scaffold for models — brain-first craft, ask-faithful delivery, evidence over theater |
| **What does it solve?** | Weak context, missing bars, unconstrained slop, research theater, weak-local collapse, plan/build muddle |
| **What does it do?** | Plan/act/verify/finish over real projects; peel capsules & research; show STANDARD; gate honesty; optional local llama & MCP |

---

*Derived from product README, `CLASP_PERSONALITY`, `## CLASP FRAMEWORK`, and the runtime honesty/craft architecture. Living identity should stay aligned with those sources when the product evolves.*
