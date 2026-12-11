// Lenient tool-call parsing for models without native function calling.
// Ported from claspide/providers/toolcall_parser.py — same behaviors:
// XML/Hermes <function=name><parameter=k>v</parameter> blocks, balanced-JSON
// scanning (fences optional), tool-name-as-key, top-level-args coercion, and
// a lenient JSON repair pass for weak local models.

import { ParsedToolCall, TextToolParseInfo, ToolSpec } from "./types";

export interface ToolParseResult {
  calls: ParsedToolCall[];
  /** Model prose with consumed tool-call spans removed. */
  residual: string;
  /** Balanced objects that looked like tool calls but failed to parse. */
  parseFailures: number;
  /** True when the text tried to call a tool but yielded nothing — the loop
   *  re-prompts with the exact format instead of treating it as an answer. */
  attempted: boolean;
}

let callSeq = 0;
function nextCallId(): string {
  callSeq += 1;
  return `call_${Date.now().toString(36)}_${callSeq}`;
}

/** Reset the id counter (tests / deterministic smoke). */
export function resetCallIds(): void {
  callSeq = 0;
}

const NAME_KEYS = ["tool", "name", "tool_name", "function"];
const ARG_KEYS = ["arguments", "args", "parameters", "params", "input"];
const WRAPPER_KEYS = ["tool_call", "tool_calls", "function_call"];

// ---------------------------------------------------------------------------
// Native tool-call argument integrity
// ---------------------------------------------------------------------------

/**
 * Parse the argument JSON of a native tool call.
 *
 * A provider that returns malformed or truncated argument JSON must never have
 * its call dispatched with empty arguments: the tool then runs with defaults, or
 * fails schema validation for a reason that misdescribes the cause, and the model
 * reads whichever result as ground truth. The failure is carried on the call
 * instead (`argumentError`), which the loop refuses with a retryable message
 * before any preparation or mutation. DeepSeek's adapter has always done this;
 * the OpenAI-compatible path swallowed it.
 */
export function parseNativeToolArguments(input: {
  /** Provider label used in the model-facing refusal. */
  provider: string;
  id: string;
  name: string;
  raw: unknown;
  meta?: Record<string, unknown>;
}): ParsedToolCall {
  const meta = { meta: { ...input.meta, toolTransport: "native", argumentPayload: {
    present: input.raw !== undefined && input.raw !== null && input.raw !== "",
    encoding: typeof input.raw === "object" && input.raw !== null ? "object" : "json",
    characters: typeof input.raw === "string" ? input.raw.length : undefined,
  } } };
  // A provider may hand back the argument object already decoded. Use it rather
  // than stringifying it into "[object Object]" and calling that malformed.
  if (input.raw !== null && typeof input.raw === "object" && !Array.isArray(input.raw)) {
    return {
      id: input.id,
      name: input.name,
      arguments: input.raw as Record<string, unknown>,
      ...meta,
    };
  }
  // An ABSENT payload is not an empty one. Defaulting it to "{}" made a call the
  // provider never populated parse as a clean, deliberate empty-argument call —
  // which is then indistinguishable from the model choosing to send `{}`.
  if (input.raw === undefined || input.raw === null || input.raw === "") {
    return {
      id: input.id,
      name: input.name,
      arguments: {},
      argumentError: {
        message:
          `${input.provider} returned tool ${JSON.stringify(input.name)} with no arguments payload at all ` +
          "(the call carried no arguments field, or an empty one)",
        raw: "",
      },
      ...meta,
    };
  }
  const rawText = String(input.raw);
  try {
    const value = JSON.parse(rawText) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("arguments must be a JSON object");
    }
    return {
      id: input.id,
      name: input.name,
      arguments: value as Record<string, unknown>,
      ...meta,
    };
  } catch (error) {
    return {
      id: input.id,
      name: input.name,
      arguments: {},
      argumentError: {
        message:
          `${input.provider} returned invalid JSON arguments for tool ${JSON.stringify(input.name)} ` +
          `(${rawText.length} chars received): ${error instanceof Error ? error.message : String(error)}`,
        raw: rawText,
      },
      ...meta,
    };
  }
}

// ---------------------------------------------------------------------------
// Tool prompt rendering (text mode)
// ---------------------------------------------------------------------------

/**
 * Compact, model-readable type label for one argument schema.
 *
 * Text-mode delivery used to print only argument NAMES while telling the model to
 * "satisfy its schema" — the schema itself was never shown. A weak local model
 * then has to guess types, which arguments are required, and which values are
 * legal. This renders exactly that contract, in the form a model reads fastest:
 * enums as alternatives, arrays element-first, one level of nesting, and no JSON
 * Schema jargon.
 */
function typeLabel(schema: unknown, depth = 0): string {
  const s = schema && typeof schema === "object" ? (schema as Record<string, unknown>) : {};
  if (Array.isArray(s.enum) && s.enum.length) {
    const values = s.enum.map((value) => String(value));
    return `${values.slice(0, 6).join("|")}${values.length > 6 ? "|…" : ""}`;
  }
  if ("const" in s) return Array.isArray(s.const) ? String(s.const[0]) : String(s.const);
  const branches = (s.anyOf ?? s.oneOf) as unknown;
  if (Array.isArray(branches) && branches.length) {
    return [...new Set(branches.map((branch) => typeLabel(branch, depth + 1)))].slice(0, 4).join(" or ");
  }
  const type = typeof s.type === "string" ? s.type : Array.isArray(s.type) ? s.type.join("|") : "";
  if (type === "array") {
    const items = Array.isArray(s.items) ? s.items[0] : s.items;
    return `${items ? typeLabel(items, depth + 1) : "any"}[]`;
  }
  if (type === "object" && depth <= 1) {
    // One nesting level is shown (an array of objects still counts as one), so
    // `items: {object{...}}` reads as the field list the model must supply.
    const props = s.properties && typeof s.properties === "object"
      ? Object.keys(s.properties as Record<string, unknown>)
      : [];
    return props.length
      ? `object{${props.slice(0, 6).join(", ")}${props.length > 6 ? ", …" : ""}}`
      : "object";
  }
  return type || "any";
}

/** One line per tool argument: `name*` when required, its type, and its own note. */
export function renderArgContract(
  parameters: Record<string, unknown> | undefined,
  opts?: { maxArgs?: number; maxNote?: number },
): string {
  const props = (parameters?.properties ?? {}) as Record<string, unknown>;
  const names = Object.keys(props);
  if (!names.length) return "(no arguments)";
  const maxArgs = Math.max(1, opts?.maxArgs ?? 14);
  const maxNote = Math.max(0, opts?.maxNote ?? 80);
  const requiredRaw = parameters?.required;
  const required = new Set(Array.isArray(requiredRaw) ? requiredRaw.map(String) : []);
  const parts = names.slice(0, maxArgs).map((name) => {
    const schema = (props[name] && typeof props[name] === "object" ? props[name] : {}) as Record<string, unknown>;
    const note = typeof schema.description === "string" ? schema.description.replace(/\s+/g, " ").trim() : "";
    const noteBit = note && maxNote > 0
      ? ` — ${note.length > maxNote ? `${note.slice(0, maxNote - 1)}…` : note}`
      : "";
    return `${required.has(name) ? `${name}*` : name}: ${typeLabel(schema)}${noteBit}`;
  });
  return `${parts.join("; ")}${names.length > maxArgs ? `; …+${names.length - maxArgs} more` : ""}`;
}

export function renderToolsPrompt(tools: ToolSpec[]): string {
  if (!tools.length) return "";
  const lines = [
    "TEXT TOOL-CALL COMPATIBILITY FORMAT",
    "Only the tools below are active for this turn. Use an exact name and satisfy its schema.",
    "When choosing a tool, emit a fenced block in this transport shape:",
    "```tool",
    '{"tool": "<name>", "arguments": { ... }}',
    "```",
    "Emit the fenced tool block after thinking, never before the decision.",
    "Return ordinary text when no tool is useful. Tool choice and ordering follow the task and observed evidence, not a fixed sequence.",
    "",
    "Available tools (args: name* = required · type · its own note):",
  ];
  for (const t of tools) {
    lines.push(`- ${t.name}: ${t.description}`);
    lines.push(`    args: ${renderArgContract(t.parameters)}`);
  }
  if (tools.some((tool) => tool.name === "write_file")) {
    lines.push('Example: {"tool": "write_file", "arguments": {"path": "notes.txt", "content": "..."}} — REQUIRES path + content; JSON must close');
  }
  if (tools.some((tool) => tool.name === "finish")) {
    lines.push('Example: {"tool": "finish", "arguments": {"summary": "..."}}');
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// XML / Hermes function-call parsing
// ---------------------------------------------------------------------------

const XML_FUNC_RE = /<function\s*=\s*([a-zA-Z0-9_.\-]+)\s*>([\s\S]*?)<\/function\s*>/g;
const XML_FUNC_ATTR_RE = /<function\s+name\s*=\s*["']([a-zA-Z0-9_.\-]+)["']\s*>([\s\S]*?)<\/function\s*>/g;
const XML_PARAM_RE = /<parameter\s*=\s*([a-zA-Z0-9_.\-]+)\s*>([\s\S]*?)<\/parameter\s*>/g;
const XML_PARAM_ATTR_RE = /<parameter\s+name\s*=\s*["']([a-zA-Z0-9_.\-]+)["']\s*>([\s\S]*?)<\/parameter\s*>/g;
// Recorded Qwen output used <parameter>mode>both</parameter>. The name
// delimiter is unambiguous; recovering only URL discarded the other arguments.
const XML_PARAM_SPLIT_RE = /<parameter\s*>\s*([a-zA-Z0-9_.\-]+)\s*>([\s\S]*?)<\/parameter\s*>/g;

function coerceScalar(s: string, parameter = ""): unknown {
  const t = s.trim();
  const low = t.toLowerCase();
  if (low === "true" || low === "false") return low === "true";
  if (low === "null" || low === "none") return null;
  if (t === "") return "";
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  if (/^-?\d*\.\d+$/.test(t)) return parseFloat(t);
  if (t.startsWith("[") || t.startsWith("{")) {
    const parsed = loadsLenient(t);
    if (parsed !== undefined) return parsed;
  }
  // Remove the XML line separators, not meaningful whitespace in file/patch
  // bodies. Operational scalar fields never need surrounding whitespace.
  if (/^(path|url|command|query|action|id|mode|name|tool|selector|focus|controlLabel|readyUrl)$/i.test(parameter)) return t;
  return s.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

function parseXmlCalls(text: string): { text: string; calls: ParsedToolCall[] } {
  const calls: ParsedToolCall[] = [];
  const consume = (re: RegExp, src: string): string =>
    src.replace(re, (_m, name: string, body: string) => {
      const args: Record<string, unknown> = {};
      const spans: Array<[number, number]> = [];
      let duplicate = false;
      for (const pre of [XML_PARAM_RE, XML_PARAM_ATTR_RE, XML_PARAM_SPLIT_RE]) {
        pre.lastIndex = 0;
        let pm: RegExpExecArray | null;
        while ((pm = pre.exec(body)) !== null) {
          const key = pm[1].trim();
          if (Object.prototype.hasOwnProperty.call(args, key)) duplicate = true;
          args[key] = coerceScalar(pm[2], key);
          spans.push([pm.index, pm.index + pm[0].length]);
        }
      }
      const invalid = duplicate || /<\/?parameter\b/i.test(stripSpans(body, spans));
      calls.push({ id: nextCallId(), name: name.trim(), arguments: args,
        ...(invalid ? { argumentError: {
          message: `XML tool call for ${JSON.stringify(name.trim())} has ${duplicate ? "duplicate" : "unparsed"} parameters; resend complete named arguments`, raw: body,
        } } : {}),
      });
      return "";
    });
  let out = consume(XML_FUNC_RE, text);
  out = consume(XML_FUNC_ATTR_RE, out);
  out = out.replace(/<\/?tool_call\s*>/g, "");

  // Truncated local-model XML: <function=write_file><parameter=path>…</parameter>
  // without a closing </function> — recover if we got at least one named arg.
  if (!calls.length) {
    const trunc =
      /<function\s*=\s*([a-zA-Z0-9_.\-]+)\s*>([\s\S]*)$/i.exec(out) ||
      /<function\s+name\s*=\s*["']([a-zA-Z0-9_.\-]+)["']\s*>([\s\S]*)$/i.exec(out);
    if (trunc) {
      const args: Record<string, unknown> = {};
      for (const pre of [XML_PARAM_RE, XML_PARAM_ATTR_RE, XML_PARAM_SPLIT_RE]) {
        pre.lastIndex = 0;
        let pm: RegExpExecArray | null;
        while ((pm = pre.exec(trunc[2])) !== null) {
          args[pm[1].trim()] = coerceScalar(pm[2], pm[1].trim());
        }
      }
      // Also accept unclosed <parameter=key>value at end of stream
      // (after stripping already-closed parameters so we don't re-match path).
      let rest = trunc[2]
        .replace(
          /<parameter\s*=\s*[a-zA-Z0-9_.\-]+\s*>[\s\S]*?<\/parameter\s*>/gi,
          "",
        )
        .replace(
          /<parameter\s+name\s*=\s*["'][a-zA-Z0-9_.\-]+["']\s*>[\s\S]*?<\/parameter\s*>/gi,
          "",
        )
        .replace(/<parameter\s*>\s*[a-zA-Z0-9_.\-]+\s*>[\s\S]*?<\/parameter\s*>/gi, "");
      const openParam =
        /<parameter\s*=\s*([a-zA-Z0-9_.\-]+)\s*>([\s\S]*)$/i.exec(rest) ||
        /<parameter\s+name\s*=\s*["']([a-zA-Z0-9_.\-]+)["']\s*>([\s\S]*)$/i.exec(
          rest,
        );
      if (openParam && !(openParam[1] in args)) {
        args[openParam[1].trim()] = coerceScalar(openParam[2], openParam[1].trim());
      }
      if (Object.keys(args).length > 0) {
        calls.push({
          id: nextCallId(),
          name: trunc[1].trim(),
          arguments: args,
        });
        out = out.slice(0, trunc.index ?? 0);
      }
    }
  }
  return { text: out, calls };
}

// ---------------------------------------------------------------------------
// Balanced-object scanner (strings respected so nested braces survive)
// ---------------------------------------------------------------------------

function* iterBalancedObjects(text: string): Generator<[number, number, string]> {
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (text[i] !== "{") {
      i += 1;
      continue;
    }
    let depth = 0;
    let j = i;
    let quote: string | null = null;
    let escaped = false;
    while (j < n) {
      const c = text[j];
      if (quote !== null) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === quote) quote = null;
      } else if (c === "'" || c === '"') {
        quote = c;
      } else if (c === "{") {
        depth += 1;
      } else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          yield [i, j + 1, text.slice(i, j + 1)];
          break;
        }
      }
      j += 1;
    }
    i = j > i ? j + 1 : i + 1;
  }
}

// ---------------------------------------------------------------------------
// Lenient JSON
// ---------------------------------------------------------------------------

/** Escape raw control characters (literal newlines/tabs) inside strings so
 *  multi-line shell scripts embedded in JSON string values still parse —
 *  the TS equivalent of Python's json.loads(strict=False). */
function escapeRawControlInStrings(blob: string): string {
  let out = "";
  let quote: string | null = null;
  let escaped = false;
  for (const c of blob) {
    if (quote !== null) {
      if (escaped) {
        out += c;
        escaped = false;
      } else if (c === "\\") {
        out += c;
        escaped = true;
      } else if (c === quote) {
        out += c;
        quote = null;
      } else if (c === "\n") {
        out += "\\n";
      } else if (c === "\r") {
        out += "\\r";
      } else if (c === "\t") {
        out += "\\t";
      } else {
        out += c;
      }
    } else {
      out += c;
      if (c === '"' || c === "'") quote = c;
    }
  }
  return out;
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Parse JSON, repairing the mistakes weak models commonly make.
 *  Returns undefined (not null) on failure so `null` payloads stay distinct. */
export function loadsLenient(blob: string): unknown {
  let r = tryParse(blob);
  if (r !== undefined) return r;
  // Literal newlines inside string values.
  r = tryParse(escapeRawControlInStrings(blob));
  if (r !== undefined) return r;
  // 1) strip trailing commas: {"a": 1,} / [1, 2,]
  let repaired = blob.replace(/,\s*([}\]])/g, "$1");
  r = tryParse(repaired);
  if (r !== undefined) return r;
  // 1b) name field followed by a BARE object:
  //     {"tool":"run_command", {"command":"..."}} → add the "arguments" key.
  repaired = repaired.replace(
    /("(?:tool|name|tool_name|function)"\s*:\s*"[^"]+"\s*,\s*)\{/,
    '$1"arguments": {',
  );
  r = tryParse(repaired);
  if (r !== undefined) return r;
  // 1c) set-like call: {"edit_file", "arguments": {...}}
  //     → {"tool":"edit_file", "arguments": {...}}
  const repaired2 = repaired.replace(
    /^\s*\{\s*"([a-zA-Z0-9_.\-]+)"\s*,\s*("(?:arguments|args|parameters|params|input)"\s*:)/,
    '{"tool": "$1", $2',
  );
  if (repaired2 !== repaired) {
    r = tryParse(repaired2);
    if (r !== undefined) return r;
  }
  // 2) Python-literal fallback: single-quoted strings, True/False/None.
  let py = escapeRawControlInStrings(repaired2)
    .replace(/\bTrue\b/g, "true")
    .replace(/\bFalse\b/g, "false")
    .replace(/\bNone\b/g, "null");
  // Single → double quotes only where the string contains no double quote.
  py = py.replace(/'([^'"\n]*)'/g, '"$1"');
  r = tryParse(py);
  if (r !== undefined) return r;
  return undefined;
}

// ---------------------------------------------------------------------------
// Coercion of parsed objects into tool calls
// ---------------------------------------------------------------------------

function isDict(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function coerce(data: unknown, toolNames: Set<string>): ParsedToolCall | null {
  if (!isDict(data)) return null;
  let name: string | null = null;
  let lifted = data;
  for (const k of NAME_KEYS) {
    const v = lifted[k];
    if (typeof v === "string" && v.trim()) {
      name = v.trim();
      break;
    }
    // OpenAI-style nested: {"function": {"name": "...", "arguments": {...}}}
    if (isDict(v) && typeof v.name === "string") {
      name = v.name.trim();
      lifted = { ...lifted, ...v };
      break;
    }
  }
  if (!name) {
    for (const wrapper of WRAPPER_KEYS) {
      const v = lifted[wrapper];
      if (isDict(v)) return coerce(v, toolNames);
      if (Array.isArray(v) && v.length && isDict(v[0])) return coerce(v[0], toolNames);
    }
  }
  // Tool-name-as-key: {"<tool_name>": {args}} — only when the sole key is a
  // known tool, so plain arg objects like {"path": "."} are never misread.
  if (!name && toolNames.size && Object.keys(lifted).length === 1) {
    const onlyKey = Object.keys(lifted)[0];
    if (toolNames.has(onlyKey)) {
      const val = lifted[onlyKey];
      return { id: nextCallId(), name: onlyKey, arguments: isDict(val) ? val : {} };
    }
  }
  if (!name) return null;
  // Explicit names are not trusted merely because the JSON shape resembles a
  // call. Source documents frequently contain {"tool":"TypeScript"}; only
  // the schemas exposed for this request are callable.
  if (!toolNames.has(name)) return null;
  let args: Record<string, unknown> = {};
  let found = false;
  /** A payload the call DID carry, kept so a parse failure can name it instead of vanishing. */
  let unparsedArgs = "";
  for (const k of ARG_KEYS) {
    const v = lifted[k];
    if (isDict(v)) {
      args = v;
      found = true;
      break;
    }
    if (typeof v === "string") {
      if (v.length > unparsedArgs.length) unparsedArgs = v;
      const parsed = loadsLenient(v);
      if (isDict(parsed)) {
        args = parsed;
        found = true;
        break;
      }
    }
  }
  if (!found) {
    // Args as TOP-LEVEL keys: {"tool":"read_file","path":"x.py"} — treat the
    // leftovers as the arguments.
    const leftovers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(lifted)) {
      if (!NAME_KEYS.includes(k) && !ARG_KEYS.includes(k) && k !== "type") {
        leftovers[k] = v;
      }
    }
    if (Object.keys(leftovers).length) args = leftovers;
    else if (unparsedArgs) {
      // The call named a real tool AND carried an arguments payload that did not
      // survive parsing — a truncated `write_file` body is the common case.
      // Returning `{}` here is indistinguishable from a deliberate empty call:
      // MEASURED (`run_muyfwgk2_ikzmx1`, 2026-10-07) two consecutive `write_file`
      // turns reached the registry as `{}`, and the model was told "the call
      // arrived with NO arguments at all", so it retried the same oversized
      // payload. Carry the payload instead so the loop refuses it precisely and
      // the durable ledger keeps the bytes.
      return {
        id: nextCallId(),
        name,
        arguments: {},
        argumentError: {
          message:
            `text tool call for ${JSON.stringify(name)} carried an arguments payload that is not ` +
            `parseable JSON (${unparsedArgs.length} chars received)`,
          raw: unparsedArgs,
        },
      };
    }
  }
  return { id: nextCallId(), name, arguments: args };
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/** A tool_calls wrapper is a batch, not a request to execute only its first item. */
function coerceMany(data: unknown, names: Set<string>): ParsedToolCall[] {
  if (Array.isArray(data)) return data.flatMap(item => coerceMany(item, names));
  if (isDict(data) && !NAME_KEYS.some(key => typeof data[key] === "string" || isDict(data[key]))) {
    for (const key of WRAPPER_KEYS) {
      if (Array.isArray(data[key]) || isDict(data[key])) return coerceMany(data[key], names);
    }
  }
  const call = coerce(data, names);
  return call ? [call] : [];
}

const ATTEMPT_MARKERS = [
  "```tool",
  "<tool_call",
  "<function=",
  "<function name=",
  '"tool"',
  '"tool_name"',
  '"arguments"',
];

export function parseToolCalls(text: string, toolNames: string[] = []): ToolParseResult {
  const names = new Set(toolNames);
  const calls: ParsedToolCall[] = [];
  const spans: Array<[number, number]> = [];
  let parseFailures = 0;

  // 1) XML / Hermes function blocks.
  const xml = parseXmlCalls(text);
  calls.push(...xml.calls.filter((call) => names.has(call.name)));

  // A whole-response array or fenced batch is explicit transport. Do not scan
  // arbitrary prose/quoted documentation for actions.
  const envelope = xml.text.trim();
  const fenced = /^```(?:tool|json)?\s*\n?([\s\S]*?)\s*```$/.exec(envelope);
  const whole = loadsLenient(fenced ? fenced[1] : envelope);
  if (Array.isArray(whole) || (isDict(whole) && WRAPPER_KEYS.some(key => Array.isArray(whole[key])))) {
    const batch = coerceMany(whole, names);
    if (batch.length) return { calls: [...calls, ...batch], residual: "", parseFailures: 0, attempted: false };
  }

  // 2) JSON objects over the XML-stripped text (no double counting).
  for (const [start, end, blob] of iterBalancedObjects(xml.text)) {
    const trimmed = xml.text.trim();
    const wholeResponse = trimmed === blob.trim();
    const prefix = xml.text.slice(0, start);
    const suffix = xml.text.slice(end);
    const fenceStart = prefix.lastIndexOf("```tool");
    const fenceEnd = suffix.indexOf("```");
    const payloadStart = fenceStart + "```tool".length;
    let precedingPayload = prefix.slice(payloadStart);
    for (const [a, b] of [...spans].reverse()) {
      if (a >= payloadStart) precedingPayload = precedingPayload.slice(0, a - payloadStart) + precedingPayload.slice(b - payloadStart);
    }
    const explicitFence = fenceStart >= 0 && fenceEnd >= 0 &&
      precedingPayload.trim() === "";
    if (!wholeResponse && !explicitFence) continue;
    const data = loadsLenient(blob);
    if (data === undefined) {
      // Count as a failure only if it smelled like a tool call.
      if (/"(?:tool|name|tool_name|function|arguments|args)"\s*:/.test(blob)) {
        parseFailures += 1;
      }
      continue;
    }
    const recovered = coerceMany(data, names);
    if (recovered.length) {
      calls.push(...recovered);
      spans.push([start, end]);
    }
  }

  const residual = stripSpans(xml.text, spans);
  const attempted =
    calls.length === 0 &&
    (parseFailures > 0 || ATTEMPT_MARKERS.some((m) => text.includes(m)));
  return { calls, residual, parseFailures, attempted };
}

/** DeepSeek / Qwen-style think tags left in content when reasoning-format=none. */
const THINK_BLOCK_RE = /<think>([\s\S]*?)<\/think>/gi;
const THINK_OPEN_ONLY_RE = /<think>([\s\S]*)$/i;

/**
 * Split embedded think tags out of content. Returns empty reasoning when none.
 */
export function splitThinkTags(text: string): { reasoningText: string; content: string } {
  const raw = String(text ?? "");
  if (!/<think>/i.test(raw)) return { reasoningText: "", content: raw };
  const parts: string[] = [];
  let content = raw.replace(THINK_BLOCK_RE, (_m, inner: string) => {
    const t = String(inner ?? "").trim();
    if (t) parts.push(t);
    return "";
  });
  const open = content.match(THINK_OPEN_ONLY_RE);
  if (open) {
    const t = String(open[1] ?? "").trim();
    if (t) parts.push(t);
    content = content.slice(0, open.index).trim();
  }
  return { reasoningText: parts.join("\n\n").trim(), content: content.trim() };
}

export type ThinkStreamSegment = {
  type: "content" | "reasoning";
  text: string;
};

/**
 * Incrementally separates embedded <think> blocks without assuming token or
 * SSE chunk boundaries. llama.cpp may return reasoning either in
 * reasoning_content or unparsed in message.content; the latter must still be
 * routed to VIEW as it arrives rather than appearing as answer text.
 */
export class ThinkTagStreamSplitter {
  private mode: "content" | "reasoning" = "content";
  private pending = "";

  push(chunk: string): ThinkStreamSegment[] {
    this.pending += String(chunk ?? "");
    return this.drain(false);
  }

  finish(): ThinkStreamSegment[] {
    return this.drain(true);
  }

  private drain(final: boolean): ThinkStreamSegment[] {
    const out: ThinkStreamSegment[] = [];
    for (;;) {
      const marker = this.mode === "content" ? "<think>" : "</think>";
      const lower = this.pending.toLowerCase();
      const at = lower.indexOf(marker);
      if (at >= 0) {
        if (at > 0) out.push({ type: this.mode, text: this.pending.slice(0, at) });
        this.pending = this.pending.slice(at + marker.length);
        this.mode = this.mode === "content" ? "reasoning" : "content";
        continue;
      }

      if (final) {
        if (this.pending) out.push({ type: this.mode, text: this.pending });
        this.pending = "";
        break;
      }

      // Retain only a suffix that could be the beginning of a split marker.
      // Ordinary content is delayed by at most marker.length - 1 characters.
      let keep = 0;
      const max = Math.min(this.pending.length, marker.length - 1);
      for (let size = max; size > 0; size -= 1) {
        if (lower.endsWith(marker.slice(0, size))) {
          keep = size;
          break;
        }
      }
      const emitLength = this.pending.length - keep;
      if (emitLength > 0) {
        out.push({ type: this.mode, text: this.pending.slice(0, emitLength) });
        this.pending = this.pending.slice(emitLength);
      }
      break;
    }
    return out.filter((segment) => segment.text.length > 0);
  }
}

export interface ResolveToolCallsInput {
  content: string;
  reasoningText?: string;
  nativeCalls?: ParsedToolCall[];
  toolNames: string[];
}

export interface ResolveToolCallsOutput {
  text: string;
  toolCalls: ParsedToolCall[];
  reasoningText: string;
  textToolParse?: TextToolParseInfo;
}

/**
 * Prefer native tool_calls, else parse content, else salvage from reasoning.
 * Content/native always wins over reasoning (no merge/doubling).
 */
export function resolveToolCallsFromResponse(
  input: ResolveToolCallsInput,
): ResolveToolCallsOutput {
  const toolNames = input.toolNames ?? [];
  const split = splitThinkTags(input.content ?? "");
  let reasoningText = String(input.reasoningText ?? "").trim();
  if (split.reasoningText) {
    const normalizedSeparate = reasoningText.replace(/\s+/g, " ").trim();
    const normalizedEmbedded = split.reasoningText.replace(/\s+/g, " ").trim();
    if (!reasoningText) {
      reasoningText = split.reasoningText;
    } else if (
      normalizedSeparate !== normalizedEmbedded &&
      !normalizedSeparate.includes(normalizedEmbedded) &&
      !normalizedEmbedded.includes(normalizedSeparate)
    ) {
      reasoningText = `${reasoningText}\n\n${split.reasoningText}`.trim();
    }
  }
  const content = split.content;
  const activeNames = new Set(toolNames);
  const native = (input.nativeCalls ?? []).filter((tc) => tc.name && activeNames.has(tc.name));

  if (native.length) {
    return { text: content, toolCalls: native, reasoningText };
  }

  if (toolNames.length) {
    const fromContent = parseToolCalls(content, toolNames);
    if (fromContent.calls.length) {
      return {
        text: fromContent.residual,
        toolCalls: fromContent.calls,
        reasoningText,
        textToolParse: {
          attempted: fromContent.attempted,
          parseFailures: fromContent.parseFailures,
        },
      };
    }
    if (reasoningText) {
      const fromReasoning = parseToolCalls(reasoningText, toolNames);
      if (fromReasoning.calls.length) {
        return {
          text: content,
          toolCalls: fromReasoning.calls,
          reasoningText: fromReasoning.residual || reasoningText,
          textToolParse: {
            attempted: false,
            parseFailures: fromReasoning.parseFailures,
            salvagedFromReasoning: true,
          },
        };
      }
    }
    return {
      text: fromContent.residual,
      toolCalls: [],
      reasoningText,
      textToolParse: {
        attempted: fromContent.attempted,
        parseFailures: fromContent.parseFailures,
      },
    };
  }

  return { text: content, toolCalls: [], reasoningText };
}

function stripSpans(text: string, spans: Array<[number, number]>): string {
  if (!spans.length) return text.trim();
  const parts: string[] = [];
  let last = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    parts.push(text.slice(last, start));
    last = end;
  }
  parts.push(text.slice(last));
  return parts
    .join("")
    .replace(/```(?:tool|tool_call|json)?\s*```/g, "")
    .replace(/<\/?tool_call>/g, "")
    .replace(/```(?:tool|tool_call|json)?/g, "")
    .replace(/```/g, "")
    .trim();
}
