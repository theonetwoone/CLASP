/**
 * Window-shaped context — the served contract scales with the window it is served against.
 *
 * WHY THIS EXISTS
 *
 * MEASURED (final-push §2, M4/M8): the served tool contract was ~14,012 schema tokens with
 * no relationship to the window. At `llama.contextSize 8192` that is larger than the entire
 * window, so the first request threw `Request budget checkpoint` before any provider call;
 * at 32k it was 68% of what the window left for messages. Two constants caused it: a safety
 * margin of `max(4_096, 5%)` — half an 8k window — and a compiler that planned its two-half
 * split against `config.provider.contextWindow` rather than the window actually served.
 *
 * WHAT IT ASSERTS
 *
 *   1. the fit rule itself: mandatory capabilities are served whatever they cost and the
 *      fit says `fits: false` when even they exceed the ceiling; optional capabilities are
 *      dropped largest-first and named in `deferred`; the totals are exact;
 *   2. a real run's ledger carries a `capability.lease` row whose numbers match the rule;
 *   3. the served set GROWS with the window — 8k serves strictly less than 32k — which is
 *      the whole point of the phase;
 *   4. every deferred capability is advertised by id in `capability_open`'s description and
 *      resolvable in the catalog, so deferral is not unreachability;
 *   5. **M8**: at an 8,192-token window the run dispatches at least one provider call.
 *
 * Revert proof: restore the constant lease (`for (const id of defaultLeaseCapabilityIds)` in
 * `leaseAllowedCapabilities`) and assertions 3 and 5 go red at 8k; restore the fixed
 * `max(4_096, 5%)` margin and the `checks-context-plan.ts` margin fixture goes red.
 */
export async function runWindowContextCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const fs = await import("fs");
  const os = await import("os");
  const path = await import("path");

  const { fitCapabilityLease, formatCapabilityOpenDescription } = await import(
    "../core/kernel/capabilities"
  );

  // ── 1. the fit rule, as a pure function ─────────────────────────────────────
  const costs: Record<string, number> = { base: 1000, workspace: 800, memory: 400, skills: 100 };
  const costOf = (id: string) => costs[id] ?? 0;
  const overCap = fitCapabilityLease({
    intended: ["base", "workspace", "memory", "skills"],
    mandatory: ["base"],
    costOf,
    maxSchemaTokens: 500,
  });
  checkFn(
    "a ceiling smaller than the mandatory set is reported, not silently exceeded",
    overCap.fits === false &&
      overCap.served.join(",") === "base" &&
      overCap.schemaTokens === 1000 &&
      overCap.mandatoryTokens === 1000 &&
      overCap.deferred.join(",") === "workspace,memory,skills",
    JSON.stringify(overCap),
  );
  const fitted = fitCapabilityLease({
    intended: ["base", "workspace", "memory", "skills"],
    mandatory: ["base"],
    costOf,
    maxSchemaTokens: 1600,
  });
  checkFn(
    "the fit drops the largest optional capability first and keeps the rest",
    fitted.fits === true &&
      fitted.served.join(",") === "base,memory,skills" &&
      fitted.deferred.join(",") === "workspace" &&
      fitted.schemaTokens === 1500,
    JSON.stringify(fitted),
  );
  const exact = fitCapabilityLease({
    intended: ["base", "memory"],
    mandatory: ["base"],
    costOf,
    maxSchemaTokens: 1400,
  });
  checkFn(
    "a capability that exactly reaches the ceiling is served, not dropped",
    exact.served.join(",") === "base,memory" && exact.fits === true,
    JSON.stringify(exact),
  );
  checkFn(
    "everything intended is either served or named as deferred — nothing is dropped silently",
    (() => {
      const covers = (fit: { served: string[]; deferred: string[] }, intended: string[]) =>
        [...fit.served, ...fit.deferred].sort().join(",") === [...intended].sort().join(",") &&
        new Set([...fit.served, ...fit.deferred]).size === intended.length;
      return (
        covers(overCap, ["base", "workspace", "memory", "skills"]) &&
        covers(fitted, ["base", "workspace", "memory", "skills"]) &&
        covers(exact, ["base", "memory"])
      );
    })(),
    JSON.stringify({ overCap: overCap.deferred, fitted: fitted.deferred }),
  );

  // ── 2–5. real runs at four windows ─────────────────────────────────────────
  const { bootSqlJs } = await import("../core/sqljs");
  await bootSqlJs();
  const { runAgent } = await import("../core/agent/loop");
  const { MockProvider } = await import("../core/providers/mock");
  const { Registry } = await import("../core/tools/registry");
  const { registerFsTools } = await import("../core/tools/fs");
  const { registerFinishTool } = await import("../core/agent/finish");
  const { loadConfig } = await import("../core/config");
  const { CapsuleStore } = await import("../core/memory/store");
  const { Emitter } = await import("../core/events");
  const { compileContext } = await import("../core/context/compiler");
  const { createDefaultCapabilityCatalog } = await import("../core/kernel/capabilities");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-window-context-"));
  const prevHome = process.env.CLASP_HOME;
  process.env.CLASP_HOME = path.join(root, ".clasp-home");
  const runs: Array<{ window: number; lease: Record<string, unknown>; calls: number; events: string[] }> = [];
  try {
    for (const window of [8192, 16384, 32768, 1_000_000]) {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), `clasp-window-${window}-`));
      try {
        const config = loadConfig(projectRoot);
        const store = new CapsuleStore(projectRoot);
        const registry = new Registry();
        registerFsTools(registry);
        registerFinishTool(registry, () => undefined);
        const provider = new MockProvider([
          {
            match: () => true,
            reply: {
              toolCalls: [
                { name: "finish", arguments: { summary: "answered", noWorkspaceChange: true } },
              ],
            },
          },
        ]);
        const declared = provider.capabilities();
        provider.capabilities = () => ({ ...declared, contextWindow: window, maxOutputTokens: 8192 });
        const events: string[] = [];
        const emitter = new Emitter();
        emitter.on((event) => {
          const text = String(event.data?.message || event.data?.error || "");
          if (text) events.push(`${event.type}: ${text}`);
        });
        const run = await runAgent({
          task: "Answer with one short sentence.",
          projectRoot,
          provider,
          registry,
          config,
          systemPrompt: "",
          compileContext: (task: string, hints?: { contextWindow?: number; contextPlanBudgetTokens?: number }) =>
            compileContext({
              root: projectRoot,
              task,
              store,
              config,
              contextWindow: hints?.contextWindow,
              contextPlanBudgetTokens: hints?.contextPlanBudgetTokens,
            }),
          approval: async () => "allow",
          emitter,
          maxIterations: 2,
          intentClarify: "off",
        });
        const ledger = path.join(projectRoot, ".clasp", "runs", run.runId, "ledger.jsonl");
        const rows = fs.existsSync(ledger)
          ? fs
              .readFileSync(ledger, "utf8")
              .split(/\r?\n/)
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { kind?: string; data?: Record<string, unknown> })
          : [];
        runs.push({
          window,
          lease: (rows.find((row) => row.kind === "capability.lease")?.data || {}) as Record<string, unknown>,
          calls: rows.filter((row) => row.kind === "model.requested").length,
          events,
        });
      } finally {
        fs.rmSync(projectRoot, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevHome === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }

  const byWindow = new Map(runs.map((run) => [run.window, run]));
  checkFn(
    "every run records the lease it served, with the window it was fitted to",
    runs.length === 4 &&
      runs.every(
        (run) =>
          run.lease.window === run.window &&
          typeof run.lease.schemaTokens === "number" &&
          Array.isArray(run.lease.served) &&
          Array.isArray(run.lease.deferred),
      ),
    JSON.stringify(runs.map((run) => ({ window: run.lease.window, schema: run.lease.schemaTokens, cap: run.lease.capTokens }))),
  );
  checkFn(
    "the lease reports the ceiling it was solved against, not a constant",
    runs.every((run) => {
      const cap = Number(run.lease.capTokens || 0);
      const limit = Number(run.lease.messageLimitTokens || 0);
      return limit > 0 && cap === Math.floor(limit * 0.25);
    }),
    JSON.stringify(runs.map((run) => ({ window: run.window, limit: run.lease.messageLimitTokens, cap: run.lease.capTokens }))),
  );
  const served8k = (byWindow.get(8192)?.lease.served as string[] | undefined) || [];
  const served32k = (byWindow.get(32768)?.lease.served as string[] | undefined) || [];
  const served1m = (byWindow.get(1_000_000)?.lease.served as string[] | undefined) || [];
  checkFn(
    "the served contract GROWS with the window: 8k serves strictly less than 32k",
    served8k.length > 0 &&
      served8k.length < served32k.length &&
      served8k.length < served1m.length &&
      !!byWindow.get(8192)?.lease.fits === false &&
      byWindow.get(1_000_000)?.lease.fits === true,
    JSON.stringify({
      at8k: served8k,
      at32k: served32k,
      at1m: served1m,
      fits8k: byWindow.get(8192)?.lease.fits,
      fits1m: byWindow.get(1_000_000)?.lease.fits,
    }),
  );
  checkFn(
    "a narrow window defers capability, never the ability to act",
    served8k.includes("base") &&
      ((byWindow.get(8192)?.lease.deferred as string[]) || []).every((id) => !served8k.includes(id)),
    JSON.stringify({ served: served8k, deferred: byWindow.get(8192)?.lease.deferred }),
  );
  {
    // Reachability: the phase's own trap is that a narrower lease trades "cannot run" for
    // "cannot reach". Every deferred capability must be advertised by id and resolve, so
    // ONE `capability_open` can bring it back.
    const catalog = createDefaultCapabilityCatalog();
    const deferred = ((byWindow.get(8192)?.lease.deferred as string[]) || []).filter(
      (id) => id !== "base",
    );
    const menu = formatCapabilityOpenDescription(catalog, deferred);
    const unresolvable = deferred.filter((id) => !catalog.get(id));
    checkFn(
      "every capability the 8k window deferred is advertised by id and resolves",
      deferred.length > 0 &&
        unresolvable.length === 0 &&
        deferred.every((id) => menu.includes(`${id} (`)),
      JSON.stringify({ deferred, unresolvable }),
    );
    // The handler refuses a few ids for reasons a normal run does not have; deferral must
    // not have invented a new refusal.
    const handlerRefusedForNormalRun = ["framework-introspection", "framework-repair", "gate-authoring"];
    checkFn(
      "deferral introduces no new refusal: every 8k deferral is one a normal run may open",
      deferred.every((id) => !handlerRefusedForNormalRun.includes(id)),
      JSON.stringify(deferred),
    );
  }
  checkFn(
    "M8: an 8,192-token window dispatches at least one provider call",
    (byWindow.get(8192)?.calls || 0) >= 1,
    JSON.stringify({
      calls: byWindow.get(8192)?.calls,
      status: (byWindow.get(8192)?.events || []).filter((line) => /tool lease/.test(line)).slice(0, 2),
    }),
  );
}
