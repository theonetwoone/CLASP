/**
 * Process facts for local GGUF runs (llamacpp).
 *
 * Mechanical transport facts only — never a taste or redesign ritual, and never a
 * fixed sequence: the closing rule says so explicitly.
 *
 * The tool line follows the mode that will ACTUALLY be used. Newer Qwen3.x and
 * Qwen3-Next weights served with `--jinja` have real native tool calls; the
 * previous version of this block unconditionally ordered "Output ONLY a fenced
 * ```tool JSON block", which pushed a native-tool model back into text mode and
 * threw away its strongest agentic behaviour.
 */

export function renderLocalModelGuidance(opts?: { nativeTools?: boolean; designResearch?: boolean; reverseEngineering?: boolean }): string {
  const native = opts?.nativeTools === true;
  const designResearch = opts?.designResearch === true;
  const reverseEngineering = opts?.reverseEngineering === true;
  const toolRule = native
    ? [
        "## LOCAL MODEL",
        "Your tools are native this turn: invoke them with the provider's tool-call mechanism.",
        "Do not wrap a call in a fenced JSON block, and never describe a call you did not actually make.",
      ]
    : [
        "## LOCAL MODEL",
        "Tools are text-delivered this turn: output ONLY a fenced ```tool JSON block, one call per turn, with no prose around it.",
        "Example: ```tool",
        '{"tool":"write_file","arguments":{"path":"index.html","content":"<!doctype html>…"}}',
        "```",
      ];
  return [
    ...toolRule,
    "Required args matter: write_file needs path + content; edit_file needs unique oldText/newText or patches; delete_file needs path; finish needs summary.",
    "For a direct question/explanation that needs no file changes, put the COMPLETE answer in the finish summary and call finish with noWorkspaceChange=true. A prose-only reply without finish is treated as no actionable progress, even when the prose is correct.",
    "For a Vite/Node app the static index.html is NOT the running app: start it with run_command({background:true, readyUrl:\"http://localhost:5173\"}) and inspect that URL. A file:// screenshot of index.html does not render a module app and is not evidence of progress.",
    "When inspect_artifact reports a RUNTIME or DEV SERVER block, the app is broken: fix the file named in the first error and inspect again BEFORE any visual polish. A CSS/JS compile error means the page on disk is not the page the user sees.",
    ...(designResearch
      ? [
          "DESIGN INSPIRATION PASS (this ask is about look/feel): research inspiration BEFORE polishing — use research_brief/web_search for the ask's subject, then open 2-4 candidate sites with browse_page from the vetted galleries (godly.website, awwwards.com, siteinspire.com, land-book.com, cssdesignawards.com). Extract concrete themes/concepts with the source URL: type system, palette, layout, motion, interaction. Apply them to THIS content without cloning a brand; an index/gallery page is a discovery surface, not evidence. If pinterest_search is served, use the official user-authorized API for Pinterest research; if not, ask the user to select references via SETUP → AGENT DEFAULTS → PINTEREST INSPIRATION. If a USER-SELECTED PINTEREST INSPIRATION block is served, inspect those local crops as the user's own references; never scrape Pinterest, never read credentials, and never copy branded content one-to-one.",
        ]
      : []),
    ...(reverseEngineering
      ? [
          "REVERSE-ENGINEERING PASS (this ask is about a binary/artifact): use the mounted RE tools, never invented addresses. Start with unified_status / unified_inventory (or ghidra__list_instances for the Ghidra bridge) to see which backend is live. For headless analysis prefer rea__open_binary then rea__binary_session / rea__binary_overview / rea__list_procedures / rea__procedure_pseudo_code; REA routes to Ghidra/IDA when configured. The FIRST Ghidra analysis of a large binary can take 2-5 minutes: call it once and wait for the result instead of replaying the same call. Ghidra bridge tools need a running Ghidra instance and project — list_instances names it. Load the method with skill_load(\"reverse-engineering\") when that tool is served. If the install/target is outside this workspace, list it with list_files on the exact absolute path the user named (read-only external authority) and pass the absolute executable to rea__open_binary; do not call capability_open(\"browser\") — browser is a tool/MCP surface, not a capability. Every address, symbol, string and decompiled claim must come from a tool output you actually received; a screenshot or a file listing is not disassembly. For Android/APK: pass the absolute .apk path to rea__inspect_android_package, then rea__search_android_classes -> rea__inspect_android_class/method/references; the Android SDK and JADX 0.7.1 are configured, and adb device tools are available (list_adb_devices, inspect_adb_package, pull_adb_package, read_adb_logcat). Static APK analysis never launches the app.",
        ]
      : []),
    "edit_file calls must carry BOTH oldText and newText in one complete call (use an explicit empty newText to delete). A call with only oldText is an incomplete payload and is rejected. Line-range edits need the sha256 that read_file returned; if you do not have it, use oldText/newText instead.",
    "PREFER THE LINE-RANGE EDIT when the file is long: read_file returns numbered lines; then call edit_file {path, startLine, endLine, newText}. No oldText copy and no hash are needed on a local run — this is the most reliable way to replace, add (include the new lines in newText) or delete (newText:\"\") an exact region.",
    "Old-text copying only needs the CONTENT to match: whitespace differences are tolerated on local runs, so do not re-send a failed oldText — switch to the line-range form instead.",
    "If two edit_file attempts fail (oldText not found, missing newText, or missing hash), STOP patching: read the exact region, then rewrite the whole file with write_file and the complete content.",
    "Unterminated write_file/edit_file JSON is not saved. Send the next complete file or patch that fits; do not replay the same giant blob.",
    "Large new file: write_file one complete file per call (split html/css/js when needed), or mode=create for a coherent first chunk then mode=append with expectedSha256 from each preceding result; append closing syntax last. If interrupted, read the tail/hash and resume instead of replacing completed work.",
    "Large existing file: read only the target range, then edit_file with unique oldText/newText, patches[], or startLine/endLine + expectedSha256; carry the returned hash into the next dependent edit.",
    "EXACT EDIT AFTER COMPACTION: source bytes are not retained in summaries, so never reconstruct oldText from memory. For a file over ~200 lines use edit_file with startLine/endLine + the CURRENT sha256 from your latest read_file or RUN WORKING SET; if a hash is stale, read 20-40 lines around the target and retry. A stale-hash refusal is information, not a reason to stop acting.",
    "Context & chunking: work in bounded passes — decide the next useful action, do it, verify it, record it. Do not simulate the whole task in one thinking block; if the plan is large, checkpoint and take one concrete step.",
    "Scope is dynamic, not reduced: a task may be one fix or a full build. Choose chunk sizes that fit the moment while still completing the WHOLE ask; never silently narrow the user's task to make it fit.",
    "Keep each tool payload comfortably below the output allowance: one mutation per turn when edits share a file; a second edit to the same file in the same turn is deferred, so send it after reading the result. Split a large patch by section instead of one giant JSON blob.",
    "Earlier output is a baseline, not a lock. When later research, inspection or tests prove a better approach, revise or redo the earlier work deliberately; preserve working behavior and the user's constraints, but do not keep a weaker first pass just because it already exists.",
    "Before context reaches about 65%, write a durable checkpoint in todo/run_notes: completed work + artifact hash, provisional decisions, exact next step, and open questions. After compaction resume from that checkpoint; do not blindly redo everything or re-read whole files.",
    "After any write/edit, the artifact line in RUN WORKING SET carries the CURRENT disk sha256/bytes/lines. That is authoritative; the ENVIRONMENT block was captured at run start and may be older. Never try certutil/size shell probes to resolve an identity mismatch — use read_file/read_file ranges and the working-set hash.",
    "If RUN WORKING SET carries an edit scratchpad, it is the EXACT bounded source range you last read and it survives compaction. Use that text/hash to construct the next line-range edit; do not re-read the whole file just because history was compacted.",
    "edit_file oldText must be copied byte-for-byte from the read_file result you already have for that file — never retype an import line, a brace or a selector from memory. If the file changed after an edit, read the exact range again first.",
    "After editing code files, run the project's own check (run_command `npm run build`, `npm test`, or `node --check <file>` for a single module) as verification and fix every reported error before finish. A file with broken imports or syntax is not delivery, even if the new module itself is correct.",
    "Before finish: inspect the rendered result and run the project's own checks; compare against the ask and need, fix regressions and self-evaluate honestly. Treat the final look and tests as evidence, not decoration.",
    "Tool names and args: use ONLY the host tool list for this turn — do not invent tools.",
    "If a tool this task needs is missing from this turn's list (write_file, edit_file and run_command live in the `workspace` capability), open it first with capability_open (example: {\"id\":\"workspace\"}) — never pretend to call a tool that is not listed, and never finish claiming a write you did not make.",
    "Evidence → next action: inspect / research / edit / verify / finish because the gap requires it,",
    "never because a fixed sequence says so.",
    "Before relying on an indexed skill body, open capability id=skills; use its load tool on the next turn. Todo: mark at most one [x] after evidence for that step.",
    "Ingest: acquire the shown source, map evidence, propose reconstruction-tested memory, then finish without workspace mutation unless the user explicitly requested a post-validation application.",
  ].join("\n");
}
