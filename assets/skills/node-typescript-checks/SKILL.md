# SKILL: node-typescript-checks
description: Ordered tsc/eslint/build/test chain for node projects

## Order — cheapest decisive first
1. `npx tsc --noEmit` — whole-project types in seconds, writes no files. Run it first: it is the
   cheapest way to be wrong.
2. `npm run lint` (or `npx eslint .`) — style and obvious defects only.
3. `npm run build` — proves the bundler resolves and emits; catches imports tests never touch.
4. `npm test` — only when package.json defines `test`; run the project's script, not your own runner.

## A pass proves
1–2: the source satisfies the compiler/linter. 3: a bundle was produced. 4: the tests that exist pass.

## A pass does NOT prove
tsc and eslint say nothing about runtime behaviour or layout; eslint is style-only evidence that a
feature works. A build that writes only `dist/` does NOT prove the site renders — serve or open the
built page and look at it.

## Failures that happen
- No `test` script: check package.json first — otherwise "0 tests" is reported as a pass.
- Stale `dist/`: the build "passes" because nothing rebuilt; check the output timestamp.
- tsc type-checks the config's `include`, not every file: a file outside it is untyped and silent.
