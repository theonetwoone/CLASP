/**
 * INSPECT-SESSION — read a CLASP session log and answer "what did the model actually see and do?"
 *
 * Written because "the research didn't carry over" is unanswerable by inspection of the code: the
 * session JSONL is the only record of which context blocks were served and which tools were called.
 *
 * Usage: node scripts/design-dna/inspect-session.cjs <path-to-session.jsonl> [more.jsonl ...]
 */
const fs = require("fs");
const path = require("path");

const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const receiptKey = (process.argv.find((a) => a.startsWith("--receipt=")) || "").split("=")[1] || "";
if (!files.length) {
  console.error("usage: node scripts/design-dna/inspect-session.cjs <session.jsonl> [--receipt=skills]");
  process.exit(1);
}

/** Print the region around a key so a receipt can be read without dumping the whole log. */
if (receiptKey) {
  for (const file of files) {
    const raw = fs.readFileSync(file, "utf8");
    const needle = `"${receiptKey}"`;
    let at = raw.indexOf(needle);
    let shown = 0;
    while (at >= 0 && shown < 4) {
      console.log(`\n--- ${path.basename(file)} @${at} ---`);
      console.log(raw.slice(Math.max(0, at - 320), at + 700).replace(/\\n/g, "\n"));
      shown += 1;
      at = raw.indexOf(needle, at + 1);
    }
    if (!shown) console.log(`no ${needle} in ${path.basename(file)}`);
  }
  process.exit(0);
}

const WANTED = [
  "look-and-feel-transfer", "candidate-discovery", "asset-sourcing",
  "research-candidate-quality", "what-impressive-means", "verify-before-finish",
  "skill_load", "skill_save", "design-dna", "## SKILLS", "## RESEARCH", "## DESIGN",
];

function walk(obj, visit, depth = 0) {
  if (depth > 8 || obj === null || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const v of obj) walk(v, visit, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    visit(k, v);
    walk(v, visit, depth + 1);
  }
}

for (const file of files) {
  const raw = fs.readFileSync(file, "utf8");
  const lines = raw.split("\n").filter((l) => l.trim());
  console.log(`\n=== ${path.basename(file)} — ${lines.length} events, ${(raw.length / 1024).toFixed(0)} KB ===`);

  const eventTypes = new Map();
  const toolCalls = new Map();
  const keyCounts = new Map();
  const promptBlocks = new Set();
  let model = "";
  let provider = "";
  const toolNames = new Set();

  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const type = ev.type || ev.kind || ev.event || "unknown";
    eventTypes.set(type, (eventTypes.get(type) || 0) + 1);
    walk(ev, (k, v) => {
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
      if (typeof v === "string") {
        if (k === "model" && !model) model = v;
        if (k === "provider" && !provider) provider = v;
        // A served context block is usually a keyed text: collect the key names.
        if (/^(skills|research|memory|standard|task|project|environment|contextPlan|designLanguage)$/i.test(k)) promptBlocks.add(k);
      }
    });
    // Tool calls: name appears under several shapes across versions.
    for (const m of JSON.stringify(ev).matchAll(/"(?:tool|toolName|name)":"([a-z_]{3,40})"/g)) {
      const n = m[1];
      if (/^(read_file|write_file|edit_file|run_command|browse_page|web_search|research_|skill_|todo|memory_|verify_ui|search_files|git_|ingest|fetch_url|open_preview|run_notes)/.test(n)) {
        toolNames.add(n);
      }
    }
  }

  console.log(`model=${model || "(not in log)"} provider=${provider || "(not in log)"}`);
  console.log(`event types: ${Array.from(eventTypes.entries()).map(([k, v]) => `${k}×${v}`).slice(0, 12).join(", ")}`);
  console.log(`context-ish key names present: ${Array.from(promptBlocks).join(", ") || "(none)"}`);
  console.log(`tool calls seen: ${Array.from(toolNames).sort().join(", ") || "(none)"}`);

  console.log("\ncapability strings in the raw log:");
  for (const w of WANTED) {
    const n = raw.split(w).length - 1;
    console.log(`  ${String(n).padStart(5)}  ${w}`);
  }

  // Did any tool-call ledger entry mention a design-dna script?
  const scriptHits = Array.from(raw.matchAll(/scripts[\\/]design-dna[\\/][a-z-]+\.cjs/g), (m) => m[0]);
  console.log(`\ndesign-dna script invocations: ${scriptHits.length ? Array.from(new Set(scriptHits)).join(", ") : "NONE"}`);

  // Context receipts: report the block keys the compiler said it served.
  const blockKeys = new Set();
  for (const m of raw.matchAll(/"blocks":\{([^}]{0,2000})\}/g)) {
    for (const k of m[1].matchAll(/"([a-zA-Z]+)":/g)) blockKeys.add(k[1]);
  }
  console.log(`context-receipt block keys: ${Array.from(blockKeys).join(", ") || "(no receipt found)"}`);
}
