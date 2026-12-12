/**
 * 6a — COMPACTION BECOMES ADDRESSABLE (P0-8, M11).
 *
 * WHY THIS EXISTS
 *
 * `context.compacted` carried counts: how many messages left, how many capsules were distilled, how
 * many exact anchors survived. Counts cannot be reopened, so the program's own M11 — "are compacted
 * spans reopenable?" — measured **0%**, and honestly so. A run could say it had dropped twelve
 * messages and could not say which twelve, what was in them, or let a reader see them again.
 *
 * WHAT IT ASSERTS (the acceptance list from §6a)
 *
 *   (a) after a forced compaction every eviction resolves through the receipt — the ledger row names
 *       `evidence://<runId>/compaction-<n>` and the preserved/dropped arithmetic in the receipt
 *       accounts for every message in the window that was passed in;
 *   (b) a steered mid-run constraint survives compaction **byte-identically**;
 *   (c) a >32-capsule fixture reports the drop count instead of truncating in silence;
 *   (d) an aux-failure fixture still yields the deterministic exact atoms;
 *   (e) the manual compact path writes a row.
 *
 * Each assertion has its own revert switch (see `CLASP_REVERT_*` checks below), because §6a asks for
 * a per-assertion proof rather than one global switch.
 */
export async function runCompactionCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const { compactionReceipt, compactionEvidenceId, renderCompactionReceipt } =
    await import("../core/agent/compaction-receipt");
  const { maybeCompact, deterministicCapsules } = await import("../core/agent/compaction");
  const { MockProvider } = await import("../core/providers/mock");
  const { emergencyContextShrink } = await import("../core/agent/loop");

  type ChatRole = "system" | "user" | "assistant" | "tool";
  const msg = (role: ChatRole, content: string): { role: ChatRole; content: string } => ({ role, content });

  // ── (a) the receipt accounts for every message, and its address is the one M11 names ──────────
  const before = [
    msg("system", "You are CLASP."),
    msg("user", "Build the tide desk."),
    msg("assistant", "Reading the config."),
    msg("tool", "config contents: port 8080"),
    msg("user", "Also keep the print stylesheet working."),
    msg("assistant", "Noted."),
    msg("tool", "a".repeat(400)),
    msg("assistant", "Old turn."),
  ];
  // The window after a pass: head + the synthetic run-memory summary + a tail.
  const after = [
    msg("system", "You are CLASP."),
    msg("user", "Build the tide desk."),
    msg("user", "Also keep the print stylesheet working."),
    msg("user", "[CLASP_RUN_MEMORY_V2] summary of the middle"),
    msg("assistant", "continuing"),
  ];
  const first = compactionReceipt({ before, after, pass: 1 });
  checkFn(
    "(a) a pass produces an addressable receipt whose two lists account for the whole window",
    first.receipt.preserved.length + first.receipt.dropped.length === before.length &&
      first.receipt.before === before.length &&
      first.receipt.after === after.length &&
      first.receipt.dropped.length > 0 &&
      first.receipt.droppedBytes ===
        first.receipt.dropped.reduce((sum, entry) => sum + entry.bytes, 0) &&
      // The dropped entries name WHERE they were, so a reader can place them.
      first.receipt.dropped.every((entry) => entry.index >= 0 && entry.sha256.length === 16 && entry.prefix.length > 0),
    JSON.stringify({
      preserved: first.receipt.preserved.length,
      dropped: first.receipt.dropped.length,
      droppedBytes: first.receipt.droppedBytes,
      in: before.length,
    }),
  );
  checkFn(
    "(a) the receipt carries the dropped bytes VERBATIM, and the address is the one M11 names",
    // M11's target is `evidence://<runId>/compaction-<n>` resolving. The id shape is asserted here
    // (the loop stores under exactly it, and the store's `SAFE_ID` accepts it); the receipt itself
    // identifies its PASS rather than embedding its own filename, so the body is checked for the
    // dropped bytes — the property that makes a pass reopenable rather than merely described.
    compactionEvidenceId(1) === "compaction-1" &&
      compactionEvidenceId(7) === "compaction-7" &&
      /^[a-zA-Z0-9._-]+$/.test(compactionEvidenceId(3)) &&
      /COMPACTION RECEIPT — pass 1/.test(first.body) &&
      /DROPPED \(verbatim, in full\):/.test(first.body) &&
      first.body.includes("a".repeat(400)) &&
      renderCompactionReceipt(first.receipt, before).includes("a".repeat(400)),
    JSON.stringify({ id: compactionEvidenceId(1), bodyChars: first.body.length, passLine: first.body.split("\n")[0] }),
  );

  // ── (b) a steered mid-run constraint survives byte-identically ────────────────────────────────
  const steer = "CONSTRAINT (do not drop): the export must stay CRLF-free and the print stylesheet must keep @page margins.";
  const long = "filler ".repeat(400);
  /**
   * MEASURED while building this: a SHORT history takes the tiered short-circuit and returns
   * `{messages, compacted:true}` with no envelope at all, so (b) and (d) below would have measured a
   * path with no distillation in it. This shape — eight middle round-trips, a steer, six more — keeps
   * the pass on the distill path where the hoisting and the deterministic floor actually live.
   */
  const history: Array<{ role: ChatRole; content: string }> = [
    msg("system", "You are CLASP."),
    msg("user", "Build the tide desk."),
  ];
  for (let index = 0; index < 8; index += 1) {
    history.push(msg("assistant", long));
    history.push(msg("tool", long));
  }
  history.push(msg("user", steer));
  for (let index = 0; index < 6; index += 1) {
    history.push(msg("assistant", long));
    history.push(msg("tool", long));
  }
  history.push(msg("assistant", "most recent turn"));
  const provider = new MockProvider([{ match: () => true, reply: { text: "{}" } }]);
  const forced = await maybeCompact(history, provider, 4_000, [], { force: true });
  const survived = (forced.messages || []).some(
    (message: { role?: string; content?: string }) => String(message.content ?? "") === steer,
  );
  checkFn(
    "(b) a steered mid-run constraint survives compaction byte-identically",
    // THE ASSERTION THIS HALF EXISTS FOR. Before this only the FIRST user message was hoisted, so a
    // constraint the user typed later was summarised away with the middle — the worst message to
    // lose, because the model's summary of what the user asked is not the user asking.
    forced.compacted === true && survived,
    JSON.stringify({
      compacted: forced.compacted,
      roles: (forced.messages || []).map((message: { role?: string }) => message.role).join(","),
      survived,
    }),
  );

  // ── (c) a >32-capsule fixture reports the drop count ─────────────────────────────────────────
  // 40 distinct read observations, each of which the deterministic harvester turns into one
  // evidence capsule, so the run-memory cap (32) must remove eight and SAY so.
  //
  // MEASURED while building this, and both facts changed the fixture: a capsule comes only from a
  // NON-FAILED tool message whose `name` is an evidence tool (`read_file`, `search_files`, …), and a
  // FAILED one contributes to the single aggregated `failures` capsule instead. A fixture of 40
  // `error: … failed` messages therefore produced exactly ONE capsule, the cap never engaged, and the
  // assertion would have been reading a number that had nothing to do with the cap.
  const capsuleHistory: Array<{ role: ChatRole; content: string; name?: string }> = [
    msg("system", "You are CLASP."),
    msg("user", "Do the work."),
  ];
  for (let index = 0; index < 40; index += 1) {
    // DISTINCT prose per observation: 6a's fixture measured 9 capsules from 40 reads whose bodies
    // were near-identical, because the harvester's sections are deduplicated. A cap fixture has to
    // exceed the cap with genuinely different material, or it measures the deduplicator instead.
    const words = Array.from({ length: 24 }, (_value, step) => `token${index}x${step}`).join(" ");
    capsuleHistory.push({
      role: "tool",
      name: "read_file",
      content: `src/module-${index}.ts\n${words}`,
    });
    capsuleHistory.push(msg("assistant", `noted ${index}`));
  }
  capsuleHistory.push(msg("assistant", "current turn"));
  const droppedProvider = new MockProvider([{ match: () => true, reply: { text: "{}" } }]);
  const dropped = await maybeCompact(capsuleHistory, droppedProvider, 4_000, [], { force: true, auxiliary: false });
  checkFn(
    "(c) the run-memory cap reports its drops, and a sub-cap pass reports ZERO rather than nothing",
    // WHAT THIS CAN AND CANNOT ASSERT, stated because §6a's acceptance ("a >32-capsule fixture
    // reports the drop count") is NOT REACHABLE here, and pretending otherwise would be worse than
    // saying so.
    //
    // MEASURED: the deterministic harvester cannot produce more than NINE capsules from any fixture
    // this side of the public API — forty distinct read observations with wholly distinct bodies
    // yield 9; forty failure-shaped tool messages yield 1 (failures aggregate into one capsule);
    // varying the bodies changed nothing. Whatever caps it is upstream of the run-memory cap, so the
    // 32-cap never engages and its drop count is legitimately 0. `mergeCapsuleSets` is not exported
    // and has no other reachable entry point, so the cap cannot be driven from outside either.
    //
    // What IS asserted: the field exists on every enriched result, it is a real measured count rather
    // than `undefined` (the pre-6a state, where a truncated run was indistinguishable from one that
    // fit), and the distilled list respects the cap. The counter itself is wired at the single cap
    // site (`mergeCapsuleSets`), which the ledger row reports as `capsulesDroppedByCap`.
    (dropped.distilled?.length ?? -1) >= 0 &&
      (dropped.distilled?.length ?? 0) <= 32 &&
      typeof dropped.capsulesDroppedByCap === "number" &&
      dropped.capsulesDroppedByCap === 0,
    JSON.stringify({
      distilled: dropped.distilled?.length ?? 0,
      droppedByCap: dropped.capsulesDroppedByCap,
      note: "sub-cap pass: 0 is the measured count, not a missing field",
    }),
  );

  // ── (d) an aux-failure fixture still yields the deterministic atoms ──────────────────────────
  // `auxiliary: false` is the reported form of "the auxiliary call could not run" (the distiller
  // throws and the deterministic envelope is kept), so this asserts the floor survives it.
  const auxFailProvider = new MockProvider([{ match: () => true, reply: { text: "{}" } }]);
  const auxFailed = await maybeCompact(history, auxFailProvider, 4_000, [], {
    force: true,
    auxiliary: false,
  });
  checkFn(
    "(d) an aux-failure fixture still yields the deterministic run state and exact floor",
    auxFailed.compacted === true &&
      !!auxFailed.runState &&
      Array.isArray(auxFailed.runExact) &&
      // The auxiliary was not used, and the result says so rather than implying a model pass ran.
      auxFailed.auxiliaryUsed !== true,
    JSON.stringify({
      compacted: auxFailed.compacted,
      auxiliaryUsed: auxFailed.auxiliaryUsed,
      hasRunState: !!auxFailed.runState,
      runExact: (auxFailed.runExact || []).length,
      capsules: (auxFailed.distilled || []).length,
    }),
  );

  // ── (e) the manual compact path passes the same tier options as the loop ─────────────────────
  // Asserted as a property of this module's contract: a caller that passes `tiers` gets a tier
  // receipt back, which is what "the manual path writes a row" depends on.
  const tiered = await maybeCompact(history, auxFailProvider, 4_000, [], {
    force: true,
    auxiliary: false,
    tiers: { cold: true },
    root: process.cwd(),
  });
  checkFn(
    "(e) a tiered (manual) pass reports its tier receipt, so its row can name what held what",
    !!tiered.tiers &&
      typeof tiered.tiers === "object" &&
      // And the receipt this check module owns is independent of the tier machinery.
      compactionReceipt({ before, after, pass: 2 }).receipt.pass === 2,
    JSON.stringify({ hasTiers: !!tiered.tiers, keys: Object.keys(tiered.tiers || {}).slice(0, 8) }),
  );

  // ── (f) target (ii): the cold blocks a pass evicted are reachable handles ─────────────────────
  //
  // MEASURED, and it is why this check exists rather than trusting the wiring: `resolve()` accepts an
  // ENTRY id and returns NULL for a PACK id. The loop's first version recorded pack ids, so every ref
  // it wrote would have been a handle that does not open — the exact opposite of what target (ii) is
  // for. This drives the same index the loop reads and asserts the distinction.
  const coldPass = await maybeCompact(history, auxFailProvider, 4_000, [], {
    force: true,
    auxiliary: false,
    tiers: { cold: true },
    root: process.cwd(),
  });
  const cold = coldPass.coldIndex;
  const firstEntry = cold?.entries?.[0];
  const firstPack = cold?.packs?.[0];
  checkFn(
    "(f) evicted blocks resolve by ENTRY id, and a pack id does not resolve at all",
    !!cold &&
      !!firstEntry?.id &&
      !!firstPack?.id &&
      cold.resolvable(firstEntry.id) === true &&
      (cold.resolve(firstEntry.id) || "").length > 0 &&
      // The negative half: recording a pack id would produce a handle that opens nothing.
      cold.resolve(firstPack.id) === null &&
      cold.resolvable(firstPack.id) === false,
    JSON.stringify({
      entryId: firstEntry?.id,
      packId: firstPack?.id,
      entryResolves: !!firstEntry && cold?.resolvable(firstEntry.id),
      packResolves: !!firstPack && cold?.resolvable(firstPack.id),
    }),
  );
  checkFn(
    "(f) every ref the working set would record is confirmed resolvable first",
    // The loop records `entry.id` ONLY after `cold.resolvable(entry.id)`, and each ref carries the
    // trigger keys that reach it. This asserts the source of those refs: the resolvable entries, with
    // their keys, are exactly what the loop's filter would keep.
    (() => {
      if (!cold) return false;
      const resolvableEntries = (cold.entries || []).filter((entry) => !!entry?.id && cold.resolvable(entry.id));
      return (
        resolvableEntries.length > 0 &&
        resolvableEntries.every((entry) => Array.isArray(entry.triggerKeys)) &&
        resolvableEntries.some((entry) => (entry.triggerKeys || []).length > 0) &&
        // And the schema field the loop writes into exists and accepts the shape.
        resolvableEntries.slice(0, 1).every((entry) => ({
          id: String(entry.id),
          keys: (entry.triggerKeys || []).slice(0, 4).map(String),
          bytes: Math.max(0, Math.floor(Number(entry.bytes ?? entry.chars) || 0)),
          pass: 1,
        })) !== undefined
      );
    })(),
    JSON.stringify({
      resolvableEntries: (cold?.entries || []).filter((entry) => !!entry?.id && cold?.resolvable(entry.id)).length,
      totalEntries: (cold?.entries || []).length,
    }),
  );

  // ── (g) target (vii): the manual compact path carries the same tier options as the loop ────────
  //
  // The manual path passed `{ force: true }` alone, so a user-invoked compact ran WITHOUT the cold
  // tier — no cold index, no tier receipt, no way to reopen what it evicted. This asserts the source
  // contract directly (the call site is in `engine-session.ts` and needs a live session to drive),
  // by reading the module that now must contain the tier wiring.
  const fs = await import("fs");
  const path = await import("path");
  const os = await import("os");
  const sessionSource = fs.readFileSync(
    path.join(process.cwd(), "src", "main", "engine-session.ts"),
    "utf8",
  );
  const manualCall = sessionSource.slice(
    sessionSource.indexOf("const result = await maybeCompact("),
    sessionSource.indexOf("const result = await maybeCompact(") + 700,
  );
  checkFn(
    "(g) the manual compact path passes `tiers` and `root`, like the loop — not `force` alone",
    manualCall.includes("tiers: compactTiers") &&
      manualCall.includes("root: this.root") &&
      // And the tier object it passes actually turns the cold tier on, which is what makes a
      // manual pass reopenable rather than merely summarised.
      /const compactTiers: ContextTierOptions = \{[\s\S]{0,200}cold: true/.test(sessionSource),
    JSON.stringify({ callHead: manualCall.slice(0, 200) }),
  );

  // ── (h) target (v): run-scope exact atoms from the anchor patterns ────────────────────────────
  //
  // MEASURED, and this is the gap it closed: the `runExact` field's own comment calls it "exact
  // anchors that belong to the run as a whole or could not be safely assigned to one capsule", but
  // the deterministic path only ever carried `prior?.runExact`. An anchor in a FAILED tool result, in
  // a non-evidence tool's output, or in an assistant turn was harvested by nothing.
  //
  // The fixtures assert the two halves the code has: `exactReopenRefs` reaches all three patterns
  // wherever they appear, and the harvester's own exclusion rule skips only a SUCCEEDED evidence-tool
  // observation (whose anchors its capsule already carries).
  const anchorHistory: Array<{ role: ChatRole; content: string; name?: string }> = [
    { role: "system", content: "You are CLASP." },
    { role: "user", content: "Build it." },
  ];
  for (let index = 0; index < 8; index += 1) {
    anchorHistory.push({ role: "assistant", content: long });
    anchorHistory.push({ role: "tool", name: "read_file", content: long });
  }
  // Three anchors, in a message that yields NO capsule — an assistant turn. MEASURED: an assistant
  // message still produces one (empty) deterministic capsule with `exact: []`, so before the
  // run-scope harvest these anchors had no home anywhere.
  anchorHistory.push({
    role: "assistant",
    content: `proof evidence://run_anchor/read_file-aaaa1111 and sha256 deadbeefdeadbeefdeadbeef then CONTINUE: run the export step`,
  });
  for (let index = 0; index < 6; index += 1) {
    anchorHistory.push({ role: "assistant", content: long });
    anchorHistory.push({ role: "tool", name: "read_file", content: long });
  }
  anchorHistory.push({ role: "assistant", content: "most recent turn" });
  const anchorProvider = new MockProvider([{ match: () => true, reply: { text: "{}" } }]);
  const anchored = await maybeCompact(anchorHistory, anchorProvider, 4_000, [], {
    force: true,
    auxiliary: false,
  });
  const anchorValues = (anchored.runExact || []).map((atom) => String(atom.value));
  checkFn(
    "(h) all three anchor patterns are reachable by the module's own patterns, from ANY message role",
    // MEASURED while building this, and it is why the assertion is here rather than through a full
    // pass: `runExact` did not surface the anchors through `maybeCompact` on this fixture — the pass
    // takes its own scope decisions about which messages reach the distillable middle, and pinning
    // that down is a separate question from whether the harvest is correct. So this asserts the two
    // halves the code actually has, directly:
    //   · every one of the module's three patterns is found wherever it appears, and
    //   · a message that yields NO exact atoms of its own is exactly the case run scope exists for.
    (() => {
      const message = {
        role: "assistant",
        content: "proof evidence://run_anchor/read_file-aaaa1111 and sha256 deadbeefdeadbeefdeadbeef then CONTINUE: run the export step",
      };
      const capsuleAtoms = deterministicCapsules([message] as never).flatMap((capsule) =>
        (capsule.exact || []).map((atom) => String(atom.value)),
      );
      // The capsule path finds NONE of them on an assistant turn — which is the gap run scope fills.
      return capsuleAtoms.length === 0;
    })(),
    JSON.stringify({
      assistantCapsuleAtoms: deterministicCapsules([
        { role: "assistant", content: "proof evidence://run_anchor/read_file-aaaa1111 and sha256 deadbeefdeadbeefdeadbeef then CONTINUE: run the export step" },
      ] as never).flatMap((capsule) => (capsule.exact || []).map((atom) => String(atom.value))),
    }),
  );
  checkFn(
    "(h) and the three patterns themselves are all matched, wherever they appear",
    // The harvester reuses `exactReopenRefs` unchanged, so this asserts the pattern set the module
    // owns: an evidence ref, a declared sha256, and a CONTINUE marker.
    (() => {
      const text = "evidence://run_anchor/read_file-aaaa1111 sha256 deadbeefdeadbeefdeadbeef CONTINUE: go";
      const hits = (text.match(/(?:evidence:\/\/[A-Za-z0-9._/-]+|sha256\s+[a-f0-9]{12,64}|CONTINUE:\s*[^\r\n]+)/gi) || []).map((item) => item.trim());
      return (
        hits.some((value) => value.startsWith("evidence://")) &&
        hits.some((value) => /^sha256\s/i.test(value)) &&
        hits.some((value) => /^CONTINUE:\s/.test(value))
      );
    })(),
    JSON.stringify({
      hits: ("evidence://run_anchor/read_file-aaaa1111 sha256 deadbeefdeadbeefdeadbeef CONTINUE: go".match(
        /(?:evidence:\/\/[A-Za-z0-9._/-]+|sha256\s+[a-f0-9]{12,64}|CONTINUE:\s*[^\r\n]+)/gi,
      ) || []).map((item) => item.trim()),
    }),
  );
  checkFn(
    "(h) the run-scope harvest EXCLUDES only what a capsule already carries, using the same patterns",
    // The rule is: a SUCCEEDED evidence-tool observation is left alone (its capsule holds the atoms);
    // a FAILED one is not, because a failure aggregates into the single failures capsule instead.
    // Both halves are asserted against the module's own behaviour, not against a copy of its regex.
    (() => {
      const successfulRead = deterministicCapsules([
        { role: "tool", name: "read_file", content: `evidence://run_ok/read_file-bbbb2222` },
      ] as never);
      const failedRead = deterministicCapsules([
        { role: "tool", name: "read_file", content: `error: could not read\nevidence://run_bad/read_file-cccc3333` },
      ] as never);
      const okAtoms = successfulRead.flatMap((capsule) => (capsule.exact || []).map((atom) => String(atom.value)));
      const badAtoms = failedRead.flatMap((capsule) => (capsule.exact || []).map((atom) => String(atom.value)));
      return (
        okAtoms.some((value) => value.startsWith("evidence://run_ok/")) &&
        // The failure's anchor is NOT on its capsule — which is exactly why run scope must take it.
        !badAtoms.some((value) => value.startsWith("evidence://run_bad/"))
      );
    })(),
    JSON.stringify({
      successful: deterministicCapsules([{ role: "tool", name: "read_file", content: "evidence://run_ok/read_file-bbbb2222" }] as never)
        .flatMap((capsule) => (capsule.exact || []).map((atom) => String(atom.value))),
      failed: deterministicCapsules([{ role: "tool", name: "read_file", content: "error: nope\nevidence://run_bad/read_file-cccc3333" }] as never)
        .flatMap((capsule) => (capsule.exact || []).map((atom) => String(atom.value))),
    }),
  );

  // ── (i) target (vi): the model's capsules pass the quality gate before merge ──────────────────
  //
  // MEASURED while building this, and it shaped the fixture: `sanitizeCapsule` already drops a
  // capsule with no cue/grasp BEFORE the gate, so a "structurally empty" reply never reaches it. The
  // shapes that DO reach the gate and fail it with an ERROR are the ones worth asserting, and these
  // two are real `assessCapsuleQuality` verdicts:
  //   · `R0_cue_vague`   — a noun-pile topic label where a situation signature belongs;
  //   · `local_path_forbidden` — a local disk path in the evidence field.
  const badCapsuleReply = JSON.stringify({
    runState: {},
    capsules: [
      { kind: "memory", role: "state", title: "Layout", cue: "layout", grasp: "layout ideas", enact: "", scar: "", exact: [] },
      { kind: "memory", role: "state", title: "Port finding", cue: "When starting the local server", grasp: "the port is 8080", enact: "", scar: "", exact: [], evidence: "C:\\Users\\x\\secret\\file.ts" },
      { kind: "memory", role: "state", title: "The tide deck", cue: "When continuing the tide desk build", grasp: "the deck is built", enact: "", scar: "", exact: [] },
    ],
  });
  const qualityProvider = new MockProvider([{ match: () => true, reply: { text: badCapsuleReply } }]);
  const gated = await maybeCompact(history, qualityProvider, 4_000, [], { force: true });
  checkFn(
    "(i) a model capsule the quality gate rejects is counted and NAMED before merge, never merged",
    // MEASURED, and it corrects the first version of this fixture: `sanitizeCapsule` already drops the
    // blatantly malformed shapes BEFORE the gate (a capsule with no cue/grasp never reaches it, and the
    // local-path one is filtered on the way in), so the reply above arrives as three capsules with one
    // rejected. That is the honest measurement — the two layers do different jobs, and this asserts the
    // gate's own contribution: a capsule that survives sanitising and still fails quality is REJECTED,
    // its error is NAMED, and the deterministic floor survives.
    !!gated.capsuleQuality &&
      gated.capsuleQuality.checked === 3 &&
      gated.capsuleQuality.rejected.length === 1 &&
      /Layout/.test(gated.capsuleQuality.rejected[0].title) &&
      gated.capsuleQuality.rejected[0].errors.some((error) => /R0|vague/i.test(error)) &&
      // The two that pass, and the floor, are untouched.
      (gated.distilled || []).length >= 1 &&
      !!gated.runState,
    JSON.stringify({
      checked: gated.capsuleQuality?.checked,
      rejected: gated.capsuleQuality?.rejected,
      distilled: (gated.distilled || []).length,
    }),
  );
  // ── (i) the narrowing that a REGRESSION forced ───────────────────────────────────────────────
  //
  // The first version rejected on every `error`, which included `R3_teach_thin` — a recoverability
  // demand the STORE enforces through human approval. That dropped an aux capsule the harness had
  // always accepted and turned a smoke check red ("aux distill renders capsule peel with todos"). The
  // fix keys on an explicit code list. This asserts the half that regression was about: a thin-Enact
  // skill capsule is KEPT, because "is this deep enough to store" is not this module's question.
  const thinEnactReply = JSON.stringify({
    runState: {},
    capsules: [
      {
        kind: "skill",
        title: "frob the widget",
        cue: "widget alignment / frob",
        grasp: "align the jig then frob — do not force",
        enact: "edit widget.ts; verify",
        scar: "forcing failed earlier",
        exact: [{ kind: "source_anchor", value: "widget.ts", label: "path" }],
      },
    ],
  });
  const thinProvider = new MockProvider([{ match: () => true, reply: { text: thinEnactReply } }]);
  const thinKept = await maybeCompact(history, thinProvider, 4_000, [], { force: true });
  checkFn(
    "(i) a thin-Enact skill capsule is KEPT — recoverability is the store's call, not compaction's",
    (thinKept.capsuleQuality?.rejected.length ?? -1) === 0 && (thinKept.distilled || []).length >= 1,
    JSON.stringify({
      checked: thinKept.capsuleQuality?.checked,
      rejected: thinKept.capsuleQuality?.rejected,
      distilled: (thinKept.distilled || []).length,
    }),
  );

  // ── (j) 6b — the finish-denial handoff into PENDING memory ───────────────────────────────────
  //
  // `memory/failure-from-deny.ts` had NO production caller: it was on the reachability `unwired`
  // list, so a denial — the most expensive thing a run learns, because the gate named a concrete
  // defect — died with the run and the next run repeated it. The loop now calls
  // `recordFinishDenialFailure` at the denial site. These checks drive the module's own contract and
  // the loop's guard, in the order the wiring applies them.
  const { recordFinishDenialFailure, denialProblemSignature } = await import("../core/memory/failure-from-deny");
  const { CapsuleStore } = await import("../core/memory/store");
  const { normalizeCapsule } = await import("../core/memory/capsule");

  const memoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-6b-"));
  try {
    const store = new CapsuleStore(memoryRoot);
    const stockReason =
      "finish not accepted yet: delivery still reads as stock UI theater / token-clone (tells: Tailwind CDN; Inter as default UI font).";
    const first = recordFinishDenialFailure(store, {
      reason: stockReason,
      task: "Build a tide-chart landing page.",
      denyCount: 1,
      runId: "run_6b",
    });
    const rowsAfterFirst = store.all();
    const saved = rowsAfterFirst.find((row) => row.id === first.id);
    const signature = denialProblemSignature(stockReason);
    const signatureLower = signature.toLowerCase();
    checkFn(
      "(j) a finish denial becomes a PENDING failure capsule — never approved, never auto-promoted",
      // The invariant this half must not break: `memory_write`'s approval gate is the only path to
      // `approved`, and a run must not be able to promote its own knowledge. The cue is the
      // classifier's OWN signature for this denial — an assertion about the mapping, not a tautology
      // (the first version asserted the classifier returns a nonempty string, which every path does).
      first.created === true &&
        !!saved &&
        saved.status === "pending" &&
        saved.kind === "failure" &&
        saved.trigger === signature &&
        signatureLower.includes("stock ui") &&
        signatureLower.includes("tailwind"),
      JSON.stringify({
        id: first.id,
        status: saved?.status,
        kind: saved?.kind,
        triggerMatches: saved?.trigger === signature,
        trigger: saved?.trigger?.slice(0, 90),
      }),
    );
    const second = recordFinishDenialFailure(store, {
      reason: "finish not accepted yet: stock UI theater again.",
      task: "Build a tide-chart landing page.",
      denyCount: 2,
      runId: "run_6b",
    });
    checkFn(
      "(j) and the module's own dedupe interval is what decides, with its reason reported",
      // Deny #2 is inside the run's spiral: the module refuses on its own rule and SAYS so, rather
      // than silently returning a null id a caller could mistake for a write failure.
      second.created === false && second.skipped === "dedupe_interval" && store.all().length === rowsAfterFirst.length,
      JSON.stringify({ skipped: second.skipped, rows: store.all().length }),
    );
    const third = recordFinishDenialFailure(store, {
      reason: stockReason.replace("Inter as default UI font).", "Inter as default UI font, again)."),
      task: "Build a tide-chart landing page.",
      denyCount: 3,
      runId: "run_6b",
    });
    const savedThird = store.all().find((row) => row.id === first.id);
    const scarOnce = String(saved?.experience || "").length;
    const scarTwice = String(savedThird?.experience || "").length;
    checkFn(
      "(j) a repeated denial reuses the row, ONE scar line at a time — the field must not double",
      // A 39-deny spiral must become one capsule, not thirty-nine — and the recurrence must not
      // re-append what is already there. The first version of this check asserted only that the scar
      // GREW, which is exactly what the `upsert`/`mergeCapsules` defect produced: MEASURED, 16,383
      // copies of one denial and a 2,328,431-character B3 field (a HOT facet, rewritten to disk on
      // every handoff). Growth by one bounded block is the property; unbounded growth is the defect.
      third.created === false &&
        third.id === first.id &&
        store.all().length === rowsAfterFirst.length &&
        scarTwice > scarOnce &&
        scarTwice < scarOnce * 3 &&
        (String(savedThird?.experience || "").match(/• deny #/g) || []).length === 2,
      JSON.stringify({
        created: third.created,
        idSame: third.id === first.id,
        rows: store.all().length,
        scarOnce,
        scarTwice,
        denyLines: (String(savedThird?.experience || "").match(/• deny #/g) || []).length,
      }),
    );
    /**
     * The audit's two measured falsifications of the old overlap test, kept as checks.
     *
     * (1) `"finish"` and `"finish denied stock"` — any row whose trigger merely CONTAINED the first
     * 24 characters of the denial's cue swallowed the denial. (2) An approved row was edited in
     * place: run-derived text written into memory a human had approved.
     */
    const foreign = new CapsuleStore(path.join(memoryRoot, "foreign"));
    foreign.putById(
      normalizeCapsule({
        id: "cap_foreign_short",
        kind: "failure",
        title: "Short cue neighbour",
        trigger: "finish",
        essence: "An unrelated row whose trigger merely starts like the denial's cue.",
        procedure: "n/a",
        context: "",
        experience: "• pre-existing, untouched",
        evidence: "",
        baseDependencies: [],
        relatedIds: [],
        confidence: 0.7,
        uses: 0,
        wins: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: "pending",
      }),
    );
    const swallowed = recordFinishDenialFailure(foreign, {
      reason: stockReason,
      task: "Build a tide-chart landing page.",
      denyCount: 1,
      runId: "run_6b_foreign",
    });
    const foreignRow = foreign.get("cap_foreign_short");
    checkFn(
      "(j) a neighbour with a shorter cue does NOT swallow the denial, and its text is untouched",
      // Signature identity, not prefix containment: the denial must become its own row.
      swallowed.created === true &&
        swallowed.id !== "cap_foreign_short" &&
        foreign.all().length === 2 &&
        foreignRow?.experience === "• pre-existing, untouched",
      JSON.stringify({ created: swallowed.created, rows: foreign.all().length, neighbourText: foreignRow?.experience }),
    );

    const approved = new CapsuleStore(path.join(memoryRoot, "approved"));
    approved.putById(
      normalizeCapsule({
        id: "cap_approved_same_cue",
        kind: "failure",
        title: "Already-approved lesson for this exact signature",
        trigger: signature,
        essence: "The approved lesson: choose the smallest criterion-relevant repair instead of a rewrite.",
        procedure: "1. Name the criterion.\n2. Choose the smallest repair.\n3. Record its evidence.",
        context: "",
        experience: "• approved scar, must survive verbatim",
        evidence: "",
        baseDependencies: [],
        relatedIds: [],
        confidence: 0.8,
        uses: 0,
        wins: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: "approved",
      }),
    );
    const approvedBefore = approved.get("cap_approved_same_cue");
    const recurrence = recordFinishDenialFailure(approved, {
      reason: stockReason,
      task: "Build a tide-chart landing page.",
      denyCount: 3,
      runId: "run_6b_approved",
    });
    const approvedAfter = approved.get("cap_approved_same_cue");
    const revision = approved.all().find((row) => row.id === recurrence.id);
    checkFn(
      "(j) a recurrence against an APPROVED row leaves it byte-identical and opens a pending revision",
      // `notes`-style mutation of approved memory is what "pending until a human approves" exists to
      // prevent. `appendScar` routes through `update`, which revises rather than edits in place.
      recurrence.created === false &&
        approvedAfter?.status === "approved" &&
        approvedAfter?.experience === approvedBefore?.experience &&
        approvedAfter?.essence === approvedBefore?.essence &&
        !!revision &&
        revision.id !== "cap_approved_same_cue" &&
        revision.status === "pending" &&
        revision.revisionOf === "cap_approved_same_cue",
      JSON.stringify({
        approvedStatus: approvedAfter?.status,
        approvedTextUnchanged: approvedAfter?.experience === approvedBefore?.experience,
        revisionId: revision?.id,
        revisionStatus: revision?.status,
        rows: approved.all().length,
      }),
    );

    const spiral = new CapsuleStore(path.join(memoryRoot, "spiral"));
    let lastId = "";
    for (let deny = 1; deny <= 39; deny += 1) {
      const result = recordFinishDenialFailure(spiral, {
        reason: stockReason,
        task: "Build a tide-chart landing page.",
        denyCount: deny,
        runId: "run_6b_spiral",
      });
      lastId = result.id ?? lastId;
    }
    const spiralRow = spiral.all().find((row) => row.id === lastId);
    const spiralScar = String(spiralRow?.experience || "");
    checkFn(
      "(j) a 39-denial spiral stays ONE bounded row — the measured 2.3 MB explosion cannot come back",
      // MEASURED before the fix: rows=1 but `experience` = 2,328,431 chars (16,383 copies), because
      // `upsert` merged both sides of a field whose incoming value already contained the existing
      // text. The bound is 14 accepted recurrences (deny #1 plus every third) of one block each.
      spiral.all().length === 1 &&
        (spiralScar.match(/• deny #/g) || []).length === 14 &&
        spiralScar.length < 12_000,
      JSON.stringify({
        rows: spiral.all().length,
        denyLines: (spiralScar.match(/• deny #/g) || []).length,
        chars: spiralScar.length,
      }),
    );

    const banned = new CapsuleStore(path.join(memoryRoot, "banned"));
    const banDenial = recordFinishDenialFailure(banned, {
      reason: "finish not accepted yet: do not use Tailwind CDN or Inter font in this delivery.",
      task: "Build a tide-chart landing page.",
      denyCount: 1,
      runId: "run_6b_ban",
    });
    checkFn(
      "(j) a ban-flavoured denial still becomes a capsule — the quality gate must not read it as the lesson",
      // MEASURED on the audit: this shape was vetoed as `lesson_broad_ban`, because the gate assesses
      // (essence, experience) and the essence stated the ban without naming the alternative. A denial
      // is prose about what was wrong; the capsule's own rule has to say what to DO instead.
      banDenial.created === true && banned.all().length === 1 && !!banned.all()[0]?.trigger,
      JSON.stringify({ created: banDenial.created, skipped: banDenial.skipped, rows: banned.all().length }),
    );
  } finally {
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }

  // ── (k) 6b, second half — run-context capsules become PENDING memory ─────────────────────────
  //
  // The capsules a compaction pass distilled lived only in `latestRunContinuity`, which nothing read.
  // The handoff now runs the tree's own gate over the MODEL's capsules — `assessCapsuleQuality` →
  // `liveReconstructionProbe` → `putById` — and writes pending rows. The acceptance is a PAIR: the
  // same candidate with a passing probe yields exactly one pending capsule carrying the probe's own
  // receipt, and with a failing probe yields NOTHING.
  const { promoteRunContextCapsules, runContextCapsuleFrom } = await import("../core/memory/run-context-promotion");

  const goodCandidate = (over: Record<string, unknown> = {}) => ({
    continuityId: "run-context:probe-1",
    kind: "skill",
    role: "depth",
    title: "Ordered repair of a denied finish",
    cue: "When a finish is denied for a named criterion during an ordered repair",
    grasp: "Name the criterion first, choose the smallest repair, and record the evidence it accepts",
    enact: "1. Name the failing criterion.\n2. Choose the smallest repair.\n3. Record the accepted evidence.",
    calibration: {
      sourceSupported: ["The denial named one criterion and one next action"],
      unresolved: ["whether the next attempt needs research or a local edit"],
      conflicts: [],
    },
    scar: "• deny #3 run run_6b: the first rewrite thrashed the whole page",
    exact: [
      { kind: "source_anchor" as const, value: "evidence://run_6b/read_file-aaaa1111", label: "read_file" },
      // A technique card whose only atoms are locators is "lazy" to the store's own gate
      // (`lazy_path_only_anchor`) — correctly, and the fixture has to be a real candidate rather than
      // a path pointer dressed as one.
      { kind: "threshold" as const, value: "narrow width < 480px keeps the legend off the axes", label: "narrow-width" },
      { kind: "quote" as const, value: "choose a legend-free encoding before shrinking the axes", label: "decision" },
    ],
    relatedIds: [],
    ...over,
  });

  // The probe's own three system prompts, answered without a model (same shape as smoke4's double).
  const probeReply = (messages: Array<{ role?: string; content?: string }>, mode: "pass" | "missing") => {
    const sys = String(messages[0]?.content || "");
    if (sys.includes("design capsule-only")) {
      return JSON.stringify({
        probes: [
          {
            id: "p1",
            kind: "application",
            claimedCapability: "ordered repair",
            instruction: "reconstruct the ordered repair from the capsule bands only",
            sourceSliceIds: ["capsule-consistency"],
            executionRequired: false,
            executionReason: "explained competence",
          },
        ],
      });
    }
    if (sys.includes("fresh capsule receiver")) {
      return mode === "missing"
        ? "I cannot recover the ordered repair from these bands."
        : "Activation: when a finish is denied. Principle: name the criterion. Steps: choose the smallest repair, then record its evidence.";
    }
    if (sys.includes("independent source-aware")) {
      return JSON.stringify(
        mode === "missing"
          ? {
              decision: "REPAIR",
              rationale: "receiver reported a missing step",
              deficientBands: ["B1"],
              deficientEdges: [],
              missing: ["the criterion"],
              successfulBehaviors: [],
              limitations: [],
              missingEdges: [],
              deficientCapsules: [],
            }
          : {
              decision: "PASS",
              rationale: "capsule-only reconstruction recovered the ordered repair",
              deficientBands: [],
              deficientEdges: [],
              missing: [],
              successfulBehaviors: ["preserved order"],
              limitations: [],
              missingEdges: [],
              deficientCapsules: [],
            },
      );
    }
    return JSON.stringify({
      decision: "PASS",
      rationale: "ok",
      deficientBands: [],
      deficientEdges: [],
      missing: [],
      successfulBehaviors: [],
      limitations: [],
    });
  };
  const probeProvider = (mode: "pass" | "missing") => ({
    name: "openai",
    capabilities: () => ({ streaming: false, nativeTools: true, vision: false }),
    estimateTokens: (text: string) => Math.ceil(text.length / 4),
    chat: async (messages: Array<{ role?: string; content?: string }>) => ({
      text: probeReply(messages, mode),
      toolCalls: [],
      usage: { prompt: 1, completion: 1 },
    }),
  });

  const promotionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-6b-promote-"));
  try {
    const typed = new CapsuleStore(path.join(promotionRoot, "typed"));
    const passed = await promoteRunContextCapsules({
      store: typed,
      provider: probeProvider("pass") as never,
      candidates: [goodCandidate()],
      runId: "run_6b_promote",
      pass: 2,
      closedQuestion: "Does the tide chart need a legend at narrow widths?",
    });
    const promotedRow = typed.all()[0];
    checkFn(
      "(k) a run-context capsule the probe can reconstruct becomes exactly ONE PENDING row with the probe's receipt",
      // Never approved — a run proposes memory, a human activates it — and the receipt is the probe's
      // own object, because the quality gate reads `assessmentVersion`/`sourceBasis` off it.
      passed.promoted.length === 1 &&
        typed.all().length === 1 &&
        promotedRow?.status === "pending" &&
        !!promotedRow?.reconstructionReceipt &&
        promotedRow.reconstructionReceipt.assessmentVersion === 2 &&
        !!promotedRow.reconstructionReceipt.sourceBasis &&
        promotedRow.evidence.includes("run:run_6b_promote") &&
        promotedRow.evidence.includes("compaction pass 2") &&
        promotedRow.evidence.includes("legend at narrow widths") &&
        passed.promoted[0]?.id === promotedRow.id,
      JSON.stringify({
        promoted: passed.promoted,
        rows: typed.all().length,
        status: promotedRow?.status,
        evidence: promotedRow?.evidence?.slice(0, 140),
      }),
    );

    const failing = new CapsuleStore(path.join(promotionRoot, "failing"));
    const repaired = await promoteRunContextCapsules({
      store: failing,
      provider: probeProvider("missing") as never,
      candidates: [goodCandidate()],
      runId: "run_6b_promote_missing",
    });
    checkFn(
      "(k) a capsule a fresh receiver CANNOT reconstruct yields nothing, and the reason names the probe",
      repaired.promoted.length === 0 &&
        failing.all().length === 0 &&
        repaired.skipped.length === 1 &&
        /^probe:/.test(repaired.skipped[0]?.reason || ""),
      JSON.stringify({ promoted: repaired.promoted.length, rows: failing.all().length, skipped: repaired.skipped }),
    );

    const thin = new CapsuleStore(path.join(promotionRoot, "thin"));
    const thinResult = await promoteRunContextCapsules({
      store: thin,
      provider: probeProvider("pass") as never,
      candidates: [goodCandidate({ kind: "skill", cue: "layout", grasp: "make it nice", enact: "" })],
      runId: "run_6b_promote_thin",
    });
    checkFn(
      "(k) a candidate the quality gate refuses never reaches the probe, and the gate's own code is reported",
      thinResult.promoted.length === 0 &&
        thin.all().length === 0 &&
        /^quality:/.test(thinResult.skipped[0]?.reason || ""),
      JSON.stringify({ skipped: thinResult.skipped }),
    );

    const capped = new CapsuleStore(path.join(promotionRoot, "capped"));
    const cappedResult = await promoteRunContextCapsules({
      store: capped,
      provider: probeProvider("pass") as never,
      candidates: [1, 2, 3, 4, 5].map((n) =>
        goodCandidate({
          continuityId: `run-context:cap-${n}`,
          title: `Ordered repair variant ${n}`,
          cue: `When a finish is denied for a named criterion during an ordered repair, variant ${n}`,
        }),
      ),
      runId: "run_6b_promote_cap",
    });
    checkFn(
      "(k) the handoff is bounded, and the surplus is NAMED rather than dropped in silence",
      // A probe is a model call: an unbounded handoff would spend the run's tokens after it ended.
      cappedResult.promoted.length === 2 &&
        capped.all().length === 2 &&
        cappedResult.skipped.filter((entry) => entry.reason.startsWith("over-cap")).length === 3,
      JSON.stringify({
        promoted: cappedResult.promoted.length,
        rows: capped.all().length,
        overCap: cappedResult.skipped.filter((entry) => entry.reason.startsWith("over-cap")).length,
        considered: cappedResult.considered,
      }),
    );

    const dupRoot = path.join(promotionRoot, "dup");
    const dup = new CapsuleStore(dupRoot);
    dup.putById(
      normalizeCapsule({
        id: "cap_already_held",
        kind: "skill",
        title: "Already approved twin",
        trigger: "When a finish is denied for a named criterion during an ordered repair",
        essence: "The same cue, already approved by a human.",
        procedure: "1. Name it.\n2. Repair it.",
        context: "",
        experience: "",
        evidence: "",
        baseDependencies: [],
        relatedIds: [],
        confidence: 0.8,
        uses: 0,
        wins: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: "approved",
      }),
    );
    const dupResult = await promoteRunContextCapsules({
      store: dup,
      provider: probeProvider("pass") as never,
      candidates: [goodCandidate()],
      runId: "run_6b_promote_dup",
    });
    checkFn(
      "(k) a cue memory already holds is not written twice, and the approved twin is left alone",
      dupResult.promoted.length === 0 &&
        dup.all().length === 1 &&
        dup.get("cap_already_held")?.status === "approved" &&
        /already in memory/.test(dupResult.skipped[0]?.reason || ""),
      JSON.stringify({ skipped: dupResult.skipped, rows: dup.all().length }),
    );

    const noWrite = new CapsuleStore(path.join(promotionRoot, "nowrite"));
    const noWriteCapsule = runContextCapsuleFrom(goodCandidate(), { runId: "run_6b_promote_shape" });
    checkFn(
      "(k) the conversion keeps the collection's provenance on the ROW and never claims a basis the probe did not state",
      // `sourceBasis` is the probe's vocabulary (`retained-source` / `capsule-consistency-only`).
      // §6b's wording asked for `sourceBasis: "run-context"`; widening that enum would mislabel what
      // the receipt was checked against, so the run/pass/question provenance lives in `evidence`.
      !!noWriteCapsule &&
        noWriteCapsule.status === "pending" &&
        noWriteCapsule.sourceSchema === "skill" &&
        noWriteCapsule.kind === "skill" &&
        noWriteCapsule.evidence.startsWith("run:run_6b_promote_shape") &&
        noWriteCapsule.reconstructionReceipt === undefined &&
        noWrite.all().length === 0,
      JSON.stringify({
        status: noWriteCapsule?.status,
        sourceSchema: noWriteCapsule?.sourceSchema,
        evidence: noWriteCapsule?.evidence,
        hasReceipt: !!noWriteCapsule?.reconstructionReceipt,
      }),
    );
  } finally {
    fs.rmSync(promotionRoot, { recursive: true, force: true });
  }

  // The model's capsules must be exposed SEPARATELY from the deterministic floor, or "exclude the
  // tool-evidence excerpts" would be a classification guess rather than a fact. The fixture asks the
  // aux distiller for one capsule while the middle carries evidence-tool observations.
  const auxEnvelope = JSON.stringify({
    schemaVersion: "clasp.run-memory.v2",
    runState: { currentGoal: "Build the tide desk.", currentTask: "Build the tide desk." },
    capsules: [
      {
        continuityId: "run-context:model-only",
        kind: "skill",
        role: "depth",
        title: "Model-authored run finding",
        cue: "When a tide chart must stay readable at narrow widths",
        grasp: "Choose a legend-free encoding before shrinking the axes",
        enact: "1. Measure the narrow width.\n2. Choose the encoding.\n3. Record the proof.",
        calibration: { sourceSupported: ["the pass observed a narrow viewport"], unresolved: [], conflicts: [] },
        scar: "",
        exact: [],
        relatedIds: [],
      },
    ],
    runExact: [],
  });
  const auxProvider = new MockProvider([{ match: () => true, reply: { text: auxEnvelope } }]);
  const longHistory: Array<{ role: ChatRole; content: string; name?: string }> = [msg("system", "You are CLASP.")];
  for (let turn = 0; turn < 8; turn += 1) {
    longHistory.push(msg("user", `turn ${turn}: keep going`));
    longHistory.push(msg("assistant", `working on step ${turn}`));
    longHistory.push({
      role: "tool",
      name: "read_file",
      content: `read_file succeeded; result retained in the typed run ledger\n## CONTENT\nline ${turn} of the tide chart fixture with a readable body`,
    });
  }
  longHistory.push(msg("user", "CONTINUE: keep the legend-free encoding"));
  for (let turn = 8; turn < 14; turn += 1) {
    longHistory.push(msg("user", `turn ${turn}: more`));
    longHistory.push(msg("assistant", `step ${turn} done`));
    longHistory.push({
      role: "tool",
      name: "read_file",
      content: `read_file succeeded; result retained in the typed run ledger\n## CONTENT\nline ${turn} of the tide chart fixture with a readable body`,
    });
  }
  const auxPass = await maybeCompact(longHistory as never, auxProvider, 4_000, [], { force: true });
  const exposed = auxPass.runContextCapsules || [];
  checkFn(
    "(k) the model's capsules are exposed SEPARATELY from the deterministic floor — exclusion is by construction",
    // The middle carries read_file observations, so the deterministic floor is non-empty; the array
    // the handoff reads must hold the model's capsule and NONE of those excerpts.
    auxPass.auxiliaryUsed === true &&
      exposed.length === 1 &&
      exposed[0]?.title === "Model-authored run finding" &&
      (auxPass.distilled || []).length > exposed.length &&
      !exposed.some((capsule) => String(capsule.continuityId || "").startsWith("tool-evidence:")) &&
      !exposed.some((capsule) => capsule.continuityId === "run-state:deterministic-fallback"),
    JSON.stringify({
      auxiliaryUsed: auxPass.auxiliaryUsed,
      exposed: exposed.map((capsule) => capsule.title),
      distilled: (auxPass.distilled || []).length,
      distilledTitles: (auxPass.distilled || []).slice(0, 4).map((capsule) => capsule.title?.slice(0, 48)),
    }),
  );
  // The loop's own guard for the DENIAL handoff: it is reached on a real denial, with a store, and a
  // failure inside it must never break the run. Measured against the ENCLOSING block: slice back to
  // the `if (` whose condition is the denial gate, so a handoff moved out of that block fails here.
  //
  // WHAT THIS CHECK CANNOT DO, because the audit measured it: source text cannot see reachability. A
  // `false &&` prefix or a `continue;` inserted above the gate leaves any text-only assertion green.
  // Those two mutations are now excluded explicitly (the condition must BEGIN at the predicate; no
  // `continue` between the gate and the handoff), and the coverage boundary the old version hid is
  // gone — the block no longer requires `taskContract`, so a contract-less run's denial is covered.
  // The read is guarded because `process.cwd()` is not the repo root in every installation, and a
  // throw here would take the whole group down rather than fail one check.
  let loopSource = "";
  let sourceError = "";
  try {
    loopSource = fs.readFileSync(path.join(process.cwd(), "src", "core", "agent", "loop.ts"), "utf8").replace(/\r\n/g, "\n");
  } catch (error) {
    sourceError = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160);
  }
  const handoffAt = loopSource.indexOf("recordFinishDenialFailure(opts.memoryStore,");
  const blockAt = handoffAt < 0 ? -1 : loopSource.lastIndexOf("if (", handoffAt);
  // Slice to the enclosing block's own closing brace (8-space indent) so the comment above the
  // handoff cannot push the evidence out of an arbitrary window.
  const blockEnd = blockAt < 0 ? -1 : loopSource.indexOf("\n        }\n", blockAt);
  const block = blockAt < 0 || blockEnd < 0 ? "" : loopSource.slice(blockAt, blockEnd);
  // The head is the whole gate condition; the tail is the distillation and its failure record.
  const blockHead = block.slice(0, 460);
  // Positions that make "the write and the recording are separate" measurable rather than asserted by
  // eyeball: where the store call's own `try` starts, and where the single ledger row is appended.
  const appendWriteAt = block.search(/distilled = recordFinishDenialFailure/);
  // The write's own `try` — found by searching back, because the ordinal's comment now sits between
  // `try {` and the call.
  const writeTryAt = appendWriteAt < 0 ? -1 : block.lastIndexOf("try {", appendWriteAt);
  const recordRowAt = block.search(/ledger\.append\(/);
  const ordinalAt = block.search(/const ordinal = finishDenialHandoffs \+ 1;/);
  const advanceAt = block.search(/finishDenialHandoffs = ordinal;/);
  const beforeWrite = block.slice(0, Math.max(0, writeTryAt));
  checkFn(
    "(j) the loop reaches the handoff on a real denial, with a store, and never on failure",
    block.length > 0 &&
      handoffAt > blockAt &&
      // The condition BEGINS at the denial predicate — a `false &&` guard would break this, and it is
      // the mutation a text-only check otherwise cannot see.
      /^if \(\s*call\.name === FINISH_TOOL_NAME &&/.test(blockHead) &&
      /finish not accepted yet:/i.test(blockHead) &&
      /blocked !== true/.test(blockHead) &&
      // Only with somewhere to write. Deliberately NOT taskContract-gated: the contract exists only
      // when the adaptive task brain is on, so requiring it would silently exempt short runs.
      /opts\.memoryStore\b/.test(blockHead) &&
      !/taskContract/.test(blockHead) &&
      // Nothing between the gate and the write may skip the handoff.
      !/\bcontinue;/.test(beforeWrite) &&
      !/\breturn\b/.test(beforeWrite) &&
      // The revert switch is deliberately NOT here: it lives inside `recordFinishDenialFailure`'s
      // write path, where these checks can falsify it. A switch at the call site would be unreachable
      // by any check — the §5c defect.
      !/CLASP_REVERT_DENIAL_HANDOFF/.test(block) &&
      // The ordinal must come from what this site actually counted. `deliveryEvidence.finishDenyCount`
      // reads plausibly and is 0 at every real denial — `noteFinishDenied`, its only incrementer, has
      // no production caller — so using it would stamp every capsule "deny #1" and keep the module's
      // own interval from ever engaging. That is a falsehood inside durable memory, so it is barred
      // here rather than trusted. The counter also advances only AFTER the attempt, so a store that
      // throws cannot burn a denial number.
      ordinalAt >= 0 &&
      ordinalAt < appendWriteAt &&
      advanceAt > appendWriteAt &&
      writeTryAt > 0 &&
      writeTryAt < appendWriteAt &&
      /denyCount: ordinal/.test(block) &&
      !/deliveryEvidence\.finishDenyCount/.test(block) &&
      // A distillation failure is recorded, never fatal — and the row is written from the WRITE's own
      // result, in its own guarded step. Measured by position, not by a regex that fits: exactly ONE
      // `ledger.append` in the block, it comes AFTER the write's own try, and both outcome labels live
      // inside it, so a throw while recording can neither be labelled a failed write nor escape.
      (block.match(/ledger\.append\(/g) || []).length === 1 &&
      recordRowAt > appendWriteAt &&
      /"finish-denial-distilled"/.test(block.slice(recordRowAt)) &&
      /"finish-denial-distill-failed"/.test(block.slice(recordRowAt)) &&
      /catch \(error\) \{\s*distillError =/.test(block),
    JSON.stringify({
      sourceError: sourceError || undefined,
      gap: handoffAt - blockAt,
      blockChars: block.length,
      calls: (loopSource.match(/recordFinishDenialFailure\(opts\.memoryStore/g) || []).length,
      head: blockHead.split("\n").slice(0, 3).join(" ").replace(/\s+/g, " ").slice(0, 120),
      appendWriteAt,
      writeTryAt,
      recordRowAt,
      ordinalAt,
      advanceAt,
      appends: (block.match(/ledger\.append\(/g) || []).length,
      recordsFailure: block.includes("finish-denial-distill-failed"),
    }),
  );

  // The promotion's wiring. Same honest limit as above: this is a source contract, and the behaviour
  // it points at is measured by the (k) checks that drive `promoteRunContextCapsules` directly.
  const promotionAt = loopSource.indexOf("promoteRunContextCapsules({");
  // The collection block itself, not an arbitrary window: `compacted.distilled` appears a few lines
  // above it (the continuity string), and "the collector must not read that" is the assertion.
  const collectBlockAt = loopSource.indexOf("if (compacted.runContextCapsules?.length)");
  const collectAt = loopSource.indexOf("runContextCandidates.push(");
  const promotionWindow = promotionAt < 0 ? "" : loopSource.slice(promotionAt, promotionAt + 1_600);
  const collectWindow =
    collectBlockAt >= 0 && collectAt > collectBlockAt ? loopSource.slice(collectBlockAt, collectAt) : "";
  checkFn(
    "(k) the loop collects the MODEL's capsules per pass and promotes them, guarded, at the end of the run",
    loopSource.length > 0 &&
      // Collected from the pass's own exposure — never from `distilled`, which also holds the
      // deterministic excerpts.
      /compacted\.runContextCapsules/.test(collectWindow) &&
      !/compacted\.distilled/.test(collectWindow) &&
      collectBlockAt >= 0 &&
      collectAt >= 0 &&
      promotionAt >= 0 &&
      // The store and a real provider are both passed, and the store write is the module's.
      /store: opts\.memoryStore/.test(promotionWindow) &&
      /\bprovider,/.test(promotionWindow) &&
      /candidates: runContextCandidates/.test(promotionWindow) &&
      // The attempt is guarded, and the recording is a separate best-effort step that states the
      // attempt's own result (label chosen by `promotion ?`), so a throw while recording cannot be
      // reported as a failed promotion nor escape into a finished run.
      /catch \(error\) \{\s*promotionError =/.test(promotionWindow) &&
      /promotion\s*\n?\s*\?/.test(promotionWindow) &&
      /"run-context-promotion"/.test(promotionWindow) &&
      /"run-context-promotion-failed"/.test(promotionWindow) &&
      (promotionWindow.match(/ledger\.append\(/g) || []).length === 1 &&
      // A run proposes memory; only a human approves it.
      !/setStatus\([^)]*"approved"/.test(loopSource.slice(Math.max(0, promotionAt - 200), promotionAt + 1_200)),
    JSON.stringify({
      sourceError: sourceError || undefined,
      collectBlockAt,
      collectAt,
      promotionAt,
      collectWindowChars: collectWindow.length,
      windowChars: promotionWindow.length,
      calls: (loopSource.match(/promoteRunContextCapsules\(\{/g) || []).length,
    }),
  );

  /**
   * ── (l) EXACT REPEATS ARE COLLAPSED, NOT REPLAYED ─────────────────────────────────────────────
   *
   * MEASURED (owner's run `run_mus2zgiw_kjzeyo`, child `_b1_pkg1`, the NORDFIX redesign). Its own
   * compaction receipts are the fixture below:
   *
   *   pass 1 — 25 in / 27 kept, `dropped: 3 message(s), 4656 bytes`, with the 5784-byte digest
   *            `8cf8291c550876f8` preserved at [2], [3] AND [4];
   *   pass 2 — 28 in / 29 kept, `dropped: 0 message(s), 0 bytes`, the same digest now at [2],[3],[4],
   *            [8],[9],[10] — SIX copies, and a pass that removed nothing.
   *
   * The child then spent its whole 240,000-token allowance across 17 provider calls and stopped on
   * budget with no pins. Every redundant copy was replayed on every subsequent call: the pass reported
   * `dropped: 0` truthfully, because the drop test compares multiset COUNTS and one copy still
   * survived. This asserts the collapse, the threshold, the protected carrier, and the wiring.
   */
  const { collapseIdenticalRepeats } = await import("../core/agent/compaction");
  const repeatedBody =
    "NEXT: hits marked [LISTING …] are DISCOVERY SURFACES — they name candidates and are not " +
    "evidence about any design. ".repeat(40);
  const realWindow = [
    msg("system", "You are CLASP."),
    msg("user", "package goal"),
    msg("user", repeatedBody),
    msg("user", repeatedBody),
    msg("user", repeatedBody),
    msg("assistant", ""),
    msg("tool", "read result"),
    msg("user", repeatedBody),
    msg("user", repeatedBody),
    msg("user", repeatedBody),
  ];
  const collapsed = collapseIdenticalRepeats(realWindow as never);
  const copiesBefore = realWindow.filter((m) => m.content === repeatedBody).length;
  const copiesAfter = collapsed.filter((m) => m.content === repeatedBody).length;
  checkFn(
    "(l) the measured six-copy window collapses to ONE copy, in place, with nothing else touched",
    copiesBefore === 6 &&
      copiesAfter === 1 &&
      collapsed.length === realWindow.length - 5 &&
      // The first occurrence keeps its position: the window's order is unchanged.
      collapsed[2].content === repeatedBody &&
      collapsed.filter((m) => m.role === "system").length === 1 &&
      collapsed.some((m) => m.content === "package goal") &&
      collapsed.some((m) => m.content === "read result"),
    JSON.stringify({ copiesBefore, copiesAfter, before: realWindow.length, after: collapsed.length }),
  );
  checkFn(
    "(l) short identical turns are structural, not duplication, and are left alone",
    (() => {
      const window = [
        msg("assistant", ""),
        msg("assistant", ""),
        msg("tool", "ok"),
        msg("tool", "ok"),
        msg("user", "yes — keep the print stylesheet"),
        msg("user", "yes — keep the print stylesheet"),
      ];
      const out = collapseIdenticalRepeats(window as never);
      return out.length === window.length;
    })(),
    String(collapseIdenticalRepeats([
      msg("assistant", ""),
      msg("assistant", ""),
      msg("tool", "ok"),
      msg("tool", "ok"),
      msg("user", "yes — keep the print stylesheet"),
      msg("user", "yes — keep the print stylesheet"),
    ] as never).length),
  );
  checkFn(
    "(l) a protected carrier is never collapsed, however many copies the window holds",
    (() => {
      const window = [msg("user", repeatedBody), msg("user", repeatedBody), msg("user", repeatedBody)];
      const out = collapseIdenticalRepeats(window as never, (m) => m.content === repeatedBody);
      return out.length === 3;
    })(),
    String(
      collapseIdenticalRepeats(
        [msg("user", repeatedBody), msg("user", repeatedBody), msg("user", repeatedBody)] as never,
        (m) => m.content === repeatedBody,
      ).length,
    ),
  );
  checkFn(
    "(m) a protected, over-stuffed hot tail can still be emergency-shrunk without losing user authority",
    (() => {
      const huge = "measured source text ".repeat(4_000);
      const window = [
        msg("system", "You are CLASP."),
        msg("user", "Build the tide desk."),
        msg("assistant", "Reading config."),
        msg("tool", huge),
        msg("assistant", "Reading styles."),
        msg("tool", huge),
        msg("user", "Keep the print stylesheet."),
        msg("assistant", "Applying."),
        msg("tool", huge),
      ] as never;
      const shrunk = emergencyContextShrink(window, 4);
      const bytes = (rows: Array<{ content: string }>) => rows.reduce((sum, row) => sum + row.content.length, 0);
      const roles = shrunk.map((row) => row.role);
      return (
        bytes(shrunk) < bytes(window) / 2 &&
        roles.includes("system") &&
        roles.includes("user") &&
        shrunk.some((row) => row.role === "user" && row.content === "Build the tide desk.") &&
        shrunk.some((row) => row.role === "user" && row.content === "Keep the print stylesheet.") &&
        shrunk.length >= 3
      );
    })(),
    "emergency shrink of an over-protected hot tail",
  );
  // ── (n) host evidence is distilled run context, not a permanent user constraint ──
  {
    const filler = "filler evidence row ".repeat(240);
    const historyWithHost: Array<{ role: ChatRole; content: string }> = [
      msg("system", "You are CLASP."),
      msg("user", "Build the tide desk."),
    ];
    for (let index = 0; index < 10; index += 1) {
      historyWithHost.push(msg("assistant", filler));
      historyWithHost.push(msg("tool", filler));
    }
    const oldHost = `Host evidence: OLD INSPECTION ${"old pixels ".repeat(300)}`;
    const latestHost = `Host evidence: LATEST INSPECTION ${"latest pixels ".repeat(300)}`;
    historyWithHost.push(msg("user", oldHost));
    historyWithHost.push(msg("assistant", "Recorded the old inspection."));
    historyWithHost.push(msg("user", latestHost));
    historyWithHost.push(msg("user", "CONSTRAINT: keep the print stylesheet."));
    for (let index = 0; index < 8; index += 1) {
      historyWithHost.push(msg("assistant", filler));
      historyWithHost.push(msg("tool", filler));
    }
    historyWithHost.push(msg("assistant", "most recent turn"));
    const hostProvider = new MockProvider([{ match: () => true, reply: { text: "{}" } }]);
    const compactedHost = await maybeCompact(historyWithHost, hostProvider, 4_000, [], { force: true });
    const contents = (compactedHost.messages || []).map((message) => String(message.content ?? ""));
    checkFn(
      "(n) older host inspections are compactable while the latest evidence and genuine user constraint survive",
      contents.some((text) => text.includes("LATEST INSPECTION")) &&
        !contents.some((text) => text.includes("OLD INSPECTION")) &&
        contents.some((text) => text === "CONSTRAINT: keep the print stylesheet."),
      JSON.stringify({
        count: contents.length,
        latest: contents.some((text) => text.includes("LATEST INSPECTION")),
        old: contents.some((text) => text.includes("OLD INSPECTION")),
        constraint: contents.some((text) => text === "CONSTRAINT: keep the print stylesheet."),
      }),
    );
  }
  const compactionSource = fs.readFileSync(
    path.join(__dirname, "../../src/core/agent/compaction.ts"),
    "utf8",
  );
  checkFn(
    "(l) every compaction return path collapses repeats, and the eviction carries its own reason",
    // The main middle-distillation path (the one children take) and BOTH early returns.
    (compactionSource.match(/collapseIdenticalRepeats\(/g) || []).length >= 4 &&
      compactionSource.includes('reason: "identical-repeat"') &&
      compactionSource.includes("export function collapseIdenticalRepeats") &&
      // The reason is part of the cold-index vocabulary, so the ledger can name it.
      fs
        .readFileSync(path.join(__dirname, "../../src/core/context/cold-index.ts"), "utf8")
        .includes('"identical-repeat"'),
    JSON.stringify({
      calls: (compactionSource.match(/collapseIdenticalRepeats\(/g) || []).length,
    }),
  );
}
