// D2 — GIVE THE JUDGE THE PIXELS ALREADY CAPTURED.
//
// WHY THIS EXISTS
//
// MEASURED (`run_example_748eca`, and again in this workdir): `wide.png` and `narrow.png` were
// written at 18:48:03, eight `verify-vision/vision_*.jpg` files already existed, and
// `inspect_artifact` had succeeded four times. The craft verdict ran at 18:48:25 and still
// reported:
//
//   "No render evidence supplied (no screenshots, video, or browser state) — the entire request
//    is judged only on source files, which prove structure, not pixels or behavior."
//
// The strongest quality signal in the system was blind to render proof captured 22 seconds
// earlier. The judgement was not wrong — it was judged on what it was given. This module is the
// missing supplier: it RESOLVES the render evidence a run has already produced and hands the
// paths to the caller, so no judge has to guess whether pixels exist.
//
// ADDITIVE BY CONSTRUCTION. Nothing here gates, scores or refuses anything: it answers one
// question — "which render evidence does this run actually have, and which of the places a
// screenshot could have come from had none?" — and it answers it as a fact list with the absence
// stated, never as an empty success.
//
// WHERE THE EVIDENCE LIVES (MEASURED in `.clasp/` of a real run, not invented):
//
//   .clasp/shots/<runId>/wide.png                      current render  (inspect_artifact)
//   .clasp/shots/<runId>/narrow.png                    current render
//   .clasp/shots/<runId>/<locator>/wide-default.png    current render, per inspected locator
//   .clasp/shots/<runId>/before/<name>/*.png           the pre-edit reference capture
//   .clasp/runs/<runId>/verify-vision/vision_*.jpg     the bounded copies the judge itself reads
//   .clasp/runs/<runId>/verify-vision-before/vision_*  the same for the pre-edit capture
//   .clasp/runs/<runId>/evidence/*.meta.json           evidence BODIES whose kind is `render`
//   .clasp/runs/<runId>/browse/<ts>/<viewport>.png     a `browse_page` capture of a LOCAL page — read
//                                                      from its body, which records `kind: browser-state`
//
// `craft-vision/` and `delta-vision-*/` are the judge's own derived JPEGs of shots already in the
// list above, so walking them would inflate the count without adding a pixel. They are recorded as
// derived, not enumerated.

import * as fs from "fs";
import * as path from "path";

/** Where a render ref came from — the receipt states the source, never just a path. */
export type RenderEvidenceSource =
  | "shots"
  | "shots-before"
  | "verify-vision"
  | "verify-vision-before"
  | "evidence-body"
  /** A `browse_page` capture of THIS run's own page (localhost/file), read from its tool body. */
  | "browse-capture";

export interface RenderEvidenceRef {
  /** Absolute path (or `evidence://` ref for a body that names no readable file). */
  path: string;
  /** Project-relative form when the path is inside the project; absolute otherwise. */
  rel: string;
  /** `current` is the post-write render; `before` is the pre-edit living page. */
  label: "current" | "before";
  /**
   * The viewport the filename names, else `unknown`. `desktop`/`tablet`/`phone` are the three
   * real device classes `verify_states` captures; `wide`/`narrow` are the older two-viewport
   * names `verify_ui` has always written. Both are kept because both are on disk in real runs.
   */
  viewport: "desktop" | "tablet" | "phone" | "wide" | "narrow" | "unknown";
  source: RenderEvidenceSource;
  /** True for a bounded derivative of another ref (the scaled vision copies). */
  derived: boolean;
}

export interface RenderEvidenceGap {
  source: RenderEvidenceSource | "attachments" | "run";
  /** Never empty — a skip states its reason. */
  reason: string;
}

export interface RenderEvidenceRefs {
  refs: RenderEvidenceRef[];
  /** Post-write render proof. */
  current: RenderEvidenceRef[];
  /** Pre-edit render proof, when the run captured one. */
  before: RenderEvidenceRef[];
  /** Places a screenshot should have been and was not. */
  gaps: RenderEvidenceGap[];
}

const RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

/**
 * Directories the judge itself WRITES its bounded copies into. They are read for the
 * `verify-vision` source but never walked as fresh evidence.
 */
const DERIVED_DIRS = new Set(["craft-vision", "delta-vision-before", "delta-vision-after"]);

/**
 * The scaled copies the judge reads are real pixels, so they are included — but marked
 * `derived` when the original they were scaled from is also present in the list.
 */
function isVisionDerivative(name: string): boolean {
  return /^vision_[0-9a-f]+_(?:\d+|p\d+e\d+g?)\.(jpg|jpeg|png)$/i.test(name);
}

function isRaster(name: string): boolean {
  return RASTER_EXTS.has(path.extname(name).toLowerCase());
}

type ViewportName = RenderEvidenceRef["viewport"];

/**
 * Filename → viewport. The three device classes are checked FIRST and longest-name-first is not
 * needed: `desktop`/`tablet`/`phone` are disjoint stems, and a `-revealed`/`-default` suffix keeps
 * the stem's leading token, which is what `capture-html.ts` writes (`phone-revealed.png`).
 */
function viewportOf(name: string): ViewportName {
  const stem = path.basename(name, path.extname(name)).toLowerCase();
  for (const vp of ["desktop", "tablet", "phone"] as const) {
    if (stem === vp || stem.startsWith(`${vp}-`) || stem.startsWith(`${vp}_`)) return vp;
  }
  if (stem.startsWith("wide") || stem.includes("wide")) return "wide";
  if (stem.startsWith("narrow") || stem.includes("narrow")) return "narrow";
  return "unknown";
}

function relFor(root: string, abs: string): string {
  const rel = path.relative(root, abs);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.replace(/\\/g, "/") : abs;
}

interface ScanSeed {
  dir: string;
  label: "current" | "before";
  source: RenderEvidenceSource;
  /** Recurse into subdirectories (per-locator shot folders, the `before/` capture). */
  deep: boolean;
  /**
   * Top-level directory names this scan must not descend into. `.clasp/shots/<runId>/before/` is
   * the pre-edit capture, which has its own scan with its own `before` label; without this the same
   * files arrive twice, once mislabelled `current`, and a before/after claim would look provable
   * from two copies of the current state.
   */
  exclude?: string[];
}

function scanDir(root: string, seed: ScanSeed, out: RenderEvidenceRef[]): number {
  let found = 0;
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (DERIVED_DIRS.has(entry.name)) continue;
        if (depth === 0 && (seed.exclude || []).includes(entry.name)) continue;
        if (seed.deep && depth < 4) walk(abs, depth + 1);
        continue;
      }
      if (!entry.isFile() || !isRaster(entry.name)) continue;
      try {
        if (fs.statSync(abs).size <= 0) continue;
      } catch {
        continue;
      }
      found += 1;
      out.push({
        path: abs,
        rel: relFor(root, abs),
        label: seed.label,
        viewport: viewportOf(entry.name),
        source: seed.source,
        derived: isVisionDerivative(entry.name),
      });
    }
  };
  walk(seed.dir, 0);
  return found;
}

/**
 * Paths named inside a stored `render` evidence body.
 *
 * The body is the typed tool result (`{schemaVersion, content:{parts:[…]}}`), so image parts and
 * text lines carrying absolute shot paths are both read. Best-effort by design: a body that
 * cannot be parsed is a gap with a reason, never a silent skip.
 */
function pathsInEvidenceBody(root: string, body: string): string[] {
  const out: string[] = [];
  const push = (value: unknown): void => {
    const text = String(value ?? "").trim();
    if (!text) return;
    for (const match of text.matchAll(/[A-Za-z]:[\\/][^"'\r\n]+?\.(?:png|jpe?g|webp|gif|bmp)/gi)) {
      out.push(match[0]);
    }
    for (const match of text.matchAll(/\.clasp[\\/][^"'\r\n]+?\.(?:png|jpe?g|webp|gif|bmp)/gi)) {
      out.push(path.resolve(root, match[0]));
    }
  };
  try {
    const parsed = JSON.parse(body) as { content?: { parts?: Array<Record<string, unknown>> } };
    for (const part of parsed?.content?.parts || []) {
      if (part?.type === "image") {
        const image = part.image as { name?: string; data?: string } | undefined;
        push(image?.name);
      }
      push(part?.text);
      if (part?.structuredContent) push(JSON.stringify(part.structuredContent));
    }
    if (!parsed?.content?.parts) push(body.slice(0, 20_000));
  } catch {
    push(body.slice(0, 20_000));
  }
  return [...new Set(out)];
}

/**
 * IS THIS BROWSE BODY A CAPTURE OF THE RUN'S OWN ARTIFACT, OR OF SOMEWHERE ELSE?
 *
 * `browse_page` is used for two different jobs, and the pixels differ in kind: opening the page the
 * run is BUILDING (localhost / a file the run serves) is render evidence about the delivery, while
 * opening a reference site for inspiration is evidence about somebody else's design. Handing the
 * second kind to the craft reviewer as "the current render" would fabricate a proof, which is worse
 * than an honest absence.
 *
 * The body itself carries the answer in its own header — `Requested:` / `Target:` / `Final:` — written
 * by the tool that made the capture. Only a LOCAL target counts. No inference from filenames, ports or
 * the run's history is made here.
 */
function bodyNamesLocalPageTarget(body: string): boolean {
  const head = String(body || "").slice(0, 6_000);
  const urls: string[] = [];
  for (const match of head.matchAll(/^(?:Requested|Target|Final):\s*(\S+)/gim)) urls.push(match[1]);
  return urls.some((url) =>
    /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|host\.docker\.internal)(?::\d+)?(?:[/?#]|$)|file:)/i.test(
      url,
    ),
  );
}

/** Absolute path inside this run's own directory — the only place `browse_page` writes shots. */
function isInsideRunDir(root: string, runId: string, abs: string): boolean {
  const runDir = path.resolve(root, ".clasp", "runs", runId) + path.sep;
  const resolved = path.resolve(abs);
  return resolved.toLowerCase().startsWith(runDir.toLowerCase());
}

function readRenderEvidenceBodies(
  root: string,
  runId: string,
  out: RenderEvidenceRef[],
  gaps: RenderEvidenceGap[],
): void {
  const dir = path.join(root, ".clasp", "runs", runId, "evidence");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  let renderBodies = 0;
  let unreadable = 0;
  /** Browse captures that pointed somewhere other than this run's own artifact. */
  let externalBrowseBodies = 0;
  /**
   * THE SECOND BODY KIND, AND WHY IT IS READ HERE.
   *
   * MEASURED (`run_example_7c0b7c`, 2026-10-03): the run took NINE `browse_page` screenshots of its
   * own delivery at `http://localhost:4323/`, each stored with `kind: "browser-state"` — the kernel
   * kind every `browse_page` result records (see `evidenceKindForTool`), whatever the capture mode.
   * The craft verdict at that run's terminus reported `supplied: false` and told the model "No rendered
   * screenshot, video, or live-state evidence is supplied", because this reader accepted only
   * `kind === "render"` bodies. Nine real frames of the delivery were on disk, named in the bodies,
   * and invisible to the strongest quality signal in the tree.
   *
   * So a `browser-state` body is read too — under the locality rule above and the path rule below,
   * which together make it impossible to offer someone else's page as this run's render.
   */
  for (const name of names.filter((n) => n.endsWith(".meta.json")).sort()) {
    const id = name.slice(0, -".meta.json".length);
    let kind = "";
    try {
      kind = String((JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { kind?: string }).kind || "");
    } catch {
      continue;
    }
    const browserCapture = kind === "browser-state";
    if (kind !== "render" && !browserCapture) continue;
    /**
     * `CLASP_REVERT_BROWSE_CAPTURE_EVIDENCE=1` restores the pre-fix reader exactly: `browser-state`
     * bodies are not read at all, which is the arm that leaves a run's own page captures invisible to
     * the craft reviewer and makes "no rendered screenshot … is supplied" true of a run holding nine.
     */
    if (browserCapture && process.env.CLASP_REVERT_BROWSE_CAPTURE_EVIDENCE === "1") continue;
    renderBodies += 1;
    const bodyPath = path.join(dir, `${id}.txt`);
    let body = "";
    try {
      body = fs.readFileSync(bodyPath, "utf8");
    } catch {
      unreadable += 1;
      continue;
    }
    if (browserCapture && !bodyNamesLocalPageTarget(body)) {
      externalBrowseBodies += 1;
      continue;
    }
    const before = /before/i.test(id);
    for (const abs of pathsInEvidenceBody(root, body)) {
      // A browse capture's shots live under this run's own directory; anything else it may name is
      // not this capture's own pixel and is left to the scans that know that place.
      if (browserCapture && !isInsideRunDir(root, runId, abs)) continue;
      let exists = false;
      try {
        exists = fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0;
      } catch {
        exists = false;
      }
      if (!exists) continue;
      out.push({
        path: abs,
        rel: relFor(root, abs),
        label: before ? "before" : "current",
        viewport: viewportOf(abs),
        source: browserCapture ? "browse-capture" : "evidence-body",
        derived: isVisionDerivative(path.basename(abs)),
      });
    }
  }
  if (renderBodies && unreadable === renderBodies) {
    gaps.push({
      source: "evidence-body",
      reason: `${renderBodies} render evidence body/bodies are recorded for this run but none could be read from ${relFor(root, dir)}`,
    });
  }
  if (externalBrowseBodies) {
    gaps.push({
      source: "browse-capture",
      reason:
        `${externalBrowseBodies} browse capture(s) this run made are of EXTERNAL pages, not of the ` +
        `artifact this run produced — they are counts of the run's own reading, and are deliberately ` +
        `not offered to the render reviewer as current-state pixels`,
    });
  }
}

/**
 * EVERY render ref this run has, with the absences stated.
 *
 * `sources` records which of the places a screenshot comes from were inspected and how many
 * files each yielded — the number that makes "no render evidence supplied" a claim about a
 * measured directory rather than a guess about the prompt.
 */
export function resolveRenderEvidenceRefs(
  root: string,
  runId: string,
  opts?: { shots?: string[]; beforeShots?: string[] },
): RenderEvidenceRefs & { sources: Array<{ source: string; found: number }> } {
  const refs: RenderEvidenceRef[] = [];
  const gaps: RenderEvidenceGap[] = [];
  const sources: Array<{ source: string; found: number }> = [];
  const runDir = path.join(root, ".clasp", "runs", runId);
  const shotsDir = path.join(root, ".clasp", "shots", runId);

  const scans: ScanSeed[] = [
    { dir: shotsDir, label: "current", source: "shots", deep: true, exclude: ["before"] },
    { dir: path.join(shotsDir, "before"), label: "before", source: "shots-before", deep: true },
    { dir: path.join(runDir, "verify-vision"), label: "current", source: "verify-vision", deep: false },
    { dir: path.join(runDir, "verify-vision-before"), label: "before", source: "verify-vision-before", deep: false },
  ];
  for (const seed of scans) {
    const before = refs.length;
    scanDir(root, seed, refs);
    sources.push({ source: seed.source, found: refs.length - before });
  }
  const beforeBodies = refs.length;
  readRenderEvidenceBodies(root, runId, refs, gaps);
  /**
   * COUNTED BY THE REF'S OWN SOURCE, not by "everything the body reader added": since the reader
   * accepts `browser-state` browse captures as well as `render` bodies, a single bucket would report
   * a run's own page captures as render bodies and make the receipt's provenance wrong.
   */
  for (const source of ["evidence-body", "browse-capture"] as const) {
    sources.push({
      source,
      found: refs.slice(beforeBodies).filter((ref) => ref.source === source).length,
    });
  }

  /**
   * Paths the CALLER already had in hand (the run's own recorded shot paths) are refs by
   * definition — the point of this module is that they stop being lost.
   */
  let attached = 0;
  const attach = (list: string[] | undefined, label: "current" | "before"): void => {
    for (const raw of list || []) {
      const abs = path.resolve(root, String(raw || "").trim());
      if (!String(raw || "").trim()) continue;
      let ok = false;
      try {
        ok = fs.existsSync(abs) && fs.statSync(abs).isFile();
      } catch {
        ok = false;
      }
      if (!ok) continue;
      refs.push({
        path: abs,
        rel: relFor(root, abs),
        label,
        viewport: viewportOf(abs),
        source: "evidence-body",
        derived: isVisionDerivative(path.basename(abs)),
      });
      attached += 1;
    }
  };
  attach(opts?.shots, "current");
  attach(opts?.beforeShots, "before");
  sources.push({ source: "recorded-shot-paths", found: attached });

  // Dedupe by absolute path, keeping the first (highest-priority) source that produced it.
  const seen = new Set<string>();
  const unique = refs.filter((ref) => {
    const key = path.resolve(ref.path).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (!unique.length) {
    gaps.push({
      source: "run",
      reason:
        `no render evidence exists for run ${runId}: ${relFor(root, shotsDir)} has no raster image, ` +
        `${relFor(root, path.join(runDir, "verify-vision"))} has no vision_*.jpg, no stored ` +
        `render evidence body names an image, and no browse capture of a local page names a shot`,
    });
  }
  const current = unique.filter((ref) => ref.label === "current");
  // The pre-edit capture is the living page to preserve, so it is reported separately: a
  // before/after claim is unprovable from one of the two, and the caller must know which it holds.
  const before = unique.filter((ref) => ref.label === "before");
  if (current.length && !before.length) {
    gaps.push({
      source: "shots-before",
      reason:
        "no pre-edit render reference was captured, so a before/after (regression or improvement) " +
        "claim cannot be judged from this run's pixels — only the current state can be",
    });
  }
  return { refs: unique, current, before, gaps, sources };
}

/** The refs a vision judge can actually read, widest viewport first, capped. */
export function primaryRenderEvidencePaths(
  evidence: Pick<RenderEvidenceRefs, "refs">,
  limit = 4,
): string[] {
  /**
   * LATEST STATE FIRST, within a preference class. A run's captures are not one page but a sequence:
   * an early frame can hold a mid-edit skeleton, a clipped hero, or the loading overlay, and the
   * settled state the delivery ended in is the newest capture. The previous tie-break was the
   * evidence-file name, i.e. arbitrary with respect to time — MEASURED (`run_example_fc2f75`): the
   * five local captures were 09:29:26, :37, 10:30:30, :51 and 10:31:04, and the arbitrary order
   * dropped the LAST (interaction-working) frame while handing the judge the 8 MB mid-edit one.
   */
  const newest = (ref: RenderEvidenceRef): number => {
    try {
      return fs.statSync(ref.path).mtimeMs;
    } catch {
      return 0;
    }
  };
  const order = (ref: RenderEvidenceRef): number =>
    (ref.label === "current" ? 0 : 2) + (ref.viewport === "unknown" ? 1 : 0);
  return [...evidence.refs]
    .sort((a, b) => order(a) - order(b) || newest(b) - newest(a) || a.path.localeCompare(b.path))
    .slice(0, Math.max(1, limit))
    .map((ref) => ref.path);
}

/**
 * WHAT A JUDGE WITHOUT PIXELS SAYS — the exact sentence this work exists to stop being true.
 *
 * `run_example_748eca` wrote "No render evidence supplied …" 22 seconds after the shots landed.
 * The pattern is kept here, in one place, so a check can assert the HONEST PAIR: a delivery with
 * pixels must not produce this, and the same delivery without them must.
 */
const RENDER_BLIND_WORDING =
  /\bno\s+(?:render|visual|pixel)\s+evidence\b|\bwithout\s+(?:any\s+)?(?:render|visual|pixel)\s+evidence\b|\bno\s+(?:screenshots?|shots?)\b[^.]{0,40}\b(?:supplied|provided|available|captured|attached)\b|\bjudged?\s+only\s+on\s+source\s+files\b|\bsource\s+alone\b/i;

export function reportsRenderBlindness(text: string): boolean {
  return RENDER_BLIND_WORDING.test(String(text || ""));
}

/** One-line facts about the evidence, for the tool's model-facing output. */
export function describeRenderEvidence(
  evidence: RenderEvidenceRefs & { sources?: Array<{ source: string; found: number }> },
): string {
  const counts = (evidence.sources || [])
    .filter((entry) => entry.found > 0)
    .map((entry) => `${entry.source}=${entry.found}`)
    .join(" ");
  const head = evidence.refs.length
    ? `render evidence: ${evidence.refs.length} ref(s)${counts ? ` (${counts})` : ""}`
    : "render evidence: none";
  const gaps = evidence.gaps.length
    ? `\n  absence(s) stated: ${evidence.gaps.map((gap) => `${gap.source}: ${gap.reason}`).join(" | ")}`
    : "";
  const list = evidence.refs
    .slice(0, 8)
    .map((ref) => `  - [${ref.label}${ref.viewport !== "unknown" ? `/${ref.viewport}` : ""}] ${ref.rel}`)
    .join("\n");
  return `${head}${gaps}${list ? `\n${list}` : ""}`;
}

/**
 * THE TERMINUS HALF OF D2 — WHAT THE CRAFT VERDICT IS ACTUALLY GIVEN, AND WHAT IT WAS NOT.
 *
 * `resolveRenderEvidenceRefs` above answers "which pixels does this run have?". This answers the
 * next question, which is the one that decides whether the strongest quality signal in the tree
 * judges pixels or source: given the evidence object the run built, plus the pixels that exist on
 * disk, which paths should the judge read — and is a before/after pair among them?
 *
 * MEASURED, and the reason this exists as its own function rather than a call-site expression:
 * the judge reads `verifyUiShotPaths`/`uiBeforeShotPaths` off `DeliveryEvidence`, and the loop
 * fills those only from a successful `verify_ui`/`inspect_artifact` call. A run that WROTE a PDF, or
 * whose shots landed under a locator folder, or whose only render proof is the vision copy the
 * judge itself made, held real pixels and supplied none — so the verdict reported blindness 22
 * seconds after the shots were written.
 *
 * WHAT IT WILL NOT DO. It never invents a pair: `paired` is true only when BOTH sides resolved as
 * real files, because `craft-judge`'s delta reviewer refuses one-sided comparisons and a
 * manufactured "before" would be a fabricated regression baseline. It never walks the judge's own
 * derived copies as fresh evidence (`resolveRenderEvidenceRefs` marks them `derived` and this
 * prefers non-derived refs). It refuses nothing and gates nothing: it returns a list.
 *
 * THE SWITCH IS READ HERE, INSIDE THE FUNCTION THE CHECKS DRIVE, and not at the loop's call site —
 * the same rule every increment in this tree records, because a switch at a call site is a switch
 * no check can falsify.
 */
export interface JudgeRenderEvidence {
  /** What the judge should read for the CURRENT state, widest viewport first. */
  paths: string[];
  /** The pre-edit side, non-empty only when the pair is real. */
  beforePaths: string[];
  /** True when both sides are real files, so a before/after reviewer can be asked at all. */
  paired: boolean;
  /** True when at least one current render path was resolved. */
  supplied: boolean;
  /** The full resolution, absences included — the ledger row is built from this. */
  resolution: RenderEvidenceRefs & { sources: Array<{ source: string; found: number }> };
  /** One line, never empty, stating what was supplied and what is missing. */
  note: string;
}

export function renderEvidenceForJudge(input: {
  root: string;
  runId: string;
  /** `DeliveryEvidence.verifyUiShotPaths` — what the run already had in hand, if anything. */
  recordedShots?: string[];
  /** `DeliveryEvidence.uiBeforeShotPaths` — the pre-edit side, if the run captured one. */
  recordedBeforeShots?: string[];
  /** Bound live audits to captures observed since the last workspace change. */
  restrictToRecordedCurrent?: boolean;
  /** How many current paths the judge may be given. */
  limit?: number;
}): JudgeRenderEvidence {
  const limit = Math.max(1, Math.min(8, Math.floor(Number(input.limit) || 4)));
  if (process.env.CLASP_REVERT_TERMINUS_RENDER_EVIDENCE === "1") {
    const resolution = resolveRenderEvidenceRefs(input.root, input.runId, {});
    return {
      paths: [],
      beforePaths: [],
      paired: false,
      supplied: false,
      resolution,
      note:
        "render evidence was resolved and withheld by CLASP_REVERT_TERMINUS_RENDER_EVIDENCE " +
        `(${resolution.refs.length} ref(s) exist on disk)`,
    };
  }
  const resolution = resolveRenderEvidenceRefs(input.root, input.runId, {
    ...(input.recordedShots?.length ? { shots: input.recordedShots } : {}),
    ...(input.recordedBeforeShots?.length ? { beforeShots: input.recordedBeforeShots } : {}),
  });
  // Only REAL files, current side first, and never a derived copy while its original is present:
  // the judge is shown pixels, and a bounded re-encode of a shot it already has is not a second
  // viewport.
  const originals = resolution.refs.filter((ref) => !ref.derived);
  const allowed = new Set((input.recordedShots || []).map(p=>path.resolve(input.root,p)));
  const usable = (ref: RenderEvidenceRef) => ref.label !== "current" || !input.restrictToRecordedCurrent || allowed.has(ref.path);
  const source = (originals.length ? originals : resolution.refs).filter(usable);
  const currentPaths = primaryRenderEvidencePaths(
    { refs: source.filter((ref) => ref.label === "current") },
    limit,
  );
  const beforePaths = primaryRenderEvidencePaths(
    { refs: source.filter((ref) => ref.label === "before") },
    limit,
  );
  const paired = currentPaths.length > 0 && beforePaths.length > 0;
  const viewed = [...new Set(source.map((ref) => ref.viewport))]
    .filter((viewport) => viewport !== "unknown")
    .sort();
  const note = currentPaths.length
    ? `craft judge supplied ${currentPaths.length} current render path(s)` +
      `${viewed.length ? ` across ${viewed.join("/")}` : ""}` +
      `${paired ? ` and ${beforePaths.length} pre-edit path(s)` : "; no usable pre-edit pair, so no before/after claim can be judged"}` +
      `${resolution.gaps.length ? `; ${resolution.gaps.length} absence(s) stated` : ""}`
    : `craft judge supplied no render path: ${resolution.gaps.map((gap) => gap.reason).join(" | ") || "no gap was stated"}`;
  return {
    paths: currentPaths,
    beforePaths: paired ? beforePaths : [],
    paired,
    supplied: currentPaths.length > 0,
    resolution,
    note,
  };
}

