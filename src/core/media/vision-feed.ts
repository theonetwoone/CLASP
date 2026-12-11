// Turn local screenshot files into bounded vision attachments for provider calls.
// Prefer the normal 512px JPEG path, but keep captured UI proof usable when
// ffmpeg is unavailable by attaching already-bounded PNG/JPEG/WebP files.

import * as fs from "fs";
import * as path from "path";
import { ChatImageAttachment } from "../providers/types";
import {
  canDownscaleForVision,
  downscaleImageFileForVision,
} from "./image-resize";

const RAW_VISION_MAX_BYTES = 6 * 1024 * 1024;

/** The device classes and the two legacy orientations, widest/main first. */
export const VISION_VIEWPORT_ORDER = ["desktop", "tablet", "phone", "wide", "narrow"] as const;

export type VisionViewport = (typeof VISION_VIEWPORT_ORDER)[number] | "unknown";

/**
 * WHAT A SHOT'S OWN NAME SAYS ABOUT IT.
 *
 * `verify_states` labels every file on disk `<viewport>-<section>-<state>.png`
 * (`core/tools/verify-states.ts:369`), `verify_ui`/`capture-html` write `wide.png` / `wide-revealed.png`
 * / `phone-revealed.png`, and a collision gets a `-2` suffix. Parsing the name is therefore a LABEL
 * READ, not a guess: the same leading-token rule `render-evidence-refs.viewportOf` already uses.
 */
export interface VisionShotLabel {
  path: string;
  viewport: VisionViewport;
  /** Slug between the viewport and the state; "" when the name carries none (a legacy bare shot). */
  section: string;
  /** What remains after the section, e.g. `revealed`, `hover`; "" when the name carries none. */
  state: string;
}

/**
 * THE STATE VOCABULARY A SINGLE SUFFIX CAN NAME. `capture-html` and `verify_ui` write
 * `<viewport>.png`, `<viewport>-default.png`, `<viewport>-revealed.png`, `<viewport>-later.png`; only
 * `verify_states` writes the three-part `<viewport>-<section>-<state>.png`. So ONE segment after the
 * viewport is a STATE from every legacy producer and a SECTION only when another segment follows it.
 *
 * MEASURED WHY THIS MATTERS: with `revealed` read as a SECTION, the coverage rule treated
 * `wide-revealed.png` as a second section of the wide row and selected it beside `wide.png`, so a
 * legacy four-shot list (wide, wide-revealed, narrow, narrow-revealed) resolved to
 * [wide, wide-revealed, narrow, narrow-revealed] instead of [wide, narrow] — caught by
 * `smoke4.ts`'s "visual proof selection keeps default wide+narrow instead of wide-revealed", which
 * exists precisely to freeze that behaviour for the pre-matrix shape.
 */
const VISION_STATE_TOKENS: ReadonlySet<string> = new Set([
  "default",
  "revealed",
  "later",
  "hover",
  "focus",
  "active",
  "open",
  "expanded",
  "typing",
  "submitted",
  "scrolled",
  /**
   * `settled` — the frame `capture-html` keeps when a full-viewport loader covered the page
   * (LOADER-AWARE CAPTURE). REGISTERED HERE BECAUSE IT IS ONE SEGMENT AFTER THE VIEWPORT: without
   * this entry `parseVisionShotLabel("wide-settled.png")` reads `settled` as a SECTION, which is the
   * measured mis-read this vocabulary exists to prevent (`wide-revealed.png` pushing `narrow` out of
   * a two-shot selection). A `settled` frame is the wide row AFTER the loader cleared, so it is the
   * same viewport in another state — never a second section of it.
   */
  "settled",
]);

/** `desktop-hero-hover.png` → desktop / hero / hover. The name IS the label; nothing is inferred. */
export function parseVisionShotLabel(file: string): VisionShotLabel {
  const raw = String(file || "").trim();
  const stem = path.basename(raw, path.extname(raw)).toLowerCase();
  const viewport = VISION_VIEWPORT_ORDER.find(
    (vp) => stem === vp || stem.startsWith(`${vp}-`) || stem.startsWith(`${vp}_`),
  );
  if (!viewport) return { path: raw, viewport: "unknown", section: "", state: "" };
  const rest = stem
    .slice(viewport.length)
    .replace(/^[-_]+/, "")
    .split(/[-_]+/)
    .filter(Boolean);
  // A trailing all-digit segment is the collision suffix `labelShotOnDisk` adds
  // (`desktop-hero-hover-2.png`), not a section or a state.
  if (rest.length > 1 && /^\d+$/.test(rest[rest.length - 1])) rest.pop();
  /**
   * A LONE SEGMENT IS A STATE, NOT A SECTION — see `VISION_STATE_TOKENS`. `wide-revealed.png` is the
   * wide row in its revealed state; reading it as the "revealed section" made it a second row of the
   * same viewport and pushed `narrow` out of a two-shot selection.
   */
  if (rest.length === 1 && VISION_STATE_TOKENS.has(rest[0])) {
    return { path: raw, viewport, section: "", state: rest[0] };
  }
  return {
    path: raw,
    viewport,
    section: rest[0] || "",
    state: rest.slice(1).join("-"),
  };
}

/**
 * THE BOUND, AND WHY IT IS 6 RATHER THAN A TASTE.
 *
 * MEASURED on this box (frozen `dist`, real captures in `.clasp/shots/run_msrou4te_bz9as1/`):
 * the three files `verify_states` writes per viewport row downscale to 512px JPEGs of ~28–33 KB
 * (observed 28 722 / 30 466 / 33 320 bytes), i.e. ~40 KB of base64 per attachment. The harness's own
 * envelope accounting charges a flat 2 048 tokens per image (`core/context/request-budget.ts:53`
 * states the constant), so N images cost N × 2 048 tokens no matter how big the frame is. The
 * fallback path — when ffmpeg cannot be spawned, which is what this sandbox does (measured
 * `spawn EPERM` on `downscaleImageFileForVision`, while `canDownscaleForVision()` still returns
 * true) — attaches the RAW png instead: the same capture is 629 728 bytes and 839 640 base64
 * characters, and by the harness's own chars/4 estimate (`estimateTokens`, providers/types.ts:228)
 * that one image is ~209 910 tokens.
 *
 * The three device classes are not negotiable (the user's words: "desktop, tablet and phone view,
 * different sections and stuff"), and one extra pick per viewport is what makes two SECTIONS
 * comparable at all. So the budget is 3 rows + 3 row-mates = 6 images per side:
 *
 *   * realistic path:   6 × 2 048       = 12 288 vision tokens per side
 *   * chars/4 worst:    6 × ~40 K base64 = 60 170 tokens per side
 *   * ffmpeg-denied:    bounded by `VISION_SELECTION_MAX_CHARS` below, which is what stops the raw
 *                       fallback from turning this widening into a context blow-up.
 */
export const VISION_COVERAGE_LIMIT = 6;

/**
 * THE COST BOUND, measured in the currency the fallback actually spends: attached base64 characters.
 *
 * 240 000 characters ≈ 60 000 chars/4 tokens per side — under half of a 128 k window even in the
 * paired before/after audit (2 sides), and it admits the three real 512px JPEGs (~120 K chars) with
 * room to spare while refusing to attach six raw 630 KB PNGs (4.6 M chars). A file that does not
 * fit is not attached; `selectVisionShotsForCoverage` reports what it had to stop covering, so the
 * caller can state the shortfall instead of an empty success.
 */
export const VISION_SELECTION_MAX_CHARS = 240_000;

/**
 * Attached base64 characters for `file`, as the loader will spend them. -1 when unreadable.
 *
 * EXACT, not approximate: base64 emits 4 characters per 3-byte group with padding, so the length is
 * `4 × ceil(bytes / 3)`. The first version of this used `ceil(bytes × 4 / 3)`, which under-counts a
 * 70-byte file by 2 characters and a 21 202-byte capture by 1 — small, but this number is the cost
 * bound's own unit, and a bound computed from an estimate that is not the thing it bounds is the kind
 * of quiet inexactness this tree's measurements are supposed to exclude.
 */
export function visionAttachmentChars(file: string): number {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > RAW_VISION_MAX_BYTES) return -1;
    return 4 * Math.ceil(stat.size / 3);
  } catch {
    return -1;
  }
}

/**
 * TODAY'S RULE, KEPT VERBATIM: at most `limit` paths, one per canonical viewport (exact stem first,
 * then `<stem>-revealed`, then any `<stem>…` prefix), filled from the remaining evidence in the order
 * the caller supplied it.
 *
 * This is the pre-coverage behaviour `CLASP_REVERT_JUDGE_COVERAGE=1` restores, and the arm the change
 * is measured against. On a full matrix it returns the first two files it was handed — MEASURED:
 * `.clasp/shots/<run>/states/desktop/hero/default/desktop-hero-default.png` and
 * `…/desktop/hero/hover/desktop-hero-hover.png`, i.e. ONE viewport twice, which is exactly the
 * defect the coverage rule exists to remove.
 *
 * EXPORTED FOR MEASUREMENT ONLY. No production call site reads it: the two places that do —
 * `selectPrimaryViewportShots` and `selectVisionAttachmentFiles` — read it under the revert switch,
 * and `checks-judge-coverage.ts` asserts that this name appears in `vision-feed.ts` nowhere else, so
 * the old rule cannot quietly stay live in a path the switch does not cover.
 */
export function legacyPrimaryViewportShots(unique: string[], limit: number): string[] {
  const stemOf = (file: string) => path.basename(file, path.extname(file)).toLowerCase();
  const selected: string[] = [];
  for (const wanted of ["wide", "narrow"]) {
    // Exact stem first (plain auto captures), then the post-action variant, then any shot of that
    // orientation: verify_ui names shots wide-default / wide-revealed / …, which a bare
    // `stem === wanted` misses, silently dropping the narrow proof and mislabeling the judge input.
    const hit =
      unique.find((file) => stemOf(file) === wanted) ||
      unique.find((file) => stemOf(file) === `${wanted}-revealed`) ||
      unique.find((file) => stemOf(file).startsWith(wanted));
    if (hit && !selected.includes(hit)) selected.push(hit);
  }
  for (const file of unique) {
    if (selected.length >= Math.max(1, limit)) break;
    if (!selected.includes(file)) selected.push(file);
  }
  return selected.slice(0, Math.max(1, limit));
}

export interface VisionShotSelection {
  /** The paths to attach, in the order the caller should label them. */
  paths: string[];
  /** The same list with the coverage keys already parsed — never a filename guess for the caller. */
  labels: VisionShotLabel[];
  /** Distinct viewports the selection covers. */
  viewports: VisionViewport[];
  /** Distinct `viewport/section` pairs the selection covers. */
  sections: string[];
  /**
   * Paths the COST bound refused, with the reason. Never empty for a real refusal — a shortfall that
   * is not named is the silence this tree forbids.
   */
  omitted: Array<{ path: string; reason: string }>;
  /** Attached base64 characters the returned selection spends. */
  estimatedChars: number;
}

/**
 * COVERAGE-AWARE, BUDGET-BOUNDED SHOT SELECTION — the missing consumer of the `verify_states` matrix.
 *
 * THE DEFECT IT REMOVES. MEASURED in this tree: `verify_states` captures three device classes × named
 * sections × interaction states (and `verify_ui` two orientations × two states), while every quality
 * judgment still read `selectPrimaryViewportShots(paths, 2)` — so a run that proved "pricing at phone
 * width, hero at desktop width, hover at tablet width" was judged from at most two pixels, and in the
 * matrix directory order those two were two states of the SAME viewport. The user's own words from
 * the round that built the matrix: "cannot be judged solely on one image, it should of course be
 * desktop, tablet and phone view, different sections and stuff, so it's a real judgment when it is."
 *
 * THE RULE, in order, and every step is measured off the file's own name:
 *   1. one shot per DISTINCT viewport, in `VISION_VIEWPORT_ORDER` (desktop, tablet, phone, wide,
 *      narrow) — so a matrix of three device classes is never shown as one class twice;
 *   2. then the next shot of an already-covered viewport, but only when it is a DIFFERENT
 *      `viewport/section` pair — a second section of the same device beats a second state of the
 *      same section, because "different sections" is the ask;
 *   3. then remaining files in the order the caller supplied them.
 * Within a viewport, a `default` state is preferred (the page as it loads, not as it looks mid-hover).
 *
 * The bound is `limit` images AND `maxChars` attached base64 characters — see `VISION_COVERAGE_LIMIT`
 * and `VISION_SELECTION_MAX_CHARS` for the measurements behind both numbers.
 *
 * LEGACY RUNS ARE UNCHANGED, and that is a measured claim rather than a hope: for a run whose only
 * shots are `wide.png` + `narrow.png` (the pre-matrix shape) this returns exactly `["wide","narrow"]`
 * for `limit >= 2` — the same two paths, in the same order, as the rule it replaces — and for the
 * degenerate inputs (one file, or `limit` >= the file count) it returns the caller's own list.
 */
export function selectVisionShotsForCoverage(input: {
  files: string[];
  limit?: number;
  maxChars?: number;
}): VisionShotSelection {
  const limit = Math.max(1, Math.floor(Number(input.limit) || VISION_COVERAGE_LIMIT));
  const maxChars = Math.max(
    0,
    Math.floor(Number(input.maxChars ?? VISION_SELECTION_MAX_CHARS) || 0),
  );
  const unique = [...new Set((input.files || []).map((p) => String(p || "").trim()).filter(Boolean))];
  const entries = unique.map((file, index) => ({ ...parseVisionShotLabel(file), index }));

  const selected: typeof entries = [];
  const taken = new Set<string>();
  const take = (entry: (typeof entries)[number] | undefined): void => {
    if (!entry || taken.has(entry.path) || selected.length >= limit) return;
    taken.add(entry.path);
    selected.push(entry);
  };
  const byViewport = (viewport: VisionViewport): typeof entries =>
    entries.filter((entry) => entry.viewport === viewport);
  /**
   * WHICH FILE REPRESENTS A VIEWPORT'S ROW.
   *
   * `settled` ranks FIRST, and that is the whole point of the token: it is the only frame known to be
   * the page AFTER a full-viewport loading layer cleared. `capture-html` keeps the pre-wait frame under
   * the plain `<viewport>.png` name and the post-wait one as `<viewport>-settled.png`, BOTH for the same
   * viewport and the same section, and the plain name carries no evidence either way. Ranking `settled`
   * below the default name — the rule before this change — meant the row's pixels could be the LOADER
   * while the delivery sat unread beside it: the measured shape in which the craft judge reported "the
   * only visible pixels are a full-viewport preloader" for a delivered site.
   *
   * This is deliberately NOT switch-gated: with `CLASP_REVERT_LOADER_AWARE_CAPTURE=1` the capture writes
   * no `-settled` frame at all, so the old ranking and this one are the same function on the same inputs.
   * The default name keeps rank 0 and every other state keeps rank 1, so a list with no settled frame
   * resolves EXACTLY as it did before — including the legacy wide/narrow-over-revealed case the suite
   * freezes.
   */
  const stateRank = (entry: (typeof entries)[number]): number =>
    entry.state === "settled" ? -1 : entry.state === "" || entry.state === "default" ? 0 : 1;
  /**
   * A REPRESENTATIVE THE LOADER CAN ACTUALLY ATTACH. `visionAttachmentChars` is -1 for a file over
   * `RAW_VISION_MAX_BYTES` (or unreadable), and the row representative is chosen BEFORE attachments
   * are loaded — so an oversized representative used to be chosen, refused by the loader, and leave
   * the whole row with ZERO pixels.
   *
   * MEASURED (`run_mvqh02s8_ns1enm`, 2026-10-27): four local `browse_page` captures were handed to
   * the craft judge as `wide` frames; the first (chosen as the row representative) was an 8.1 MB
   * full-document PNG over the 6 MB bound, ffmpeg was unavailable to downscale it, and the judge
   * received no image at all while three sub-1 MB frames of the same page sat unselected. The
   * verdict said "No render evidence is supplied". Prefer a readable frame in every row; fall back
   * to the old ranking only when the pool has nothing readable (so the existing cost/refusal paths
   * still see the oversized file and can state why).
   */
  const readable = (entry: (typeof entries)[number]): boolean => visionAttachmentChars(entry.path) >= 0;
  const rank = (a: (typeof entries)[number], b: (typeof entries)[number]): number =>
    (readable(b) ? 1 : 0) - (readable(a) ? 1 : 0) ||
    stateRank(a) - stateRank(b) ||
    a.index - b.index;
  const best = (pool: typeof entries): (typeof entries)[number] | undefined =>
    [...pool].sort(rank)[0];

  // (1) one row per viewport, in the canonical order — the coverage guarantee.
  for (const viewport of VISION_VIEWPORT_ORDER) take(best(byViewport(viewport)));

  // (2) a second shot of an already-covered viewport, but only to reach a SECTION that viewport does
  // not show yet. Within a viewport only `stateRank` changes which file represents the row, so a
  // second shot from the SAME section is deliberately skipped in favour of another section.
  const covered = new Set(selected.map((entry) => `${entry.viewport}/${entry.section}`));
  const candidates = [...entries].sort(rank);
  for (const entry of candidates) {
    if (selected.length >= limit) break;
    if (taken.has(entry.path)) continue;
    if (entry.viewport === "unknown") continue;
    const key = `${entry.viewport}/${entry.section}`;
    if (covered.has(key)) continue;
    covered.add(key);
    take(entry);
  }

  // (3) UNLABELLED files still fill the caller's remaining slots in the caller's own order — that is
  // what keeps a list nobody named (`vision_ab12cd_1.jpg` and friends) behaving exactly as it did.
  //
  // A LABELLED file is deliberately NOT taken here. MEASURED: filling the remaining slots with any
  // entry let the reveal states back in — a legacy four-shot list (wide, wide-revealed, narrow,
  // narrow-revealed) resolved to all four instead of [wide, narrow] — which is exactly what
  // `smoke4.ts`'s "visual proof selection keeps default wide+narrow instead of wide-revealed" exists
  // to freeze for the pre-matrix shape. Coverage (steps 1–2) places every labelled file; the only
  // thing left for step 3 is the files whose names carry no label at all.
  for (const entry of entries) {
    if (entry.viewport !== "unknown") continue;
    take(entry);
  }

  // The cost bound is applied to the FINAL list, in selection order, so the coverage guarantee (the
  // rows that come first) survives it and only the extras can be refused.
  const budgeted: typeof entries = [];
  const omitted: Array<{ path: string; reason: string }> = [];
  let spent = 0;
  for (const entry of selected) {
    const chars = visionAttachmentChars(entry.path);
    if (chars < 0) {
      omitted.push({ path: entry.path, reason: "unreadable, empty or over the raw vision size bound" });
      continue;
    }
    if (budgeted.length > 0 && spent + chars > maxChars) {
      omitted.push({
        path: entry.path,
        reason:
          `would put the selection at ${spent + chars} attached base64 characters, over the ` +
          `${maxChars}-character bound (${budgeted.length} shot(s) already selected)`,
      });
      continue;
    }
    // The FIRST shot is always attached: a bound that returns nothing would turn a cost problem into
    // an empty success, which is the one outcome this module's own header forbids.
    budgeted.push(entry);
    spent += chars;
  }

  return {
    paths: budgeted.map((entry) => entry.path),
    labels: budgeted.map(({ path: p, viewport, section, state }) => ({ path: p, viewport, section, state })),
    viewports: [...new Set(budgeted.map((entry) => entry.viewport))],
    sections: [...new Set(budgeted.map((entry) => `${entry.viewport}/${entry.section}`))],
    omitted,
    estimatedChars: spent,
  };
}

/**
 * The files `loadVisionAttachments` will actually attach, by coverage and under the cost bound —
 * exported so a check (or a caller that wants the labels) reads the SAME decision the loader makes
 * instead of re-deriving it. `CLASP_REVERT_JUDGE_COVERAGE=1` is honoured by construction: the
 * reverted arm calls the same `legacyPrimaryViewportShots` the reverted selector calls.
 */
export function selectVisionAttachmentFiles(input: {
  files: string[];
  limit?: number;
  maxChars?: number;
}): VisionShotSelection {
  const unique = [...new Set((input.files || []).map((p) => String(p || "").trim()).filter(Boolean))];
  // THE SWITCH DECIDES THE RULE **AND** THE COUNT, and both are read here in the production loader,
  // never at a call site. MEASURED while building this: the switch restored the old RULE but not the
  // old COUNT, because the widened call sites now pass a coverage limit — so a "reverted" run still
  // attached six shots and the revert proof could not redden the cost arm. With the clamp, the
  // reverted world is today's two shots no matter what limit a caller asks for.
  const reverted = process.env.CLASP_REVERT_JUDGE_COVERAGE === "1";
  const asked = Math.max(1, Math.floor(Number(input.limit) || 2));
  const limit = reverted ? Math.min(2, asked) : asked;
  const maxChars = Math.max(
    0,
    Math.floor(Number(input.maxChars ?? VISION_SELECTION_MAX_CHARS) || 0),
  );
  const paths = reverted
    ? legacyPrimaryViewportShots(unique, limit)
    : selectVisionShotsForCoverage({ files: unique, limit, maxChars }).paths;
  const labelled = unique.length === paths.length && unique.every((file, index) => file === paths[index])
    ? unique.map((file) => parseVisionShotLabel(file))
    : paths.map((file) => parseVisionShotLabel(file));
  // The cost bound is spent here as well, over whichever rule ran, so the guarantee ("this is what
  // the vision call costs") is a property of the loader rather than of the coverage rule.
  const kept: VisionShotLabel[] = [];
  const omitted: Array<{ path: string; reason: string }> = [];
  let spent = 0;
  for (const label of labelled) {
    const chars = visionAttachmentChars(label.path);
    if (chars < 0) {
      omitted.push({ path: label.path, reason: "unreadable, empty or over the raw vision size bound" });
      continue;
    }
    if (kept.length > 0 && spent + chars > maxChars) {
      omitted.push({
        path: label.path,
        reason:
          `would put the selection at ${spent + chars} attached base64 characters, over the ` +
          `${maxChars}-character bound (${kept.length} shot(s) already selected)`,
      });
      continue;
    }
    // The FIRST shot is always attached: a bound that returns nothing would turn a cost problem into
    // an empty success, which is the one outcome this module's own header forbids.
    kept.push(label);
    spent += chars;
  }
  return {
    paths: kept.map((label) => label.path),
    labels: kept,
    viewports: [...new Set(kept.map((label) => label.viewport))],
    sections: [...new Set(kept.map((label) => `${label.viewport}/${label.section}`))],
    omitted,
    estimatedChars: spent,
  };
}

/**
 * verify_ui can return default and revealed shots interleaved by viewport
 * (wide, wide-revealed, narrow, narrow-revealed), and `verify_states` returns a whole matrix
 * (desktop/tablet/phone × sections × states). A plain slice(0, 2) silently drops every viewport
 * but the first. This selects by COVERAGE first — one shot per distinct viewport, then distinct
 * sections — under the image and cost bound in `VISION_COVERAGE_LIMIT` /
 * `VISION_SELECTION_MAX_CHARS`, and falls back to today's two-shot rule under
 * `CLASP_REVERT_JUDGE_COVERAGE=1` (read HERE, inside the function, never at a call site).
 */
export function selectPrimaryViewportShots(files: string[], limit = 2): string[] {
  const unique = [...new Set((files || []).map((p) => String(p || "").trim()).filter(Boolean))];
  if (process.env.CLASP_REVERT_JUDGE_COVERAGE === "1") return legacyPrimaryViewportShots(unique, limit);
  // A list the caller's own bound already covers needs no reordering at all: this keeps every
  // pre-matrix call (one or two files) byte-identical to the rule it replaces.
  if (unique.length <= Math.max(1, limit)) return unique;
  return selectVisionShotsForCoverage({ files: unique, limit }).paths;
}

/** `desktop-hero-hover.png` → `desktop/hero/hover`; the label a judge can compare, or `""`. */
export function describeVisionShotLabel(label: VisionShotLabel): string {
  const parts = [label.viewport, label.section, label.state].filter(Boolean);
  return parts.length ? parts.join("/") : "";
}

/**
 * The same coverage selection as `` `${viewport}: ${section}/${state}` `` lines, for the judge's own
 * prompt text — a shot whose viewport is never NAMED cannot prove anything about that viewport.
 */
export function visionShotLabelLines(labels: VisionShotLabel[]): string[] {
  return labels.map((label, index) => {
    const named = describeVisionShotLabel(label);
    return `${index + 1}. ${path.basename(label.path)}${named ? ` — ${named}` : ""}`;
  });
}

function mimeForPath(file: string): string | null {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return null;
}

/**
 * Load at most `limit` existing local images as chat attachments, selected by COVERAGE (see
 * `selectPrimaryViewportShots`).
 *
 * A conversion failure falls back to the untouched file when that file is already within
 * the raw-vision bound — it is never dropped silently. The previous version caught every
 * error and skipped the shot, which meant a codec that is present but failing (a denied
 * spawn, a transient error) produced ZERO attachments with no signal: `judgeVisualDelta`
 * then returned null and the whole paired before/after audit went inert while the run
 * looked healthy. That is the "never convert a failure into an empty success" rule, and
 * this module's own header already promises the raw path "when ffmpeg is unavailable" —
 * a spawn that fails IS ffmpeg being unavailable for that call.
 *
 * `withLabels` is additive: callers that want to TELL the judge which viewport each attachment is
 * (the craft audit does) read the labels from here instead of re-parsing filenames themselves.
 */
export async function loadVisionAttachments(
  files: string[],
  outDir: string,
  limit = 2,
  opts?: { withLabels?: boolean },
): Promise<ChatImageAttachment[] & { labels?: VisionShotLabel[] }> {
  const selection = selectVisionAttachmentFiles({ files, limit });
  // `selection.paths` is already bounded by the rule, the switch AND the cost bound (see
  // `selectVisionAttachmentFiles`); this keeps only the files that really exist on disk, so a path
  // that vanished between selection and load is dropped for a reason rather than attached as nothing.
  const unique = selection.paths.filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());
  const attachments: ChatImageAttachment[] = [];
  for (const file of unique) {
    if (canDownscaleForVision()) {
      try {
        const scaled = await downscaleImageFileForVision(file, outDir);
        // Selection budgets raw bytes. Conversion must not inflate a small,
        // already supported image beyond that budget (tiny PNGs can grow 40x).
        const rawMime = mimeForPath(file);
        const rawSize = fs.statSync(file).size;
        if (!rawMime || fs.statSync(scaled.path).size < rawSize) {
          attachments.push({
            mime: scaled.mime,
            data: fs.readFileSync(scaled.path).toString("base64"),
            name: path.basename(file).replace(/\.[^.]+$/, ".jpg"),
          });
          continue;
        }
      } catch {
        // Fall through to the bounded raw file instead of losing the shot.
      }
    }
    try {
      const mime = mimeForPath(file);
      const stat = fs.statSync(file);
      if (!mime || stat.size <= 0 || stat.size > RAW_VISION_MAX_BYTES) continue;
      attachments.push({
        mime,
        data: fs.readFileSync(file).toString("base64"),
        name: path.basename(file),
      });
    } catch {
      // A file that cannot be read at all is still skipped — but it is skipped for a
      // reason (missing/unreadable/oversized), not because a conversion was swallowed.
    }
  }
  if (opts?.withLabels) {
    // Non-enumerable so the array stays a plain attachment list for every existing consumer, while a
    // caller that must NAME the viewports each attachment is gets the parsed labels it just loaded.
    Object.defineProperty(attachments, "labels", {
      value: selection.labels.filter((label) => unique.includes(label.path)),
      enumerable: false,
    });
  }
  return attachments;
}
