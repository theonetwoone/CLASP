/**
 * Reachability census for `src/core`.
 *
 * WHY THIS EXISTS
 *
 * The 2026-09-30 audit found a whole layer — `judgeCraft` / `applyCraftTasteGate`, the
 * structural finish stack, `standards.ts`'s stated bar — that is implemented, reads as
 * finished, and has **no production caller**. Nothing failed, because nothing looked:
 * every check in the suite tests a module somebody already thought to import, so a
 * module can be dead and still sit inside a green suite. Final-push program §3 rule 3:
 * a claim about the harness is a check, not prose.
 *
 * THREE QUESTIONS, THREE LISTS
 *
 *   1. `unreachable` — exporting `.ts` files under `src/core` that no check/instrument
 *      script names. "Named" means a resolved import specifier or the file's own
 *      repo-relative path appearing verbatim in the script's text.
 *   2. `orphans` — `src/core` files nothing under `src` imports at all: dead code.
 *   3. `unwired` — `src/core` files the **product** cannot reach. Computed as the
 *      transitive import closure of every `src/main` entry point; a core module outside
 *      that closure has no production caller, which is precisely the craft/taste
 *      finding. Scripts are not product: a module kept alive only by a check is unwired.
 *
 * Each list may be satisfied by an entry in `prototype/unreachable-allow.json` carrying
 * a written reason. The allow-list is not a pass: it fails when an entry goes stale
 * (the file is reachable now), when a path no longer exists, when a reason is a
 * placeholder, or when a path is listed twice.
 *
 * HOW REFERENCES ARE RESOLVED (the traps that make a naive version lie)
 *
 *   · Specifiers are resolved to real paths — never matched by basename. `types.ts`
 *     exists three times under `src/core`, and `from "http"` is the Node builtin, not
 *     `src/core/providers/http.ts`.
 *   · Only relative specifiers, `dist/…` and `src/…` count. There are no path aliases
 *     (tsconfig has no `paths`), so relative resolution is complete.
 *   · `from "…"`, `import("…")`, `require("…")` and bare `import "…"` are all parsed —
 *     `smoke4.ts` reaches `research/primary-research-brain` by dynamic import only.
 *   · Scans are confined to `src` and `prototype`; `dist/`, `build-lane/` and `_dist/`
 *     mirror the tree and would report dead code as referenced.
 *   · Reference detection is platform-independent — `windows-desktop.ts` counts as
 *     referenced on any host.
 *
 * Revert proof: add a `src/core` module nothing imports, or delete
 * `prototype/unreachable-allow.json`, and this group goes red naming the file.
 */
import * as fs from "fs";
import * as path from "path";

const SPECIFIER = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s*)["']([^"']+)["']/g;
const MIN_REASON = 24;

export interface CoreReachability {
  root: string;
  coreFiles: number;
  exporting: string[];
  /** Exporting modules no check/instrument script names. */
  unreachable: string[];
  /** Modules nothing under `src` imports. */
  orphans: string[];
  /** Modules outside the transitive product closure of `src/main`. */
  unwired: string[];
}

function walk(dir: string, accept: (name: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, accept, out);
    else if (accept(entry.name)) out.push(full);
  }
  return out;
}

const isTs = (name: string) => name.endsWith(".ts") && !name.endsWith(".d.ts");
const isScript = (name: string) => /\.(ts|cjs|mjs|js)$/.test(name) && !name.endsWith(".d.ts");

/**
 * The reachability census, as data. Exported so a probe can print the full lists
 * (`tmp/` scripts do this) without re-implementing the resolution rules.
 */
export function computeCoreReachability(root: string): CoreReachability {
  const rel = (file: string) => path.relative(root, file).replace(/\\/g, "/");
  const coreDir = path.join(root, "src", "core");

  const resolveSpecifier = (specifier: string, fromFile: string): string | null => {
    const cleaned = specifier.replace(/\\/g, "/");
    const exists = (relPath: string) => fs.existsSync(path.join(root, relPath));
    let candidate: string;
    if (cleaned.startsWith(".")) {
      candidate = path.posix.normalize(
        path.posix.join(path.posix.dirname(rel(fromFile)), cleaned),
      );
    } else if (cleaned.startsWith("dist/")) {
      candidate = cleaned.replace(/^dist\//, "src/");
    } else if (cleaned.startsWith("src/")) {
      candidate = cleaned;
    } else {
      return null; // a bare specifier is a package or a Node builtin, never a workspace file
    }
    candidate = candidate.replace(/\.(js|mjs|cjs)$/, ".ts");
    // A relative specifier may climb through `dist/` (`require("../dist/core/x.js")`).
    if (candidate.startsWith("dist/")) candidate = candidate.replace(/^dist\//, "src/");
    if (candidate.endsWith(".ts")) return candidate;
    if (exists(`${candidate}.ts`)) return `${candidate}.ts`;
    if (exists(`${candidate}/index.ts`)) return `${candidate}/index.ts`;
    return `${candidate}.ts`;
  };

  /** Every specifier a file names, resolved to repo-relative paths. */
  const edgesOf = (file: string): string[] => {
    const text = fs.readFileSync(file, "utf8");
    const out: string[] = [];
    for (const match of text.matchAll(SPECIFIER)) {
      const resolved = resolveSpecifier(match[1], file);
      if (resolved) out.push(resolved);
    }
    return out;
  };

  const coreFiles = walk(coreDir, isTs).sort();
  const exporting = coreFiles.filter((file) => /^export[\s{*]/m.test(fs.readFileSync(file, "utf8")));

  // The harness's own verification surface: its check modules, its runners and the
  // prototype instruments. Documented rather than hand-listed, so it cannot rot.
  const surface = [
    ...walk(path.join(root, "src", "scripts"), isScript),
    ...walk(path.join(root, "prototype"), isScript),
  ].sort();

  const named = new Set<string>();
  for (const script of surface) for (const edge of edgesOf(script)) named.add(edge);
  const surfaceText = surface.map((file) => fs.readFileSync(file, "utf8")).join("\n");

  // Product closure: what `src/main` can actually reach.
  const productEdges = new Map<string, string[]>();
  const everySrcFile = walk(path.join(root, "src"), isTs).concat(
    walk(path.join(root, "src"), (name) => name.endsWith(".tsx")),
  );
  for (const file of everySrcFile) productEdges.set(rel(file), edgesOf(file));
  const productRoots = everySrcFile
    .map(rel)
    .filter((name) => name.startsWith("src/main/"));
  const reachableFromProduct = new Set<string>();
  const queue = [...productRoots];
  while (queue.length) {
    const current = queue.pop() as string;
    for (const next of productEdges.get(current) || []) {
      if (reachableFromProduct.has(next)) continue;
      reachableFromProduct.add(next);
      if (productEdges.has(next)) queue.push(next);
    }
  }

  const importedBySrc = new Set<string>();
  for (const edges of productEdges.values()) for (const edge of edges) importedBySrc.add(edge);

  const unreachable: string[] = [];
  const orphans: string[] = [];
  const unwired: string[] = [];
  for (const file of exporting) {
    const name = rel(file);
    if (!named.has(name) && !surfaceText.includes(name)) unreachable.push(name);
    if (!importedBySrc.has(name)) orphans.push(name);
    if (!reachableFromProduct.has(name)) unwired.push(name);
  }
  return { root, coreFiles: coreFiles.length, exporting: exporting.map(rel), unreachable, orphans, unwired };
}

interface AllowEntry {
  path?: string;
  reason?: string;
}

export async function runUnreachableCheck(
  checkFn: (name: string, ok: boolean, detail?: string) => void,
): Promise<void> {
  const root = path.resolve(__dirname, "..", "..");
  const allowPath = path.join(root, "prototype", "unreachable-allow.json");
  const relAllow = path.relative(root, allowPath).replace(/\\/g, "/");
  const census = computeCoreReachability(root);

  let allow: { entries?: AllowEntry[]; orphans?: AllowEntry[]; unwired?: AllowEntry[] } = {};
  let allowReadable = true;
  try {
    allow = JSON.parse(fs.readFileSync(allowPath, "utf8"));
  } catch {
    allowReadable = false;
  }
  checkFn(
    `${relAllow} exists and parses`,
    allowReadable,
    allowReadable
      ? "the allow-list is what turns a remaining gap into a recorded decision"
      : `could not read ${relAllow} — every unreachable module would otherwise be an unrecorded oversight`,
  );

  const sections: Array<{ key: "entries" | "orphans" | "unwired"; list: string[] }> = [
    { key: "entries", list: census.unreachable },
    { key: "orphans", list: census.orphans },
    { key: "unwired", list: census.unwired },
  ];
  const bySection = new Map<string, { listed: string[]; unlisted: string[] }>();
  for (const section of sections) {
    const rows = Array.isArray(allow[section.key]) ? (allow[section.key] as AllowEntry[]) : [];
    const listed = rows.map((row) => String(row.path || "")).filter(Boolean);
    bySection.set(section.key, {
      listed,
      unlisted: section.list.filter((file) => !listed.includes(file)),
    });
  }

  const sample = (names: string[]) =>
    `${names.slice(0, 10).join(", ")}${names.length > 10 ? ` … (+${names.length - 10})` : ""}`;
  const failing = (label: string, unlisted: string[], listed: number, total: number) =>
    unlisted.length
      ? `${unlisted.length} of ${total} unlisted: ${sample(unlisted)} — add a check, or an ${relAllow} entry with a reason`
      : `${total} ${label} · every one recorded (${listed} allow-listed)`;

  const named = bySection.get("entries") as { listed: string[]; unlisted: string[] };
  checkFn(
    "every exporting src/core module is named by a check script or allow-listed",
    named.unlisted.length === 0,
    failing(`of ${census.exporting.length} exporting modules`, named.unlisted, named.listed.length, census.exporting.length),
  );

  const orphan = bySection.get("orphans") as { listed: string[]; unlisted: string[] };
  checkFn(
    "no src/core module is dead code",
    orphan.unlisted.length === 0,
    failing(`dead module(s) out of ${census.coreFiles} files`, orphan.unlisted, orphan.listed.length, census.orphans.length),
  );

  const unwired = bySection.get("unwired") as { listed: string[]; unlisted: string[] };
  checkFn(
    "every src/core module has a production caller, or is recorded as unwired",
    unwired.unlisted.length === 0,
    failing(
      `module(s) with no production caller out of ${census.exporting.length}`,
      unwired.unlisted,
      unwired.listed.length,
      census.unwired.length,
    ),
  );

  const allRows: Array<{ section: string; row: AllowEntry }> = [];
  for (const section of sections) {
    for (const row of (allow[section.key] as AllowEntry[]) || []) allRows.push({ section: section.key, row });
  }
  const missing = allRows
    .map(({ row }) => String(row.path || ""))
    .filter((entry) => entry && !fs.existsSync(path.join(root, entry)));
  checkFn(
    "the allow-list names files that exist",
    missing.length === 0,
    missing.length ? `stale paths: ${sample(missing)}` : `${allRows.length} entries, all present`,
  );

  const stale = allRows
    .filter(({ section, row }) => {
      const entry = String(row.path || "");
      if (!entry || !fs.existsSync(path.join(root, entry))) return false;
      const all =
        section === "entries" ? census.unreachable : section === "orphans" ? census.orphans : census.unwired;
      return !all.includes(entry);
    })
    .map(({ section, row }) => `${section}:${row.path}`);
  checkFn(
    "the allow-list has no stale entries",
    stale.length === 0,
    stale.length
      ? `now reachable, delete the entry: ${sample(stale)}`
      : "no entry outlived its reason",
  );

  const weak = allRows
    .filter(({ row }) => String(row.reason || "").trim().length < MIN_REASON)
    .map(({ row }) => `${row.path} (${String(row.reason || "").trim().length} chars)`);
  const paths = allRows.map(({ row }) => String(row.path || ""));
  // A file may honestly appear once per section (dead *and* unwired); a repeat
  // inside one section is a mistake.
  const duplicates = paths.filter((entry, index) => {
    if (paths.indexOf(entry) === index) return false;
    const first = allRows[paths.indexOf(entry)].section;
    return allRows[index].section === first;
  });
  checkFn(
    "every allow-list entry carries a written reason, once",
    weak.length === 0 && duplicates.length === 0,
    weak.length || duplicates.length
      ? `reasons under ${MIN_REASON} chars: ${sample(weak) || "none"} · duplicated: ${sample(duplicates) || "none"}`
      : `${allRows.length} entries, each with a reason`,
  );
}
