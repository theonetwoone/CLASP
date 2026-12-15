// Strict / grammar-constrained output: one documented capability table, one
// request path, one honest report.
//
// WHY THIS EXISTS. The two failure modes that hurt weaker models most are (a) a
// tool call whose arguments are not valid JSON for the declared schema and (b) a
// malformed JSON reply to one of the harness's own small sub-tasks (boundary
// judge, task contract, completion verdict, quality judge, compaction distiller).
// `toolparse.ts` DETECTS (a) by carrying the broken payload as `argumentError`
// for the loop to refuse and retry. Providers can PREVENT both: OpenAI-compatible
// endpoints accept `response_format` and `tools[].function.strict`, Gemini accepts
// `generationConfig.responseMimeType` + `responseSchema`. A prevention that is not
// requested cannot happen, so this module requests it.
//
// WHAT IT REFUSES TO DO. Sending a parameter a model does not accept is an HTTP
// 400 that breaks the run before it starts (that is the defect the endpoint gate
// in `openai.ts` was added for). So:
//   * every field here is capability-gated by an explicit, documented row — never
//     by a keyword guess and never by an optimistic default;
//   * a model id with no row is UNSUPPORTED and degrades to today's behaviour;
//   * generic non-official endpoints are UNSUPPORTED and retain their wire
//     bytes; managed llama-server has its own documented schema contract and
//     a rejection fallback independent of OpenAI model-family names;
//   * the strict JSON-Schema subset is an ALLOWLIST — the same idiom as
//     `sanitizeGeminiSchema` in `gemini.ts`, for the same reason: a schema that
//     leaks one unsupported keyword makes the provider reject the whole request.
//     A schema outside the subset is not "fixed", it is left non-strict;
//   * nothing is ever silently downgraded without a reason string. Every decision
//     comes back as a `StructuredConstraintReport`, mirrored into the request
//     receipt by `runtime.ts`, so a run can never claim a constraint it did not
//     send.
//
// ANTHROPIC IS HONESTLY EMPTY. The Messages API has no `response_format`, no
// `json_schema`, and no strict-tool flag. There is also no `tool_choice` path here:
// the harness's JSON sub-tasks call with an empty tool list, so forcing a synthetic
// tool would change the reply's block type and the parser that reads it. Its row
// therefore reports "none" with that reason instead of inventing a field.

import type {
  ChatMessage,
  ChatOpts,
  ChatResult,
  Provider,
  ToolSpec,
} from "./types";

// ---------------------------------------------------------------------------
// The capability table
// ---------------------------------------------------------------------------

/** Provider families with their own wire shape. */
export type StructuredProviderFamily = "openai" | "deepseek" | "gemini" | "anthropic";

/** Strongest JSON envelope a model accepts. */
export type JsonEnvelopeSupport = "json_schema" | "json_object" | "none";

export interface StructuredOutputRule {
  family: StructuredProviderFamily;
  /** Human-readable family/model pattern this row was written for. */
  pattern: string;
  /** Anchored tests over the configured model id. First matching row wins. */
  models: RegExp[];
  /** `strict` is the tool-schema `strict: true` mechanism; `none` means the
   *  adapter must not add any tool-schema field. */
  tools: "strict" | "none";
  /** Strongest JSON envelope the row accepts. `json_schema` implies `json_object`
   *  is also available (every provider that accepts a schema accepts plain JSON
   *  mode too); `json_object` does NOT imply `json_schema`. */
  json: JsonEnvelopeSupport;
  note: string;
}

/**
 * ORDER MATTERS: first matching row per family wins, so the narrow exclusions are
 * listed before the family patterns they carve out of. A model id that matches no
 * row is unsupported, which is the safe direction — the harness keeps today's
 * behaviour (parse and refuse) instead of risking a 400.
 */
export const STRUCTURED_OUTPUT_TABLE: readonly StructuredOutputRule[] = [
  // ---------------------------------------------------------------- openai
  {
    family: "openai",
    pattern: "o1-preview / o1-mini (dated snapshots included)",
    models: [/^o1-(?:preview|mini)(?:-\d{4}-\d{2}-\d{2})?$/],
    tools: "none",
    json: "none",
    note:
      "These two snapshots predate Structured Outputs and reject response_format; they are listed " +
      "explicitly so they cannot fall through to the o-series row below.",
  },
  {
    family: "openai",
    pattern: "gpt-4o / gpt-4o-2024-08-06+ / gpt-4o-mini / chatgpt-4o-latest / gpt-4.1* / gpt-5* / o1+ / o3* / o4-mini*",
    models: [
      /^gpt-4o$/,
      /^gpt-4o-(?:2024-08-06|2024-11-20|latest)$/,
      /^gpt-4o-mini(?:-\d{4}-\d{2}-\d{2})?$/,
      /^chatgpt-4o-latest$/,
      /^gpt-4\.1(?:-(?:mini|nano))?(?:-\d{4}-\d{2}-\d{2})?$/,
      /^gpt-5(?:\.\d+)?(?:-(?:mini|nano|pro|codex|chat-latest))?(?:-\d{4}-\d{2}-\d{2})?$/,
      /^o1-\d{4}-\d{2}-\d{2}$/,
      /^o[2-9](?:-(?:mini|pro))?(?:-\d{4}-\d{2}-\d{2})?$/,
    ],
    tools: "strict",
    json: "json_schema",
    note:
      "OpenAI Structured Outputs: `response_format.json_schema` with `strict: true`, and " +
      "`tools[].function.strict` for tool arguments. `gpt-4o` is the alias for the 2024-08-06 " +
      "snapshot and onward; gpt-4o-2024-05-13 and the gpt-4-turbo line are not listed here.",
  },
  {
    family: "openai",
    pattern: "gpt-3.5-turbo-1106+ / gpt-4-1106+ / gpt-4-turbo*",
    models: [
      /^gpt-4-turbo(?:-\d{4}-\d{2}-\d{2})?$/,
      /^gpt-4-(?:1106-preview|0125-preview)$/,
      /^gpt-3\.5-turbo(?:-(?:1106|0125))?$/,
    ],
    tools: "none",
    json: "json_object",
    note:
      "JSON mode only: these accept `response_format: {type: \"json_object\"}` (which guarantees " +
      "parseable JSON, not a shape) and have no strict tool-schema mode.",
  },

  // -------------------------------------------------------------- deepseek
  {
    family: "deepseek",
    pattern: "deepseek-reasoner",
    models: [/^deepseek-reasoner(?:-|$)/],
    tools: "none",
    json: "none",
    note:
      "DeepSeek documents JSON Output for the chat line; the reasoner line does not declare " +
      "response_format support, so it is listed as unsupported rather than risk a 400.",
  },
  {
    family: "deepseek",
    pattern: "deepseek-chat / deepseek-flash / deepseek-v4+",
    models: [/^deepseek-(?:chat|flash)(?:-|$)/, /^deepseek-v[4-9](?:[.-]|$)/],
    tools: "none",
    json: "json_object",
    note:
      "DeepSeek JSON Output: `response_format: {type: \"json_object\"}` with the word JSON in the " +
      "prompt. Its function-calling schema has no documented `strict` flag, so tool schemas are " +
      "sent unchanged.",
  },

  // ---------------------------------------------------------------- gemini
  {
    family: "gemini",
    pattern: "gemini-1.0",
    models: [/^gemini-1\.0(?:[.-]|$)/],
    tools: "none",
    json: "none",
    note: "gemini-1.0 predates responseMimeType/responseSchema and is listed as unsupported.",
  },
  {
    family: "gemini",
    pattern: "gemini-1.5 / 2 / 3 / 4",
    models: [/^gemini-(?:1\.5|2|3|4)(?:[.-]|$)/],
    tools: "none",
    json: "json_schema",
    note:
      "Gemini controlled generation: `generationConfig.responseMimeType: \"application/json\"` plus " +
      "`generationConfig.responseSchema`. functionDeclarations carry no strict flag, so tool " +
      "schemas stay exactly as they are (sanitizeGeminiSchema is the only shaper there).",
  },

  // ------------------------------------------------------------- anthropic
  {
    family: "anthropic",
    pattern: "claude-*",
    models: [/^claude-/, /^anthropic\./],
    tools: "none",
    json: "none",
    note:
      "The Anthropic Messages API has no response_format/json_schema field and its tool " +
      "definitions carry no strict flag. Tool arguments stay guarded by the text parser plus the " +
      "loop's `argumentError` refusal; no field is invented here.",
  },
];

/** Official API host per family. An unset baseUrl means the adapter's own default
 *  host, which is official by construction (same reading as the endpoint gate in
 *  `openai.ts`). */
const OFFICIAL_ENDPOINT: Record<StructuredProviderFamily, RegExp> = {
  openai: /^https?:\/\/(?:api\.)?openai\.com(?:\/|$)/i,
  deepseek: /^https?:\/\/(?:api\.)?deepseek\.com(?:\/|$)/i,
  anthropic: /^https?:\/\/(?:api\.)?anthropic\.com(?:\/|$)/i,
  gemini: /^https?:\/\/generativelanguage\.googleapis\.com(?:\/|$)/i,
};

const FAMILIES = new Set<string>(["openai", "deepseek", "gemini", "anthropic"]);

/** Adapter runtime names that speak one of the four families. */
export function structuredFamily(provider: string): StructuredProviderFamily | null {
  const name = String(provider || "").trim().toLowerCase();
  // llamacpp is the OpenAI-compatible adapter pointed at a local server.
  if (name === "llamacpp") return "openai";
  return FAMILIES.has(name) ? (name as StructuredProviderFamily) : null;
}

/**
 * Is this the provider's own official endpoint? A custom/self-hosted/gateway
 * endpoint has no declared structured-output contract, so nothing may be sent
 * there — that is the same gate, and the same reading, as the `reasoning_effort`
 * fallback in `openai.ts`: an unset baseUrl is the adapter's default (official),
 * anything else must match the provider's own host.
 */
export function isOfficialEndpoint(provider: string, baseUrl: string | undefined): boolean {
  const family = structuredFamily(provider);
  if (!family) return false;
  const base = String(baseUrl ?? "").trim();
  if (!base) return true;
  return OFFICIAL_ENDPOINT[family].test(base);
}

export interface StructuredOutputResolution {
  provider: string;
  model: string;
  family: StructuredProviderFamily | null;
  /** False ⇒ the endpoint gate forbids every field in this module. */
  officialEndpoint: boolean;
  /** True when tool schemas may be sent with `strict: true`. */
  toolStrict: boolean;
  /** Always set. Names the row, the endpoint gate, or the missing support. */
  toolStrictReason: string;
  json: JsonEnvelopeSupport;
  /** Always set. Names the row, the endpoint gate, or the missing support. */
  jsonReason: string;
  /** The row that decided this, or "" when no row covers the model. */
  rule: string;
}

/**
 * Resolve what this provider/model/endpoint may be asked for. Total by design:
 * it answers for an unknown provider, an unknown model, and an empty model id,
 * and it never throws — an unsupported provider is a normal outcome here, not an
 * error, because every caller must degrade instead of failing the run.
 */
export function resolveStructuredOutput(input: {
  provider: string;
  model: string;
  baseUrl?: string;
  /** Adapter-computed override (the adapter owns its own endpoint idiom). */
  customEndpoint?: boolean;
}): StructuredOutputResolution {
  const provider = String(input?.provider ?? "").trim() || "unknown";
  const model = String(input?.model ?? "").trim();
  const family = structuredFamily(provider);
  const officialEndpoint = typeof input?.customEndpoint === "boolean"
    ? !input.customEndpoint
    : isOfficialEndpoint(provider, input?.baseUrl);
  const base: StructuredOutputResolution = {
    provider,
    model,
    family,
    officialEndpoint,
    toolStrict: false,
    toolStrictReason: "",
    json: "none",
    jsonReason: "",
    rule: "",
  };
  if (!family) {
    const why = `not supported by ${provider}/${model || "(no model)"}: ${provider} has no entry in the structured-output table`;
    return { ...base, toolStrictReason: why, jsonReason: why };
  }
  // llama-server documents schema-constrained response_format independently of
  // OpenAI model names. Do not extend this contract to arbitrary gateways.
  // https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md
  if (provider === "llamacpp") {
    return {
      ...base,
      json: "json_schema",
      jsonReason: "llama-server supports schema-constrained response_format; unsupported binaries fall back after an explicit rejection",
      toolStrictReason: "llama-server native tool arguments are parsed and validated; OpenAI strict-tool flags are not assumed",
      rule: "llama-server JSON schema",
    };
  }
  if (!officialEndpoint) {
    const why =
      `custom endpoint: ${provider} is not pointed at its official API host, so no structured-output ` +
      `field is sent and the request stays byte-for-byte what it is today`;
    return { ...base, toolStrictReason: why, jsonReason: why };
  }
  const rule = STRUCTURED_OUTPUT_TABLE.find(
    (row) => row.family === family && row.models.some((re) => re.test(model)),
  );
  if (!rule) {
    const why =
      `not supported by ${provider}/${model || "(no model)"}: no table row covers this model id, ` +
      `so the harness keeps its parse-and-refuse behaviour instead of sending a field the model may reject`;
    return { ...base, toolStrictReason: why, jsonReason: why };
  }
  const row = `${provider}: ${rule.pattern}`;
  const toolStrict = rule.tools === "strict";
  return {
    ...base,
    toolStrict,
    toolStrictReason: toolStrict
      ? `tools[].function.strict is sent for ${model} (${row})`
      : `not supported by ${provider}/${model || "(no model)"}: ${rule.note}`,
    json: rule.json,
    jsonReason:
      rule.json === "json_schema"
        ? `response_format json_schema is available for ${model} (${row})`
        : rule.json === "json_object"
          ? `only valid-JSON mode is available for ${model} (${row}): ${rule.note}`
          : `not supported by ${provider}/${model || "(no model)"}: ${rule.note}`,
    rule: row,
  };
}

// ---------------------------------------------------------------------------
// The strict JSON-Schema subset (allowlist)
// ---------------------------------------------------------------------------

/**
 * Keywords the strict subset accepts. This is an allowlist on purpose: a
 * validation-only keyword that the provider does not implement (`oneOf`,
 * `pattern`, `minimum`, `format`, `$ref`, …) makes it reject the WHOLE request,
 * so an unknown keyword must mean "not strict", never "try it anyway".
 */
const STRICT_KEYWORDS = new Set([
  "type",
  "description",
  "title",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "anyOf",
]);

const STRICT_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

export interface StrictSchemaCheck {
  ok: boolean;
  /** The first thing that disqualifies the schema, as `<path> <what>`. Empty when ok. */
  blocker: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Effective (non-null) type of a node, or "" when it declares none. */
function effectiveType(node: Record<string, unknown>): string {
  const declared = node.type;
  const list = Array.isArray(declared) ? declared.map(String) : declared === undefined ? [] : [String(declared)];
  return list.find((entry) => entry !== "null") || "";
}

function checkNode(node: unknown, path: string): StrictSchemaCheck {
  if (!isPlainObject(node)) {
    return { ok: false, blocker: `${path} is not a JSON Schema object` };
  }
  for (const key of Object.keys(node)) {
    if (!STRICT_KEYWORDS.has(key)) {
      return { ok: false, blocker: `${path}.${key} is outside the strict subset` };
    }
  }
  const declared = node.type;
  if (declared !== undefined) {
    const list = Array.isArray(declared) ? declared : [declared];
    if (!list.length || !list.every((entry) => typeof entry === "string" && STRICT_TYPES.has(entry))) {
      return { ok: false, blocker: `${path}.type declares a type the strict subset does not accept` };
    }
  }
  if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
    return { ok: false, blocker: `${path}.additionalProperties must be false in the strict subset` };
  }
  if (node.enum !== undefined) {
    const values = node.enum;
    if (!Array.isArray(values) || !values.length ||
        !values.every((entry) => ["string", "number", "boolean"].includes(typeof entry))) {
      return { ok: false, blocker: `${path}.enum must be a non-empty list of scalars in the strict subset` };
    }
  }
  const type = effectiveType(node);
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) {
      return { ok: false, blocker: `${path}.properties is not an object` };
    }
    for (const [name, child] of Object.entries(node.properties)) {
      const nested = checkNode(child, `${path}.properties.${name}`);
      if (!nested.ok) return nested;
    }
    const names = Object.keys(node.properties).sort();
    const required = Array.isArray(node.required) ? node.required.map(String).sort() : [];
    if (!names.length) {
      return { ok: false, blocker: `${path} declares no properties, which the strict subset requires for an object` };
    }
    if (names.length !== required.length || names.some((name, index) => name !== required[index])) {
      // Rewriting `required` would change what the model must supply, so an object
      // with optional properties stays out of the strict subset instead.
      return { ok: false, blocker: `${path}.required does not list every property (the strict subset requires all of them)` };
    }
  } else if (type === "object") {
    return { ok: false, blocker: `${path} is an object without properties, which the strict subset requires` };
  }
  if (type === "array") {
    if (node.items === undefined) {
      return { ok: false, blocker: `${path}.items is required for an array in the strict subset` };
    }
    const nested = checkNode(node.items, `${path}.items`);
    if (!nested.ok) return nested;
  }
  if (node.anyOf !== undefined) {
    if (!Array.isArray(node.anyOf) || !node.anyOf.length) {
      return { ok: false, blocker: `${path}.anyOf must be a non-empty list of schemas` };
    }
    for (const [index, child] of node.anyOf.entries()) {
      const nested = checkNode(child, `${path}.anyOf[${index}]`);
      if (!nested.ok) return nested;
    }
  }
  return { ok: true, blocker: "" };
}

/**
 * Can this schema be sent to a provider's strict mode? The root must be an
 * object schema, and every node must stay inside the allowlist with
 * `additionalProperties: false` or absent and every property required.
 */
export function checkStrictJsonSchema(schema: unknown): StrictSchemaCheck {
  const checked = checkNode(schema, "$");
  if (!checked.ok) return checked;
  if (effectiveType(schema as Record<string, unknown>) !== "object") {
    return { ok: false, blocker: "$ is not an object schema, which strict mode requires at the root" };
  }
  return { ok: true, blocker: "" };
}

/** Deep copy with `additionalProperties: false` injected into every object node
 *  that does not already carry it. Never mutates the input (tool schemas are
 *  shared with other providers and with the tool-budget estimator). */
export function withStrictObjects(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && isPlainObject(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [
          name,
          isPlainObject(child) ? withStrictObjects(child) : child,
        ]),
      );
      continue;
    }
    if (key === "items" && isPlainObject(value)) {
      out.items = withStrictObjects(value);
      continue;
    }
    if (key === "anyOf" && Array.isArray(value)) {
      out.anyOf = value.map((child) => (isPlainObject(child) ? withStrictObjects(child) : child));
      continue;
    }
    out[key] = value;
  }
  const type = effectiveType(schema);
  if ((type === "object" || isPlainObject(schema.properties)) && out.additionalProperties === undefined) {
    out.additionalProperties = false;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tool-schema strictness
// ---------------------------------------------------------------------------

export interface ToolStrictDecision {
  /** Parallel to the input list: the schema to send, or null to send the tool unchanged. */
  schemas: Array<Record<string, unknown> | null>;
  /** Tool names that will carry `strict: true`. */
  names: string[];
  /** Tool names left exactly as they are, with why. */
  skipped: Array<{ name: string; blocker: string }>;
  /** Honest one-line summary of the tool half of this request. */
  reason: string;
}

/** How many ineligible tool names a reason string may spell out before it
 *  summarises. The reason reaches a request receipt, and the harness's own core
 *  surface is large enough that an uncapped list would be the longest line there. */
const SKIPPED_TOOL_NAMES = 6;

function skippedSummary(skipped: Array<{ name: string; blocker: string }>): string {
  const named = skipped
    .slice(0, SKIPPED_TOOL_NAMES)
    .map((item) => `${item.name}: ${item.blocker}`)
    .join("; ");
  return skipped.length > SKIPPED_TOOL_NAMES
    ? `${named}; and ${skipped.length - SKIPPED_TOOL_NAMES} more tool schema(s) outside the strict subset`
    : named;
}

/**
 * Decide tool-schema strictness per tool. `strict` is per-function on the wire, so
 * one ineligible schema does not deny strictness to the others; the ineligible
 * tool is simply sent unchanged (and named in the reason).
 */
export function decideStrictTools(
  tools: ReadonlyArray<{ name: string; parameters: Record<string, unknown> }>,
  resolution: StructuredOutputResolution,
): ToolStrictDecision {
  const schemas: Array<Record<string, unknown> | null> = tools.map(() => null);
  const names: string[] = [];
  const skipped: Array<{ name: string; blocker: string }> = [];
  if (!resolution.toolStrict) {
    return { schemas, names, skipped, reason: resolution.toolStrictReason };
  }
  if (!tools.length) {
    return {
      schemas,
      names,
      skipped,
      reason: "no native tool payload was sent with this request, so there was no tool schema to make strict",
    };
  }
  tools.forEach((tool, index) => {
    const check = checkStrictJsonSchema(tool.parameters);
    if (!check.ok) {
      skipped.push({ name: tool.name, blocker: check.blocker });
      return;
    }
    schemas[index] = withStrictObjects(tool.parameters);
    names.push(tool.name);
  });
  const reason = !names.length
    ? `no tool schema is inside the strict subset (${skippedSummary(skipped)})`
    : skipped.length
      ? `${names.length}/${tools.length} tool schemas were sent strict; left unchanged: ${skippedSummary(skipped)}`
      : `all ${names.length} tool schemas were sent with strict: true and additionalProperties: false`;
  return { schemas, names, skipped, reason };
}

// ---------------------------------------------------------------------------
// JSON envelopes
// ---------------------------------------------------------------------------

export interface StructuredRequest {
  /** Stable name of the harness sub-task. Used for the OpenAI schema name. */
  name: string;
  /** JSON Schema of the object the task must return. Omitted ⇒ only valid JSON
   *  is requested (the provider-side JSON mode). */
  schema?: Record<string, unknown>;
}

export type JsonEnvelopeMechanism = "json_schema" | "json_object" | "none";

export interface JsonEnvelopeDecision {
  applied: JsonEnvelopeMechanism;
  /** Wire field names the adapter must place in the body; empty when applied === "none". */
  fields: string[];
  /** Always set, including for `applied: "none"`. */
  reason: string;
  /** The normalized strict schema to send, present only when applied === "json_schema". */
  schema?: Record<string, unknown>;
  /** True when the caller asked for an envelope at all. */
  requested: boolean;
}

/** Provider-safe name for the OpenAI `json_schema.name` field. */
export function jsonSchemaName(task: string): string {
  const cleaned = String(task || "clasp_json_task").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return cleaned || "clasp_json_task";
}

const NO_REQUEST: JsonEnvelopeDecision = {
  applied: "none",
  fields: [],
  reason: "no schema for this task: the caller did not request a constrained envelope",
  requested: false,
};

/**
 * Decide the JSON envelope for one call. `wire` names the adapter that will place
 * the fields, so the returned `fields` are the exact body paths for that shape —
 * which is what the checks compare against the captured request.
 */
export function decideJsonEnvelope(input: {
  wire: "openai" | "gemini";
  resolution: StructuredOutputResolution;
  request: StructuredRequest | undefined;
}): JsonEnvelopeDecision {
  const { resolution, request } = input;
  if (!request) return { ...NO_REQUEST };
  if (resolution.json === "none") {
    return { applied: "none", fields: [], reason: resolution.jsonReason, requested: true };
  }
  if (resolution.provider === "llamacpp" && request.schema) {
    return {
      applied: "json_schema", fields: ["response_format"], requested: true,
      schema: request.schema,
      reason: `llama-server grammar constrains ${jsonSchemaName(request.name)}; optional properties retain their original meaning`,
    };
  }
  const wantsSchema = !!request.schema && resolution.json === "json_schema";
  const check = wantsSchema ? checkStrictJsonSchema(request.schema) : { ok: false, blocker: "" };
  if (wantsSchema && check.ok) {
    return {
      applied: "json_schema",
      fields: input.wire === "gemini"
        ? ["generationConfig.responseMimeType", "generationConfig.responseSchema"]
        : ["response_format"],
      reason:
        `constrained to the task schema (${jsonSchemaName(request.name)}) on ` +
        `${resolution.provider}/${resolution.model}`,
      schema: withStrictObjects(request.schema as Record<string, unknown>),
      requested: true,
    };
  }
  // Valid-JSON mode is the weaker tier that every json_schema row also accepts.
  return {
    applied: "json_object",
    fields: input.wire === "gemini"
      ? ["generationConfig.responseMimeType"]
      : ["response_format"],
    reason: !request.schema
      ? `the ${request.name} task has no schema, so only valid-JSON mode was requested`
      : resolution.json === "json_schema"
        ? `the ${request.name} schema is outside the strict subset (${check.blocker}), so only valid-JSON mode was requested`
        : resolution.jsonReason,
    requested: true,
  };
}

/** OpenAI-compatible `response_format` fragment, or null for `applied: "none"`. */
export function openAiResponseFormat(
  decision: JsonEnvelopeDecision,
  request: StructuredRequest | undefined,
): Record<string, unknown> | null {
  if (decision.applied === "json_schema" && decision.schema) {
    return {
      type: "json_schema",
      json_schema: {
        name: jsonSchemaName(request?.name || "clasp_json_task"),
        strict: true,
        schema: decision.schema,
      },
    };
  }
  if (decision.applied === "json_object") return { type: "json_object" };
  return null;
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface StructuredConstraintReport {
  requested: true;
  /** Named JSON sub-task, or "" for a main tool-calling request. */
  task: string;
  provider: string;
  model: string;
  /** True when at least one constraint reached the request body. */
  applied: boolean;
  /** Tool names whose schemas were sent with `strict: true`. */
  strictTools: string[];
  /** Wire fields carrying tool strictness (empty when none were sent). */
  toolFields: string[];
  /** Why the remaining tools were not strictified ("" when there were none). */
  toolReason: string;
  /** Envelope mechanism actually placed in the body. */
  envelope: JsonEnvelopeMechanism;
  /** Wire fields carrying the envelope (empty when envelope === "none"). */
  envelopeFields: string[];
  /** Why the envelope is what it is; always set for a requested envelope. */
  envelopeReason: string;
}

export const TOOL_STRICT_FIELD = "tools[].function.strict";

export interface ConstraintParts {
  provider: string;
  model: string;
  /** Name of the JSON sub-task, or "" for a main tool-calling request. */
  task: string;
  /** Names the adapter is sending with strict:true (empty when it sent none). */
  strictTools: string[];
  /** Reason for the tools that were not strictified. */
  toolReason: string;
  envelope: JsonEnvelopeDecision;
  /** True when tools were part of this request at all. */
  toolsSent: boolean;
}

/**
 * Compose the report. Returns undefined when nothing was applied AND no envelope
 * was requested — a main tool-calling request that could not be constrained must
 * not grow a field today's results do not have.
 */
export function buildConstraintReport(parts: ConstraintParts): StructuredConstraintReport | undefined {
  const envelopeApplied = parts.envelope.applied !== "none";
  if (!envelopeApplied && !parts.envelope.requested && !parts.strictTools.length) return undefined;
  const toolReason = parts.strictTools.length && !parts.toolReason
    ? `all ${parts.strictTools.length} tool schemas were sent strict`
    : parts.toolReason ||
      (parts.toolsSent ? "no tool schema was made strict" : "no tool schemas were sent with this request");
  return {
    requested: true,
    task: parts.task,
    provider: parts.provider,
    model: parts.model,
    applied: envelopeApplied || parts.strictTools.length > 0,
    strictTools: [...parts.strictTools],
    toolFields: parts.strictTools.length ? [TOOL_STRICT_FIELD] : [],
    toolReason,
    envelope: parts.envelope.applied,
    envelopeFields: envelopeApplied ? [...parts.envelope.fields] : [],
    envelopeReason: parts.envelope.reason,
  };
}

/** One line for a receipt, log line or status field. Never claims more than the body carried. */
export function describeConstraint(report: StructuredConstraintReport): string {
  const who = `${report.provider}/${report.model || "(no model)"}`;
  const task = report.task ? ` for task "${report.task}"` : "";
  if (!report.applied) {
    const why = [report.envelopeReason, report.toolReason].filter(Boolean)[0] || "no constraint was requested";
    return `structured output NOT applied${task} [${who}]: ${why}`;
  }
  const placed: string[] = [];
  if (report.envelope !== "none") placed.push(`${report.envelope} via ${report.envelopeFields.join("+")}`);
  if (report.strictTools.length) placed.push(`strict tool schemas via ${report.toolFields.join(", ") || TOOL_STRICT_FIELD}`);
  return `structured output applied${task} [${who}]: ${placed.join("; ")}`;
}

// ---------------------------------------------------------------------------
// The shared helper for the harness's own JSON sub-tasks
// ---------------------------------------------------------------------------

export interface JsonTaskOutcome {
  /** The reply, or null when no usable provider was supplied. Null is never an
   *  error here: the caller keeps its existing fallback path. */
  result: ChatResult | null;
  /** What was actually sent. Never a claim about a field that was not sent. */
  constraint: StructuredConstraintReport;
  /** One-line honest description for a receipt/log/status. */
  description: string;
}

/** Best-effort model id for a provider that does not expose one. Used only in
 *  reporting, never to decide a capability. */
function providerModelLabel(provider: Provider | null | undefined): string {
  if (!provider) return "";
  try {
    const duck = (provider as { model?: unknown }).model;
    if (typeof duck === "string" && duck.trim()) return duck.trim();
    const resolved = provider.resolveReasoning?.({ level: "off", guidance: "" }) as
      | { model?: unknown }
      | undefined;
    if (resolved && typeof resolved.model === "string") return resolved.model.trim();
  } catch {
    /* a provider that cannot name its model is still a provider */
  }
  return "";
}

function noProviderReport(provider: string, model: string, reason: string): StructuredConstraintReport {
  return {
    requested: true,
    task: "",
    provider,
    model,
    applied: false,
    strictTools: [],
    toolFields: [],
    toolReason: reason,
    envelope: "none",
    envelopeFields: [],
    envelopeReason: reason,
  };
}

/**
 * Run one of the harness's own small JSON sub-tasks.
 *
 * It (i) asks the provider to constrain the reply when that provider/model/
 * endpoint supports it — the adapter decides, this function never guesses,
 * (ii) hands back the unchanged `ChatResult` so the caller parses and validates
 * exactly as before, and (iii) reports whether a constraint was actually applied
 * and why not.
 *
 * Total for capability reasons: an unsupported provider, an unconfigured
 * provider, or a provider that reports no outcome all come back as
 * `applied: false` with the reason, never as a throw. A transport error from
 * `provider.chat` still propagates exactly as it did before this helper existed.
 */
export async function chatJsonTask(opts: {
  provider: Provider | null | undefined;
  task: StructuredRequest;
  messages: ChatMessage[];
  /** Everything except `structured`, which this helper owns. */
  chat?: Omit<ChatOpts, "structured">;
}): Promise<JsonTaskOutcome> {
  const name = String(opts?.provider?.name || "unconfigured");
  const model = providerModelLabel(opts?.provider);
  const taskName = String(opts?.task?.name || "clasp_json_task");
  if (!opts?.provider || typeof (opts.provider as { chat?: unknown }).chat !== "function") {
    const why = `no provider is configured, so the ${taskName} reply cannot be constrained`;
    const constraint = { ...noProviderReport(name, model, why), task: taskName };
    return { result: null, constraint, description: describeConstraint(constraint) };
  }
  const result = await opts.provider.chat(opts.messages || [], [], {
    ...(opts.chat || {}),
    structured: { name: taskName, schema: opts.task.schema },
  });
  const reported = (result as { structured?: StructuredConstraintReport } | null)?.structured;
  if (reported) {
    return { result, constraint: reported, description: describeConstraint(reported) };
  }
  const why =
    `${name} reported no structured-output outcome, so the harness cannot claim the ${taskName} reply was constrained`;
  const constraint = { ...noProviderReport(name, model, why), task: taskName };
  return { result, constraint, description: describeConstraint(constraint) };
}
