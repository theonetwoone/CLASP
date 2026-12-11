import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Registry } from "../core/tools/registry";
import { compileToolSchema, validateWith } from "../core/tools/schema-validator";
import { CoreKernel } from "../core/kernel/core-kernel";
import { TaskContractSchema } from "../core/kernel/contracts";
import { CapabilityCatalog, RegistryRunComposition } from "../core/kernel/capabilities";
import { RunLedger } from "../core/kernel/run-ledger";
import {
  completeCompatibleReceipt,
  INGEST_PHASE_IMPLEMENTATION,
  ingestPhaseReasoning,
  nextFailedIngestPhase,
  readIngestPhaseReceipt,
  writeIngestPhaseReceipt,
} from "../core/memory/ingest-phase-receipt";
import { createIngestJob, saveIngestJob, setIngestJobControl } from "../core/memory/ingest-job";
import { createIngestInvocationProvider } from "../core/memory/ingest-invocation";
import { researchIngestPass, consolidateTypedRelations } from "../core/tools/ingest";
import { mergeCapabilityFact, computeRuntimeIdentities } from "../core/providers/runtime";
import { HOST_EVIDENCE_LABEL, labelHostEvidence, PromptAssembler } from "../core/context/prompt-assembler";
import { indexCapsuleVectors, rankCapsulesSemantically } from "../core/search/capsule-embedding";
import { bootSqlJs } from "../core/sqljs";
import { CapsuleStore } from "../core/memory/store";
import {
  CapsuleReconstructionReceiptSchema,
  DemonstrationSchema,
} from "../core/memory/reconstruction-receipt";
import { assessAndRepairReconstruction } from "../core/memory/reconstruction-runner";
import { frameworkIncidentIndex, IncidentIndex } from "../core/kernel/incidents";
import { ImprovementStore, type ImprovementHost } from "../core/kernel/improvements";
import { readBuildProvenance } from "../core/kernel/build-provenance";
import type { ChatMessage, Provider } from "../core/providers/types";
import type { EmbeddingProvider } from "../core/search/hybrid";
import type { CheckFn } from "./smoke4";
import type { Capsule } from "../core/memory/capsule";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fixtureCapsule(partial: Partial<Capsule> & Pick<Capsule, "id" | "kind" | "title" | "trigger" | "essence">): Capsule {
  const now = Date.now();
  return {
    procedure: "", context: "", experience: "", evidence: "",
    baseDependencies: [], relatedIds: [], confidence: 0.6, uses: 0, wins: 0,
    createdAt: now, updatedAt: now, ...partial,
  };
}

function stubProvider(replies: Array<string | ((messages: ChatMessage[]) => string)>, record?: { calls: Array<{ tools: number; reasoning?: unknown; phase?: string }> }): Provider {
  let index = 0;
  return {
    name: "gap-stub",
    estimateTokens: (value) => Math.ceil(String(value || "").length / 4),
    capabilities: () => ({ streaming: false, nativeTools: false, vision: false, contextWindow: 128000, maxOutputTokens: 8000, runtimeFingerprint: "gap-runtime" }),
    chat: async (messages, tools, options) => {
      record?.calls.push({ tools: tools.length, reasoning: options?.reasoning });
      const next = replies[Math.min(index, replies.length - 1)];
      index += 1;
      const text = typeof next === "function" ? next(messages) : next;
      return { text, toolCalls: [], usage: { prompt: 1, completion: 1 } };
    },
  };
}

function scanLegacyChatOpts(): string[] {
  const root = path.resolve(__dirname, "../../src/core");
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "providers") continue;
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const source = fs.readFileSync(full, "utf8");
      const rel = path.relative(path.resolve(__dirname, "../.."), full).replace(/\\/g, "/");
      let searchFrom = 0;
      while (searchFrom < source.length) {
        const at = source.indexOf(".chat(", searchFrom);
        if (at < 0) break;
        searchFrom = at + 6;
        let depth = 1;
        let i = searchFrom;
        let inStr: string | null = null;
        let argIndex = 0;
        let argStart = i;
        const args: string[] = [];
        while (i < source.length && depth > 0) {
          const ch = source[i];
          if (inStr) {
            if (ch === "\\" ) { i += 2; continue; }
            if (ch === inStr) inStr = null;
            i += 1;
            continue;
          }
          if (ch === "'" || ch === "\"" || ch === "`") { inStr = ch; i += 1; continue; }
          if (ch === "(" || ch === "{" || ch === "[") depth += 1;
          else if (ch === ")" || ch === "}" || ch === "]") {
            depth -= 1;
            if (depth === 0) {
              args.push(source.slice(argStart, i));
              break;
            }
          } else if (ch === "," && depth === 1) {
            args.push(source.slice(argStart, i));
            argStart = i + 1;
            argIndex += 1;
          }
          i += 1;
        }
        const third = args[2] || "";
        const top = third
          .replace(/agentCompletionMaxTokens\([\s\S]*?\)/g, "")
          .replace(/agentCallTimeoutMs\([\s\S]*?\)/g, "")
          .replace(/normalizeReasoningConfig\([\s\S]*?\)/g, "");
        if (/\bthinking\s*:/.test(top) || /\breasoningEffort\s*:/.test(top)) offenders.push(`${rel}:${source.slice(0, at).split(/\n/).length}`);
      }
    }
  };
  walk(root);
  return offenders;
}

async function toolSchemaValidation(): Promise<void> {
  const parameters = {
    type: "object",
    additionalProperties: false,
    properties: {
      kind: { type: "string" },
      count: { type: "number" },
      label: { type: "string", pattern: "^ok-" },
      optional: { type: "string" },
    },
    anyOf: [
      { required: ["kind", "count"], properties: { kind: { const: "alpha" }, count: { type: "number" } } },
      { required: ["kind", "label"], properties: { kind: { const: "beta" }, label: { type: "string", pattern: "^ok-" } } },
    ],
  };
  const validate = compileToolSchema("gap_schema_fixture", parameters);
  const reject = (args: Record<string, unknown>, keyword: string) => {
    const rejection = validateWith(validate, args);
    assert.ok(rejection, `expected rejection for ${JSON.stringify(args)}`);
    assert.equal(rejection!.executed, false);
    assert.ok(rejection!.issues.length);
    assert.ok(rejection!.issues[0].instancePath);
    assert.ok(rejection!.issues.some((issue) => issue.keyword === keyword || issue.keyword === "anyOf" || issue.keyword === "const" || issue.keyword === "pattern" || issue.keyword === "type" || issue.keyword === "additionalProperties"));
  };
  reject({ kind: "beta", label: "nope" }, "pattern");
  reject({ kind: "nope", count: 1 }, "const");
  reject({ kind: "alpha", count: "1" }, "type");
  reject({ kind: "alpha", count: 1, extra: true }, "additionalProperties");
  reject({ kind: "alpha", count: 1, optional: null }, "additionalProperties");
  assert.equal(validateWith(validate, { kind: "alpha", count: 1 }), null);
  assert.equal(validateWith(validate, { kind: "beta", label: "ok-1" }), null);
  const registry = new Registry();
  registry.register({
    name: "gap_schema_fixture",
    description: "schema fixture",
    toolsets: ["core"],
    parameters,
    handler: async () => ({ ok: true, output: "ran" }),
  }, { owner: "smoke" });
  const ctx = { root: tmp("clasp-schema-"), runId: "run", approval: async () => "allow" } as any;
  const bad = await registry.dispatch("gap_schema_fixture", { kind: "alpha", count: "1" }, ctx);
  assert.equal(bad.ok, false);
  assert.ok(bad.rejection?.issues.length);
  assert.ok(bad.rejection?.issues[0].instancePath);
  assert.equal(bad.rejection?.executed, false);
  fs.rmSync(ctx.root, { recursive: true, force: true });
}

function completionEvidence(): void {
  const root = tmp("clasp-complete-");
  const kernel = new CoreKernel(root, "run-a");
  const empty = TaskContractSchema.parse({ version: 1, objective: "do the work", criteria: [] });
  assert.equal(kernel.assessCompletion(empty).accepted, false);
  const flagged = TaskContractSchema.parse({ version: 1, objective: "nothing to deliver", noDeliverable: true, criteria: [] });
  assert.equal(kernel.assessCompletion(flagged).accepted, true);
  const fabricated = TaskContractSchema.parse({
    version: 1, objective: "ship",
    criteria: [{ id: "c1", statement: "done", origin: "user", required: true, status: "satisfied", evidenceRefs: ["evidence://run-a/missing"], acceptableEvidence: ["tool"] }],
  });
  assert.equal(kernel.assessCompletion(fabricated).accepted, false);
  const stored = kernel.evidence.put("real-one", "body", { kind: "tool" });
  const real = TaskContractSchema.parse({
    version: 1, objective: "ship",
    criteria: [{ id: "c1", statement: "done", origin: "user", required: true, status: "satisfied", evidenceRefs: [stored.ref], acceptableEvidence: ["tool"] }],
  });
  assert.equal(kernel.assessCompletion(real).accepted, true);
  const newer = kernel.evidence.put("real-two", "next", { kind: "tool", supersedes: stored.ref });
  const stale = TaskContractSchema.parse({
    version: 1, objective: "ship",
    criteria: [{ id: "c1", statement: "done", origin: "user", required: true, status: "satisfied", evidenceRefs: [stored.ref], acceptableEvidence: ["tool"] }],
  });
  assert.equal(kernel.assessCompletion(stale).accepted, false);
  const wrongKind = TaskContractSchema.parse({
    version: 1, objective: "ship",
    criteria: [{ id: "c1", statement: "done", origin: "user", required: true, status: "satisfied", evidenceRefs: [newer.ref], acceptableEvidence: ["render"] }],
  });
  const wrongKindVerdict = kernel.assessCompletion(wrongKind);
  assert.equal(wrongKindVerdict.accepted, false);
  assert.match(
    String(wrongKindVerdict.nextAction?.action || ""),
    /Fix before calling finish again|capture the running artifact/i,
    "wrong-kind rejection must name the tool/action that produces acceptable evidence",
  );
  const bench = TaskContractSchema.parse({
    version: 1, objective: "ship",
    criteria: [
      { id: "c1", statement: "done", origin: "user", required: true, status: "satisfied", evidenceRefs: [newer.ref], acceptableEvidence: ["tool"] },
      { id: "b1", statement: "style", origin: "benchmark", required: true, status: "unsatisfied", evidenceRefs: [] },
    ],
  });
  assert.equal(kernel.assessCompletion(bench).accepted, true);
  fs.rmSync(root, { recursive: true, force: true });
}

function capabilityTransaction(): void {
  const registry = new Registry();
  const catalog = new CapabilityCatalog();
  let live = 0;
  catalog.registerProvider({ id: "gap-process", kind: "process", owner: "core", apiVersion: "1", acquire: () => { live += 1; return { dispose: () => { live -= 1; } }; } });
  catalog.register({
    manifest: { schemaVersion: 1, id: "boom-throw", version: "1", description: "throws after acquire", triggers: [], tools: [], contextProviders: [], promptFragments: [], evidenceAdapters: [], integrations: [], authority: ["read"], scope: "run" },
    activate: (ctx) => {
      ctx.transaction.acquireContribution("process", "gap-process");
      throw new Error("activate failed");
    },
  });
  catalog.register({
    manifest: { schemaVersion: 1, id: "boom-mount", version: "1", description: "fails later mount", triggers: [], tools: ["missing_gap_tool"], contextProviders: [], promptFragments: [], evidenceAdapters: [], integrations: [], authority: ["read"], scope: "run" },
    activate: (ctx) => { ctx.transaction.acquireContribution("process", "gap-process"); },
  });
  registry.register({
    name: "healthy_gap_tool",
    description: "ok",
    toolsets: ["core"],
    parameters: { type: "object", properties: {} },
    handler: async () => ({ ok: true, output: "ok" }),
  }, { owner: "smoke-a" });
  catalog.register({
    manifest: { schemaVersion: 1, id: "healthy", version: "1", description: "ok", triggers: [], tools: ["healthy_gap_tool"], contextProviders: [], promptFragments: [], evidenceAdapters: [], integrations: [], authority: ["read"], scope: "run" },
  });
  const composition = new RegistryRunComposition(registry, catalog);
  assert.throws(() => composition.activate("boom-throw"));
  assert.equal(live, 0);
  assert.throws(() => composition.activate("boom-mount"));
  assert.equal(live, 0);
  composition.activate("healthy");
  assert.throws(() => registry.register({
    name: "healthy_gap_tool",
    description: "other",
    toolsets: ["core"],
    parameters: { type: "object", properties: {} },
    handler: async () => ({ ok: true, output: "x" }),
  }, { owner: "other" }));
  const first = registry.register({
    name: "rebind_gap",
    description: "one",
    toolsets: ["core"],
    parameters: { type: "object", properties: {} },
    handler: async () => ({ ok: true, output: "1" }),
  }, { owner: "owner-a" });
  registry.rebind(first.registrationId, {
    name: "rebind_gap",
    description: "two",
    toolsets: ["core"],
    parameters: { type: "object", properties: {} },
    handler: async () => ({ ok: true, output: "2" }),
  });
  assert.throws(() => registry.rebind("missing-id", {
    name: "rebind_gap",
    description: "no",
    toolsets: ["core"],
    parameters: { type: "object", properties: {} },
    handler: async () => ({ ok: true, output: "n" }),
  }));
}

function ledgerIntegrity(): void {
  const root = tmp("clasp-ledger-");
  const runId = "run-ledger";
  const a = RunLedger.forRun(root, runId);
  const b = RunLedger.forRun(root, runId);
  assert.equal(a, b);
  a.append("run.completed", { ok: true });
  b.append("tool.prepared", { nested: { token: "secret-value" } });
  const ready = a.read();
  assert.equal(ready.status, "ready");
  if (ready.status === "ready") {
    assert.equal(ready.events.length, 2);
    assert.equal(ready.events[1].sequence, 1);
    assert.ok(!JSON.stringify(ready.events).includes("secret-value"));
  }
  fs.writeFileSync(a.file, `${fs.readFileSync(a.file, "utf8")}{"version":1,"id":"partial"`);
  const tail = a.read();
  assert.equal(tail.status, "recoverable-tail");
  if (tail.status === "recoverable-tail") assert.equal(tail.events.length, 2);

  const midRoot = tmp("clasp-ledger-mid-");
  const mid = RunLedger.forRun(midRoot, "mid");
  mid.append("run.completed", { n: 1 });
  mid.append("run.error", { n: 2 });
  const lines = fs.readFileSync(mid.file, "utf8").trim().split("\n");
  const broken = `${lines[0]}\n{not-json}\n${lines[1]}\n`;
  fs.writeFileSync(mid.file, broken);
  const before = fs.readFileSync(mid.file);
  const snapshot = mid.read();
  assert.equal(snapshot.status, "repair-required");
  if (snapshot.status === "repair-required") assert.equal(snapshot.lastGoodSequence, 0);
  assert.ok(Buffer.from(fs.readFileSync(mid.file)).equals(before));

  const missing = RunLedger.forRun(tmp("clasp-ledger-missing-"), "absent").read();
  assert.equal(missing.status, "ready");
  if (missing.status === "ready") assert.equal(missing.events.length, 0);

  const blockedRoot = tmp("clasp-ledger-block-");
  const blocked = RunLedger.forRun(blockedRoot, "blocked");
  fs.mkdirSync(blocked.file, { recursive: true });
  const unreadable = blocked.read();
  assert.equal(unreadable.status, "unreadable");
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(midRoot, { recursive: true, force: true });
  fs.rmSync(blockedRoot, { recursive: true, force: true });
}

async function ingestPhaseDurability(): Promise<void> {
  const root = tmp("clasp-ingest-phase-");
  const runId = "ingest-run";
  const sourceId = "src_one";
  const note = {
    observations: [{ kind: "fact", statement: "observed", sourceRefs: ["e1"] }],
    passSynthesis: "pass",
    cumulativeSynthesis: "cumul",
    auditPassed: true,
  };
  writeIngestPhaseReceipt(root, runId, {
    sourceId, phase: "observations", inputHashes: ["a"], implementationHash: INGEST_PHASE_IMPLEMENTATION, state: "complete", verified: false,
  }, note);
  writeIngestPhaseReceipt(root, runId, {
    sourceId, phase: "anchors", inputHashes: ["a"], implementationHash: INGEST_PHASE_IMPLEMENTATION, state: "complete", verified: false,
  }, note);
  writeIngestPhaseReceipt(root, runId, {
    sourceId, phase: "audit", inputHashes: ["a"], implementationHash: INGEST_PHASE_IMPLEMENTATION, state: "complete", verified: false,
  }, note);
  assert.equal(nextFailedIngestPhase(root, runId, sourceId), "relations");
  const obs = readIngestPhaseReceipt(root, runId, sourceId, "observations");
  assert.equal(obs?.verified, false);
  const stale = writeIngestPhaseReceipt(root, runId, {
    sourceId: "src_old", phase: "observations", inputHashes: ["a"], implementationHash: "old-impl", state: "complete", verified: false,
  }, note);
  assert.equal(completeCompatibleReceipt(stale), false);
  const calls: Array<{ tools: number; reasoning?: unknown }> = [];
  const provider = stubProvider([JSON.stringify({
    observations: [{ kind: "fact", statement: "x", sourceRefs: ["e1"], exactSnippet: "hello" }],
    relations: [], capabilityCandidates: [], unresolved: [],
    passSynthesis: "p", cumulativeSynthesis: "c",
    placement: { sourceSchema: "generic", domainFacets: [], groupKey: "k", groupTitle: "t", coalitionRole: "independent source member", responsibilities: {} },
  })], { calls });
  const skipped = await researchIngestPass({
    provider, content: "hello world", sourceLabel: "src", sourceMap: { evidence: [{ id: "e1", section: "body", excerpt: "hello world" }], edges: [] },
    notebookContext: "", priorPasses: 0, goal: "learn", reasoning: { level: "mid", guidance: "" },
    root, runId, sourceId,
  });
  assert.ok(skipped.auditPassed === true || skipped.passSynthesis);
  assert.equal(calls.length, 0, "complete audit receipt must not re-issue observations");
  const job = createIngestJob(runId, { goal: "g", suppliedUrls: ["https://example.test/a"], suppliedPaths: [], attachmentRefs: [], discoveryTopics: [], memoryScope: "project", networkPolicy: "existing" });
  job.sources[0].state = "failed";
  job.sources.push({ ...job.sources[0], id: "src_keep", state: "failed", ordinal: 1, source: "https://example.test/b", sourceType: "url", authoritative: true, attempts: 0, proposalIds: [], updatedAt: job.updatedAt });
  job.lifetimeTokensUsed = 40;
  job.estimatedTokensUsed = 40;
  job.budgetTokensUsed = 40;
  saveIngestJob(root, job);
  const resumed = setIngestJobControl(root, job.id, "resume");
  assert.equal(resumed.lifetimeTokensUsed, 40);
  assert.equal(resumed.budgetTokensUsed, 0);
  const retried = setIngestJobControl(root, job.id, "retry", { scope: { sourceId: job.sources[0].id } });
  assert.equal(retried.sources[0].state, "queued");
  assert.equal(retried.sources[1].state, "failed");
  fs.rmSync(root, { recursive: true, force: true });
}

async function canonicalReasoning(): Promise<void> {
  const offenders = scanLegacyChatOpts();
  assert.deepEqual(offenders, [], offenders.join("\n"));
  const user = { level: "xhigh" as const, guidance: "keep" };
  assert.deepEqual(ingestPhaseReasoning(user, "anchors"), user);
  const job = createIngestJob("r", { goal: "g", suppliedUrls: ["https://example.test"], suppliedPaths: [], attachmentRefs: [], discoveryTopics: [], memoryScope: "project", networkPolicy: "existing" });
  job.phase = "analyze";
  const root = tmp("clasp-reason-");
  saveIngestJob(root, job);
  const seen: unknown[] = [];
  const inner: Provider = {
    name: "gap-stub",
    estimateTokens: (value) => Math.ceil(value.length / 4),
    capabilities: () => ({ streaming: false, nativeTools: false, vision: false, contextWindow: 32000, maxOutputTokens: 4000, runtimeFingerprint: "rt" }),
    chat: async (_m, _t, options) => {
      seen.push(options?.reasoning);
      return { text: JSON.stringify({ relations: [] }), toolCalls: [], usage: { prompt: 10, completion: 10, reasoning: 400 } };
    },
  };
  const wrapped = createIngestInvocationProvider({
    provider: inner, root, job, checkControl: () => undefined,
  });
  job.phase = "analyze";
  await wrapped.chat([{ role: "user", content: "draft" }], [], { reasoning: user, maxTokens: 100 });
  const afterDraft = job.reasoningOutputReserve?.rt;
  job.phase = "audit";
  const beforeRepair = typeof afterDraft === "object" ? afterDraft.audit || 0 : 0;
  await wrapped.chat([{ role: "user", content: "repair" }], [], { reasoning: user, maxTokens: 100 });
  const afterRepair = job.reasoningOutputReserve?.rt;
  assert.ok(typeof afterRepair === "object");
  if (typeof afterRepair === "object") {
    assert.ok((afterRepair.analyze || 0) >= (afterRepair.audit || 0));
    assert.equal(beforeRepair, 0);
  }
  const calls: Array<{ tools: number; reasoning?: unknown }> = [];
  await consolidateTypedRelations(stubProvider(["{\"relations\":[]}"], { calls }), { cumulativeSynthesis: "model", observations: [] }, "goal", undefined, user);
  assert.ok(calls.some((call) => call.reasoning && (call.reasoning as { level: string }).level === "xhigh"));
  fs.rmSync(root, { recursive: true, force: true });
}

function runtimeCapabilityFacts(): void {
  const runtime = { value: 8192, knowledge: "verified" as const, source: "runtime" as const, observedAt: "2026-01-01T00:00:00.000Z" };
  const fallback = { value: 4096, knowledge: "unknown" as const, source: "fallback" as const };
  const user = { value: 16000, knowledge: "declared" as const, source: "user" as const };
  assert.equal(mergeCapabilityFact(runtime, fallback).source, "runtime");
  assert.equal(mergeCapabilityFact(fallback, user).source, "user");
  assert.equal(mergeCapabilityFact(user, runtime).source, "runtime");
  assert.equal(mergeCapabilityFact(fallback, fallback).knowledge, "unknown");
  const a = computeRuntimeIdentities({ provider: "openai", endpoint: "https://api.example/v1", model: "m1", adapter: 2, providerSourceHash: "prov-a", sourceHash: "build-a" });
  const renderer = computeRuntimeIdentities({ provider: "openai", endpoint: "https://api.example/v1", model: "m1", adapter: 2, providerSourceHash: "prov-a", sourceHash: "build-b" });
  const renamed = computeRuntimeIdentities({ provider: "openai", endpoint: "https://api.example/v1", model: "m2", adapter: 2, providerSourceHash: "prov-a", sourceHash: "build-a" });
  assert.equal(a.runtimeIdentity, renderer.runtimeIdentity);
  assert.notEqual(a.buildIdentity, renderer.buildIdentity);
  assert.notEqual(a.runtimeIdentity, renamed.runtimeIdentity);
}

function promptProvenance(): void {
  const assembler = new PromptAssembler();
  assembler.add({ id: "core", owner: "core", authority: "core", activationReason: "always", text: "core text" });
  assembler.addOrReplace({ id: "host.parse-correction", owner: "run-controller", authority: "core", activationReason: "parse", scope: "turn", expiresAfterTurns: 1, text: "first correction" });
  assembler.addOrReplace({ id: "host.parse-correction", owner: "run-controller", authority: "core", activationReason: "parse", scope: "turn", expiresAfterTurns: 1, text: "second correction" });
  const turn0 = assembler.assemble();
  assert.ok(turn0.text.includes("second correction"));
  assert.ok(!turn0.text.includes("first correction"));
  const receipt = assembler.receipt({ runId: "r", provider: "p", model: "m", requestedReasoning: "mid", resolvedReasoning: "mid", toolSchemas: [] });
  for (const section of turn0.sections) assert.ok(receipt.sections.some((item) => item.id === section.id && item.sha256 === section.sha256));
  assembler.tickTurn();
  const turn1 = assembler.assemble();
  assert.ok(!turn1.text.includes("second correction"));
  const messages = [
    { role: "assistant", content: "echo" },
    { role: "tool", content: "result", toolCallId: "1", name: "read_file" },
    { role: "user", content: labelHostEvidence("screenshot") },
  ];
  assert.ok(messages.filter((item) => item.role === "user").every((item) => item.content.startsWith(HOST_EVIDENCE_LABEL)));
  assert.equal(messages[0].role, "assistant");
  assert.equal(messages[1].role, "tool");
}

async function corpusRetrieval(): Promise<void> {
  await bootSqlJs();
  const root = tmp("clasp-corpus-");
  const store = new CapsuleStore(root, { file: path.join(root, "memory.json") });
  const old = fixtureCapsule({ id: "old-semantic", kind: "memory", title: "old unique topic", trigger: "zxqv-old-signal", essence: "zxqv reconstructable meaning", status: "approved", updatedAt: 1, createdAt: 1, reconstructionReceipt: { schemaVersion: 1, assessedAt: "2020-01-01T00:00:00.000Z", rounds: 0, detail: "fixture" } });
  store.putById(old);
  for (let i = 0; i < 520; i += 1) {
    store.putById(fixtureCapsule({
      id: `recent-${i}`, kind: "memory", title: `recent ${i}`, trigger: `recent cue ${i}`, essence: "unrelated recent filler",
      status: "approved", updatedAt: 1_000 + i, createdAt: 1_000 + i,
      reconstructionReceipt: { schemaVersion: 1, assessedAt: "2026-01-01T00:00:00.000Z", rounds: 0, detail: "fixture" },
    }));
  }
  let documentEmbeds = 0;
  let queryEmbeds = 0;
  const provider: EmbeddingProvider = {
    id: "stub-embed",
    healthy: true,
    queryEmbeddingReusableAcrossPlanes: true,
    fingerprint: async () => "fp-1",
    embed: async (texts, _plane, role) => {
      if (role === "query") queryEmbeds += texts.length;
      else documentEmbeds += texts.length;
      return texts.map((text) => text.includes("zxqv") || text.includes("find the ancient") ? [1, 0] : [0, 1]);
    },
  };
  await indexCapsuleVectors({ store, provider, projectRoot: root });
  const firstDocs = documentEmbeds;
  documentEmbeds = 0;
  await indexCapsuleVectors({ store, provider, projectRoot: root });
  assert.equal(documentEmbeds, 0, "unchanged corpus must not re-embed");
  queryEmbeds = 0;
  const ranked = await rankCapsulesSemantically({ store, provider, projectRoot: root, query: "find the ancient zxqv meaning", limit: 8 });
  assert.ok(ranked.ids.includes("old-semantic"));
  assert.equal(queryEmbeds, 1);
  const other: EmbeddingProvider = { ...provider, fingerprint: async () => "fp-other" };
  const missed = await rankCapsulesSemantically({ store, provider: other, projectRoot: root, query: "find the ancient zxqv meaning", limit: 8 });
  assert.equal(missed.ids.includes("old-semantic"), false);
  assert.equal(store.get("old-semantic")?.status, "approved");
  void firstDocs;
  fs.rmSync(root, { recursive: true, force: true });
}

async function demonstratedReconstruction(): Promise<void> {
  assert.equal(DemonstrationSchema.parse({
    probe: { id: "p1", kind: "application", claimedCapability: "c", instruction: "do it", sourceSliceIds: ["e1"], executionRequired: false, executionReason: "n/a" },
    receiverFingerprint: "r", judgeFingerprint: "j", sharedRuntime: false,
    sourceSlices: [{ id: "e1", hash: "abc" }], observedResult: "text", status: "supported",
    execution: "not-executed", deficiencies: [], demonstratedLimitations: [], successfulBehaviors: [], rationale: "ok",
  }).execution, "not-executed");
  const legacy = CapsuleReconstructionReceiptSchema.parse({
    schemaVersion: 1, assessedAt: "2026-01-01T00:00:00.000Z", rounds: 1, detail: "old",
    demonstrations: [{
      probe: { id: "p1", kind: "application", claimedCapability: "c", instruction: "do it", sourceSliceIds: ["e1"], executionRequired: false, executionReason: "n/a" },
      receiverFingerprint: "r", judgeFingerprint: "j", sharedRuntime: true,
      sourceSlices: [{ id: "e1", hash: "abc" }], observedResult: "text", status: "supported",
      execution: "not-executed", deficiencies: [], demonstratedLimitations: [], successfulBehaviors: [], rationale: "ok",
    }],
  });
  assert.equal(legacy.demonstrations?.[0].execution, "not-executed");
  let executeCalls = 0;
  const record: { calls: Array<{ tools: number; reasoning?: unknown }> } = { calls: [] };
  const pass = JSON.stringify({
    decision: "PASS", rationale: "ok", deficientBands: [], deficientEdges: [], missing: [],
    successfulBehaviors: ["did it"], limitations: [], missingEdges: [], deficientCapsules: [],
  });
  const probes = JSON.stringify({
    probes: [{ id: "p1", kind: "application", claimedCapability: "run it", instruction: "apply it", sourceSliceIds: ["e1"], executionRequired: true, executionReason: "code" }],
  });
  const provider = stubProvider([
    probes,
    "receiver explained the steps",
    pass,
  ], record);
  const draft = { title: "t", kind: "skill", trigger: "when", essence: "know", procedure: "do", experience: "cal", evidence: "e", exactAtoms: [], edges: [] };
  const sourceMap = { evidence: [{ id: "e1", section: "body", excerpt: "source text" }], edges: [] };
  const def = await assessAndRepairReconstruction({
    provider, sourceContract: "contract", sourceMap, draft, reasoning: { level: "mid", guidance: "" },
    executionLane: { authorized: false, execute: async () => { executeCalls += 1; return { artifacts: [], toolsRun: [] }; } },
  });
  assert.equal(def.demonstrations[0].execution, "not-executed");
  assert.equal(executeCalls, 0);
  assert.ok(record.calls.every((call) => call.tools === 0));
  assert.equal(def.demonstrations[0].sharedRuntime, true);
  record.calls = [];
  const executed = await assessAndRepairReconstruction({
    provider: stubProvider([probes, "receiver", pass], record),
    sourceContract: "contract", sourceMap, draft,
    executionLane: { authorized: true, execute: async () => { executeCalls += 1; return { artifacts: [], toolsRun: ["run"] }; } },
  });
  assert.equal(executed.demonstrations[0].execution, "uncertain");
  const repairJson = JSON.stringify({
    decision: "REPAIR", rationale: "gap", deficientBands: ["B1"], deficientEdges: [], missing: [],
    successfulBehaviors: [], limitations: [], missingEdges: [], deficientCapsules: [],
  });
  const patch = JSON.stringify({ baseHash: "will-set", bands: { B1: "new essence" }, edgePatches: [] });
  let chats = 0;
  const repairing: Provider = {
    name: "gap-stub",
    estimateTokens: (value) => Math.ceil(value.length / 4),
    capabilities: () => ({ streaming: false, nativeTools: false, vision: false, contextWindow: 128000, maxOutputTokens: 8000, runtimeFingerprint: "same" }),
    chat: async (messages) => {
      chats += 1;
      const sys = String(messages[0]?.content || "");
      if (sys.includes("design capsule-only")) return { text: probes, toolCalls: [], usage: { prompt: 1, completion: 1 } };
      if (sys.includes("fresh capsule receiver")) return { text: "same observation", toolCalls: [], usage: { prompt: 1, completion: 1 } };
      if (sys.includes("independent source-aware")) return { text: repairJson, toolCalls: [], usage: { prompt: 1, completion: 1 } };
      if (sys.includes("Repair only")) {
        const raw = JSON.parse(String(messages[1]?.content || "{}"));
        return { text: JSON.stringify({ baseHash: raw.baseHash, bands: { B1: `changed-${chats}` }, edgePatches: [] }), toolCalls: [], usage: { prompt: 1, completion: 1 } };
      }
      if (sys.includes("Compare same-probe")) return { text: JSON.stringify({ nonRegressive: true, rationale: "same" }), toolCalls: [], usage: { prompt: 1, completion: 1 } };
      return { text: pass, toolCalls: [], usage: { prompt: 1, completion: 1 } };
    },
  };
  const repaired = await assessAndRepairReconstruction({
    provider: repairing, sourceContract: "contract", sourceMap, draft, maxRepairRounds: 7,
  });
  assert.ok(repaired.rounds < 7);
  void patch;
}

function incidentContinuity(): void {
  const home = tmp("clasp-home-");
  const prev = process.env.CLASP_HOME;
  process.env.CLASP_HOME = home;
  try {
    const projectA = tmp("clasp-inc-a-");
    const projectB = tmp("clasp-inc-b-");
    const a = new IncidentIndex(projectA);
    a.capture({ runId: "r1", operation: "tool:x", runtimeFingerprint: "model-a", error: "HTTP 500", scope: "project" });
    frameworkIncidentIndex().capture({
      runId: "r1", operation: "provider:openai", runtimeFingerprint: "model-a",
      error: `failed at ${projectA}\\secret.txt password=hidden`, scope: "framework", adapterVersion: "2",
    });
    const fromB = frameworkIncidentIndex().matching("provider:openai", "model-a");
    assert.ok(fromB.some((item) => item.match === "confirmed"));
    const projectBIndex = new IncidentIndex(projectB);
    assert.equal(projectBIndex.matching("tool:x", "model-a").length, 0);
    a.capture({ runId: "r2", operation: "tool:x", runtimeFingerprint: "model-b", error: "HTTP 500", scope: "project" });
    const still = a.list().find((item) => item.runtimeFingerprint === "model-a");
    assert.ok(still && still.status !== "obsolete");
    const labeled = a.matching("tool:x", "model-a");
    assert.ok(labeled.some((item) => item.match === "confirmed"));
    assert.ok(labeled.some((item) => item.match === "hypothesis"));
    a.capture({ runId: "r3", operation: "tool:x", runtimeFingerprint: "model-a", error: "timeout exploded", adapterVersion: "9", runtimeIdentity: "model-a" });
    const first = a.list().find((item) => item.runtimeFingerprint === "model-a" && item.errorClass.startsWith("http"));
    assert.ok(first);
    assert.equal(a.get(first!.id).status, "obsolete");
    const frameworkBody = fs.readFileSync(frameworkIncidentIndex().file, "utf8");
    assert.ok(!frameworkBody.includes(projectA));
    assert.ok(!frameworkBody.includes("hidden"));
    fs.rmSync(projectA, { recursive: true, force: true });
    fs.rmSync(projectB, { recursive: true, force: true });
  } finally {
    if (prev === undefined) delete process.env.CLASP_HOME;
    else process.env.CLASP_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function repairBookkeeping(): Promise<void> {
  const root = tmp("clasp-improve-");
  const incidents = new IncidentIndex(root);
  const captured = incidents.capture({ runId: "r", operation: "tool:restart", runtimeFingerprint: "rt", error: "down" });
  const throwing = new IncidentIndex(root);
  throwing.observeAttempt = () => { throw new Error("index damaged"); };
  const store = new ImprovementStore(root, { incidents: throwing });
  const build = readBuildProvenance();
  assert.ok(build, "build provenance required");
  const host: ImprovementHost = {
    prepare: async () => ({ target: "svc" }),
    execute: async () => ({ ok: true, detail: "restarted" }),
  };
  const proposed = await new ImprovementStore(root, { incidents }).propose({
    incidentId: captured.id,
    title: "restart",
    observedFacts: ["service down"],
    hypotheses: ["lease stale"],
    unknowns: ["cause"],
    evidenceRefs: captured.evidenceRefs,
    affectedModules: [build!.modules[0].path],
    expectedCapabilityDelta: "service returns",
    validationStrategy: "observe",
    compatibility: "same runtime",
    rollback: "stop",
    action: { kind: "integration-restart", id: "svc" },
  }, "r", host);
  const applied = await store.apply(proposed.proposal.id, proposed.proposal.contentHash, "r", host, async () => true);
  assert.equal(applied.executionOutcome, "succeeded");
  assert.equal(applied.recordingOutcome, "needs-repair");
  assert.equal(applied.state, "applied-unverified");
  const again = store.get(proposed.proposal.id);
  assert.equal(again.executionOutcome, "succeeded");
  const throwingLedger = new ImprovementStore(root, { incidents });
  const proposed2 = await throwingLedger.propose({
    incidentId: captured.id, title: "reconnect", observedFacts: ["mcp down"], hypotheses: [], unknowns: ["x"],
    evidenceRefs: captured.evidenceRefs, affectedModules: [build!.modules[0].path],
    expectedCapabilityDelta: "mcp up", validationStrategy: "observe", compatibility: "same", rollback: "none",
    action: { kind: "mcp-reconnect", id: "mcp" },
  }, "r2", host);
  const originalAppend = RunLedger.prototype.append;
  RunLedger.prototype.append = function (kind, data) {
    if (kind === "improvement.result") throw new Error("ledger write failed");
    return originalAppend.call(this, kind, data);
  };
  try {
    const recorded = await throwingLedger.apply(proposed2.proposal.id, proposed2.proposal.contentHash, "r2", host, async () => true);
    assert.equal(recorded.executionOutcome, "succeeded");
    assert.equal(recorded.recordingOutcome, "needs-repair");
  } finally {
    RunLedger.prototype.append = originalAppend;
  }
  const boomHost: ImprovementHost = { prepare: async () => ({ target: "svc" }), execute: async () => { throw new Error("execute exploded"); } };
  const proposed3 = await new ImprovementStore(root, { incidents }).propose({
    incidentId: captured.id, title: "failing", observedFacts: ["x"], hypotheses: [], unknowns: ["y"],
    evidenceRefs: captured.evidenceRefs, affectedModules: [build!.modules[0].path],
    expectedCapabilityDelta: "n", validationStrategy: "o", compatibility: "c", rollback: "r",
    action: { kind: "integration-restart", id: "svc" },
  }, "r3", boomHost);
  await assert.rejects(() => new ImprovementStore(root, { incidents }).apply(proposed3.proposal.id, proposed3.proposal.contentHash, "r3", boomHost, async () => true));
  const uncertain = new ImprovementStore(root).get(proposed3.proposal.id);
  assert.equal(uncertain.executionOutcome, "uncertain");
  await assert.rejects(() => new ImprovementStore(root).apply(proposed3.proposal.id, proposed3.proposal.contentHash, "r3", boomHost, async () => true));
  await assert.rejects(() => new ImprovementStore(root, { incidents }).apply(proposed.proposal.id, "deadbeef", "r", host, async () => true));
  const helped = new ImprovementStore(root, { incidents }).outcome(applied.proposal.id, "helped", "it came back");
  assert.equal(incidents.get(captured.id).status, "open");
  assert.equal(helped.outcomes[0].outcome, "helped");
  fs.rmSync(root, { recursive: true, force: true });
}

async function evolveSourceDevelopment(): Promise<void> {
  const root = tmp("clasp-evolve-src-");
  const build = readBuildProvenance();
  assert.ok(build, "build provenance required");
  const modulePath = build!.modules.find((item) => item.path.replace(/\\/g, "/").endsWith("memory/retrieval-service.ts"))?.path
    || build!.modules[0].path;
  let executed = 0;
  const host: ImprovementHost = {
    prepare: async (action) => ({
      kind: action.kind,
      patchCount: action.kind === "source-development" ? action.patches?.length || 0 : 0,
    }),
    execute: async () => {
      executed += 1;
      return { ok: true, detail: "fixture execute; install files were not written" };
    },
  };
  const facts = "Lexical retrieval already builds a candidate pool before semantic fusion in retrieval-service.";
  const delta = "Receipts should name the indexer-then-fusion stage without changing rank math.";
  await assert.rejects(
    () => new ImprovementStore(root).propose({
      title: "too thin",
      observedFacts: ["short"],
      hypotheses: [],
      unknowns: ["x"],
      affectedModules: [modulePath],
      expectedCapabilityDelta: "short",
      validationStrategy: "tsc",
      compatibility: "same",
      rollback: "git",
      action: { kind: "source-development", brief: "add receipt labels" },
    }, "r", host),
    /full explanation|substantive|evidenceRefs/,
  );
  const patched = await new ImprovementStore(root).propose({
    title: "label retrieval stages",
    observedFacts: [facts],
    hypotheses: ["fusion already exists"],
    unknowns: ["whether receipts are shown to the model"],
    affectedModules: [modulePath],
    expectedCapabilityDelta: delta,
    validationStrategy: "read memory_read output",
    compatibility: "no ranking change",
    rollback: "revert the receipt fields",
    action: {
      kind: "source-development",
      brief: "Name lexical-indexer then routed fusion on retrieval receipts.",
      patches: [{
        path: modulePath,
        expectedSha256: "a".repeat(64),
        oldText: "unique-old",
        newText: "unique-new",
      }],
    },
  }, "r", host);
  assert.equal(patched.state, "proposed");
  assert.ok(patched.proposal.incidentId);
  assert.equal(patched.proposal.action.kind, "source-development");
  await assert.rejects(
    () => new ImprovementStore(root).apply(patched.proposal.id, patched.proposal.contentHash, "r", host, async () => false),
    /not approved/,
  );
  assert.equal(executed, 0);
  const applied = await new ImprovementStore(root).apply(patched.proposal.id, patched.proposal.contentHash, "r", host, async () => true);
  assert.equal(applied.state, "applied-unverified");
  assert.equal(executed, 1);
  const incidents = new IncidentIndex(root);
  const captured = incidents.capture({ runId: "r2", operation: "evolve:brief", runtimeFingerprint: "rt", error: "needs a checkout" });
  const brief = await new ImprovementStore(root, { incidents }).propose({
    incidentId: captured.id,
    title: "checkout brief",
    observedFacts: [facts],
    hypotheses: [],
    unknowns: ["owner of a larger change"],
    evidenceRefs: captured.evidenceRefs,
    affectedModules: [modulePath],
    expectedCapabilityDelta: delta,
    validationStrategy: "compile after a checkout",
    compatibility: "same runtime",
    rollback: "leave source untouched",
    action: { kind: "source-development", brief: "Describe a larger change that needs a separately authorized checkout." },
  }, "r2", host);
  const required = await new ImprovementStore(root, { incidents }).apply(
    brief.proposal.id,
    brief.proposal.contentHash,
    "r2",
    host,
    async () => true,
  );
  assert.equal(required.state, "development-required");
  assert.equal(executed, 1);
  fs.rmSync(root, { recursive: true, force: true });
}

export async function runGapClosureChecks(check: CheckFn): Promise<void> {
  const checks: Array<[string, () => void | Promise<void>]> = [
    ["tool schema validation", toolSchemaValidation],
    ["completion evidence admissibility", completionEvidence],
    ["capability activation transaction", capabilityTransaction],
    ["run ledger integrity", ledgerIntegrity],
    ["ingest phase durability", ingestPhaseDurability],
    ["canonical reasoning config", canonicalReasoning],
    ["runtime capability facts", runtimeCapabilityFacts],
    ["prompt provenance", promptProvenance],
    ["corpus-wide retrieval", corpusRetrieval],
    ["demonstrated reconstruction", demonstratedReconstruction],
    ["incident continuity", incidentContinuity],
    ["repair bookkeeping separation", repairBookkeeping],
    ["evolve source-development gate", evolveSourceDevelopment],
  ];
  for (const [name, fn] of checks) {
    try {
      await fn();
      // Each group asserts with node `assert`, which throws on the first
      // failure, so "it returned" is the outcome this named check reports. Say
      // that in the report instead of passing an unconditional `true` that a
      // reader has to reverse-engineer from the catch below.
      check(name, true, "no assertion in this group threw (node assert throws on the first failure)");
    } catch (error) {
      check(name, false, error instanceof Error ? error.message : String(error));
    }
  }
}

// CLI entry, mirroring contract-check.ts. Without it this module exported the runner
// and nothing else, so `node dist/scripts/gap-closure-checks.js` printed nothing,
// ran nothing, and exited 0 — a gate that reported success while doing no work.
if (require.main === module) {
  let failed = 0;
  let total = 0;
  const check: CheckFn = (name, ok, detail) => {
    total += 1;
    if (ok) {
      process.stdout.write(`PASS  ${name}\n`);
      return;
    }
    failed += 1;
    process.stdout.write(`FAIL  ${name}${detail ? `  [${String(detail).slice(0, 200)}]` : ""}\n`);
  };
  runGapClosureChecks(check)
    .then(() => {
      process.stdout.write(`${total - failed}/${total} gap-closure checks passed\n`);
      if (failed) process.exitCode = 1;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
