# Mechanism specs — implementing research instead of copying it

`mechanisms.json` (in the design-DNA tools folder) holds the abstraction layer. Each spec is one
mechanism a design actually uses, written so it can be reimplemented anywhere and combined with others:

| Field | Why it exists |
|---|---|
| `perceived` | what the visitor experiences — the only reason the mechanism is allowed on the page |
| `invariant` | the one thing that must hold or it reads wrong (the actual abstraction) |
| `parameters` | name, default, range, and **what moving it does** — so a value can be chosen, not guessed |
| `requires` | DOM/CSS/library preconditions |
| `composesWith` | known-good combinations and what the combination buys |
| `conflictsWith` | what it fights, why, and the resolution — every conflict is two-way |
| `initAfter` | ordering: what must be initialised first (a reveal that measures the page needs the scroll owner running) |
| `avoidWhen` | when this is the **wrong answer** — appropriateness, not aesthetics |
| `portable` | a minimal implementation with no dependency on the source's stack (vanilla + framework shape) |
| `evidence` | which teardown/value it was abstracted from |
| `verify` | how you would know it actually works |
| `guards` | cross-cutting obligations: reduced motion, cleanup, pointer type, budget |

**A snippet is not a mechanism.** `tl.set(this.split.chars,{opacity:0},0)` is instance code: it works in
that DOM, with that library version, on that subject. The spec underneath it — *lines masked at their
own height, staggered by index, faster out than in, descenders padded* — is what transfers.

## Use it

```sh
node "$DNA/compose.cjs" --validate                          # spec integrity (schema, ids, two-way conflicts)
node "$DNA/compose.cjs" --list [--family=scroll]            # the catalogue
node "$DNA/compose.cjs" --doc=line-mask-reveal              # one spec in full
node "$DNA/compose.cjs" --want=line-mask-reveal,smooth-scroll-lenis --stack=vanilla --intent="…"
```

`--want` writes a composition into `<project>/.clasp/design-dna/compositions/<slug>/`:

- `REPORT.md` — what each mechanism contributes, the **init order with its dependencies**, every
  conflict detected with its resolution, the guards injected, the verify list, and the evidence trail
- `PORTABLE.md` — the portable implementation of each chosen mechanism, to paste in
- `styles.css` / `main.js` / `index.html` — a scaffold whose tokens come from the specs' parameter
  defaults, with the init order and runtime guards already placed

Read `REPORT.md` before writing code: it is where "appropriate for the task" is actually decided — the
`avoidWhen` entries are there to make you refuse a mechanism, not to decorate the file.

## Composing is where designs go wrong

Three failure modes the specs exist to prevent, all of them measured in the corpus:

1. **Two owners of one thing.** Smooth scrolling plus a second lerp implementation; a video both
   autoplaying and scroll-scrubbed; a text reveal that measures the page before the scroll owner
   exists. The tool orders and refuses these instead of leaving them to be discovered in a browser.
2. **A mechanism on the wrong subject.** A 400vh pinned story on a page whose content is a price list;
   a custom cursor for a touch-first audience; line masking on user-generated text that must be
   findable. `avoidWhen` is the refusal list.
3. **Values without a reason.** Parameters carry defaults *and* the effect of moving them, so a choice
   can be justified ("0.05 lerp because the piece is cinematic and slow") instead of felt.

## Adding a mechanism

Abstract it from the evidence, never from the look: name the invariant, give every parameter a default
and an effect, declare conflicts in BOTH specs, add `initAfter` where ordering matters, write the
portable implementation without the source's stack, cite the teardown, and state how to verify it.
Then `--validate` — it fails on a dangling id, a one-way conflict, or a parameter with no effect.
