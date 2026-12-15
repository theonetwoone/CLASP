# SKILL: reverse-engineering
description: Study authorized artifacts

Reverse engineering is reading a shipped artifact to answer a question its source cannot. The rule is
the same in every domain: **read the real artifact, don't guess.** A disassembly, a decompiled method,
a byte-level dump, a live memory view, a captured request — that is the spec. A plausible-looking name
in a symbol table is not.

This skill assumes the reversing tools are already on the schema: the **unified MCP** exposes
`rea__*` (REA: live app/binary sessions), `ida__*` (IDA Pro), `ghidra__*` (Ghidra), alongside
`ilspy_run` (.NET/Mono), `cpp2il_run` (Unity IL2CPP) and `um_run` (universal-modder utilities).
When an ask is clearly a reversing ask, CLASP grants that server automatically; otherwise tag
`@unified`, or open the capability before calling.

## 1 — Triage before touching a tool

Identify what the artifact IS, because that decides the instrument. One line each:

| Target | First instrument | Then |
|---|---|---|
| Native PE / ELF / Mach-O | IDA or Ghidra | REA for live state |
| .NET / Mono assembly | `ilspy_run` | REA for runtime |
| Unity IL2CPP | `cpp2il_run` | `global-metadata.dat` + REA |
| Java / Android (APK, DEX) | decompiler of the target's own toolchain | manifest + resources |
| Electron / packaged JS | unpack the asar, read the bundle | source maps if shipped |
| Firmware / embedded | binwalk-style scan, entropy map | vendor toolchain |
| File format (`.pak`, `.sld`, `.dat`) | hex diff of two known-valid files | round trip (§4) |
| Network protocol | capture, then reproduce one message | replay, then mutate |
| Live memory / behaviour | REA session, debugger, hook | watch the field change |

Write the answer to "what is it" down before proceeding. Reversing with the wrong instrument is the
most common way to burn an hour.

## 2 — Establish the question

Reversing without a question becomes an inventory. Name the ONE thing you need: the damage formula,
the field that holds the entity id, the format of this file, whether this function validates a license.
Then work backwards from where that value must be used. Every read should narrow the question.

## 3 — Evidence over names

**A name is inference; bytes are evidence.** Decompiler output, disassembly, and a memory snapshot are
observations you can quote and re-check. Renamed symbols, reconstructed types and auto-generated
variable names are hypotheses the tool guessed. Record both, labelled:

- `observed` — read from the artifact, with the address/offset and method named.
- `inferred` — a conclusion drawn from structure (e.g. "this looks like a length prefix").
- `unverified` — plausible, not yet confirmed by execution or a second path.

**Never claim behaviour from a string match.** A string that says "damage" is not a damage calculation.
Find the code that reads it, or say you have not found it.

## 4 — Formats: prove it with a round trip

For a binary format, a decode that cannot be re-encoded is not a decode. The proof is:

1. parse the artifact → in-memory structure,
2. re-serialise it,
3. byte-compare against the original.

A byte-identical round trip proves the layout for that file. Anything less is a hypothesis — say so,
and say which fields you could not confirm. For multi-file formats, round-trip at least two distinct
samples before generalising.

## 5 — Behaviour: make it observable

Reading static code answers "what could happen". Only execution answers "what does happen". Make the
state observable — breakpoint, log, hook, or a memory watch — then drive the behaviour and quote the
state transition with the input that caused it. A single observation is an anecdote; a labelled
sequence of states is evidence.

## 6 — Boundaries

- Work on artifacts the user owns or is authorised to inspect. If authority is unclear, ask before probing.
- Keep decompiled output and extracted assets **outside** the repo you are editing; they are derived
  from someone else's artifact and do not belong in the deliverable.
- Do not attach debuggers or scanners to services or machines that are not the user's.
- Do not paste bulk decompiled listings into the deliverable. Quote the lines that answer the question.

## 7 — Record as you go

Keep a running note of what you renamed, the offsets you found, the format fields you confirmed, and the
questions still open. This outlives the session and is the difference between reversing and re-reversing.

## What a pass proves
The observed behavior is reproducible for the authorized sample, version and conditions tested.

## What a pass does NOT prove
An isolated observation cannot establish every case, the original author’s intent or compatibility with later versions.

## Failures that happen
An assumption is repeated as a fact, a different version is compared, or a test changes the original sample. Preserve the original and report uncertainty.
