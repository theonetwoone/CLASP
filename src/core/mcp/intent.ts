import { safeMcpServerName, type McpClientServer } from "./client-store";
import { pentestRequest } from "./mentions";

/**
 * Native reverse-engineering support.
 *
 * Two jobs:
 *  1. recognise a reversing ask from the wording, so the tool surface is granted without the user
 *     having to know that `@unified` exists;
 *  2. decide WHICH installed MCP server can actually do the job, from the tools it publishes rather
 *     than from a hardcoded server name. Naming a specific server here would break the moment the
 *     server is renamed or a different one is installed.
 */

/**
 * Verbs and prefixes that only appear on a reverse-engineering tool. Deliberately narrow: a generic
 * `binary_search` or `procedure_*` tool is ordinary software work, so the signal is a decompiler /
 * disassembler family or a RE-specific verb, not the word "binary".
 */
const REVERSE_TOOL_PREFIX = /^(?:rea|ida|ghidra|radare2?|rizin|frida|x64dbg|ollydbg|decompiler)__/i;
const REVERSE_TOOL_VERB =
  /(?:decompil|disassembl|disasm|pseudo_?code|il2cpp|cpp2il|ilspy|ghidra|revers[e_]?engineer|symbol_table|function_list)/i;

/** Wording that makes an ask a reversing ask. Multi-signal and specific on purpose: "IDA" as a bare
 *  word, a named decompiler, or an explicit reverse-engineering phrase. Ambiguous engineering words
 *  (hook, binary, patch, dump) only count next to a reversing object. */
const REVERSE_ASK = new RegExp(
  [
    "reverse[- ]?engineer(?:ing|ed|er)?",
    "reverse[- ]?engineer",
    // Common misspellings measured in real asks ("reverese engeneer"): the tag
    // may still grant the server, but the local RE guidance must fire too.
    "\\brever(?:e|es|se|ses|ese|sed)[- ]?eng(?:i|e)neer(?:ing|ed|er)?",
    "\\brever(?:e|es|se|ses|ese|sed)[- ]?engeneer(?:ing|ed|er)?",
    "decompil(?:e|er|ation|ed|ing)",
    "disassembl(?:e|er|y|ed|ing)",
    "\\bdisasm\\b",
    "\\bil2cpp\\b",
    "\\bcpp2il\\b",
    "\\bilspy\\b",
    "\\bghidra\\b",
    "\\bida pro\\b",
    "\\bradare\\b",
    "\\brizin\\b",
    "\\bfrida\\b",
    "\\bx64dbg\\b",
    "\\bcheat engine\\b",
    "\\bbytecode\\b",
    "\\bopcodes?\\b",
    "\\bglobal-metadata\\b",
    "\\basar\\b",
    "\\bfirmware\\b",
    "\\bmalware\\b",
    "\\bobfuscat(?:ed|ion|e)\\b",
    "\\b(?:pe|elf|mach-o) (?:file|binary|header)\\b",
    "\\bapk\\b",
    "\\bipa file\\b",
    "\\b(?:unpack|unpacking) (?:a |the )?(?:binary|executable|apk|ipa|firmware|archive)\\b",
    "\\b(?:crack|cracking) (?:a |the )?(?:binary|app|game|license|licence|serial)\\b",
    "\\b(?:patch|patching) (?:a |the )?(?:binary|executable|apk)\\b",
    "\\bgame mod(?:s|ding)?\\b",
    "\\bmod (?:a|the) game\\b",
    "\\bmemory (?:dump|scan|offset|view)\\b",
    "\\b(?:hook|hooking) (?:a|the) (?:game|binary|function|process)\\b",
    "\\bbinary file format\\b",
    "\\bfile format\\b.*\\b(?:reverse|hex|magic|offset)",
    "\\bwhat (?:file )?format (?:is|does) (?:this|that|it)\\b",
    "\\b(?:identify|decode|parse|unpack) (?:this|the) (?:file )?format\\b",
    "\\bhow is (?:this|the) file (?:laid out|structured|packed)\\b",
    "\\b(?:parse|decode) (?:a |the )?binary\\b.*\\b(?:layout|structure|magic|offset)",
  ].join("|"),
  "i",
);

/** True when the ask is about reading an artifact rather than writing new code. */
export function looksLikeReverseEngineeringAsk(text: string): boolean {
  const value = String(text || "");
  if (!value.trim()) return false;
  return REVERSE_ASK.test(value);
}

/**
 * Servers that are reversing backends by identity, without inspecting their tool list.
 *
 * `unified` is the locally installed aggregator (`C:\Users\example-user\Documents\unified-mcp`) that fronts
 * REA, IDA, Ghidra, ILSpy and Cpp2IL. It is named here so a reversing ask still grants it when its
 * tool snapshot is stale or not yet probed — discovery from tool names (below) covers every other
 * server, including a renamed or additional aggregator.
 */
const REVERSE_SERVER_NAME = /^(?:rea|ida|ghidra|radare2?|rizin|frida|x64dbg|ollydbg|unified)$/i;

/** True when an installed server publishes tools that only a reversing backend exposes. */
export function serverCanReverse(server: Pick<McpClientServer, "name" | "tools">): boolean {
  if (REVERSE_SERVER_NAME.test(server.name)) return true;
  for (const tool of server.tools || []) {
    const name = String(tool?.name || "");
    if (!name) continue;
    if (REVERSE_TOOL_PREFIX.test(name) || REVERSE_TOOL_VERB.test(name)) return true;
  }
  return false;
}

/**
 * Browser-inspection servers and asks.
 *
 * The native browser path (browse_page / inspect_artifact) already observes a page; what it cannot
 * do is run arbitrary JS against it, read the full console, or see network traffic. A server that
 * publishes `browser_navigate` plus any of evaluate / console / snapshot is a full automation
 * backend (the installed Playwright MCP), so it is granted natively for an ask that names one of
 * those inspection needs — the same way a reversing ask grants the reversing backend.
 */
const BROWSER_TOOL_NAVIGATE = /^browser_navigate$/i;
const BROWSER_TOOL_INSPECT = /^browser_(?:evaluate|console_messages|network_requests|snapshot|run_code_unsafe)$/i;

/** True when an installed server can drive and introspect a page (Playwright-class backend). */
export function serverCanInspectBrowser(server: Pick<McpClientServer, "name" | "tools">): boolean {
  let navigates = false;
  let inspects = false;
  for (const tool of server.tools || []) {
    const name = String(tool?.name || "");
    if (BROWSER_TOOL_NAVIGATE.test(name)) navigates = true;
    else if (BROWSER_TOOL_INSPECT.test(name)) inspects = true;
    if (navigates && inspects) return true;
  }
  return false;
}

/**
 * Wording that asks to inspect a RENDERED page rather than author one.
 *
 * Anchored on inspection, not on "css"/"browser"/"design" alone: "write the CSS for the hero" must
 * not mount 71 automation tools, while "pull the computed styles of the hero button" must. Two
 * tiers — a phrase that can only mean browser introspection, or a weaker one that needs an explicit
 * page/browser context. An `@playwright` tag always works regardless of this detector.
 */
const BROWSER_INSPECTION_STRONG = new RegExp(
  [
    "\\bgetcomputedstyle\\b",
    "\\bcomputed (?:style|styles|css|values?)s?\\b",
    "\\baccessibility (?:snapshot|tree)\\b",
    "\\bnetwork (?:requests?|traffic|log)s?\\b",
    "\\bplaywright\\b",
    "\\bbrowser (?:devtools|console|automation)\\b",
    "\\bemulate (?:media|device|mobile|print)\\b",
    "\\b(?:drag and drop|file upload)\\b",
  ].join("|"),
  "i",
);
const BROWSER_INSPECTION_WEAK = new RegExp(
  [
    "\\bconsole (?:errors?|messages?|log|output|warnings?)\\b",
    "\\binspect (?:the |this |a )?(?:page|dom|element|elements|html|site|ui|component)\\b",
    "\\belement(?:'s|s)?\\b[^.\\n]{0,24}\\b(?:html|css|styles?)\\b",
    "\\bpull (?:out )?(?:the )?(?:html|css|styles?|markup)\\b",
    "\\bdrag\\b",
    "\\bverify (?:the |this )?(?:page|ui|site) (?:in|with|using) (?:a |the )?browser\\b",
  ].join("|"),
  "i",
);
const BROWSER_CONTEXT = /\b(?:page|browser|site|dom|rendered|render|url|http|localhost|viewport|preview|live)\b/i;

/** True when the ask needs a page inspected beyond what the native observation path can answer. */
export function looksLikeBrowserInspectionAsk(text: string): boolean {
  const value = String(text || "");
  if (!value.trim()) return false;
  if (BROWSER_INSPECTION_STRONG.test(value)) return true;
  return BROWSER_INSPECTION_WEAK.test(value) && BROWSER_CONTEXT.test(value);
}

/** Servers granted for this ask: the explicit `@name` tags, plus — for a reversing ask — every
 *  installed server whose own tool list proves it can reverse, and — for a page-inspection ask —
 *  every server that can drive and introspect a browser. */
export function selectActiveMcpServers(
  text: string,
  servers: Pick<McpClientServer, "name" | "tools">[],
): string[] {
  // The built-in review accepts supplied notes only. Even explicit extra server
  // tags or a reference to Ghidra inside those notes grant no remote tools.
  if (pentestRequest(text) !== undefined) return [];
  servers = servers.filter(server => server.name !== "pentest");
  const known = new Set(servers.map((server) => server.name));
  const granted = new Set<string>();
  for (const match of String(text || "").matchAll(/(?:^|[\s([{])@(?:mcp:)?([A-Za-z][A-Za-z0-9_.-]*)(?=$|[\s)\]},;:!?])/g)) {
    const name = safeMcpServerName(match[1]);
    if (name && known.has(name)) granted.add(name);
  }
  if (looksLikeReverseEngineeringAsk(text)) {
    for (const server of servers) if (serverCanReverse(server)) granted.add(server.name);
  }
  if (looksLikeBrowserInspectionAsk(text)) {
    for (const server of servers) if (serverCanInspectBrowser(server)) granted.add(server.name);
  }
  return [...granted];
}
