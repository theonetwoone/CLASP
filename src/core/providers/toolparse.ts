// Lenient tool-call parsing for models without native function calling.
// Ported from claspide/providers/toolcall_parser.py — same behaviors:
// XML/Hermes <function=name><parameter=k>v</parameter> blocks, balanced-JSON
// scanning (fences optional), tool-name-as-key, top-level-args coercion, and
// a lenient JSON repair pass for weak local models.

import { type ChatMessage, ParsedToolCall, TextToolParseInfo, ToolSpec } from "./types";

/** Leave original parts intact for resuming the source provider. Only
 * Chat Completions extensions can be replayed as Chat Completions fields. */
export function foreignChatMetadata(m: ChatMessage): boolean {
  const data = m.providerMeta as Record<string, unknown> | undefined;
  const reasoning = m.reasoningMeta as Record<string, unknown> | undefined;
  return m.role === "assistant" && (
    Array.isArray(reasoning) || typeof reasoning?.responsesModel === "string" ||
    Array.isArray((data?.content as {parts?: unknown} | undefined)?.parts) ||
    data?.stop_reason !== undefined || data?.finishReason !== undefined ||
    !!m.toolCalls?.some(call => call.meta?.provider === "anthropic" || call.meta?.provider === "gemini")
  );
}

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
    if (typeof input.raw !== "string") throw new Error("arguments must be a JSON object");
    const value = parseUniqueJson(rawText);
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
  // File and patch bodies can themselves look exactly like JSON or scalars.
  if (/^(content|oldText|newText)$/i.test(parameter)) return s.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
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
          Object.defineProperty(args, key, {
            value: coerceScalar(pm[2], key), enumerable: true, configurable: true, writable: true,
          });
          spans.push([pm.index, pm.index + pm[0].length]);
        }
      }
      const invalid = duplicate || /<\/?(?:function|parameter)\b/i.test(stripSpans(body, spans));
      calls.push({ id: nextCallId(), name: name.trim(), arguments: args,
        ...(invalid ? { argumentError: {
          message: `XML tool call for ${JSON.stringify(name.trim())} has ${duplicate ? "duplicate" : "unparsed"} parameters; resend complete named arguments`, raw: body,
        } } : {}),
      });
      return "";
    });
  let out = consume(XML_FUNC_RE, text);
  out = consume(XML_FUNC_ATTR_RE, out);
  const openWrappers = out.match(/<tool_call\s*>/gi)?.length ?? 0;
  const closeWrappers = out.match(/<\/tool_call\s*>/gi)?.length ?? 0;
  if (openWrappers !== closeWrappers || /<function\b/i.test(out)) {
    for (const call of calls) call.argumentError ??= {
      message: "Incomplete XML tool batch. Nothing executed. Resend complete calls with closing tags.",
      raw: JSON.stringify(call.arguments),
    };
  }
  out = out.replace(/<\/?tool_call\s*>/g, "");

  // Keep partial fields for diagnostics only. A complete sibling in a cut
  // batch is also uncommitted, even if the relay lost its stop reason.
  {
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
      calls.push({ id: nextCallId(), name: trunc[1].trim(), arguments: args });
      calls[calls.length - 1].argumentError = {
        message: "Incomplete XML tool call. Nothing executed. Resend a complete call with closing tags.",
        raw: trunc[0],
      };
      out = out.slice(0, trunc.index ?? 0);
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

/** Index immediately past a closed literal. Skip escapes in pairs so even
 * long file bodies, escaped backslashes and unicode escapes are unambiguous. */
function quotedEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === text[start]) return i + 1;
  }
  throw new SyntaxError("Unterminated string");
}

/** JSON.parse keeps just the last occurrence of a key. Check the original
 * spelling as well as escaped aliases before accepting the decoded object.
 * Arrays don't need their own scope because only objects have named keys. */
function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  if (!text.includes(",")) return value;
  const stack: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") stack.push(new Set());
    else if (c === "}") stack.pop();
    else if (c === '"') {
      const end = quotedEnd(text, i);
      let next = end;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === ":") {
        const keys = stack[stack.length - 1];
        const key: string = JSON.parse(text.slice(i, end));
        if (keys.has(key)) throw new SyntaxError("Duplicate JSON object key in tool payload");
        keys.add(key);
      }
      i = end - 1;
    }
  }
  return value;
}

/** Repair structural tokens only. Never run punctuation or keyword
 * substitutions over a quoted key, command, file body or nested JSON string. */
function repairJson(blob: string): string {
  const parts: string[] = [];
  for (let i = 0; i < blob.length;) {
    const start = i;
    const quote = blob[i];
    if (quote !== '"' && quote !== "'") {
      while (i < blob.length && blob[i] !== '"' && blob[i] !== "'") i++;
      parts.push(blob.slice(start, i)
        .replace(/,\s*([}\]])/g, "$1")
        .replace(/\bTrue\b/g, "true").replace(/\bFalse\b/g, "false").replace(/\bNone\b/g, "null"));
      continue;
    }
    i = quotedEnd(blob, start);
    // Convert Python-style delimiters and raw control bytes. Keep existing
    // JSON escapes intact, including escaped quotes and pairs of backslashes.
    const body = blob.slice(start + 1, i - 1).replace(/\\[\s\S]|["\u0000-\u001f]/g, token => {
      if (token[0] === "\\") return quote === "'" && token === "\\'" ? "'" : token;
      return JSON.stringify(token).slice(1, -1);
    });
    parts.push('"', body, '"');
  }
  // Existing compatibility shorthands, anchored to the outer call header.
  return parts.join("")
    .replace(/^(\s*\{\s*"(?:tool|name|tool_name|function)"\s*:\s*"[a-zA-Z0-9_.-]+"\s*,\s*)\{/, '$1"arguments": {')
    .replace(/^\s*\{\s*"([a-zA-Z0-9_.-]+)"\s*,\s*("(?:arguments|args|parameters|params|input)"\s*:)/,
      '{"tool": "$1", $2');
}

/** Undefined distinguishes malformed input from a deliberate null value. */
export function loadsLenient(blob: string): unknown {
  try {
    return parseUniqueJson(blob);
  } catch {
    try { return parseUniqueJson(repairJson(blob)); }
    catch { return undefined; }
  }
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
      name = onlyKey;
      lifted = { arguments: lifted[onlyKey] };
    }
  }
  if (!name) return null;
  // Explicit names are not trusted merely because the JSON shape resembles a
  // call. Source documents frequently contain {"tool":"TypeScript"}; only
  // the schemas exposed for this request are callable.
  if (!toolNames.has(name)) return null;
  const keys = ARG_KEYS.filter(k => Object.hasOwn(lifted, k));
  if (keys.length) {
    const raw = lifted[keys[0]];
    const args = typeof raw === "string" ? loadsLenient(raw) : raw;
    if (keys.length > 1 || !isDict(args)) {
      const unparsedArgs = typeof raw === "string" ? raw : JSON.stringify(raw);
      // The call named a real tool AND carried an arguments payload that did not
      // survive parsing — a truncated `write_file` body is the common case.
      // Returning `{}` here is indistinguishable from a deliberate empty call:
      // MEASURED (`run_example_1683f8`, 2026-10-07) two consecutive `write_file`
      // turns reached the registry as `{}`, and the model was told "the call
      // arrived with NO arguments at all", so it retried the same oversized
      // payload. Carry the payload instead so the loop refuses it precisely and
      // the durable ledger keeps the bytes.
      return {
        id: nextCallId(),
        name,
        arguments: {},
        argumentError: {
          message: keys.length > 1 ? "Ambiguous tool arguments. Send one arguments object." :
            `text tool call for ${JSON.stringify(name)} carried an arguments payload that is not ` +
            `parseable JSON (${unparsedArgs.length} chars received)`,
          raw: unparsedArgs,
        },
      };
    }
    return { id: nextCallId(), name, arguments: args };
  }
  // Only a call that omitted the arguments envelope can use top-level keys.
  const leftovers = Object.fromEntries(Object.entries(lifted).filter(([k]) => !NAME_KEYS.includes(k) && k !== "type"));
  return { id: nextCallId(), name, arguments: leftovers };
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/** A tool_calls wrapper is a batch, not a request to execute only its first item. */
function coerceMany(data: unknown, names: Set<string>): ParsedToolCall[] {
  if (Array.isArray(data)) {
    const groups = data.map(item => coerceMany(item, names));
    const calls = groups.flat();
    if (groups.some(group => !group.length)) {
      for (const call of calls) call.argumentError ??= {
        message: "Incomplete tool array. One or more entries had no recognizable action.",
        raw: JSON.stringify(call.arguments),
      };
    }
    return calls;
  }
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

  // Avoid interpreting example XML inside a JSON file body as another call.
  // Only strip a Hermes wrapper when the closing delimiter is present.
  const wrapped = /^\s*<tool_call\s*>\s*([\[{][\s\S]*?)\s*<\/tool_call\s*>\s*$/.exec(text);
  const jsonEnvelope = /^\s*(?:<tool_call\s*>\s*)?[\[{]/.test(text) ||
    (!/^\s*(?:<tool_call\s*>\s*)?<function\b/.test(text) && /```(?:tool|json)?\s*[\[{]/.test(text));
  const xml = jsonEnvelope ? { text: wrapped?.[1] ?? text, calls: [] } : parseXmlCalls(text);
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
  const lastInFence = new Map<number, number>();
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
      if (explicitFence) lastInFence.set(fenceStart, end);
    }
  }

  // A cut second object inside a closed fence must not commit the first.
  for (const end of lastInFence.values()) {
    if (!/^\s*```/.test(xml.text.slice(end))) {
      parseFailures++;
      for (const call of calls) call.argumentError ??= {
        message: "Incomplete tool batch. Retry with a complete fenced payload.",
        raw: JSON.stringify(call.arguments),
      };
      break;
    }
  }

  const residual = stripSpans(xml.text, spans);
  if (calls.length && /```tool\s*[\[{]/.test(stripSpans(xml.text, spans, true))) {
    parseFailures++;
    for (const call of calls) call.argumentError ??= {
      message: "An additional tool fence was unreadable. Retry with a complete batch.",
      raw: JSON.stringify(call.arguments),
    };
  }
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

/** Native tools should only be disabled after an explicit capability error.
 * A schema error, unmatched call ID, quota refusal or missing thinking state
 * says nothing about whether native transport works. */
export function rejectsNativeToolTransport(status: number, body: string): boolean {
  if (![400, 422].includes(status)) return false;
  const reason = body.slice(0, 4096);
  if (/reasoning_content|tool_call_id|tool_choice|parallel_tool_calls|schema|parameters|arguments|strict/i.test(reason)) return false;
  return /\b(?:tools?|tool[ _-]calls?|tool[ _-]calling|function[ _-]calling|functions?)\b["'` ]*(?:(?:is|are)\s+)?(?:unsupported|not supported|not available|not implemented|disabled|not allowed)\b/i.test(reason) ||
    /\b(?:does not support|doesn't support|unsupported|unknown (?:parameter|field)|unrecognized request argument supplied)\b[:\s"'`]*(?:native\s+)?(?:tools|tool[ _-]calls?|tool[ _-]calling|function[ _-]calling|functions)\b/i.test(reason);
}

export type ToolSlot = { id: string; name: string; arguments: string };

/** Some compatible relays stream decoded objects and repeat the function
 * header. Missing parallel indexes are usable only if the ID or order is
 * unambiguous. Never concatenate two unrelated calls into one action. */
export function collectToolDelta(
  slots: Map<number, ToolSlot>, delta: Record<string, unknown>, position: number, batch: number,
): { index: number; slot: ToolSlot } {
  const id = typeof delta.id === "string" ? delta.id : "";
  const existing = id ? [...slots].find(([, v]) => v.id === id)?.[0] : undefined;
  let index = delta.index == null ? existing ?? position : Number(delta.index);
  if (delta.index == null && existing == null) {
    if (batch === 1 && !id && slots.size > 1) throw new Error("Ambiguous tool delta without index or ID.");
    if (batch === 1 && slots.size === 1 && !id) index = slots.keys().next().value!;
    if (id && slots.get(index)?.id) index = Math.max(...slots.keys()) + 1;
  }
  if (!Number.isSafeInteger(index) || index < 0 || existing != null && existing !== index) {
    throw new Error("Inconsistent tool index or duplicate tool ID.");
  }
  const slot = slots.get(index) ?? { id: "", name: "", arguments: "" };
  if (id && slot.id && slot.id !== id) throw new Error("Tool call ID changed during generation.");
  if (id) slot.id = id;
  const fn = (delta.function || {}) as Record<string, unknown>;
  if (typeof fn.name === "string" && fn.name !== slot.name) slot.name += fn.name;
  if (typeof fn.arguments === "string") slot.arguments += fn.arguments;
  else if (fn.arguments != null) {
    if (typeof fn.arguments !== "object" || Array.isArray(fn.arguments)) throw new Error("Invalid tool argument delta.");
    slot.arguments += JSON.stringify(fn.arguments);
  }
  slots.set(index, slot);
  return { index, slot };
}

/** A capped batch can end directly after one syntactically complete call.
 * Treat the entire batch as incomplete and let the existing retry path
 * supply feedback without dispatching any of its actions. */
export function guardToolBatch(calls: ParsedToolCall[], finish: unknown): ParsedToolCall[] {
  // Length limits can strike mid-header. Keep the provider's metadata for
  // recovery and never dispatch even a syntactically complete prefix.
  if (["length", "max_tokens", "max_output_tokens", "incomplete"].includes(String(finish))) {
    return calls.map(c => ({
      ...c, arguments: {}, argumentError: c.argumentError ?? {
        raw: JSON.stringify(c.arguments),
        message: "Output limit reached before the full tool batch was committed. Nothing executed. Retry a smaller batch.",
      },
    }));
  }
  if (calls.some(c => !c.id.trim() || !c.name.trim())) throw new Error("Provider returned an empty tool ID or name. No calls were dispatched.");
  const ids = new Set(calls.map(c => c.id.trim()));
  if (ids.size !== calls.length) throw new Error("Provider returned duplicate tool IDs. No calls were dispatched.");
  return calls;
}

export interface ResolveToolCallsInput {
  /** Reasoning channels contain proposals and may include examples of actions. */
  allowReasoningCalls?: boolean;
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
    if (reasoningText && input.allowReasoningCalls !== false) {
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

function stripSpans(text: string, spans: Array<[number, number]>, keepFences = false): string {
  if (!spans.length) return text.trim();
  const parts: string[] = [];
  let last = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    parts.push(text.slice(last, start));
    last = end;
  }
  parts.push(text.slice(last));
  if (keepFences) return parts.join("");
  return parts
    .join("")
    .replace(/```(?:tool|tool_call|json)?\s*```/g, "")
    .replace(/<\/?tool_call>/g, "")
    .replace(/```(?:tool|tool_call|json)?/g, "")
    .replace(/```/g, "")
    .trim();
}
