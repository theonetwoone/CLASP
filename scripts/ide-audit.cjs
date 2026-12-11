#!/usr/bin/env node
/* CLASP IDE mode — static conformance audit (owner: ide-verify).
 *
 * Independent, read-only audit of the IDE implementation against
 * docs/IDE-MODE-CONTRACT.md. It never edits source: it prints PASS/FAIL/WARN
 * rows with file:line and exits nonzero when a contract violation is found.
 *
 *   node scripts/ide-audit.cjs            # human table, exit 1 on FAIL
 *   node scripts/ide-audit.cjs --json     # + machine-readable JSON on stdout tail
 *   node scripts/ide-audit.cjs --report   # write test-artifacts/ide/audit-report.json
 *
 * Checks
 *   1  required IDE files exist (contract §0/§2)
 *   2  node --check clean for every src/renderer/ide/*.js
 *   3  index.html loads the exact contract CSS + script order, app.js first
 *   4  module registration: ide/<name>.js registers window.ClaspIDE.modules.<name>
 *   5  renderer is dependency-free: no require/import/export/Node/Electron APIs
 *   6  module CSS has no hard-coded colors (hex/rgb/hsl outside selectors)
 *   7  module CSS only uses theme vars (§6) + locally defined custom properties
 *   8  DOM ids referenced by modules exist in index.html (or are created by JS)
 *   9  ideRpc method names in renderer ↔ IdeHost switch in src/main/ide-host.ts
 *      (plus preload/ideRpc + onIdeEvent + engine-host wiring checks)
 *  10  backend push event types ↔ contract §7
 *  11  renderer bus event names ↔ contract §8
 *  12  contract §4 shell ids exist in index.html; §6 theme tokens in ide.css
 *  13  package.json shots:ide wiring + src/scripts/ide-shot.ts present
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const IDE_DIR = path.join(ROOT, "src", "renderer", "ide");
const INDEX = path.join(ROOT, "src", "renderer", "index.html");
const IDE_CSS = path.join(IDE_DIR, "ide.css");
const IDE_HOST = path.join(ROOT, "src", "main", "ide-host.ts");
const PRELOAD = path.join(ROOT, "src", "main", "preload.ts");
const ENGINE_HOST = path.join(ROOT, "src", "main", "engine-host.ts");
const CONTRACT = path.join(ROOT, "docs", "IDE-MODE-CONTRACT.md");
const PACKAGE = path.join(ROOT, "package.json");
const HARNESS = path.join(ROOT, "src", "scripts", "ide-shot.ts");

const rows = []; // {ok:"PASS"|"FAIL"|"WARN"|"SKIP", check, file, line, detail}
function add(ok, check, file, line, detail) {
  rows.push({ ok, check, file: file || "", line: line || 0, detail: detail || "" });
}
function fail(check, file, line, detail) {
  add("FAIL", check, file, line, detail);
}
function warn(check, file, line, detail) {
  add("WARN", check, file, line, detail);
}
function pass(check, file, line, detail) {
  add("PASS", check, file, line, detail);
}
function skip(check, file, detail) {
  add("SKIP", check, file, 0, detail);
}
function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, "/");
}
function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}
function stripComments(text, { html = false } = {}) {
  // Keep newlines so reported line numbers stay exact.
  let out = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  out = out.replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, head) => head + " ".repeat(m.length - head.length));
  if (html) out = out.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
  return out;
}
function forEachMatch(text, regex, cb) {
  let m;
  const re = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g");
  while ((m = re.exec(text)) !== null) {
    if (m[0] === "") re.lastIndex += 1;
    cb(m, m.index);
  }
}

// ---------------------------------------------------------------------------
// Contract-derived expectations
// ---------------------------------------------------------------------------
const MODULES = ["editor", "explorer", "search", "git", "terminal", "palette", "agent"];
const MODULE_FILE = {
  editor: "editor.js",
  explorer: "explorer.js",
  search: "search.js",
  git: "git.js",
  terminal: "terminal.js",
  palette: "palette.js",
  agent: "agent.js",
};
const CSS_ORDER = ["ide.css", "editor.css", "workspace.css", "tools.css", "agent.css"];
const JS_ORDER = [
  "highlight.js",
  "editor.js",
  "explorer.js",
  "search.js",
  "git.js",
  "terminal.js",
  "palette.js",
  "agent.js",
  "main.js",
];
const MODULE_CSS = ["editor.css", "workspace.css", "tools.css", "agent.css"];
const SHELL_IDS = [
  "ideRoot",
  "ideShell",
  "ideRail",
  "ideSidebar",
  "ideExplorerPane",
  "ideSearchPane",
  "ideGitPane",
  "ideTabstrip",
  "ideEditorWrap",
  "ideEditorHost",
  "ideTerminalHost",
  "ideStatusbar",
  "ideAgentPane",
  "ideSidebarResizer",
  "ideAgentResizer",
  "ideTerminalResizer",
  "ideThemeToggle",
  "ideExit",
  "ideToggle",
];
const THEME_VARS = [
  "--ide-bg",
  "--ide-bg-2",
  "--ide-panel",
  "--ide-panel-2",
  "--ide-line",
  "--ide-line-soft",
  "--ide-ink",
  "--ide-muted",
  "--ide-accent",
  "--ide-accent-ink",
  "--ide-sel",
  "--ide-sel-ink",
  "--ide-add",
  "--ide-del",
  "--ide-mod",
  "--ide-font",
  "--ide-ui",
  "--ide-warn",
  "--ide-err",
  "--ide-ok",
  "--ide-radius",
];
const BUS_EVENTS = new Set([
  // emitted by main.js (contract §8)
  "ide:enabled",
  "ide:disabled",
  "ide:ready",
  "workspace:changed",
  "fs:changed",
  "git:changed",
  "theme:changed",
  "view:changed",
  "run:state",
  "run:entry",
  "run:permission",
  "terminal:data",
  "terminal:command-end",
  "terminal:exit",
  "watch:changed",
  // emitted by modules (contract §8)
  "editor:active",
  "editor:changed",
  "editor:saved",
  "editor:closed",
  "editor:cursor",
  "editor:split",
  "agent:activity",
  "palette:opened",
  "palette:closed",
]);
const BACKEND_PUSH_EVENTS = ["fs", "git", "terminal:data", "terminal:command-end", "terminal:exit", "watch"];
const RPC_REQUIRED_FALLBACK = [
  "ping",
  "workspace",
  "listDir",
  "readFile",
  "writeFile",
  "createFile",
  "createDir",
  "rename",
  "delete",
  "stat",
  "revealPath",
  "search",
  "searchFiles",
  "gitStatus",
  "gitDiff",
  "gitStage",
  "gitUnstage",
  "gitStage",
  "gitUnstage",
  "gitDiscard",
  "gitCommit",
  "gitLog",
  "gitBranches",
  "gitCheckout",
  "gitInit",
  "ideCheckpoints",
  "ideCheckpointEntry",
  "ideRestoreCheckpoint",
  "terminalStart",
  "terminalExec",
  "terminalKill",
  "watch",
];

// Contract §7 RPC method list, parsed from the markdown table so the audit
// follows the document instead of a stale copy. Falls back to the constant.
function contractRpcMethods() {
  const text = read(CONTRACT);
  if (!text) return { methods: RPC_REQUIRED_FALLBACK, source: "fallback (contract missing)" };
  const methods = [];
  for (const line of text.split(/\r?\n/)) {
    // Method tables in §7 use the first cell for the method name(s):
    //   | `readFile` | …            | `gitStage` / `gitUnstage` | …
    const firstCell = line.match(/^\|([^|]+)\|/);
    if (!firstCell) continue;
    for (const m of firstCell[1].matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`/g)) methods.push(m[1]);
  }
  const known = new Set([...RPC_REQUIRED_FALLBACK, "gitStage", "gitUnstage"]);
  // The table lives in §7; ignore accidental matches from other tables by
  // keeping only names that are part of the documented RPC surface.
  const unique = [...new Set(methods)].filter((name) => known.has(name));
  return unique.length
    ? { methods: unique, source: "docs/IDE-MODE-CONTRACT.md §7" }
    : { methods: RPC_REQUIRED_FALLBACK, source: "fallback" };
}

// ---------------------------------------------------------------------------
// 1. Required files
// ---------------------------------------------------------------------------
const ideJs = [];
for (const name of JS_ORDER) {
  const file = path.join(IDE_DIR, name);
  if (fs.existsSync(file)) {
    ideJs.push(file);
  } else {
    fail("files", rel(file), 0, "required renderer script missing");
  }
}
for (const name of CSS_ORDER) {
  const file = path.join(IDE_DIR, name);
  if (!fs.existsSync(file)) fail("files", rel(file), 0, "required stylesheet missing");
}
// main.js is not a module registration file — it boots modules — but the
// contract orders it last and it already exists in the Lead's scope.
if (fs.existsSync(path.join(IDE_DIR, "main.js"))) {
  pass("files", "src/renderer/ide/", 0, `${ideJs.length}/${JS_ORDER.length} renderer scripts present`);
}

// ---------------------------------------------------------------------------
// 2. node --check
// ---------------------------------------------------------------------------
const allIdeJs = fs.existsSync(IDE_DIR)
  ? fs
      .readdirSync(IDE_DIR)
      .filter((name) => name.endsWith(".js"))
      .sort()
      .map((name) => path.join(IDE_DIR, name))
  : [];
for (const file of allIdeJs) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status === 0) {
    pass("node --check", rel(file), 0, "syntax ok");
  } else {
    const msg = (res.stderr || res.stdout || "").trim().split(/\r?\n/).slice(0, 4).join(" | ");
    fail("node --check", rel(file), 0, msg || `exit ${res.status}`);
  }
}

// ---------------------------------------------------------------------------
// 3. index.html load order + no module scripts
// ---------------------------------------------------------------------------
const htmlText = read(INDEX);
if (!htmlText) {
  fail("html", rel(INDEX), 0, "index.html missing");
} else {
  const strippedHtml = stripComments(htmlText, { html: true });
  const cssFound = [];
  forEachMatch(strippedHtml, /<link\b[^>]*href\s*=\s*["']ide\/([a-z]+\.css)["'][^>]*>/g, (m, index) => {
    cssFound.push({ name: m[1], line: lineOf(strippedHtml, index) });
  });
  const cssNames = cssFound.map((entry) => entry.name);
  if (cssNames.join(",") !== CSS_ORDER.join(",")) {
    fail(
      "html css order",
      rel(INDEX),
      cssFound[0] ? cssFound[0].line : 0,
      `expected [${CSS_ORDER.join(", ")}], found [${cssNames.join(", ") || "none"}]`,
    );
  } else {
    pass("html css order", rel(INDEX), cssFound[0].line, `${cssNames.length} stylesheets in contract order`);
  }

  const jsFound = [];
  forEachMatch(strippedHtml, /<script\b[^>]*src\s*=\s*["']ide\/([a-z]+\.js)["'][^>]*>/g, (m, index) => {
    const tag = m[0];
    jsFound.push({ name: m[1], line: lineOf(strippedHtml, index), module: /type\s*=\s*["']module["']/.test(tag) });
  });
  const jsNames = jsFound.map((entry) => entry.name);
  const contractSubsequence = jsNames.filter((name) => JS_ORDER.includes(name));
  if (contractSubsequence.join(",") !== JS_ORDER.join(",")) {
    fail(
      "html script order",
      rel(INDEX),
      jsFound[0] ? jsFound[0].line : 0,
      `expected contract order [${JS_ORDER.join(", ")}], found [${jsNames.join(", ") || "none"}]`,
    );
  } else {
    pass("html script order", rel(INDEX), jsFound[0].line, `contract order preserved (${JS_ORDER.length} scripts)`);
  }
  const extraScripts = jsNames.filter((name) => !JS_ORDER.includes(name));
  if (extraScripts.length) {
    const line = jsFound.find((entry) => entry.name === extraScripts[0]).line;
    warn(
      "html script order",
      rel(INDEX),
      line,
      `extra ide scripts not in contract §2 load list: ${extraScripts.join(", ")} (verify intentional)`,
    );
  }
  for (const entry of jsFound) {
    if (entry.module) fail("html script", rel(INDEX), entry.line, `ide/${entry.name} must not be type="module"`);
  }

  // Renderer modules must load after app.js (they read window.ClaspApp/UI).
  const appAt = strippedHtml.search(/<script\b[^>]*src\s*=\s*["']app\.js["']/);
  const firstIde = jsFound.length ? jsFound[0].line : -1;
  if (appAt < 0) {
    fail("html order", rel(INDEX), 0, "app.js script tag not found (window.ClaspApp bridge)");
  } else if (jsFound.length) {
    const appLine = lineOf(strippedHtml, appAt);
    if (appLine > firstIde) {
      fail("html order", rel(INDEX), appLine, `app.js loads after first ide script (line ${firstIde})`);
    } else {
      pass("html order", rel(INDEX), appLine, "app.js loads before IDE scripts");
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Module registration
// ---------------------------------------------------------------------------
const ideSource = new Map(); // rel path -> text
for (const file of allIdeJs) ideSource.set(rel(file), read(file) || "");
function registrationPattern(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:\\.modules|\\.modules\\s*\\[)\\s*[."'\\[]?\\s*${escaped}\\s*["']?\\s*\\]?\\s*=|(?:IDE|ClaspIDE)\\.modules\\.${escaped}\\s*=`,
  );
}
for (const name of MODULES) {
  const file = path.join(IDE_DIR, MODULE_FILE[name]);
  const text = ideSource.get(rel(file));
  if (text == null || !text) continue; // already reported missing
  const hasRegistration = /\.modules\s*(?:\.|\[)/.test(text) && registrationPattern(name).test(text);
  const helperRegistration = new RegExp(`registerModule\\(\\s*["']${name}["']`).test(text);
  const hasInit = /init\s*[(:]/.test(text);
  if ((hasRegistration || helperRegistration) && hasInit) {
    pass("module registration", rel(file), 0, `registers window.ClaspIDE.modules.${name}`);
  } else if ((hasRegistration || helperRegistration) && !hasInit) {
    fail("module registration", rel(file), 0, `registers modules.${name} but no init(runtime) found`);
  } else {
    fail("module registration", rel(file), 0, `does not register window.ClaspIDE.modules.${name} with init(runtime)`);
  }
  const strictAt = text.indexOf('"use strict"');
  if (strictAt < 0) fail("iife", rel(file), 0, 'missing "use strict" IIFE wrapper (contract §0)');
  // Wrong-name registrations (copy/paste between module files).
  forEachMatch(text, /(?:[A-Za-z_$][\w$]*\.)?modules\s*\.\s*([a-zA-Z][\w]*)\s*=/g, (m, index) => {
    const registered = m[1];
    if (MODULES.includes(registered) && registered !== name) {
      fail("module registration", rel(file), lineOf(text, index), `registers modules.${registered} from ide/${MODULE_FILE[name]}`);
    }
  });
}
// highlight.js is a library, not a module: it must expose the two globals.
{
  const file = path.join(IDE_DIR, "highlight.js");
  const text = ideSource.get(rel(file));
  if (text != null && text) {
    const highlight = /(?:ClaspIDE|IDE)\s*\.\s*highlight\s*=/.test(text) || /highlight\s*[:=]\s*(?:function|\()/.test(text);
    const detect = /(?:ClaspIDE|IDE)\s*\.\s*detectLanguage\s*=/.test(text) || /detectLanguage\s*[:=]\s*(?:function|\()/.test(text);
    if (highlight && detect) pass("highlight api", rel(file), 0, "ClaspIDE.highlight + detectLanguage exposed");
    else fail("highlight api", rel(file), 0, `missing ${!highlight ? "ClaspIDE.highlight" : ""}${!highlight && !detect ? " and " : ""}${!detect ? "detectLanguage" : ""}`);
  }
}
// main.js must expose the test hook the harness needs.
{
  const text = ideSource.get("src/renderer/ide/main.js");
  if (text) {
    const needed = ["enable", "booted", "openFile", "openPane", "runtime"];
    const missing = needed.filter((key) => !new RegExp(`\\b${key}\\b`).test(text));
    if (missing.length) fail("test hook", "src/renderer/ide/main.js", 0, `ClaspIDE.api missing: ${missing.join(", ")}`);
    else pass("test hook", "src/renderer/ide/main.js", 0, "ClaspIDE.api enable/booted/openFile/openPane/runtime present");
    if (!/(?:ClaspIDE|IDE)\s*\.\s*api\s*=/.test(text)) fail("test hook", "src/renderer/ide/main.js", 0, "window.ClaspIDE.api not assigned");
  }
}

// ---------------------------------------------------------------------------
// 5. Renderer must stay dependency-free (contract §0)
// ---------------------------------------------------------------------------
const banPatterns = [
  [/\brequire\s*\(/g, "require() in renderer"],
  [/\bimport\s*\(/g, "dynamic import() in renderer"],
  [/(^|[\s;{}()])(?:import\s+(?:[A-Za-z_$*{]|["']))/, "ES import statement in renderer"],
  [/(^|[\s;{}()])export\s+(?:default|const|let|var|function|class|\{)/, "ES export statement in renderer"],
  [/\bmodule\.exports\b/g, "module.exports in renderer"],
  [/\b__dirname\b|\b__filename\b/g, "Node __dirname/__filename in renderer"],
  [/\bprocess\.(?:env|argv|platform|versions|exit|cwd|pid|nextTick)\b/g, "Node process API in renderer"],
  [/\bBuffer\.(?:from|alloc|concat|isBuffer)\b/g, "Node Buffer in renderer"],
  [/\b(?:fs|child_process|electron)\.(?:readFile|writeFile|spawn|exec|ipcRenderer|contextBridge|require)\b/g, "Node/Electron module API in renderer"],
];
for (const [key, text] of ideSource) {
  if (!text) continue;
  const stripped = stripComments(text);
  // Rewrite string/template literals so a mention inside a string does not
  // trip the API bans (e.g. "require the app rebuild").
  const noStrings = stripped.replace(/(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, (m) => m.replace(/[^\n]/g, " "));
  for (const [regex, label] of banPatterns) {
    forEachMatch(noStrings, regex, (m, index) => {
      fail("renderer purity", key, lineOf(noStrings, index), label);
    });
  }
}
const purityFailures = rows.filter((row) => row.ok === "FAIL" && row.check === "renderer purity").length;
if (!purityFailures) pass("renderer purity", "src/renderer/ide/", 0, "no require/import/export/Node APIs in IDE modules");

// ---------------------------------------------------------------------------
// 6+7. Module CSS: hard-coded colors, unknown variables
// ---------------------------------------------------------------------------
const ideCssText = read(IDE_CSS) || "";
const declaredVars = new Set(THEME_VARS);
forEachMatch(ideCssText.replace(/\/\*[\s\S]*?\*\//g, ""), /(--[a-zA-Z][\w-]*)\s*:/g, (m) => declaredVars.add(m[1]));
for (const name of MODULE_CSS) {
  const file = path.join(IDE_DIR, name);
  const text = read(file);
  if (text == null) continue;
  if (!text.trim()) {
    fail("module css", rel(file), 0, "stylesheet is empty");
    continue;
  }
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  let colorHits = 0;
  function inDeclaration(index) {
    return stripped.lastIndexOf("{", index) > stripped.lastIndexOf("}", index);
  }
  // Hex colors anywhere inside a declaration block (selector IDs are outside).
  forEachMatch(stripped, /#[0-9a-fA-F]{3,8}\b/g, (m, index) => {
    if (inDeclaration(index)) {
      colorHits += 1;
      fail("module css color", rel(file), lineOf(stripped, index), `hard-coded color ${m[0]} (use var(--ide-*))`);
    }
  });
  forEachMatch(stripped, /\b(?:rgba?|hsla?)\s*\(/g, (m, index) => {
    if (inDeclaration(index)) {
      colorHits += 1;
      fail("module css color", rel(file), lineOf(stripped, index), `hard-coded color ${m[0]}… (use var(--ide-*))`);
    }
  });
  if (!colorHits) pass("module css color", rel(file), 0, "no hard-coded colors");
  // Variables: only theme tokens (or properties defined in the same file).
  const localVars = new Set();
  forEachMatch(stripped, /(--[a-zA-Z][\w-]*)\s*:/g, (m) => localVars.add(m[1]));
  let varHits = 0;
  forEachMatch(stripped, /var\(\s*(--[a-zA-Z][\w-]*)/g, (m, index) => {
    const v = m[1];
    if (/^--ide-/.test(v) || v === "--mono" || declaredVars.has(v) || localVars.has(v)) return;
    varHits += 1;
    fail("module css var", rel(file), lineOf(stripped, index), `undefined variable var(${v})`);
  });
  if (!varHits) pass("module css var", rel(file), 0, "all var() references resolve to theme tokens");
  if (!/var\(\s*--ide-/.test(stripped)) {
    warn("module css theme", rel(file), 0, "stylesheet does not reference any --ide-* theme token");
  }
}

// ---------------------------------------------------------------------------
// 8. DOM ids referenced by modules exist
// ---------------------------------------------------------------------------
const definedIds = new Set();
if (htmlText) {
  forEachMatch(htmlText, /\bid\s*=\s*["']([^"']+)["']/g, (m) => definedIds.add(m[1]));
}
for (const [, text] of ideSource) {
  if (!text) continue;
  // ids created at runtime: node.id = "…", setAttribute("id", "…"), template strings id="…"
  forEachMatch(text, /\.id\s*=\s*["']([^"']+)["']/g, (m) => definedIds.add(m[1]));
  forEachMatch(text, /setAttribute\(\s*["']id["']\s*,\s*["']([^"']+)["']/g, (m) => definedIds.add(m[1]));
  forEachMatch(text, /\bid\s*=\s*["']([A-Za-z][\w:-]*)["']/g, (m) => definedIds.add(m[1]));
}
let missingIdHits = 0;
for (const [key, text] of ideSource) {
  if (!text) continue;
  const stripped = stripComments(text);
  const refs = [];
  forEachMatch(stripped, /getElementById\(\s*["']([^"']+)["']/g, (m, index) => refs.push({ id: m[1], index }));
  forEachMatch(stripped, /querySelector(?:All)?\(\s*["'`]#([A-Za-z][\w:-]*)/g, (m, index) => refs.push({ id: m[1], index }));
  forEachMatch(stripped, /\$\(\s*["'`]#([A-Za-z][\w:-]*)/g, (m, index) => refs.push({ id: m[1], index }));
  forEachMatch(stripped, /closest\(\s*["'`]#([A-Za-z][\w:-]*)/g, (m, index) => refs.push({ id: m[1], index }));
  for (const ref of refs) {
    if (!definedIds.has(ref.id)) {
      missingIdHits += 1;
      fail("dom ids", key, lineOf(stripped, ref.index), `referenced #${ref.id} is not in index.html and not created by IDE JS`);
    }
  }
}
if (!missingIdHits) pass("dom ids", "src/renderer/ide/", 0, "every referenced DOM id is defined");

// ---------------------------------------------------------------------------
// 9. RPC surface: renderer ↔ backend
// ---------------------------------------------------------------------------
const usedMethods = new Map(); // method -> [{file,line}]
for (const [key, text] of ideSource) {
  if (!text) continue;
  const stripped = stripComments(text);
  const collect = (regex, kind) => {
    forEachMatch(stripped, regex, (m, index) => {
      const method = m[1];
      if (!usedMethods.has(method)) usedMethods.set(method, []);
      usedMethods.get(method).push({ file: key, line: lineOf(stripped, index), kind });
    });
  };
  collect(/\bideRpc\(\s*["']([a-zA-Z][\w:.-]*)["']/g, "ideRpc");
  collect(/\.ideRpc\(\s*["']([a-zA-Z][\w:.-]*)["']/g, "ideRpc");
  collect(/\bideRpc\(\s*`([a-zA-Z][\w:.-]*)`/g, "ideRpc");
  collect(/\brpc\(\s*["']([a-zA-Z][\w:.-]*)["']/g, "clasp.rpc");
}
const hostText = read(IDE_HOST);
const backendMethods = new Set();
let backendParsed = false;
if (!hostText) {
  fail("backend file", rel(IDE_HOST), 0, "src/main/ide-host.ts missing");
} else {
  backendParsed = true;
  forEachMatch(hostText, /\bcase\s+["']([a-zA-Z][\w:.-]*)["']\s*:/g, (m) => backendMethods.add(m[1]));
  forEachMatch(hostText, /^\s*["']([a-zA-Z][\w:.-]*)["']\s*:\s*(?:async\s*)?(?:\(|function)/gm, (m) => backendMethods.add(m[1]));
  if (!backendMethods.size) fail("backend rpc", rel(IDE_HOST), 0, "no handler cases could be parsed from IdeHost");
  const contract = contractRpcMethods();
  const missingBackend = contract.methods.filter((method) => !backendMethods.has(method));
  if (missingBackend.length) {
    fail("backend rpc", rel(IDE_HOST), 0, `contract §7 methods missing from IdeHost: ${missingBackend.join(", ")}`);
  } else {
    pass("backend rpc", rel(IDE_HOST), 0, `all ${contract.methods.length} contract §7 methods present (${contract.source})`);
  }
  const extraBackend = [...backendMethods].filter((method) => !contract.methods.includes(method) && method !== "default");
  if (extraBackend.length) warn("backend rpc", rel(IDE_HOST), 0, `handlers not in contract §7: ${extraBackend.join(", ")}`);
}
for (const [method, uses] of usedMethods) {
  if (!backendParsed) break;
  if (!backendMethods.has(method)) {
    for (const use of uses) {
      fail("rpc renderer→backend", use.file, use.line, `${use.kind}("${method}") has no IdeHost handler`);
    }
  }
}
if (backendParsed && usedMethods.size) {
  pass("rpc renderer→backend", "src/renderer/ide/", 0, `${usedMethods.size} distinct IDE RPC methods used by renderer, all handled`);
}
// Contract §7 name sanity: every method the contract promises and the renderer
// relies on must also be exposed by preload + engine-host wiring.
const preloadText = read(PRELOAD);
if (!preloadText) {
  fail("preload", rel(PRELOAD), 0, "src/main/preload.ts missing");
} else {
  const hasIdeRpc = /ideRpc\s*:/.test(preloadText) && /ipcRenderer\.invoke\(\s*["']clasp:ide["']/.test(preloadText);
  const hasOnIde = /onIdeEvent\s*:/.test(preloadText) && /clasp:ide-event/.test(preloadText);
  if (hasIdeRpc) pass("preload", rel(PRELOAD), 0, "ideRpc → ipcRenderer.invoke('clasp:ide')");
  else fail("preload", rel(PRELOAD), 0, "missing ideRpc bridge (ipcRenderer.invoke('clasp:ide'))");
  if (hasOnIde) pass("preload", rel(PRELOAD), 0, "onIdeEvent → 'clasp:ide-event'");
  else fail("preload", rel(PRELOAD), 0, "missing onIdeEvent bridge ('clasp:ide-event')");
}
const engineText = read(ENGINE_HOST);
if (!engineText) {
  fail("engine wiring", rel(ENGINE_HOST), 0, "src/main/engine-host.ts missing");
} else {
  const wiring = [
    [/import\s*\{[^}]*\bIdeHost\b[^}]*\}\s*from\s*["']\.\/ide-host["']/, "import { IdeHost } from './ide-host'"],
    [/new\s+IdeHost\s*\(/, "new IdeHost({ getRoot, emit })"],
    [/emitIdeEvent\s*\(/, "private emitIdeEvent()"],
    [/ipcMain\.handle\(\s*["']clasp:ide["']/, "ipcMain.handle('clasp:ide')"],
    [/rootChanged\s*\(/, "ide.rootChanged() on project switch"],
    [/\.dispose\s*\(\s*\)/, "ide.dispose() on stop/shutdown"],
  ];
  for (const [regex, label] of wiring) {
    if (regex.test(engineText)) pass("engine wiring", rel(ENGINE_HOST), 0, label);
    else fail("engine wiring", rel(ENGINE_HOST), 0, `missing ${label}`);
  }
}

// ---------------------------------------------------------------------------
// 10. Backend push event types ↔ contract §7
// ---------------------------------------------------------------------------
if (hostText) {
  const emitted = new Set();
  forEachMatch(hostText, /\btype\s*:\s*["']([a-zA-Z][\w:.-]*)["']/g, (m) => emitted.add(m[1]));
  const unknown = [...emitted].filter((type) => !BACKEND_PUSH_EVENTS.includes(type) && !/^terminal:/.test(type));
  const missing = BACKEND_PUSH_EVENTS.filter((type) => !emitted.has(type));
  if (missing.length) fail("backend events", rel(IDE_HOST), 0, `contract §7 push events never constructed: ${missing.join(", ")}`);
  else pass("backend events", rel(IDE_HOST), 0, `all contract §7 push events constructed`);
  if (unknown.length) warn("backend events", rel(IDE_HOST), 0, `event types not in contract §7: ${unknown.join(", ")}`);
  // main.js must translate every backend event type onto the bus.
  const mainText = ideSource.get("src/renderer/ide/main.js") || "";
  for (const type of BACKEND_PUSH_EVENTS) {
    const busTarget = {
      fs: "fs:changed",
      git: "git:changed",
      "terminal:data": "terminal:data",
      "terminal:command-end": "terminal:command-end",
      "terminal:exit": "terminal:exit",
      watch: "watch:changed",
    }[type];
    if (!new RegExp(`case\\s+["']${type.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(mainText) ||
        !new RegExp(`emit\\(\\s*["']${busTarget.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(mainText)) {
      fail("event bridge", "src/renderer/ide/main.js", 0, `backend event "${type}" is not re-emitted as "${busTarget}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// 11. Renderer bus event names ↔ contract §8
// ---------------------------------------------------------------------------
const busUsages = new Map(); // name -> [{file,line,verb}]
for (const [key, text] of ideSource) {
  if (!text) continue;
  const stripped = stripComments(text);
  // runtime.on("…") / runtime.emit("…") / on("…") / emit("…") where the string
  // is a namespaced bus event (every contract event contains a colon).
  forEachMatch(stripped, /\b(emit|on)\(\s*["']([a-zA-Z][\w:-]*:[a-zA-Z][\w:-]*)["']/g, (m, index) => {
    const name = m[2];
    if (!busUsages.has(name)) busUsages.set(name, []);
    busUsages.get(name).push({ file: key, line: lineOf(stripped, index), verb: m[1] });
  });
}
for (const [name, uses] of busUsages) {
  if (!BUS_EVENTS.has(name)) {
    for (const use of uses) {
      fail("bus event", use.file, use.line, `${use.verb}("${name}") is not a contract §8 bus event`);
    }
  }
}
const unknownBus = [...busUsages.keys()].filter((name) => !BUS_EVENTS.has(name));
if (!unknownBus.length) {
  pass("bus event", "src/renderer/ide/", 0, `${busUsages.size} distinct bus events used, all in contract §8`);
}
// Modules that must emit specific events. Modules may wrap runtime.emit in a
// local helper (e.g. editor.js `emitBus(name, detail)`), so require the event
// name literal to be present AND the file to have a real emit path.
const moduleEmitRequirements = {
  "src/renderer/ide/editor.js": ["editor:active", "editor:changed", "editor:saved", "editor:closed", "editor:cursor"],
  "src/renderer/ide/agent.js": ["agent:activity"],
  "src/renderer/ide/palette.js": ["palette:opened", "palette:closed"],
};
for (const [key, required] of Object.entries(moduleEmitRequirements)) {
  const text = ideSource.get(key);
  if (!text) continue;
  const hasEmitPath = /\.emit\s*\(|runtime\.emit|rt\.emit/.test(text);
  const missing = required.filter((name) => !text.includes(`"${name}"`) && !text.includes(`'${name}'`));
  if (missing.length) fail("bus event", key, 0, `module does not emit required ${missing.join(", ")}`);
  else if (!hasEmitPath) fail("bus event", key, 0, `event literals present but no runtime.emit path (${required.join(", ")})`);
  else pass("bus event", key, 0, `emits ${required.join(", ")}`);
}

// ---------------------------------------------------------------------------
// 12. Shell ids + theme tokens
// ---------------------------------------------------------------------------
if (htmlText) {
  const missingIds = SHELL_IDS.filter((id) => !new RegExp(`\\bid\\s*=\\s*["']${id}["']`).test(htmlText));
  if (missingIds.length) fail("shell dom", rel(INDEX), 0, `contract §4 ids missing: ${missingIds.join(", ")}`);
  else pass("shell dom", rel(INDEX), 0, `all ${SHELL_IDS.length} contract §4 shell ids present`);
}
if (ideCssText) {
  const missingTokens = THEME_VARS.filter((token) => !ideCssText.includes(token + ":"));
  if (missingTokens.length) fail("theme tokens", rel(IDE_CSS), 0, `contract §6 tokens not defined: ${missingTokens.join(", ")}`);
  else pass("theme tokens", rel(IDE_CSS), 0, `all ${THEME_VARS.length} contract §6 tokens defined`);
  const ink = /body\[data-ide-theme\s*=\s*["']ink["']\]/.test(ideCssText) ||
    /#ideRoot\s*\{[^}]*--ide-bg\s*:/.test(ideCssText);
  const paper = /body\[data-ide-theme\s*=\s*["']paper["']\]/.test(ideCssText);
  if (ink && paper) pass("themes", rel(IDE_CSS), 0, "ink (base/sel) + paper theme definitions present");
  else fail("themes", rel(IDE_CSS), 0, `missing ${!ink ? "ink" : ""}${!ink && !paper ? " and " : ""}${!paper ? "paper" : ""} theme definition`);
}

// ---------------------------------------------------------------------------
// 13. Harness wiring
// ---------------------------------------------------------------------------
{
  const pkgText = read(PACKAGE);
  if (!pkgText) {
    fail("harness", "package.json", 0, "package.json missing");
  } else {
    let pkg = null;
    try {
      pkg = JSON.parse(pkgText);
    } catch (error) {
      fail("harness", "package.json", 0, `invalid JSON: ${error.message}`);
    }
    if (pkg && pkg.scripts) {
      if (/electron\s+dist\/scripts\/ide-shot\.js/.test(String(pkg.scripts["shots:ide"] || ""))) {
        pass("harness", "package.json", 0, `shots:ide = ${pkg.scripts["shots:ide"]}`);
      } else {
        fail("harness", "package.json", 0, `scripts["shots:ide"] must run "electron dist/scripts/ide-shot.js"`);
      }
    }
  }
  if (fs.existsSync(HARNESS)) pass("harness", rel(HARNESS), 0, "src/scripts/ide-shot.ts present");
  else fail("harness", rel(HARNESS), 0, "src/scripts/ide-shot.ts missing (verifier harness)");
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const counts = { PASS: 0, FAIL: 0, WARN: 0, SKIP: 0 };
for (const row of rows) counts[row.ok] += 1;

const wantJson = process.argv.includes("--json") || process.argv.includes("--report");
const widthCheck = Math.max(...rows.map((row) => row.check.length), 5);
if (!wantJson) {
  for (const row of rows) {
    if (row.ok === "PASS") continue;
    const where = row.file ? `${row.file}${row.line ? `:${row.line}` : ""}` : "-";
    console.log(`${row.ok.padEnd(4)}  ${row.check.padEnd(widthCheck)}  ${where}  ${row.detail}`);
  }
}
console.log("");
console.log(`IDE AUDIT — ${counts.PASS} PASS · ${counts.FAIL} FAIL · ${counts.WARN} WARN · ${counts.SKIP} SKIP`);
if (counts.FAIL) {
  console.log("FAILURES:");
  for (const row of rows.filter((entry) => entry.ok === "FAIL")) {
    const where = row.file ? `${row.file}${row.line ? `:${row.line}` : ""}` : "-";
    console.log(`  FAIL ${row.check} ${where} — ${row.detail}`);
  }
}
if (counts.WARN) {
  console.log("WARNINGS:");
  for (const row of rows.filter((entry) => entry.ok === "WARN")) {
    const where = row.file ? `${row.file}${row.line ? `:${row.line}` : ""}` : "-";
    console.log(`  WARN ${row.check} ${where} — ${row.detail}`);
  }
}
if (wantJson) {
  console.log(JSON.stringify({ ok: counts.FAIL === 0, counts, rows }, null, 2));
}
if (process.argv.includes("--report")) {
  const outDir = path.join(ROOT, "test-artifacts", "ide");
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      path.join(outDir, "audit-report.json"),
      JSON.stringify({ generatedAt: new Date().toISOString(), ok: counts.FAIL === 0, counts, rows }, null, 2),
    );
  } catch (error) {
    console.log(`WARN could not write audit-report.json: ${error.message}`);
  }
}
process.exit(counts.FAIL ? 1 : 0);
