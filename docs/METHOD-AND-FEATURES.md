# CLASP — Method and Implemented Features

This document is the release overview of the CLASP method: what the system
believes, how a run is controlled, what evidence counts, and which capabilities
are actually implemented in this source tree. It deliberately replaces the old
development plans, audits and abstraction papers; those are not part of the
release repository.

---

## 1. The core thesis

A coding agent is not trustworthy because it sounds confident. It is trustworthy
when its claims can be tied to observations.

CLASP is built around three separations:

1. **Proposal vs. proof.** The model proposes edits, commands and a finish. The
   host records what actually happened and can refuse the finish.
2. **Current state vs. stale context.** The prompt may contain an old environment
   snapshot, but the current run working set holds the authoritative file identity
   after every mutation.
3. **User authority vs. model summary.** A live correction is stored as exact user
   text and carried forward; it is never reduced to a model-written paraphrase.

The practical rule is:

> Done is not a sentence the model writes. Done is a state the evidence supports.

That is the origin of the **no-false-done** behavior: a task may end genuinely
unfinished, blocked, or unverified, but it must not be presented as complete when
the host cannot verify the required claims.

---

## 2. Run method: one loop, proof gates

A run is a dynamically sized loop, not a fixed phase script.

```text
opening ask
  ├─ task contract + criteria
  ├─ run working set / continuity
  ├─ context compilation
  │    environment · workspace · research · constraints
  │    skills · standards · memory · know-how
  │    project commands · expectations · domain lens
  ├─ model turn
  │    reasoning + tool call(s)
  ├─ host execution
  │    validation → permission → tool → evidence
  ├─ working-set update
  │    artifact identity · evidence · notebook · steer text
  └─ finish proposal
       ├─ finish gates
       ├─ domain evidence review
       ├─ craft review (visible local delivery)
       └─ accepted / refused / continued / blocked
```

### Opening ask

The opening ask is normalized into a task contract. Criteria describe what must be
true to finish. They are not a wish list and are not silently completed by a
narrative summary.

### Dynamic planning

The loop spends more turns on a hard task and fewer on a small one. It does not
pretend that every task has the same five phases. Plan mode, research stance and
goal mode are controls on the same loop; they do not create a second engine.

### Iteration and context budget

The host tracks prompt/completion usage and context pressure. Near the limit it
asks for a checkpoint, compacts history, and preserves a bounded continuity
receipt. The run can also continue from a prior run without importing the entire
transcript.

### Finish gates

A finish proposal may be refused because, for example:

- a required criterion has no supporting evidence;
- the claimed file is not the current artifact on disk;
- a required build/test/render check was not actually run;
- a visible delivery has no rendered state;
- a domain-specific evidence requirement is missing;
- the model is claiming a success that contradicts the evidence.

Refusal is actionable: the model is told which criterion or evidence is missing
and can fix it. Repeated unsupported finishes are not accepted forever.

---

## 3. Evidence model

### Tool evidence

Every tool result is recorded with its actual status and bounded detail. The run
does not accept a model's claim that "tests pass" unless a test command actually
ran and produced a passing result.

Evidence kinds include:

- command execution and exit status;
- file reads with content identity;
- workspace mutations with checkpoint/diff;
- rendered/browser state and console errors;
- artifact inspection;
- screenshots;
- tool-backed research;
- explicit user material.

### Artifact identity

After a mutation the working set records:

- normalized project-relative path;
- sha256 of the current bytes;
- byte size and line count;
- a landmark outline for exact-edit orientation.

The prompt labels the original `ENVIRONMENT` block as a run-start snapshot and
tells the model to trust the working artifact identity instead. This closes a
measured failure where a local model edited a stale 1,002-line snapshot while the
file on disk had 1,216 lines.

### Exact edit scratchpad

Compaction keeps summaries and line ranges but drops source bytes. A local model
then reconstructs `oldText` from memory and fails exact edits. CLASP stores a
bounded excerpt of the focused `read_file` range and re-renders it after
compaction. It is cleared when the bytes change.

### Tool-argument integrity

Local models can stream a tool JSON argument until the server cuts it off. A
truncated JSON object can no longer be repaired reliably. CLASP stops oversized
`edit_file` and `write_file` argument streams before that point, returns a
correctable argument error, and tells the model to split the change. Nothing is
saved or executed from the truncated payload.

---

## 4. Durable steers and corrections

A user steer is an authority update, not a chat aside.

Implemented path:

```text
steer text
  ├─ live user message for the current turn
  ├─ host.steer system instruction
  ├─ workingTask update
  ├─ task-contract criterion (provenance: live-steer)
  ├─ run working set USER STEERS
  ├─ .clasp/runs/<runId>/steers.json
  ├─ run ledger user-steer event
  └─ AgentResult.steers
        │
        ▼
  session continuation receipt / session-steers.json
        │
        ▼
  next run task contract gets CARRIED USER CORRECTIONS before derivation
```

Properties:

- the exact user text is preserved (bounded per entry, ordered, deduplicated);
- the working set re-renders it on every request so compaction cannot erase it;
- a resumed run receives corrections before it reinterprets the original ask;
- **NEW SESSION** writes an empty session-steer marker so old corrections do not
  silently resurrect;
- project-root changes reset the in-memory carry.

This is how a correction updates the task instead of merely influencing one turn.

---

## 5. Domain evaluation lenses

The task contract says *what* is required. A domain lens says *what evidence looks
like in this domain*.

Selection is based on the task text and the actual project surface (files and
manifests), not on a fixed category chosen at install time.

| Lens | Typical required evidence |
|---|---|
| web/UI | build, render/runtime block, responsive states, requested interaction, accessibility, baseline parity |
| systems/compiled | reproducible behavior check, error path, build |
| backend/API | real request/response, auth/error paths, schema, compatibility |
| data/ML | data invariants, reproducibility, computed metrics |
| security/RE | tool-backed addresses/symbols/strings, stated coverage limits |
| docs/content | traceable claims, valid examples |
| generic | task-specific named evidence |

### Baseline quality abstraction

The baseline is an input, not the definition of quality:

- **baseline present**: preservation and requested delta are both evaluated; a
  wholesale replacement without inventory/parity evidence is suspicious.
- **baseline absent**: the task contract and domain evidence are authoritative.
  CLASP does not require a before/after image pair that does not exist.

A lens is a reviewer plan, not a universal checklist. A skipped check must be
stated honestly; a failed check is evidence to fix or disclose, never permission
to hide it.

---

## 6. Compaction and continuity

Compaction exists to keep a long run inside the model window without pretending
the dropped middle never mattered.

It preserves:

- the opening ask and the authoritative current task;
- exact user steers (working set and continuation field);
- remaining contract criteria;
- current artifact identity and focused edit scratchpad;
- recent decisive evidence;
- open questions and next action;
- a previous-run receipt for a genuine continuation.

It does not treat a model-written summary as user authority.

---

## 7. Local model operation

### Model catalog

The catalog is pinned to real HF repos and filenames. The current top pick is
Qwen4 35B-A3B Uncensored AD Q4_K_M with its F16 vision projector and a tested
98,304-token profile.

### Model manager

The shared model manager (classic SETUP and IDE status bar) provides:

- current model and models folder;
- installed GGUFs with quick/current/top-pick badges;
- recommended catalog and download buttons;
- managed llama.cpp and embedding install controls;
- portable profile export/import;
- a compact confirmation-gated **STOP LLAMA** control.

### Hardware fit

Context, GPU layers, CPU expert layers, KV cache and thread count are
machine-specific. CLASP's auto-tune and fit logic recompute them; portable
profiles intentionally do not carry those values across machines.

### Vision

A vision-capable GGUF needs its matching mmproj. The model manager downloads it
with the weights and the scan resolves sibling projectors. A text-only model is
not advertised as vision merely because an upstream architecture has an encoder.

---

## 8. Toolchains, shell and reliability

### Toolchain discovery

GUI apps inherit a stale PATH. CLASP discovers real per-user toolchains
(`.cargo/bin`, npm global bin, user Python, etc.) and reports installed versions.
`toolchain_status` is read-only; `toolchain_install` accepts only host-generated,
allowlisted proposal commands after explicit approval.

### Shell command intent

`run_command` uses cmd.exe on Windows. A non-zero exit is not automatically a
failed build:

- search/listing no-match is an observation;
- `git diff --quiet` / `--exit-code` differences are an observation;
- `git grep` no-match is an observation;
- `pytest` exit 5 (no tests collected) is an observation;
- curl transport codes 6/7/28 are network observations;
- real compiler, test, syntax, permission and application failures remain
  failures.

### POSIX habits on Windows

The shell installs small per-user shims for `head`, `tail`, `cat` and `ls` so a
model that types POSIX commands still gets useful output instead of "not
recognized".

### Workspace-local versus global changes

Dependency work defaults to the workspace:

- pip installs use the project `.venv`;
- npm/pnpm/yarn installs use project `node_modules`;
- ordinary builds and `cargo add` stay project-local.

A global or persistent change — global npm package, `cargo install`, rustup
toolchain change, system package manager, pip `--user`, global Git config, `setx`
— requires its own explicit approval for the exact command. It does not inherit
package-install auto-approval, a Full Access grant, or a remembered "Always"
choice. Denial means the command is not executed.

### Rust toolchain selection

Rust projects are not forced through rustup's old default:

- if the target project directory has `rust-toolchain.toml` or `rust-toolchain`,
  that pin wins;
- an explicit `cargo +toolchain` also wins;
- otherwise CLASP selects the newest **installed** Rust toolchain through
  `RUSTUP_TOOLCHAIN`, and states which one it used;
- if an edition-2024 manifest still fails, it retries once under the newest
  installed toolchain and reports the retry.

This is selection among toolchains already installed on the machine, not a silent
global `rustup default` change.

### Argument budgets

Native streamed tool arguments are capped at deliberate split points (24,000
characters for `edit_file`, 48,000 for `write_file`). This is a transport guard,
not a file-size limit; it prevents a malformed JSON turn and asks for an exact
split.

---

## 9. Research, memory and integrations

Implemented capabilities include:

- web research with source identity and candidate accounting;
- project/global capsule memory and standards;
- skills and know-how routing;
- MCP clients, managed catalog installs, custom npm/Python/HTTP servers;
- browser/render inspection, OCR, embeddings, media generation and reports;
- Windows desktop control, Git and release helpers;
- toolchain status and approved installs.

These capabilities are not all enabled for every run. Capability leases and tool
sets are selected from the task and the user's explicit grants.

---

## 10. IDE and classic chat

Both surfaces use the same engine and run controller:

- classic RUN: task, workspace, plan, build, prove;
- IDE mode: explorer, editor, search, git, terminal, command palette, reasoning
  and preview documents;
- shared model manager and stop-llama control;
- one active run at a time per engine session.

The IDE is not a second agent implementation. It is a workbench over the same
session.

---

## 11. What is intentionally not claimed

- A guard cannot guarantee that every command on every machine succeeds.
- A model can still be wrong; the harness can refuse unsupported completion, not
  make a weak model strong.
- Auto-tune cannot fit a model into hardware that cannot hold it.
- A portable profile cannot download a local-only file with no known HF source.
- The installer is Windows-first in this snapshot.
- Verification covers the checked contracts and build; it is not a proof of every
  future task.

The system is designed to be honest about those limits rather than to hide them
behind a success message.
