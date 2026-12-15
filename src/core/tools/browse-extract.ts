// Compact browse evidence: collapse heavy literals, preview panes, format the
// tool report. Page inspection (tags / panes / grep / select) lives in Chromium;
// this module is the host-side token discipline so the model sees structure first.

export const BROWSE_TAG_CAP = 4_000;
export const BROWSE_TEXT_CAP = 8_000;
export const BROWSE_PANE_PREVIEW = 420;
export const BROWSE_MAX_PANE_CHARS = 2_000_000;

export type BrowsePane = {
  key: string;
  label: string;
  path?: string;
  chars: number;
  preview: string;
};

export type BrowseGrepHit = {
  where: string;
  snippet: string;
};

export type BrowseSelectHit = {
  selector: string;
  path?: string;
  chars: number;
  preview: string;
};

/** Collapse data-URIs and other huge literals so thoughts stay readable. */
export function collapseHeavyLiterals(text: string): string {
  if (!text) return "";
  return String(text).replace(
    /data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,[a-z0-9+/=\s]{80,}/gi,
    (full, mime: string) => `data:${mime};base64,…(${full.length} chars)`,
  );
}

export function panePreview(text: string, max = BROWSE_PANE_PREVIEW): string {
  const collapsed = collapseHeavyLiterals(text).replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max)}…`;
}

export function sanitizeBrowseSelect(raw: unknown): string {
  const s = String(raw ?? "").trim().slice(0, 200);
  if (!s) return "";
  if (/[;{}]|javascript:/i.test(s)) return "";
  return s;
}

export function sanitizeBrowseGrep(raw: unknown): string {
  return String(raw ?? "").trim().slice(0, 120);
}

export function safePaneFilename(key: string, index: number): string {
  const base = String(key || `pane-${index}`)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base || `pane-${index}`;
}

export function paneExtension(key: string, label: string): string {
  const blob = `${key} ${label}`.toLowerCase();
  if (/\bcss|scss|less\b/.test(blob)) return "css";
  if (/\bjs|javascript|typescript|\.js\b/.test(blob)) return "js";
  if (/\bjson\b/.test(blob)) return "json";
  return "html";
}

export function formatBrowseReport(opts: {
  mode: string;
  captureShots: boolean;
  question?: string;
  url: string;
  display: string;
  finalUrl: string;
  statusCode?: number;
  title: string;
  mirrored: boolean;
  focusNote?: string | null;
  outline: string;
  actionLines: string[];
  shotLines: string[];
  text: string;
  tags?: string;
  panes?: BrowsePane[];
  selectHits?: BrowseSelectHit[];
  grepHits?: BrowseGrepHit[];
  select?: string;
  grep?: string;
  runtime?: {
    consoleCount: number;
    exceptionCount: number;
    failedLoadCount: number;
    messages?: Array<{ kind: string; text: string; source?: string }>;
  };
  /** What the declared interactions did, and which were refused. */
  actionTrace?: Array<{ type: string; selector: string; ok: boolean; state?: Record<string, unknown>; error?: string }>;
  refusedActions?: string[];
  /** Whether this call continued the run's live page or loaded fresh. */
  sessionNote?: string;
  /** Measured design values from the live document (CSS-declaration shaped). */
  designProbe?: string;
  /** Element-level measurements from visual browsing only. */
  designObservation?: string;
  /** Measured scroll/motion experience: stages, animations, scroll-linked changes. */
  experience?: string;
  /** Elements the user selected in assisted inspect. */
  assisted?: string;
}): string {
  const tags = String(opts.tags || "").trim();
  const panes = Array.isArray(opts.panes) ? opts.panes : [];
  const selectHits = Array.isArray(opts.selectHits) ? opts.selectHits : [];
  const grepHits = Array.isArray(opts.grepHits) ? opts.grepHits : [];
  const readable = collapseHeavyLiterals(opts.text || "");
  const textCap = opts.mode === "shot" ? 4_000 : BROWSE_TEXT_CAP;
  const text =
    readable.length > textCap ? `${readable.slice(0, textCap)}\n… truncated` : readable;

  const rt = opts.runtime;
  const runtimeLines: string[] = [];
  if (rt) {
    runtimeLines.push(
      `## RUNTIME`,
      `${rt.consoleCount} console error/warn · ${rt.exceptionCount} uncaught · ${rt.failedLoadCount} failed load(s)`,
    );
    for (const m of (rt.messages || []).slice(0, 8)) {
      const loc = m.source ? ` @ ${m.source}` : "";
      runtimeLines.push(`- [${m.kind}] ${m.text}${loc}`);
    }
    runtimeLines.push("");
  }

  return [
    `# BROWSE PAGE`,
    opts.question ? `Intent: ${opts.question}` : null,
    `Mode: ${opts.mode} (screenshots=${opts.captureShots ? "yes" : "no — text/outline only"})`,
    // A text-only read of a page cannot support an appearance claim, and the model has no other
    // signal saying so. State the consequence where the mode is reported rather than leaving it
    // to be inferred from "screenshots=no".
    opts.captureShots
      ? null
      : "APPEARANCE: no screenshot was taken, so this result carries NO evidence of how the page " +
        "looks (colour, type, grid, motion, spacing). Judge appearance only if you take the shot: " +
        "re-call with mode=both.",
    `Requested: ${opts.url}`,
    `Target: ${opts.display}`,
    `Final: ${opts.finalUrl}`,
    opts.statusCode ? "Main document HTTP " + opts.statusCode : null,
    `Title: ${opts.title || "(none)"}`,
    opts.mirrored
      ? "Live sandbox: mirrored — user can see this page in VIEW / CLASP Live."
      : "Live sandbox: not mirrored (no http preview or openPath unavailable).",
    opts.focusNote || null,
    "",
    ...(opts.captureShots && opts.designObservation
      ? [
          "## ELEMENTS IN THE PRIMARY VIEWPORT (page data)",
          opts.designObservation,
          "Change records sampled differences. Declared transitions and keyframes alone do not prove a trigger or interaction.",
          "",
        ]
      : []),
    ...runtimeLines,
    // Interaction evidence belongs next to the state it produced: a shot or a
    // text dump taken after actions shows the acted-on page, and one taken after
    // a refusal does not show what the model asked for.
    opts.sessionNote ? `## SESSION\n${opts.sessionNote}` : null,
    ...(opts.actionTrace?.length
      ? [
          "## ACTIONS RUN (real pointer where one can land; `unassessed` = submitted, effect not judged)",
          JSON.stringify(opts.actionTrace),
          "",
        ]
      : []),
    ...(opts.refusedActions?.length
      ? [`## REFUSED ACTIONS (not run — fix and retry if they matter)\n- ${opts.refusedActions.join("\n- ")}`, ""]
      : []),
    "## Discipline",
    "Tags + outline first. Do not paste long source, data URIs, or truncated dumps into thoughts.",
    "Need a reconstructable slice? Re-call with grep=literal or select=CSS, then read_file a saved pane — only the file you will write.",
    "Full editor/source panes (CodePen HTML/CSS/JS, CodeMirror, etc.) are saved on disk when found.",
    opts.captureShots
      ? "With a shot: vision should judge relatedness to THIS ask, then transferable craft — not brand cloning."
      : null,
    "Do not launch an OS browser — browse_page + Live sandbox is the look-at path.",
    "",
    "## DOM tags (compact structure)",
    tags || "(none — page may be blocked or shell-only)",
    "",
    /**
     * MEASURED DESIGN VALUES. A reference's design language is measurable from the live document, and an
     * impression of a page is not a fact about it. These are computed values (fonts, type sizes, colours,
     * grid, transitions, cursor), written as CSS declarations so they can be used directly and checked
     * against the build — the handover that turns "I looked at a nice site" into transferable values.
     */
    ...(opts.designProbe
      ? [
          "## DESIGN PROBE (measured from this page's live styles)",
          opts.designProbe,
          "Explain how the measured choices work together. Adapt only what serves this task and attribute the observation to this page.",
          "",
        ]
      : []),
    ...(opts.experience
      ? [
          "## EXPERIENCE PROBE (measured scroll/motion behavior, not a static screenshot)",
          opts.experience,
          "These are observed stages and property changes at THIS URL. Do not infer a different site's motion; name the source and the exact stage when you rely on it.",
          "",
        ]
      : []),
    ...(opts.assisted
      ? [
          "## USER-ASSISTED INSPECT (elements the user selected on this URL)",
          opts.assisted,
          "These are the user's focused elements for this exact page. Use their measured styles and crops as evidence, and keep them attached to this URL rather than the next site.",
          "",
        ]
      : []),
    "## Page outline (cheap structure map)",
    opts.outline || "(none)",
    "",
    "## Source panes (saved — read_file when writing)",
    ...(panes.length
      ? panes.map((pane) => {
          const loc = pane.path ? ` → ${pane.path}` : "";
          return `- ${pane.label} (${pane.chars} chars)${loc}\n  ${pane.preview || "(empty)"}`;
        })
      : [
          "(none detected). For editor sites, re-call with grep or select on a named region, or wait for settle and browse again.",
        ]),
    "",
    ...(opts.select
      ? [
          `## Select \`${opts.select}\``,
          ...(selectHits.length
            ? selectHits.map((hit, i) => {
                const loc = hit.path ? ` → ${hit.path}` : "";
                return `${i + 1}. (${hit.chars} chars)${loc}\n${hit.preview}`;
              })
            : ["(no matches)"]),
          "",
        ]
      : []),
    ...(opts.grep
      ? [
          `## Grep ${JSON.stringify(opts.grep)}`,
          ...(grepHits.length
            ? grepHits.map((hit, i) => `${i + 1}. [${hit.where}]\n${hit.snippet}`)
            : ["(no matches)"]),
          "",
        ]
      : []),
    "## Rendered action map (observed, never guessed)",
    ...(opts.actionLines.length
      ? opts.actionLines
      : ["(none observed — do not invent internal URLs or controls)"]),
    "Follow only an observed href that closes a named evidence gap. research_walk may also choose an observed safe dismissal/disclosure such as Reject all or Show more; forms, login, purchase, and arbitrary controls stay blocked.",
    "",
    ...(opts.captureShots
      ? [
          "## Screenshots",
          ...(opts.shotLines.length ? opts.shotLines : ["(none)"]),
          opts.shotLines.length
            ? "Vision (if on) may include this PNG next turn — one intentional shot, not a gallery."
            : "No shots captured.",
          "",
        ]
      : [
          "## Screenshots",
          "(skipped — mode=text). Re-call with mode=shot and focus=… only if pixels are required.",
          "",
        ]),
    "## Live-page evidence",
    "Rendered text is real research evidence — cite the URL.",
    "For open-UI invent: extract TECHNIQUES — do not republish another brand wholesale.",
    "",
    "## Readable text (blobs collapsed)",
    text ||
      "(empty — page may be blocked, captcha, or still shell-only; try another primary URL)",
  ]
    .filter((line) => line !== null)
    .join("\n");
}
