// Structured / grammar-constrained output — mechanical, per-provider checks.
//
// WHAT THIS PINS
//   1. The capability table is explicit and is consulted in BOTH directions: the
//      field IS placed in the request body when the provider/model/endpoint
//      supports it, and is ABSENT when it does not. The absence half is the one
//      that matters operationally: sending a parameter a model does not accept is
//      an HTTP 400 that breaks the run (that is the defect the `reasoning_effort`
//      endpoint gate was added for), so every "unsupported" row is asserted by
//      reading the captured request, not by trusting the resolver.
//   2. A generic custom endpoint gets today's behaviour BYTE-FOR-BYTE: the
//      same request with and without the constraint request must serialise equal.
//   3. Every harness JSON sub-task that was routed through the shared helper
//      reports whether a constraint was actually applied, or why not — and the
//      request receipt carries the same line.
//   4. A provider that IGNORES the constraint still parses and validates exactly
//      as before: the malformed-reply paths (boundary judge refusal, quality-judge
//      heuristic fallback, verifier repair-then-unverified) are unchanged.
//   5. The shared helper never throws because a provider is unsupported.
//
// Everything runs offline against a stubbed `fetch`; no network, no keys.
//
// The parameter type is declared here on purpose: this file is run standalone by
// `prototype/run-structured-output-check.cjs`, so it must not import from smoke4.

import type {
  ChatMessage,
  ChatOpts,
  ChatResult,
  Provider,
  ToolSpec,
} from "../core/providers/types";
import {
  STRUCTURED_OUTPUT_TABLE,
  checkStrictJsonSchema,
  chatJsonTask,
  decideJsonEnvelope,
  decideStrictTools,
  describeConstraint,
  isOfficialEndpoint,
  resolveStructuredOutput,
  withStrictObjects,
} from "../core/providers/structured";

/** The suite's collector shape, declared locally. */
type CheckFn = (name: string, ok?: boolean, detail?: string) => void;

// ---------------------------------------------------------------------------
// fixtures + helpers
// ---------------------------------------------------------------------------

const MESSAGES: ChatMessage[] = [
  { role: "system", content: "You are CLASP." },
  { role: "user", content: "Read the README." },
];

/** All properties required ⇒ inside the strict subset. */
const ELIGIBLE_TOOL: ToolSpec = {
  name: "read_file",
  description: "Read a file from the workspace.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Workspace-relative path" } },
    required: ["path"],
  },
};

/** `limit` is optional ⇒ NOT inside the strict subset (rewriting `required` would
 *  change what the model must supply, so the schema is left alone). */
const OPTIONAL_ARG_TOOL: ToolSpec = {
  name: "search_files",
  description: "Search the workspace.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" }, limit: { type: "integer" } },
    required: ["query"],
  },
};

/** `pattern` is outside the allowlist ⇒ NOT inside the strict subset. */
const KEYWORD_TOOL: ToolSpec = {
  name: "grep_files",
  description: "Grep the workspace.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", pattern: "^\\S+$" } },
    required: ["path"],
  },
};

const SMALL_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: { merge: { type: "boolean" }, reason: { type: "string" } },
  required: ["merge", "reason"],
};

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const json = (value: unknown): string => JSON.stringify(value ?? null);

/** `tools[].function` for the OpenAI-compatible wire shape. */
const wireFunction = (body: Record<string, unknown>, index = 0): Record<string, unknown> =>
  obj(obj(list(body.tools)[index]).function);

interface FetchCapture {
  count: number;
  bodies: Array<Record<string, unknown>>;
  urls: string[];
}

const originalFetch = globalThis.fetch;

function stubFetch(respond: (call: number) => unknown): FetchCapture {
  const capture: FetchCapture = { count: 0, bodies: [], urls: [] };
  globalThis.fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    capture.count += 1;
    capture.urls.push(String(url));
    capture.bodies.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
    const payload = respond(capture.count - 1);
    return {
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      async text() {
        return JSON.stringify(payload);
      },
      async json() {
        return payload;
      },
    } as unknown as Response;
  }) as typeof fetch;
  return capture;
}

function restoreFetch(): void {
  globalThis.fetch = originalFetch;
}

const openAiReply = (text: string): unknown => ({
  choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

const anthropicReply = (text: string): unknown => ({
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 5 },
});

const geminiReply = (text: string): unknown => ({
  candidates: [{ content: { role: "model", parts: [{ text }] } }, ],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
});

async function attempt<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Capture the body a provider builds for one call. */
async function captureBody(
  respond: (call: number) => unknown,
  provider: Provider,
  tools: ToolSpec[],
  opts: ChatOpts,
): Promise<{ body: Record<string, unknown>; result: ChatResult | null; error: string }> {
  const capture = stubFetch(respond);
  try {
    const outcome = await attempt(() => provider.chat(MESSAGES, tools, opts));
    return {
      body: capture.bodies[0] ?? {},
      result: outcome.ok ? outcome.value : null,
      error: outcome.ok ? "" : outcome.error,
    };
  } finally {
    restoreFetch();
  }
}

// ---------------------------------------------------------------------------
// the check group
// ---------------------------------------------------------------------------

export async function runStructuredOutputCheck(
  checkFn: (name: string, ok?: boolean, detail?: string) => void,
): Promise<void> {
  const check = checkFn;
  const { OpenAIProvider } = await import("../core/providers/openai");
  const { DeepSeekProvider } = await import("../core/providers/deepseek");
  const { GeminiProvider } = await import("../core/providers/gemini");
  const { AnthropicProvider } = await import("../core/providers/anthropic");
  const { withRuntimeContract } = await import("../core/providers/runtime");
  const { createProviderBoundaryJudge } = await import("../core/memory/segment-judge");
  const { judgeStandardQuality } = await import("../core/context/quality-judge");
  const { createTaskRunContract, judgeTaskCompletion, fallbackTaskRunContract } =
    await import("../core/agent/task-controller");
  const { maybeCompact } = await import("../core/agent/compaction");

  const openai = (model: string, extra: Record<string, unknown> = {}): Provider =>
    new OpenAIProvider({ provider: "openai", apiKey: "k", model, maxTokens: 4096, ...extra } as never);
  const deepseek = (model: string, extra: Record<string, unknown> = {}): Provider =>
    new DeepSeekProvider({ provider: "deepseek", apiKey: "k", model, maxTokens: 4096, ...extra } as never);
  const gemini = (model: string, extra: Record<string, unknown> = {}): Provider =>
    new GeminiProvider({ provider: "gemini", apiKey: "k", model, maxTokens: 4096, ...extra } as never);
  const anthropic = (model: string, extra: Record<string, unknown> = {}): Provider =>
    new AnthropicProvider({ provider: "anthropic", apiKey: "k", model, maxTokens: 4096, ...extra } as never);

  // ---------------------------------------------------------------- the table
  check(
    "the capability table is explicit: every row names its family, models, both mechanisms and a documented reason",
    STRUCTURED_OUTPUT_TABLE.length >= 7 &&
      STRUCTURED_OUTPUT_TABLE.every((row) =>
        ["openai", "deepseek", "gemini", "anthropic"].includes(row.family) &&
        row.models.length > 0 &&
        row.models.every((re) => re instanceof RegExp) &&
        ["strict", "none"].includes(row.tools) &&
        ["json_schema", "json_object", "none"].includes(row.json) &&
        row.note.length > 40 &&
        row.pattern.length > 0) &&
      new Set(STRUCTURED_OUTPUT_TABLE.map((row) => row.family)).size === 4,
    `${STRUCTURED_OUTPUT_TABLE.length} rows: ` +
      STRUCTURED_OUTPUT_TABLE.map((row) => `${row.family}·${row.tools}·${row.json}`).join(" | "),
  );

  const toolExpectations: Array<[string, string, boolean]> = [
    ["openai", "gpt-4o", true],
    ["openai", "gpt-4o-2024-08-06", true],
    ["openai", "gpt-4o-mini", true],
    ["openai", "gpt-4.1-mini", true],
    ["openai", "gpt-5.2", true],
    ["openai", "o3", true],
    ["openai", "o1-mini", false],
    ["openai", "o1-preview", false],
    ["openai", "gpt-4-turbo", false],
    ["openai", "gpt-4o-2024-05-13", false],
    ["openai", "ft:gpt-4o:acme::abc123", false],
    ["openai", "", false],
    ["deepseek", "deepseek-chat", false],
    ["deepseek", "deepseek-reasoner", false],
    ["deepseek", "deepseek-v4-flash", false],
    ["gemini", "gemini-2.5-flash", false],
    ["gemini", "gemini-3-flash", false],
    ["gemini", "gemini-test", false],
    ["anthropic", "claude-sonnet-5", false],
    ["anthropic", "claude-sonnet-4-5", false],
    ["llamacpp", "any-model.gguf", false],
  ];
  const toolRows = toolExpectations.map(([provider, model, expected]) => ({
    provider,
    model,
    expected,
    actual: resolveStructuredOutput({ provider, model }).toolStrict,
  }));
  check(
    "tool-schema strictness resolves per provider/model, and a model with no table row is unsupported",
    toolRows.every((row) => row.actual === row.expected),
    json(toolRows.filter((row) => row.actual !== row.expected)),
  );

  const envelopeExpectations: Array<[string, string, string]> = [
    ["openai", "gpt-4o", "json_schema"],
    ["openai", "gpt-5.2", "json_schema"],
    ["openai", "gpt-4-turbo", "json_object"],
    ["openai", "gpt-3.5-turbo-0125", "json_object"],
    ["openai", "o1-preview", "none"],
    ["openai", "o1-mini", "none"],
    ["openai", "unknown-model", "none"],
    ["deepseek", "deepseek-chat", "json_object"],
    ["deepseek", "deepseek-v4-pro", "json_object"],
    ["deepseek", "deepseek-reasoner", "none"],
    ["deepseek", "unknown-model", "none"],
    ["gemini", "gemini-2.5-flash", "json_schema"],
    ["gemini", "gemini-3-flash", "json_schema"],
    ["gemini", "gemini-1.0-pro", "none"],
    ["gemini", "gemini-test", "none"],
    ["anthropic", "claude-sonnet-5", "none"],
    ["llamacpp", "any-model.gguf", "json_schema"],
  ];
  const envelopeRows = envelopeExpectations.map(([provider, model, expected]) => ({
    provider,
    model,
    expected,
    actual: resolveStructuredOutput({ provider, model }).json,
  }));
  check(
    "the JSON envelope tier resolves per provider/model, and a model with no table row is unsupported",
    envelopeRows.every((row) => row.actual === row.expected),
    json(envelopeRows.filter((row) => row.actual !== row.expected)),
  );

  const endpointRows: Array<[string, string | undefined, boolean]> = [
    ["openai", "https://api.openai.com/v1", true],
    ["openai", "https://api.openai.com", true],
    ["openai", undefined, true],
    ["openai", "http://127.0.0.1:8080/v1", false],
    ["openai", "https://openrouter.ai/api/v1", false],
    ["deepseek", "https://api.deepseek.com", true],
    ["deepseek", undefined, true],
    ["deepseek", "https://api.openai.com/v1", false],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta", true],
    ["gemini", "http://127.0.0.1:9999/v1beta", false],
    ["anthropic", "https://api.anthropic.com", true],
    ["anthropic", "https://relay.example.com", false],
  ];
  const endpointMismatch = endpointRows.filter(
    ([provider, baseUrl, expected]) => isOfficialEndpoint(provider, baseUrl) !== expected,
  );
  const customResolution = resolveStructuredOutput({
    provider: "openai",
    model: "gpt-4o",
    customEndpoint: true,
  });
  check(
    "the endpoint gate is one idiom: only the provider's own API host may receive a structured-output field",
    endpointMismatch.length === 0 &&
      customResolution.toolStrict === false &&
      customResolution.json === "none" &&
      /custom endpoint/.test(customResolution.jsonReason),
    json({ endpointMismatch, custom: customResolution.jsonReason }),
  );

  // ------------------------------------------------------- the strict subset
  const refuses = [
    { label: "optional property", schema: OPTIONAL_ARG_TOOL.parameters },
    {
      label: "unknown keyword",
      schema: { type: "object", properties: { path: { type: "string", pattern: "^a$" } }, required: ["path"] },
    },
    { label: "oneOf", schema: { type: "object", properties: { a: { oneOf: [{ type: "string" }] } }, required: ["a"] } },
    { label: "non-object root", schema: { type: "string" } },
    { label: "open additionalProperties", schema: { type: "object", additionalProperties: true, properties: { a: { type: "string" } }, required: ["a"] } },
  ];
  const strictRefusals = refuses.map((row) => ({ label: row.label, check: checkStrictJsonSchema(row.schema) }));
  check(
    "the strict subset refuses a schema it cannot send instead of leaking a keyword the provider rejects",
    strictRefusals.every((row) => !row.check.ok && row.check.blocker.length > 0),
    json(strictRefusals.map((row) => `${row.label}: ${row.check.blocker}`)),
  );

  const beforeStrictCopy = json(ELIGIBLE_TOOL.parameters);
  const strictCopy = withStrictObjects(ELIGIBLE_TOOL.parameters);
  const nestedOwner = {
    type: "object",
    properties: { inner: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } },
    required: ["inner"],
  };
  const nestedCopy = withStrictObjects(nestedOwner);
  check(
    "shaping a schema for strict mode never mutates the tool schema it was copied from",
    json(ELIGIBLE_TOOL.parameters) === beforeStrictCopy &&
      json(nestedOwner.properties ? (nestedOwner.properties as never) : {}) ===
        json({ inner: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } }) &&
      strictCopy.additionalProperties === false &&
      obj(nestedCopy.properties).inner !== undefined &&
      obj(obj(nestedCopy.properties).inner).additionalProperties === false,
    json({ strictCopy, nestedOwned: json(nestedOwner) }),
  );

  // -------------------------------------------------------------- openai wire
  const openaiStrict = await captureBody(
    () => openAiReply('{"path":"README.md"}'),
    openai("gpt-4o"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096 },
  );
  check(
    "openai gpt-4o: an eligible tool schema is sent with strict:true and additionalProperties:false",
    openaiStrict.error === "" &&
      wireFunction(openaiStrict.body).strict === true &&
      obj(wireFunction(openaiStrict.body).parameters).additionalProperties === false &&
      obj(obj(wireFunction(openaiStrict.body).parameters).properties).path !== undefined,
    json({ error: openaiStrict.error, fn: wireFunction(openaiStrict.body) }),
  );

  const openaiMixed = await captureBody(
    () => openAiReply("ok"),
    openai("gpt-4o"),
    [ELIGIBLE_TOOL, OPTIONAL_ARG_TOOL, KEYWORD_TOOL],
    { maxTokens: 4096 },
  );
  const mixedSecond = wireFunction(openaiMixed.body, 1);
  const mixedThird = wireFunction(openaiMixed.body, 2);
  check(
    "openai gpt-4o: an ineligible tool schema is sent unchanged — the 400 risk is not taken",
    openaiMixed.error === "" &&
      !("strict" in mixedSecond) &&
      json(mixedSecond.parameters) === json(OPTIONAL_ARG_TOOL.parameters) &&
      !("strict" in mixedThird) &&
      json(mixedThird.parameters) === json(KEYWORD_TOOL.parameters) &&
      wireFunction(openaiMixed.body, 0).strict === true,
    json({ second: mixedSecond, third: mixedThird }),
  );

  const mixedReport = openaiMixed.result?.structured;
  check(
    "openai gpt-4o: a main tool-calling request reports which tools were made strict and why the rest were not",
    !!mixedReport &&
      mixedReport.applied === true &&
      json(mixedReport.strictTools) === json(["read_file"]) &&
      json(mixedReport.toolFields) === json(["tools[].function.strict"]) &&
      /1\/3 tool schemas were sent strict/.test(mixedReport.toolReason) &&
      /search_files/.test(mixedReport.toolReason) &&
      /grep_files/.test(mixedReport.toolReason) &&
      mixedReport.envelope === "none" &&
      mixedReport.envelopeReason.length > 0 &&
      /strict tool schemas/.test(describeConstraint(mixedReport)),
    json(mixedReport ?? null),
  );

  const openaiEnvelope = await captureBody(
    () => openAiReply('{"merge":true,"reason":"one cue"}'),
    openai("gpt-4o"),
    [],
    { maxTokens: 400, structured: { name: "boundary_judge", schema: SMALL_SCHEMA } },
  );
  const envelopeFormat = obj(openaiEnvelope.body.response_format);
  const envelopeSchema = obj(envelopeFormat.json_schema);
  check(
    "openai gpt-4o: a JSON sub-task schema reaches response_format as a strict json_schema",
    openaiEnvelope.error === "" &&
      envelopeFormat.type === "json_schema" &&
      envelopeSchema.strict === true &&
      envelopeSchema.name === "boundary_judge" &&
      obj(envelopeSchema.schema).additionalProperties === false &&
      json(obj(obj(envelopeSchema.schema).properties).merge) === json({ type: "boolean" }),
    json({ error: openaiEnvelope.error, response_format: openaiEnvelope.body.response_format }),
  );

  const openaiReport = openaiEnvelope.result?.structured;
  check(
    "openai gpt-4o: the result names the exact fields that constrained it, and only those",
    !!openaiReport &&
      openaiReport.applied === true &&
      openaiReport.envelope === "json_schema" &&
      json(openaiReport.envelopeFields) === json(["response_format"]) &&
      json(openaiReport.strictTools) === json([]) &&
      openaiReport.task === "boundary_judge" &&
      /applied/.test(describeConstraint(openaiReport)),
    json(openaiReport ?? null),
  );

  const openaiJsonMode = await captureBody(
    () => openAiReply("{}"),
    openai("gpt-4-turbo"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "quality_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "openai gpt-4-turbo: a JSON-mode-only model gets response_format json_object and never a strict tool schema",
    openaiJsonMode.error === "" &&
      json(openaiJsonMode.body.response_format) === json({ type: "json_object" }) &&
      !("strict" in wireFunction(openaiJsonMode.body)) &&
      openaiJsonMode.result?.structured?.envelope === "json_object",
    json({ error: openaiJsonMode.error, response_format: openaiJsonMode.body.response_format, fn: wireFunction(openaiJsonMode.body) }),
  );

  const openaiO1 = await captureBody(
    () => openAiReply("{}"),
    openai("o1-preview"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "quality_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "openai o1-preview: neither field is sent, because that snapshot rejects them",
    openaiO1.error === "" &&
      !("response_format" in openaiO1.body) &&
      !("strict" in wireFunction(openaiO1.body)) &&
      openaiO1.result?.structured?.applied === false &&
      /o1-preview/.test(openaiO1.result?.structured?.envelopeReason || ""),
    json({ error: openaiO1.error, structured: openaiO1.result?.structured ?? null }),
  );

  const openaiUnknown = await captureBody(
    () => openAiReply("{}"),
    openai("my-local-finetune"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "quality_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "openai unknown model: neither field is sent and the report says which model lacked support",
    openaiUnknown.error === "" &&
      !("response_format" in openaiUnknown.body) &&
      !("strict" in wireFunction(openaiUnknown.body)) &&
      openaiUnknown.result?.structured?.applied === false &&
      /my-local-finetune/.test(openaiUnknown.result?.structured?.envelopeReason || ""),
    json({ error: openaiUnknown.error, structured: openaiUnknown.result?.structured ?? null }),
  );

  const customPlain = await captureBody(
    () => openAiReply("{}"),
    openai("gpt-4o", { baseUrl: "http://127.0.0.1:8080/v1" }),
    [ELIGIBLE_TOOL, OPTIONAL_ARG_TOOL],
    { maxTokens: 4096 },
  );
  const customRequested = await captureBody(
    () => openAiReply("{}"),
    openai("gpt-4o", { baseUrl: "http://127.0.0.1:8080/v1" }),
    [ELIGIBLE_TOOL, OPTIONAL_ARG_TOOL],
    { maxTokens: 4096, structured: { name: "boundary_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "openai custom endpoint: the request is byte-for-byte what it is today, with or without a constraint request",
    customPlain.error === "" &&
      customRequested.error === "" &&
      json(customPlain.body) === json(customRequested.body) &&
      !("response_format" in customRequested.body) &&
      !("strict" in wireFunction(customRequested.body)) &&
      customRequested.result?.structured?.applied === false &&
      /custom endpoint/.test(customRequested.result?.structured?.envelopeReason || ""),
    json({ requested: customRequested.result?.structured ?? null, delta: json(customPlain.body) === json(customRequested.body) }),
  );

  const llamaPlain = await captureBody(
    () => openAiReply("{}"),
    new OpenAIProvider(
      { provider: "openai", apiKey: "k", model: "local-qwen.gguf", baseUrl: "http://127.0.0.1:8123/v1", maxTokens: 4096 } as never,
      "llamacpp",
    ),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096 },
  );
  const llamaRequested = await captureBody(
    () => openAiReply("{}"),
    new OpenAIProvider(
      { provider: "openai", apiKey: "k", model: "local-qwen.gguf", baseUrl: "http://127.0.0.1:8123/v1", maxTokens: 4096 } as never,
      "llamacpp",
    ),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "boundary_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "managed llamacpp: the documented schema envelope is sent and prompt caching stays enabled",
    llamaPlain.error === "" &&
      llamaRequested.error === "" &&
      llamaPlain.body.cache_prompt === true &&
      llamaRequested.body.cache_prompt === true &&
      obj(llamaRequested.body.response_format).type === "json_object" &&
      json(obj(llamaRequested.body.response_format).schema) === json(SMALL_SCHEMA) &&
      !("response_format" in llamaPlain.body) &&
      !("strict" in wireFunction(llamaRequested.body)),
    json({ cachePrompt: llamaPlain.body.cache_prompt, delta: json(llamaPlain.body) === json(llamaRequested.body) }),
  );

  // ------------------------------------------------------------ deepseek wire
  const dsChat = await captureBody(
    () => ({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }], usage: {} }),
    deepseek("deepseek-chat"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "quality_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "deepseek-chat: JSON Output is requested via response_format json_object and tool schemas are untouched",
    dsChat.error === "" &&
      json(dsChat.body.response_format) === json({ type: "json_object" }) &&
      !("strict" in wireFunction(dsChat.body)) &&
      json(wireFunction(dsChat.body).parameters) === json(ELIGIBLE_TOOL.parameters) &&
      dsChat.result?.structured?.envelope === "json_object" &&
      json(dsChat.result?.structured?.envelopeFields) === json(["response_format"]),
    json({ error: dsChat.error, response_format: dsChat.body.response_format, fn: wireFunction(dsChat.body) }),
  );

  const dsReasoner = await captureBody(
    () => ({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }], usage: {} }),
    deepseek("deepseek-reasoner"),
    [],
    { maxTokens: 4096, structured: { name: "quality_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "deepseek-reasoner: response_format is NOT sent, because its JSON Output support is undeclared",
    dsReasoner.error === "" &&
      !("response_format" in dsReasoner.body) &&
      dsReasoner.result?.structured?.applied === false &&
      /deepseek-reasoner/.test(dsReasoner.result?.structured?.envelopeReason || ""),
    json({ error: dsReasoner.error, keys: Object.keys(dsReasoner.body), structured: dsReasoner.result?.structured ?? null }),
  );

  const dsGatewayPlain = await captureBody(
    () => ({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }], usage: {} }),
    deepseek("deepseek-chat", { baseUrl: "https://gateway.example.com/v1" }),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096 },
  );
  const dsGatewayRequested = await captureBody(
    () => ({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }], usage: {} }),
    deepseek("deepseek-chat", { baseUrl: "https://gateway.example.com/v1" }),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "quality_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "deepseek behind a gateway: the request stays byte-for-byte what it is today",
    dsGatewayPlain.error === "" &&
      dsGatewayRequested.error === "" &&
      json(dsGatewayPlain.body) === json(dsGatewayRequested.body) &&
      !("response_format" in dsGatewayRequested.body) &&
      dsGatewayRequested.result?.structured?.applied === false,
    json({ delta: json(dsGatewayPlain.body) === json(dsGatewayRequested.body) }),
  );

  // -------------------------------------------------------------- gemini wire
  const gemEnvelope = await captureBody(
    () => geminiReply('{"merge":true,"reason":"one cue"}'),
    gemini("gemini-2.5-flash"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "boundary_judge", schema: SMALL_SCHEMA } },
  );
  const generationConfig = obj(gemEnvelope.body.generationConfig);
  check(
    "gemini-2.5-flash: the JSON sub-task is constrained with responseMimeType + responseSchema",
    gemEnvelope.error === "" &&
      generationConfig.responseMimeType === "application/json" &&
      obj(generationConfig.responseSchema).type === "object" &&
      obj(obj(generationConfig.responseSchema).properties).merge !== undefined &&
      gemEnvelope.result?.structured?.envelope === "json_schema" &&
      json(gemEnvelope.result?.structured?.envelopeFields) ===
        json(["generationConfig.responseMimeType", "generationConfig.responseSchema"]),
    json({ error: gemEnvelope.error, generationConfig, structured: gemEnvelope.result?.structured ?? null }),
  );

  const gemTools = obj(list(obj(list(gemEnvelope.body.tools)[0]).functionDeclarations)[0]);
  check(
    "gemini: functionDeclarations keep today's shape — no strict flag and no leaked JSON-Schema keyword",
    gemEnvelope.error === "" &&
      !("strict" in gemTools) &&
      json(gemTools.parameters) === json({ type: "object", properties: { path: { type: "string", description: "Workspace-relative path" } }, required: ["path"] }),
    json({ error: gemEnvelope.error, declaration: gemTools }),
  );

  const gemUnknown = await captureBody(
    () => geminiReply("{}"),
    gemini("gemini-test"),
    [],
    { maxTokens: 4096, structured: { name: "quality_judge", schema: SMALL_SCHEMA } },
  );
  check(
    "gemini unknown model: no generationConfig constraint is sent",
    gemUnknown.error === "" &&
      obj(gemUnknown.body.generationConfig).responseMimeType === undefined &&
      obj(gemUnknown.body.generationConfig).responseSchema === undefined &&
      gemUnknown.result?.structured?.applied === false &&
      /gemini-test/.test(gemUnknown.result?.structured?.envelopeReason || ""),
    json({ error: gemUnknown.error, generationConfig: gemUnknown.body.generationConfig, structured: gemUnknown.result?.structured ?? null }),
  );

  // ----------------------------------------------------------- anthropic wire
  const anthPlain = await captureBody(
    () => anthropicReply("{}"),
    anthropic("claude-sonnet-5"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096 },
  );
  const anthRequested = await captureBody(
    () => anthropicReply('{"merge":true,"reason":"one cue"}'),
    anthropic("claude-sonnet-5"),
    [ELIGIBLE_TOOL],
    { maxTokens: 4096, structured: { name: "boundary_judge", schema: SMALL_SCHEMA } },
  );
  const anthropicTool = obj(list(anthRequested.body.tools)[0]);
  check(
    "anthropic: no constrained-output field is invented, and the request stays byte-for-byte what it is today",
    anthPlain.error === "" &&
      anthRequested.error === "" &&
      json(anthPlain.body) === json(anthRequested.body) &&
      !("response_format" in anthRequested.body) &&
      !("responseSchema" in anthRequested.body) &&
      !("strict" in anthropicTool) &&
      !("tool_choice" in anthRequested.body),
    json({ delta: json(anthPlain.body) === json(anthRequested.body), keys: Object.keys(anthRequested.body) }),
  );
  check(
    "anthropic: a JSON sub-task is told the constraint was NOT applied, and why",
    anthRequested.result?.structured?.applied === false &&
      anthRequested.result?.structured?.envelope === "none" &&
      /Anthropic Messages API/.test(anthRequested.result?.structured?.envelopeReason || "") &&
      /NOT applied/.test(describeConstraint(anthRequested.result!.structured!)),
    json(anthRequested.result?.structured ?? null),
  );

  // ------------------------------------------------------- sub-task reporting
  // 1. boundary judge
  const judgeCapture = stubFetch(() => openAiReply('{"merge":true,"reason":"one activation contract"}'));
  try {
    const judge = createProviderBoundaryJudge(openai("gpt-4o"));
    const decision = await judge.decide({ left: "LEFT text", right: "RIGHT text", leftHeading: ["A"], rightHeading: ["B"] });
    const judgeBody = judgeCapture.bodies[0] ?? {};
    const judgeFormat = obj(obj(judgeBody.response_format).json_schema);
    check(
      "boundary judge: the answer contract is requested as a provider-side schema on a supporting model",
      obj(judgeBody.response_format).type === "json_schema" &&
        judgeFormat.name === "boundary_judge" &&
        json(obj(obj(judgeFormat.schema).properties).merge) === json({ type: "boolean", description: "true when ONE activation contract needs both units together" }),
      json({ response_format: judgeBody.response_format }),
    );
    check(
      "boundary judge: the judge reports the constraint it actually got",
      judge.constraint.calls === 1 &&
        judge.constraint.constrained === 1 &&
        judge.constraint.mechanism === "json_schema" &&
        json(judge.constraint.fields) === json(["response_format"]) &&
        /1\/1 judge call\(s\) constrained/.test(judge.constraint.summary),
      json(judge.constraint),
    );
    check(
      "boundary judge: the decision itself is unchanged when the constraint IS applied",
      decision.merge === true &&
        decision.reason === "one activation contract" &&
        judge.answered === 1 &&
        judge.failed === 0 &&
        judge.calls === 1,
      json({ decision, answered: judge.answered, failed: judge.failed }),
    );
  } finally {
    restoreFetch();
  }

  const judgeAnthropicCapture = stubFetch(() => anthropicReply('{"merge":false,"reason":"two cues"}'));
  try {
    const judge = createProviderBoundaryJudge(anthropic("claude-sonnet-5"));
    const decision = await judge.decide({ left: "L", right: "R", leftHeading: [], rightHeading: [] });
    check(
      "boundary judge on an unsupported provider: it still judges, and says the reply was not constrained",
      decision.merge === false &&
        decision.reason === "two cues" &&
        judge.constraint.constrained === 0 &&
        judge.constraint.mechanism === "none" &&
        /NOT applied/.test(judge.constraint.summary) &&
        !("response_format" in (judgeAnthropicCapture.bodies[0] ?? {})),
      json({ decision, constraint: judge.constraint }),
    );
  } finally {
    restoreFetch();
  }

  // 2. a provider that ignores the constraint must fail exactly as it did before
  const prose = "I think they probably belong together.";
  let ignoredFormatPresent = false;
  let constrainedDecision: { merge: boolean; reason: string } = { merge: true, reason: "" };
  let constrainedFailed = -1;
  let constrainedAnswered = -1;
  const ignoredCapture = stubFetch(() => openAiReply(prose));
  try {
    const constrainedJudge = createProviderBoundaryJudge(openai("gpt-4o"));
    constrainedDecision = await constrainedJudge.decide({ left: "L", right: "R", leftHeading: [], rightHeading: [] });
    ignoredFormatPresent = obj(ignoredCapture.bodies[0] ?? {}).response_format !== undefined;
    constrainedFailed = constrainedJudge.failed;
    constrainedAnswered = constrainedJudge.answered;
  } finally {
    restoreFetch();
  }
  const plainCapture = stubFetch(() => anthropicReply(prose));
  let plainDecision: { merge: boolean; reason: string } = { merge: true, reason: "" };
  try {
    const plainJudge = createProviderBoundaryJudge(anthropic("claude-sonnet-5"));
    plainDecision = await plainJudge.decide({ left: "L", right: "R", leftHeading: [], rightHeading: [] });
  } finally {
    restoreFetch();
  }
  check(
    "boundary judge: a provider that ignores the constraint fails on exactly the same malformed-reply path",
    ignoredFormatPresent &&
      constrainedDecision.merge === false &&
      /^judge failed: .*structural boundary kept$/.test(constrainedDecision.reason) &&
      json(constrainedDecision) === json(plainDecision) &&
      constrainedFailed === 1 &&
      constrainedAnswered === 0 &&
      !("response_format" in (plainCapture.bodies[0] ?? {})),
    json({ constrained: constrainedDecision, unconstrained: plainDecision, ignoredFormatPresent }),
  );

  // 3. fenced JSON tolerance is unchanged under a constraint
  const fencedCapture = stubFetch(() => openAiReply('```json\n{"merge":true,"reason":"fenced"}\n```'));
  try {
    const judge = createProviderBoundaryJudge(openai("gpt-4o"));
    const decision = await judge.decide({ left: "L", right: "R", leftHeading: [], rightHeading: [] });
    check(
      "boundary judge: fenced JSON is still tolerated when the constraint is applied",
      decision.merge === true && decision.reason === "fenced" && judge.answered === 1 && judge.constraint.constrained === 1,
      json({ decision, constraint: judge.constraint }),
    );
  } finally {
    restoreFetch();
  }

  // 4. quality judge
  const qualityCapture = stubFetch(() =>
    openAiReply('{"ok":false,"issues":[{"code":"thin_bar","message":"no measurable bar","severity":"error"}],"rationale":"thin"}'),
  );
  try {
    const judged = await judgeStandardQuality({ provider: openai("gpt-4o"), mode: "on", content: "x".repeat(200) });
    const qualityBody = qualityCapture.bodies[0] ?? {};
    const qualitySchema = obj(obj(obj(qualityBody.response_format).json_schema).schema);
    check(
      "quality judge: the verdict contract is requested as a provider-side schema",
      obj(qualityBody.response_format).type === "json_schema" &&
        json(obj(qualityBody.response_format).json_schema ? obj(obj(qualityBody.response_format).json_schema).name : null) === json("quality_judge") &&
        json(obj(qualitySchema.properties).ok) === json({ type: "boolean" }),
      json({ response_format: qualityBody.response_format }),
    );
    check(
      "quality judge: the result reports whether its reply was constrained",
      judged.usedModel === true &&
        judged.ok === false &&
        judged.reason === "no measurable bar" &&
        /applied/.test(judged.structuredOutput || ""),
      json(judged),
    );
  } finally {
    restoreFetch();
  }

  const qualityAnthropicCapture = stubFetch(() =>
    anthropicReply('{"ok":true,"issues":[],"rationale":"looks portable"}'),
  );
  try {
    const judged = await judgeStandardQuality({ provider: anthropic("claude-sonnet-5"), mode: "on", content: "x".repeat(200) });
    check(
      "quality judge on an unsupported provider: it still judges, and reports that nothing was constrained",
      judged.usedModel === true &&
        judged.ok === true &&
        /NOT applied/.test(judged.structuredOutput || "") &&
        !("response_format" in (qualityAnthropicCapture.bodies[0] ?? {})),
      json(judged),
    );
  } finally {
    restoreFetch();
  }

  const qualityMalformedCapture = stubFetch(() => openAiReply("sorry, I cannot answer in JSON"));
  try {
    const content = "x".repeat(200);
    const judged = await judgeStandardQuality({ provider: openai("gpt-4o"), mode: "on", content });
    const heuristic = await judgeStandardQuality({ provider: null, mode: "on", content });
    check(
      "quality judge: a malformed reply still falls back to the heuristic exactly as before",
      judged.usedModel === false &&
        judged.ok === heuristic.ok &&
        judged.rationale === heuristic.rationale &&
        (qualityMalformedCapture.bodies[0] ?? {}).response_format !== undefined &&
        /applied/.test(judged.structuredOutput || ""),
      json({ judged, heuristic }),
    );
  } finally {
    restoreFetch();
  }

  // 5. completion verdict
  const verdictPayload = '{"pass":true,"unmet":[],"unsupportedClaims":[],"nextAction":"","rationale":"all criteria met with evidence","criteria":[{"id":"C1","status":"met","evidenceIds":[],"rationale":"observed"}]}';
  const verdictCapture = stubFetch(() => openAiReply(verdictPayload));
  try {
    const contract = fallbackTaskRunContract("Rename the greeting heading.");
    const verdict = await judgeTaskCompletion({
      provider: openai("gpt-4o"),
      task: contract.originalTask,
      contract,
      evidence: [],
      summary: "Renamed the greeting heading.",
      effort: "compact",
    });
    const verdictBody = verdictCapture.bodies[0] ?? {};
    const verdictSchema = obj(obj(obj(verdictBody.response_format).json_schema).schema);
    const criteriaSchema = obj(obj(verdictSchema.properties).criteria);
    const itemSchema = obj(criteriaSchema.items);
    check(
      "completion verdict: the verifier schema carries the contract's own criterion ids and statuses",
      obj(verdictBody.response_format).type === "json_schema" &&
        json(obj(itemSchema.properties).id) === json({ type: "string", enum: ["C1"] }) &&
        json(obj(itemSchema.properties).status) === json({ type: "string", enum: ["met", "unmet", "contradicted", "blocked", "unverified"] }) &&
        json(itemSchema.required) === json(["id", "status", "evidenceIds", "rationale"]),
      json({ response_format: verdictBody.response_format }),
    );
    check(
      "completion verdict: the verdict reports whether its reply was constrained",
      verdict.usedModel === true &&
        verdict.criteria[0]?.status === "met" &&
        /applied/.test(verdict.structuredOutput || ""),
      json({ usedModel: verdict.usedModel, criteria: verdict.criteria, structuredOutput: verdict.structuredOutput }),
    );
  } finally {
    restoreFetch();
  }

  const verdictFallbackCapture = stubFetch(() => anthropicReply(verdictPayload));
  try {
    const contract = fallbackTaskRunContract("Rename the greeting heading.");
    const verdict = await judgeTaskCompletion({
      provider: anthropic("claude-sonnet-5"),
      task: contract.originalTask,
      contract,
      evidence: [],
      summary: "Renamed the greeting heading.",
      effort: "compact",
    });
    check(
      "completion verdict on an unsupported provider: the judgment is unchanged and the report is honest",
      verdict.usedModel === true &&
        verdict.criteria[0]?.status === "met" &&
        /NOT applied/.test(verdict.structuredOutput || "") &&
        !("response_format" in (verdictFallbackCapture.bodies[0] ?? {})),
      json({ usedModel: verdict.usedModel, structuredOutput: verdict.structuredOutput }),
    );
  } finally {
    restoreFetch();
  }

  // 6. task-contract drafting (leaves its report on the request receipt)
  const contractCapture = stubFetch(() =>
    openAiReply(
      JSON.stringify({
        objective: "Rename the greeting heading",
        deliverables: ["The heading reads the new greeting"],
        preserve: [],
        constraints: [],
        exclusions: [],
        sourceReferences: [],
        artifactTargets: [],
        unknowns: [],
        verification: ["The heading text is observed"],
        researchQuestions: [],
        researchNeed: "not_needed",
        researchNeedRationale: "no external gap",
        workspaceDelivery: "required",
        workspaceDeliveryRationale: "the user asked for an edit",
        criteria: [
          {
            kind: "deliverable",
            statement: "The heading reads the new greeting",
            origin: "user",
            required: true,
            evidenceRequired: ["file read"],
            acceptableEvidence: ["code"],
          },
        ],
        finishConditions: ["The heading is observed in the file"],
        blockedConditions: [],
        risk: "low",
        firstMove: "Read the page",
      }),
    ),
  );
  try {
    const wrapped = withRuntimeContract(
      new OpenAIProvider({ provider: "openai", apiKey: "k", model: "gpt-4o", maxTokens: 4096 } as never),
      { provider: "openai", apiKey: "k", model: "gpt-4o", maxTokens: 4096 } as never,
    );
    const contract = await createTaskRunContract({
      provider: wrapped,
      task: "Rename the greeting heading.",
      effort: "compact",
    });
    const contractBody = contractCapture.bodies[0] ?? {};
    const receipt = wrapped.lastRequestReceipt?.();
    check(
      "task contract: the drafting envelope is requested as a provider-side schema",
      obj(contractBody.response_format).type === "json_schema" &&
        obj(obj(contractBody.response_format).json_schema).name === "task_contract" &&
        contract?.objective === "Rename the greeting heading",
      json({ response_format: contractBody.response_format, objective: contract?.objective }),
    );
    check(
      "the request receipt carries the structured-output line for a constrained sub-task",
      !!receipt &&
        receipt.assumptions.some((line) => /^Structured output: structured output applied/.test(line)) &&
        receipt.assumptions.some((line) => /task_contract/.test(line)),
      json(receipt?.assumptions ?? null),
    );
  } finally {
    restoreFetch();
  }

  const mainCallCapture = stubFetch(() => openAiReply("Read the README."));
  try {
    const wrapped = withRuntimeContract(
      new OpenAIProvider({ provider: "openai", apiKey: "k", model: "gpt-4o", maxTokens: 4096 } as never),
      { provider: "openai", apiKey: "k", model: "gpt-4o", maxTokens: 4096 } as never,
    );
    await wrapped.chat(MESSAGES, [ELIGIBLE_TOOL], { maxTokens: 4096 });
    const receipt = wrapped.lastRequestReceipt?.();
    check(
      "the request receipt says a main tool-calling request was constrained, and names the field",
      (mainCallCapture.bodies[0] ?? {}).tools !== undefined &&
        !!receipt &&
        receipt.assumptions.some(
          (line) => /^Structured output: structured output applied/.test(line) && /tools\[\]\.function\.strict/.test(line),
        ),
      json(receipt?.assumptions ?? null),
    );
  } finally {
    restoreFetch();
  }

  const contractPlainCapture = stubFetch(() =>
    anthropicReply(
      JSON.stringify({
        objective: "Explain the greeting",
        deliverables: [],
        preserve: [],
        constraints: [],
        exclusions: [],
        sourceReferences: [],
        artifactTargets: [],
        unknowns: [],
        verification: [],
        researchQuestions: [],
        researchNeed: "not_needed",
        researchNeedRationale: "local",
        workspaceDelivery: "not_needed",
        workspaceDeliveryRationale: "an explanation was asked for",
        criteria: [],
        finishConditions: [],
        blockedConditions: [],
        risk: "low",
        firstMove: "Read the page",
      }),
    ),
  );
  try {
    const wrapped = withRuntimeContract(
      new AnthropicProvider({ provider: "anthropic", apiKey: "k", model: "claude-sonnet-5", maxTokens: 4096 } as never),
      { provider: "anthropic", apiKey: "k", model: "claude-sonnet-5", maxTokens: 4096 } as never,
    );
    const contract = await createTaskRunContract({
      provider: wrapped,
      task: "Explain the greeting without editing anything.",
      effort: "compact",
    });
    const receipt = wrapped.lastRequestReceipt?.();
    check(
      "the request receipt says a JSON sub-task was NOT constrained, and why",
      contract?.objective === "Explain the greeting" &&
        !("response_format" in (contractPlainCapture.bodies[0] ?? {})) &&
        !!receipt &&
        receipt.assumptions.some((line) => /^Structured output: structured output NOT applied/.test(line)) &&
        receipt.assumptions.some((line) => /Anthropic Messages API/.test(line)),
      json({ objective: contract?.objective, assumptions: receipt?.assumptions ?? null }),
    );
  } finally {
    restoreFetch();
  }

  // 7. compaction distiller
  const distillCapture = stubFetch(() =>
    openAiReply('{"schemaVersion":"clasp.run-memory.v2","runState":{"currentGoal":"finish the fixture"},"capsules":[],"runExact":[]}'),
  );
  try {
    const history: ChatMessage[] = [
      { role: "user", content: "Finish the fixture." },
      ...Array.from({ length: 40 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? "assistant" : "tool",
        content: `step ${index} observed ${"detail ".repeat(40)}`,
        ...(index % 2 === 0 ? {} : { toolCallId: `call_${index}`, name: "read_file" }),
      })),
    ];
    const compacted = await maybeCompact(history, openai("gpt-4o"), 8_000, ["ship it"], { force: true });
    const distillBody = distillCapture.bodies[0] ?? {};
    check(
      "compaction distiller: the auxiliary call asks for valid JSON and reports exactly that tier",
      compacted.auxiliaryUsed === true &&
        json(distillBody.response_format) === json({ type: "json_object" }) &&
        compacted.runState?.currentGoal === "finish the fixture" &&
        /json_object via response_format/.test(compacted.auxiliaryStructured || ""),
      json({ auxiliaryUsed: compacted.auxiliaryUsed, response_format: distillBody.response_format, auxiliaryStructured: compacted.auxiliaryStructured }),
    );
  } finally {
    restoreFetch();
  }

  const distillUnsupportedCapture = stubFetch(() =>
    anthropicReply('{"schemaVersion":"clasp.run-memory.v2","runState":{"currentGoal":"finish the fixture"},"capsules":[],"runExact":[]}'),
  );
  try {
    const history: ChatMessage[] = [
      { role: "user", content: "Finish the fixture." },
      ...Array.from({ length: 40 }, (_, index): ChatMessage => ({
        role: index % 2 === 0 ? "assistant" : "tool",
        content: `step ${index} observed ${"detail ".repeat(40)}`,
        ...(index % 2 === 0 ? {} : { toolCallId: `call_${index}`, name: "read_file" }),
      })),
    ];
    const compacted = await maybeCompact(history, anthropic("claude-sonnet-5"), 8_000, ["ship it"], { force: true });
    check(
      "compaction distiller: the merge still happens on an unsupported provider, and the line says so",
      compacted.auxiliaryUsed === true &&
        !("response_format" in (distillUnsupportedCapture.bodies[0] ?? {})) &&
        compacted.runState?.currentGoal === "finish the fixture" &&
        /NOT applied/.test(compacted.auxiliaryStructured || ""),
      json({ auxiliaryUsed: compacted.auxiliaryUsed, auxiliaryStructured: compacted.auxiliaryStructured }),
    );
  } finally {
    restoreFetch();
  }

  // ------------------------------------------------------------ helper totality
  const silent: Provider = {
    name: "silent-provider",
    capabilities: () => ({ streaming: false, nativeTools: false, vision: false }),
    estimateTokens: (text: string) => Math.ceil(String(text || "").length / 4),
    chat: async (): Promise<ChatResult> => ({ text: "{}", toolCalls: [], usage: { prompt: 0, completion: 0 } }),
  };
  const headless = { name: "no-chat-provider" } as unknown as Provider;
  const totality = await attempt(async () => {
    const withSilent = await chatJsonTask({
      provider: silent,
      task: { name: "quality_judge", schema: SMALL_SCHEMA },
      messages: MESSAGES,
    });
    const withoutChat = await chatJsonTask({
      provider: headless,
      task: { name: "quality_judge", schema: SMALL_SCHEMA },
      messages: MESSAGES,
    });
    const withoutProvider = await chatJsonTask({
      provider: null,
      task: { name: "quality_judge", schema: SMALL_SCHEMA },
      messages: MESSAGES,
    });
    return { withSilent, withoutChat, withoutProvider };
  });
  check(
    "the shared helper never throws for an unsupported, silent or missing provider — it reports",
    totality.ok &&
      totality.value.withSilent.result?.text === "{}" &&
      totality.value.withSilent.constraint.applied === false &&
      /reported no structured-output outcome/.test(totality.value.withSilent.constraint.envelopeReason) &&
      totality.value.withoutChat.result === null &&
      totality.value.withoutChat.constraint.applied === false &&
      totality.value.withoutProvider.result === null &&
      totality.value.withoutProvider.constraint.applied === false &&
      /no provider is configured/.test(totality.value.withoutProvider.constraint.envelopeReason),
    totality.ok ? json({
      silent: totality.value.withSilent.constraint,
      withoutChat: totality.value.withoutChat.constraint,
      withoutProvider: totality.value.withoutProvider.constraint,
    }) : totality.error,
  );

  const totalResolutions = await attempt(async () => {
    const rows: Array<{ input: { provider: string; model: string; baseUrl?: string; customEndpoint?: boolean } | undefined; expected: string }> = [
      { input: { provider: "", model: "" }, expected: "none" },
      { input: { provider: "unknown-provider", model: "x" }, expected: "none" },
      { input: { provider: "openai", model: "", baseUrl: "" }, expected: "none" },
      { input: { provider: "gemini", model: "gemini-2.5-flash", customEndpoint: false }, expected: "json_schema" },
      { input: { provider: "deepseek", model: "deepseek-chat", customEndpoint: true }, expected: "none" },
      { input: undefined, expected: "none" },
    ];
    return rows.map((row) => {
      const resolution = resolveStructuredOutput(
        row.input as unknown as { provider: string; model: string },
      );
      return {
        expected: row.expected,
        json: resolution.json,
        toolStrict: resolution.toolStrict,
        hasReasons: resolution.toolStrictReason.length > 0 && resolution.jsonReason.length > 0,
      };
    });
  });
  check(
    "resolveStructuredOutput is total: empty, unknown and missing inputs resolve to unsupported with a reason",
    totalResolutions.ok &&
      totalResolutions.value.every((row) => row.hasReasons && row.json === row.expected) &&
      totalResolutions.value.filter((row) => row.expected === "none").every((row) => row.toolStrict === false),
    totalResolutions.ok ? json(totalResolutions.value) : totalResolutions.error,
  );

  // A decision function must also be total for a request with no schema, and it
  // must never claim a field it did not produce.
  const noSchema = decideJsonEnvelope({
    wire: "openai",
    resolution: resolveStructuredOutput({ provider: "openai", model: "gpt-4o" }),
    request: { name: "run_memory_distill" },
  });
  const unsupportedSchema = decideJsonEnvelope({
    wire: "gemini",
    resolution: resolveStructuredOutput({ provider: "gemini", model: "gemini-test" }),
    request: { name: "boundary_judge", schema: SMALL_SCHEMA },
  });
  const ineligibleSchema = decideJsonEnvelope({
    wire: "openai",
    resolution: resolveStructuredOutput({ provider: "openai", model: "gpt-4o" }),
    request: { name: "boundary_judge", schema: refuses[1].schema },
  });
  const unsupportedTools = decideStrictTools([ELIGIBLE_TOOL], resolveStructuredOutput({ provider: "anthropic", model: "claude-sonnet-5" }));
  check(
    "an envelope decision never claims a field it did not build: no schema, unsupported model and ineligible schema all report their tier and reason",
    noSchema.applied === "json_object" &&
      json(noSchema.fields) === json(["response_format"]) &&
      /no schema/.test(noSchema.reason) &&
      unsupportedSchema.applied === "none" &&
      json(unsupportedSchema.fields) === json([]) &&
      /gemini-test/.test(unsupportedSchema.reason) &&
      ineligibleSchema.applied === "json_object" &&
      /outside the strict subset/.test(ineligibleSchema.reason) &&
      unsupportedTools.names.length === 0 &&
      json(unsupportedTools.schemas) === json([null]) &&
      /not supported by anthropic/.test(unsupportedTools.reason),
    json({ noSchema, unsupportedSchema, ineligibleSchema, unsupportedTools }),
  );
}
