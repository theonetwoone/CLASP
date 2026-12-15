// Check that the standard transfers across projects, the judge sees the complete document and
// style prescriptions are flagged.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MockProvider } from "../core/providers/mock";
import {
  assessStandardQuality,
  hasMeasurableBarSignals,
  hasRequiredBarSections,
  missingStandardSections,
  normalizeStandardSectionHeadings,
  normalizeStandardTitle,
  STANDARD_REQUIRED_SECTIONS,
  STANDARD_TITLE,
  standardBarBody,
  standardStyleLeaks,
  type StyleLeakKind,
} from "../core/context/standard-quality";
import { judgeStandardQuality } from "../core/context/quality-judge";
import {
  distillBaselineToStandard,
  mapCorpus,
  requiredStandardSections,
  type CorpusMapStats,
} from "../core/context/distill";
import {
  loadStandards,
  saveStandard,
  selectStandardSections,
} from "../core/context/standards";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/** The style-locked shape the old distiller actually produced (synthetic excerpt). */
const STYLE_LOCKED_OLD_STANDARD = `# Portable Quality & Complexity Standard

### Domains & scale
- **UI Craft**: High-density control panels, token-based theming (\`:root\` variables, \`rgba(255,255,255,0.06)\` borders), dark surfaces.
- **Code Systems**: Strict TypeScript interfaces for every payload (\`AIDesignRequest\`, \`BrutalSettings\`), Supabase mirrors and Web3/IPFS pipeline states.

### Style families
- **Administrative Consoles**: When building dashboards, mandate \`sonner\` toasts and \`lenis-prevent\` scroll isolation, with \`--ease: cubic-bezier(.4,0,.2,1)\`.
- **Editorial**: Set headings in "Space Grotesk" and body via font-family: Georgia, serif.

### Systems & methods
- **Type Discipline (Level 5)**: 100% TypeScript coverage; state machines like \`awaiting_forge_confirm\`; secure \`Supabase\` server wrappers.

### Cross-cutting craft
- **Layout Density & Viewport Locking (Level 5)**: \`grid-template-columns: minmax(300px, 400px) 1fr minmax(280px, 380px)\` and \`height: 100vh\` wrappers.
- **Motion & Feedback (Level 3–5)**: Custom eased transitions, \`sonner\` notifications, \`cubic-bezier(.4,0,.2,1)\` easing.
- Mandate more complexity and a higher density target for every dashboard.

### Anti-patterns
- Hardcoding \`#111\` colors instead of \`--ink\` tokens; dropping \`src/components/AdminPage.tsx\`.

### Sources
- \`reswapbot/src/AIDesignRequest.tsx\` uses Gemini and OpenAI endpoints.
`;

/**
 * A quality-only draft in the new portable shape: outcomes, transferable craft
 * and verification, anti-patterns, range. No colors/sizes/easing, no fonts, no
 * libraries/brands/stacks, no file paths or identifiers, no numeric levels.
 */
const QUALITY_ONLY_DRAFT = `# Portable QUALITY Standard

### Outcome bar
- Every delivery must make the requested outcome work end to end — the primary flow is usable, reachable, and obviously finished when exercised in a real browser or run against its real inputs, not just described in a summary.
- A reviewer can verify each claimed outcome from the artifact and the commands/tools that were actually run; a claim without evidence is treated as unfinished.
- The result fits the brief it was given: scope, tone and structure follow the ask rather than a house template, and anything the brief left open is decided deliberately and explained.

### Craft principles
- Hierarchy is legible at a glance: the primary action and the main content read first on each screen or view, and secondary detail stays available without competing.
- Typography, spacing and colour roles are consistent across the whole deliverable; contrast and focus states stay readable for keyboard and low-vision users.
- Interaction and motion serve comprehension and feedback: transitions are purposeful and interruptible, and the layout respects reduced-motion preferences.
- The layout adapts across phone, tablet and desktop widths without clipped content, hidden controls or horizontal scrolling, including long content and empty states.
- Performance is measured, not assumed: first load remains usable on a slow connection, images and scripts are loaded only when needed, and no long task blocks input.
- Content is honest and complete: real copy without placeholder filler, clear error/empty/loading states, and a structure a future maintainer can follow without wading through dead code.

### Verification & honesty
- Changes are verified with the strongest available check — automated tests, a type check, an accessibility audit, or an exercised browser/CLI walkthrough — and the exact checks and results are reported.
- Failures and limits are stated where they occur: unsupported inputs, missing credentials, timeouts and partial results are surfaced to the user instead of silently ignored.
- Security and data integrity are guarded: untrusted input is validated, secrets never land in shipped files or logs, and destructive actions are reversible or confirmed.
- No claim about the delivery is made unless it was observed; if something could not be verified, say so plainly.

### Anti-patterns
- Template smell: interchangeable hero, card grid and footer copied from another project without serving this brief.
- Style cosplay: borrowing a reference's look while ignoring whether it fits the content, audience or task.
- Effects without purpose: motion, decoration or extra libraries added to look busy rather than to clarify or help the user.
- Copying a reference or baseline look instead of designing for the brief; treating "more complex" or "more features" as automatically better.
- Over-engineering: abstractions and dependencies that are not needed for the outcome, or complexity that cannot be explained.
- Unverified claims, secrets in the workspace, and junk or generated artifacts left in the delivery.

### Range & non-repetition
- The bar is judged on outcomes, not on resemblance to any corpus: different briefs may legitimately choose different visual languages, stacks, structures and feature sets.
- The corpus is evidence of what good results look like; it is never a template or a required feature set, and no specific library, framework, font, palette or component is required.
- Range means the bar holds across domains: a data-heavy operational view, an editorial page, a document/report, or an API-backed tool each meet the same outcome, craft and verification criteria in their own way.
- Inspect the relevant source, docs and configs of any evidence you consult; ignore dependencies, build output and generated files.
- Do not repeat a previous delivery's look or structure by default: a fresh brief gets a fresh architecture chosen for it.
`;

/**
 * A complete, valid bar longer than 12,000 chars with a unique marker near the end. The semantic
 * judge used to receive only the first 8,000 chars; for a representative 21,390-char bar that cut
 * mid-way through Craft principles and made the judge report the three later sections as missing.
 */
const LONG_VALID_BAR = (() => {
  const extra = Array.from(
    { length: 34 },
    (_, i) =>
      `- Craft check ${i + 1}: the primary task is obvious within seconds, the secondary controls stay available without crowding it, and every interactive state (hover, focus, active, disabled, loading, empty, error) is visibly and consistently differentiated across supported input methods and sizes.`,
  ).join("\n");
  return QUALITY_ONLY_DRAFT.replace("### Verification & honesty", `${extra}\n\n### Verification & honesty`).replace(
    "- Do not repeat a previous delivery's look or structure by default: a fresh brief gets a fresh architecture chosen for it.",
    "- Do not repeat a previous delivery's look or structure by default: a fresh brief gets a fresh architecture chosen for it.\n- Unique tail marker for the judge prompt: this sentence sits beyond the first 8,000 characters and must reach the semantic judge.",
  );
})();

/** Compact new-shape bar for normalizer/slicer checks. */
const COMPACT_BAR = `# Portable QUALITY Standard

### Outcome bar
- Every delivery must demonstrate the requested outcome end to end and state how it was verified.
### Craft principles
- Hierarchy, typography and interaction must serve the brief; responsive and accessible behaviour is required at every width.
### Verification & honesty
- Run the strongest available test or check before finish and report errors and limits honestly.
### Anti-patterns
- Reject template smell, effect-without-purpose, unverified claims and junk artifacts.
### Range & non-repetition
- The bar is judged on outcomes; different briefs may choose different visual languages and structures.
`;

const ALLOWED_CRAFT_VOCAB = [
  "Respect semantic HTML and CSS Grid; keep TypeScript strict; accessibility includes WCAG AA",
  "contrast, ARIA labels, keyboard focus, prefers-reduced-motion, responsive breakpoints,",
  "purposeful animation, 60fps interactions, WebGL/Canvas rendering, SVG icons, PNG/WebP images,",
  "loading and error states, empty states. OAuth, JWT, CSRF, XSS and CORS are handled; OpenID",
  "and WebAuthn are optional; Core Web Vitals and OpenGraph metadata are checked. More complexity",
  "is not better; do not set a complexity floor or chase density targets; never prefer higher density.",
].join(" ");

const LEAK_CASES: Array<{ kind: StyleLeakKind; text: string }> = [
  { kind: "color-literal", text: "Surfaces use rgba(255,255,255,0.06) and #07080b." },
  { kind: "dimension-literal", text: "Keep offsets at 4px and wrappers at 100vh." },
  { kind: "css-value", text: "Animate with cubic-bezier(.4,0,.2,1) over 200ms." },
  { kind: "css-custom-property", text: "Define --ease: cubic-bezier(.4,0,.2,1) and var(--ink)." },
  { kind: "css-recipe", text: 'Cards use box-shadow: 4px 4px 0 #000 and data-bg-style="dots".' },
  { kind: "font-name", text: 'Set headings in "Space Grotesk" and body via font-family: Georgia, serif.' },
  { kind: "library-or-brand", text: "Use Supabase for data, Tailwind for layout and GSAP for motion." },
  { kind: "file-path", text: "Mirror src/components/AdminPage.tsx and keep README.md current." },
  { kind: "code-identifier", text: "Render BrutalSettings, call awaiting_forge_confirm and useState." },
  { kind: "graded-level", text: "Type Discipline (Level 5) and Motion (Level 3–5)." },
  { kind: "complexity-mandate", text: "Prefer more complexity and set a complexity floor for every build." },
  { kind: "legacy-framing", text: "Portable Quality & Complexity Standard" },
  { kind: "legacy-section", text: "### Style families\n- quiet editorial bars" },
];

const BASELINE_FILES: Record<string, string> = {
  "README.md":
    "# Sample scheduler\n\nA keyboard-first scheduling app with honest error states. Run the test suite before shipping.\n",
  "docs/architecture.md":
    "# Architecture\n\nState lives in one store; the scheduler validates input and reports limits instead of swallowing failures.\n",
  "package.json": '{"name":"sample-scheduler","scripts":{"test":"node --test"}}\n',
  "src/scheduler.ts":
    "export function schedule(input: string): string[] { if (!input.trim()) throw new Error('empty input'); return input.split(','); }\n",
  "tests/scheduler.test.ts":
    "import { schedule } from '../src/scheduler';\n// test: empty input reports an error, valid input returns slots\n",
  "styles/theme.css": ":root { --ink: #111; }\nbody { font-family: Georgia, serif; }\n",
  "node_modules/pkg/index.js": "module.exports = () => 'junk';\n",
  "package-lock.json": '{"lockfileVersion":3}\n',
  "dist/app.min.js": "console.log('built');\n",
};

function writeBaseline(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-std-quality-base-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

function makeProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clasp-std-quality-proj-"));
}

interface DistillCalls {
  pathPick: number;
  notes: number;
  compile: number;
  judge: number;
  amend: number;
}

/**
 * Scripted provider for one distill run. Rules match on the request's stable
 * prompt signatures, not on call order, so a repair/retry is observable:
 *  - "You plan a baseline QUALITY survey"  → path pick JSON
 *  - "FAMILY NOTES"                        → coverage notes
 *  - "Rewrite the STANDARD below as..."    → the ONE repair output
 *  - "You distill a portable QUALITY..."   → the compile output
 *  - user "Kind: standard"                 → the quality judge verdict
 */
function distillProvider(opts: {
  paths?: string[];
  compile: string;
  amend?: string | string[];
  judgeOk?: boolean;
  judgeIssues?: Array<{ code: string; message: string; severity: "error" | "warn" }>;
}): { provider: MockProvider; calls: DistillCalls } {
  const calls: DistillCalls = { pathPick: 0, notes: 0, compile: 0, judge: 0, amend: 0 };
  const provider = new MockProvider([
    {
      match: (_last, all) =>
        all.some(
          (m) => m.role === "system" && /You plan a baseline QUALITY survey/.test(String(m.content || "")),
        ),
      reply: () => {
        calls.pathPick += 1;
        return {
          text: JSON.stringify({
            paths: opts.paths || [],
            themes: ["outcome clarity", "verification honesty"],
          }),
        };
      },
    },
    {
      match: (_last, all) =>
        all.some((m) => m.role === "system" && /FAMILY NOTES/.test(String(m.content || ""))),
      reply: () => {
        calls.notes += 1;
        return {
          text:
            "- Outcome: samples show keyboard-first flows, honest errors and a test suite. " +
            "Do not carry over the sample's fonts, tokens or stack.",
        };
      },
    },
    {
      match: (_last, all) =>
        all.some(
          (m) =>
            m.role === "system" &&
            /Rewrite the STANDARD below as a style-agnostic/.test(String(m.content || "")),
        ),
      reply: () => {
        const pick = Array.isArray(opts.amend)
          ? opts.amend[Math.min(calls.amend, opts.amend.length - 1)]
          : opts.amend;
        calls.amend += 1;
        return { text: pick ?? opts.compile };
      },
    },
    {
      match: (_last, all) =>
        all.some(
          (m) =>
            m.role === "system" &&
            /You distill a portable QUALITY standard/.test(String(m.content || "")),
        ),
      reply: () => {
        calls.compile += 1;
        return { text: opts.compile };
      },
    },
    {
      match: (last) => /^Kind: standard\b/.test(String(last.content || "")),
      reply: () => {
        calls.judge += 1;
        return {
          text: JSON.stringify({
            ok: opts.judgeOk !== false,
            issues: opts.judgeIssues || [],
            rationale: "outcome-based and portable",
          }),
        };
      },
    },
  ]);
  return { provider, calls };
}

function standardBodyOf(projectRoot: string): string {
  return loadStandards(projectRoot).find((s) => s.name === "standard")?.content || "";
}

export async function runStandardQualityCheck(checkFn: CheckFn): Promise<void> {
  const failures: string[] = [];
  const check: CheckFn =
    typeof checkFn === "function"
      ? checkFn
      : (name, ok, detail) => {
          if (!ok) failures.push(name);
          console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
        };
  const tempDirs: string[] = [];
  try {
    // ------------------------------------------------------------------ (a) leak scanner
    const missedKinds = LEAK_CASES.filter(
      ({ kind, text }) => !standardStyleLeaks(text).some((leak) => leak.kind === kind),
    );
    check(
      "(a1) every style-leak class is detected (colors, sizes, easing, tokens, recipes, fonts, brands, paths, identifiers, levels, mandates, legacy framing/sections)",
      missedKinds.length === 0,
      missedKinds.length
        ? `missed: ${missedKinds.map((m) => m.kind).join(", ")}`
        : `${LEAK_CASES.length} classes caught`,
    );

    const oldLeaks = standardStyleLeaks(STYLE_LOCKED_OLD_STANDARD);
    const oldKinds = new Set(oldLeaks.map((leak) => leak.kind));
    check(
      "(a2) the style-locked test standard is flagged across color/token/brand/font/path/identifier/level/legacy classes",
      oldLeaks.length >= 25 &&
        ["legacy-framing", "legacy-section", "graded-level", "color-literal", "css-value", "font-name", "library-or-brand", "file-path", "code-identifier", "complexity-mandate"].every(
          (kind) => oldKinds.has(kind as StyleLeakKind),
        ),
      JSON.stringify({ count: oldLeaks.length, kinds: [...oldKinds] }),
    );

    check(
      "(a3) craft vocabulary is not a leak: HTML/CSS/TypeScript/accessibility/responsive/animation/grid/WebGL/WCAG/ARIA/reduced motion, and negated complexity talk",
      standardStyleLeaks(ALLOWED_CRAFT_VOCAB).length === 0,
      JSON.stringify(standardStyleLeaks(ALLOWED_CRAFT_VOCAB).map((l) => `${l.kind}:${l.match}`)),
    );
    check(
      "(a4) the clean outcome-based draft has zero leaks",
      standardStyleLeaks(QUALITY_ONLY_DRAFT).length === 0,
      JSON.stringify(standardStyleLeaks(QUALITY_ONLY_DRAFT).map((l) => `${l.kind}:${l.match}`)),
    );

    // ------------------------------------------------------------------ (b) shape gate + headings
    const oldAssess = assessStandardQuality(STYLE_LOCKED_OLD_STANDARD);
    check(
      "(b1) the style-locked old standard fails the quality gate as a style leak (not a thin-bar pass)",
      oldAssess.ok === false &&
        oldAssess.code === "style_leak" &&
        (oldAssess.leakHits ?? 0) >= 25 &&
        /style-lock leak/i.test(String(oldAssess.reason)) &&
        // The old fixture's "### Anti-patterns" is the one shared heading; the
        // other four required outcome sections are missing.
        missingStandardSections(STYLE_LOCKED_OLD_STANDARD).length === 4 &&
        !missingStandardSections(STYLE_LOCKED_OLD_STANDARD).includes("### Anti-patterns"),
      `${oldAssess.code} :: ${String(oldAssess.reason).slice(0, 140)}`,
    );
    const goodAssess = assessStandardQuality(QUALITY_ONLY_DRAFT);
    check(
      "(b2) the quality-only outcome draft passes the shape gate with no leaks",
      goodAssess.ok === true && (goodAssess.leakHits ?? 0) === 0 && hasRequiredBarSections(QUALITY_ONLY_DRAFT),
      goodAssess.reason,
    );

    const featureChecklist = [
      "### Outcome bar",
      "- Implement rigid validation schemas for every prompt input and track token costs against explicit unit margins.",
      "- Track generation token costs and enforce strict markup ratios.",
      "- Maintain an immutable history stack for operations and expose cancellation tokens on streaming tasks.",
      "- Architect multi-tab administrative consoles for order fulfillment and expose user-access management panels.",
      "- Synchronize data grids with subscription health, feature flags and manual token top-ups.",
      "- Manage product entitlements and payment intent flows.",
      "- Implement order fulfillment and administrative console workflows.",
      "- Implement product entitlements and feature flags.",
    ].join("\n");
    const featureAssess = assessStandardQuality(featureChecklist);
    check(
      "(b3) a product feature/capability checklist is still rejected (code feature_checklist) — leaks are not the only lock-in",
      featureAssess.ok === false &&
        featureAssess.code === "feature_checklist" &&
        /FEATURE checklist|craft BAR/i.test(String(featureAssess.reason)),
      `${featureAssess.code} :: ${String(featureAssess.reason).slice(0, 140)}`,
    );

    const sloganNewShape = `# Portable QUALITY Standard

### Outcome bar
- Be tasteful for any ask.
### Craft principles
- Be polished and modern.
### Verification & honesty
- Check things.
### Anti-patterns
- Avoid bad design.
### Range & non-repetition
- Be original.
`;
    const sloganAssess = assessStandardQuality(sloganNewShape);
    check(
      "(b4) slogan-only bars with the right headings still fail as thin_bar (headings alone do not satisfy the measurable bar)",
      sloganAssess.ok === false &&
        sloganAssess.code === "thin_bar" &&
        /measurable|verifiable|OUTCOME|slogan/i.test(String(sloganAssess.reason)) &&
        hasMeasurableBarSignals(QUALITY_ONLY_DRAFT),
      `${sloganAssess.code} :: ${String(sloganAssess.reason).slice(0, 140)}`,
    );

    const missingSome = `# Portable QUALITY Standard

### Outcome bar
- Every delivery must demonstrate the requested outcome end to end and say how it was verified.

### Anti-patterns
- Reject template smell and unverified claims.
`;
    const missingAssess = assessStandardQuality(missingSome);
    check(
      "(b5) a draft missing outcome sections fails with missing_sections naming the required headings",
      missingAssess.ok === false &&
        missingAssess.code === "missing_sections" &&
        (missingAssess.missingSections || []).includes("### Craft principles") &&
        (missingAssess.missingSections || []).includes("### Verification & honesty") &&
        (missingAssess.missingSections || []).includes("### Range & non-repetition"),
      JSON.stringify(missingAssess.missingSections),
    );

    const messyHeadings = [
      "## Outcome Bar — what good looks like",
      "- Every delivery must demonstrate the requested outcome and say how it was verified.",
      "### Craft Principles",
      "- Hierarchy, typography and interaction must serve the brief; keep it responsive and accessible.",
      "## Verification and honesty",
      "- Run the strongest test or check before finish and report errors and limits honestly.",
      "### Anti patterns",
      "- Reject template smell and unverified claims.",
      "## Range and Non-Repetition",
      "- The bar is judged on outcomes; different briefs may choose different structures.",
    ].join("\n");
    const normalizedHeadings = normalizeStandardSectionHeadings(messyHeadings);
    check(
      "(b6) normalization maps ##/# variants and 'and'/'&' spellings onto the five canonical headings",
      STANDARD_REQUIRED_SECTIONS.every((h) => normalizedHeadings.includes(h)) &&
        hasRequiredBarSections(normalizedHeadings) &&
        normalizeStandardSectionHeadings(STYLE_LOCKED_OLD_STANDARD).includes("### Style families"),
      normalizedHeadings.split("\n").filter((l) => l.startsWith("#")).join(" | "),
    );

    const normalizedTitle = normalizeStandardTitle(STYLE_LOCKED_OLD_STANDARD);
    check(
      "(b7) the title normalizer replaces the legacy Quality & Complexity H1 and adds the title when missing",
      normalizedTitle.startsWith(`${STANDARD_TITLE}\n`) &&
        !/Quality\s*(?:&|and|\+)\s*Complexity/i.test(normalizedTitle.split("\n")[0] || "") &&
        normalizeStandardTitle("### Outcome bar\n- Every delivery must state its outcome and verification.").startsWith(
          `${STANDARD_TITLE}\n\n### Outcome bar`,
        ),
      normalizedTitle.split("\n")[0],
    );

    const required = requiredStandardSections({} as CorpusMapStats);
    check(
      "(b8) requiredStandardSections is the fixed style-agnostic five, independent of corpus domains",
      required.length === 5 &&
        STANDARD_REQUIRED_SECTIONS.every((h) => required.includes(h)) &&
        !required.some((h) => /Style families|Domains|Systems|Cross-cutting|Imagery|Documents/i.test(h)),
      required.join(", "),
    );

    const priorWithMeta =
      `${QUALITY_ONLY_DRAFT}\n\n### Lived lessons\n\n` +
      "- When the user asks for an impress-me showcase, refuse stock hero cards built from a CDN template; pick one directed grammar.\n" +
      "  _Because: user said it looked generic._\n\n" +
      "---\n_Source: prior run · portable QUALITY+COMPLEXITY bar · passes map,structure_prioritize_\n";
    const priorBar = standardBarBody(priorWithMeta);
    check(
      "(b9) standardBarBody keeps the bar and drops provenance/lived-lessons so legacy meta cannot fail the merge gate",
      assessStandardQuality(priorBar).ok === true &&
        standardStyleLeaks(priorBar).length === 0 &&
        !priorBar.includes("Lived lessons") &&
        !priorBar.includes("_Source:") &&
        priorBar.trim() === QUALITY_ONLY_DRAFT.trim(),
      `bar=${priorBar.length} chars`,
    );

    for (const task of ["fix a backend API bug in the server", "build a single-file HTML landing page with CSS"]) {
      const sliced = selectStandardSections(COMPACT_BAR, { task, tokenCap: 1200 });
      check(
        `(b10) the serve-time slicer keeps all five outcome sections for an unrelated ask (${task.slice(0, 26)}…)`,
        STANDARD_REQUIRED_SECTIONS.every((h) => sliced.includes(h)),
        sliced.split("\n").filter((l) => l.startsWith("#")).join(" | "),
      );
    }
    const analysisSliced = selectStandardSections(COMPACT_BAR, {
      task: "summarize the module",
      workspaceDelivery: "not_needed",
      tokenCap: 1200,
    });
    check(
      "(b11) even an analysis-only slice keeps the outcome floor sections (the old ALWAYS_KEEP behavior)",
      STANDARD_REQUIRED_SECTIONS.every((h) => analysisSliced.includes(h)),
      analysisSliced.split("\n").filter((l) => l.startsWith("#")).join(" | "),
    );

    // ------------------------------------------------------------------ (c) judge: deterministic leak gate
    const oldHeur = await judgeStandardQuality({ mode: "off", content: STYLE_LOCKED_OLD_STANDARD });
    check(
      "(c1) heuristic standard judge (mode off, no provider) refuses the style-locked standard with a style_lock error",
      oldHeur.ok === false &&
        oldHeur.usedModel === false &&
        oldHeur.issues.some((issue) => issue.code === "style_lock" && issue.severity === "error") &&
        /style-lock leak/i.test(String(oldHeur.reason)) &&
        (oldHeur.leakHits ?? 0) >= 25,
      JSON.stringify({ ok: oldHeur.ok, issue: oldHeur.issues[0]?.code, leakHits: oldHeur.leakHits }),
    );
    const newHeur = await judgeStandardQuality({ mode: "off", content: QUALITY_ONLY_DRAFT });
    check(
      "(c2) heuristic standard judge accepts the clean outcome draft",
      newHeur.ok === true && newHeur.usedModel === false && newHeur.issues.length === 0,
      JSON.stringify(newHeur.issues),
    );

    const generousJudge = new MockProvider([
      {
        match: (last) => /^Kind: standard\b/.test(String(last.content || "")),
        reply: {
          text: JSON.stringify({
            ok: true,
            issues: [],
            rationale: "This standard looks thorough and specific.",
          }),
        },
      },
    ]);
    const modelPassOnLeak = await judgeStandardQuality({
      provider: generousJudge,
      mode: "on",
      content: STYLE_LOCKED_OLD_STANDARD,
    });
    check(
      "(c3) a model that says ok cannot pass a style-locked standard — the deterministic scan overrides it with style_lock",
      modelPassOnLeak.usedModel === true &&
        modelPassOnLeak.ok === false &&
        modelPassOnLeak.issues.some((issue) => issue.code === "style_lock" && issue.severity === "error") &&
        /style-lock leak/i.test(String(modelPassOnLeak.reason)),
      JSON.stringify({ ok: modelPassOnLeak.ok, reason: String(modelPassOnLeak.reason).slice(0, 120) }),
    );
    const cleanModelJudge = await judgeStandardQuality({
      provider: generousJudge,
      mode: "on",
      content: QUALITY_ONLY_DRAFT,
    });
    check(
      "(c4) the same model verdict passes the clean outcome draft (leak gate is specific, not blanket)",
      cleanModelJudge.usedModel === true && cleanModelJudge.ok === true && cleanModelJudge.issues.length === 0,
      JSON.stringify(cleanModelJudge.issues),
    );

    const userOwnedShape = await judgeStandardQuality({
      provider: null,
      mode: "auto",
      content: "An unusual but user-owned standard shape that a lexical recipe should not reject.",
    });
    check(
      "(c5) a user-owned standard of unusual shape still passes the heuristic (contract-check.ts compatibility; leaks are the only heuristic hard-fail besides too-short)",
      userOwnedShape.ok === true,
      JSON.stringify(userOwnedShape.issues),
    );

    const tooShort = await judgeStandardQuality({ mode: "off", content: "be better" });
    check("(c6) a tiny standard is still too_short", tooShort.ok === false && tooShort.issues[0]?.code === "too_short");

    // c7 — the judge must see the WHOLE bar (bug: an 8,000-char slice cut the sample 21,390-char
    // standard mid-way through Craft principles and made the judge report later sections missing).
    let longJudgePrompt = "";
    const longJudgeProvider = new MockProvider([
      {
        match: (last) => /^Kind: standard\b/.test(String(last.content || "")),
        reply: (_last, all) => {
          longJudgePrompt = all
            .filter((m) => m.role === "user")
            .map((m) => String(m.content || ""))
            .join("\n");
          return {
            text: JSON.stringify({ ok: true, issues: [], rationale: "complete outcome-based bar" }),
          };
        },
      },
    ]);
    const longJudge = await judgeStandardQuality({
      provider: longJudgeProvider as never,
      mode: "on",
      content: LONG_VALID_BAR,
    });
    check(
      "(c7) a long valid bar reaches the semantic judge in full (tail marker beyond 8,000 chars present; scan says all five sections present)",
      LONG_VALID_BAR.length > 12_000 &&
        longJudgePrompt.includes("Unique tail marker for the judge prompt") &&
        longJudgePrompt.includes("required sections all present") &&
        longJudgePrompt.length > 12_000 &&
        longJudge.ok === true,
      `bar=${LONG_VALID_BAR.length} prompt=${longJudgePrompt.length}`,
    );

    // c8 — a model missing_sections error contradicted by the deterministic scan is dropped;
    // a genuinely partial bar is still refused.
    const falseMissingJudge = new MockProvider([
      {
        match: (last) => /^Kind: standard\b/.test(String(last.content || "")),
        reply: {
          text: JSON.stringify({
            ok: false,
            issues: [
              {
                code: "missing_sections",
                message:
                  "The STANDARD contains only '### Outcome bar' and '### Craft principles' (the latter truncated mid-item); required sections absent.",
                severity: "error",
              },
            ],
            rationale: "only two sections visible",
          }),
        },
      },
    ]);
    const reconciled = await judgeStandardQuality({
      provider: falseMissingJudge as never,
      mode: "on",
      content: LONG_VALID_BAR,
    });
    const partialBar =
      "# Portable QUALITY Standard\n\n### Outcome bar\n- Deliver the requested outcome and prove it with a check.\n";
    const stillMissing = await judgeStandardQuality({
      provider: falseMissingJudge as never,
      mode: "on",
      content: partialBar,
    });
    check(
      "(c8) a contradicted missing_sections error is dropped on a complete bar but still refuses a partial bar",
      reconciled.ok === true &&
        !reconciled.issues.some((issue) => issue.code === "missing_sections" && issue.severity === "error") &&
        stillMissing.ok === false &&
        stillMissing.issues.some((issue) => issue.code === "missing_sections" && issue.severity === "error"),
      JSON.stringify({
        reconciled: reconciled.issues.map((issue) => issue.code),
        partial: stillMissing.issues.map((issue) => issue.code),
      }),
    );

    // c9 — the review's anti-convergence guard: the semantic judge can reject a bar that turns
    // quality into a mandatory implementation/checklist and its convergence error is not dropped
    // by the deterministic reconciliation (only missing_sections/legacy_shape are).
    const convergenceJudge = new MockProvider([
      {
        match: (last) => /^Kind: standard\b/.test(String(last.content || "")),
        reply: {
          text: JSON.stringify({
            ok: false,
            issues: [
              {
                code: "convergence_mandate",
                message:
                  "The bar prescribes one mandatory architecture, visual system and workflow and treats checklist compliance as quality, which would converge different briefs.",
                severity: "error",
              },
            ],
            rationale: "convergence-inducing prescriptions",
          }),
        },
      },
    ]);
    const convergenceVerdict = await judgeStandardQuality({
      provider: convergenceJudge as never,
      mode: "on",
      content: LONG_VALID_BAR,
    });
    check(
      "(c9) a convergence_mandate verdict survives reconciliation and refuses the bar",
      convergenceVerdict.ok === false &&
        convergenceVerdict.issues.some(
          (issue) => issue.code === "convergence_mandate" && issue.severity === "error",
        ),
      JSON.stringify(convergenceVerdict.issues.map((issue) => issue.code)),
    );

    // ------------------------------------------------------------------ (d) distiller: sampling, clean, repair, reject, merge
    const baseline = writeBaseline(BASELINE_FILES);
    tempDirs.push(baseline);
    const map = mapCorpus(baseline);
    check(
      "(d0) mapCorpus senses evidence candidates and keeps node_modules/dist out of craft files",
      (map.docPaths || []).includes("README.md") &&
        (map.docPaths || []).includes("docs/architecture.md") &&
        (map.testPaths || []).includes("tests/scheduler.test.ts") &&
        (map.configPaths || []).includes("package.json") &&
        (map.skippedFiles || 0) >= 2 &&
        !(map.largestText || []).some((f) => /node_modules|dist\//.test(f.rel)),
      JSON.stringify({
        files: map.files,
        docs: map.docPaths,
        tests: map.testPaths,
        configs: map.configPaths,
        skipped: map.skippedFiles,
      }),
    );

    // d1 — clean outcome-based compile: saved as a portable QUALITY standard.
    const cleanProj = makeProject();
    tempDirs.push(cleanProj);
    // The focus call now decides what is read: pick real evidence (README/docs/tests/config/source)
    // plus junk that the tree never lists, and verify the survey reads only the valid picks.
    const cleanRun = distillProvider({
      paths: [
        "README.md",
        "docs/architecture.md",
        "tests/scheduler.test.ts",
        "package.json",
        "src/scheduler.ts",
        "styles/theme.css",
        "node_modules/pkg/index.js",
        "package-lock.json",
      ],
      compile: QUALITY_ONLY_DRAFT,
    });
    const cleanResult = await distillBaselineToStandard({
      projectRoot: cleanProj,
      baselineDir: baseline,
      provider: cleanRun.provider,
    });
    const cleanSaved = standardBodyOf(cleanProj);
    check(
      "(d1) clean compile is saved with the H1 + five required headings and none of the legacy shape",
      cleanResult.ok === true &&
        cleanSaved.includes(STANDARD_TITLE) &&
        STANDARD_REQUIRED_SECTIONS.every((h) => cleanSaved.includes(h)) &&
        !/Style families|Cross-cutting craft|Domains & scale|QUALITY\s*\+\s*COMPLEXITY/i.test(cleanSaved),
      cleanResult.error || cleanResult.file,
    );
    check(
      "(d2) saved standard's bar is leak-free and passes the shape gate; footer says portable QUALITY (style-agnostic)",
      (() => {
        const bar = standardBarBody(cleanSaved);
        return (
          standardStyleLeaks(bar).length === 0 &&
          assessStandardQuality(bar).ok === true &&
          /portable QUALITY standard \(style-agnostic, outcome-based\)/i.test(cleanSaved) &&
          !/QUALITY\+COMPLEXITY/i.test(cleanSaved)
        );
      })(),
      cleanSaved.slice(-220),
    );
    check(
      "(d3) clean run compiles, judges once, and needs no repair pass",
      cleanRun.calls.compile === 1 &&
        cleanRun.calls.judge === 1 &&
        cleanRun.calls.amend === 0 &&
        !(cleanResult.report?.passes || []).includes("style_leak_repair") &&
        !(cleanResult.report?.passes || []).includes("quality_amend") &&
        !fs.existsSync(path.join(cleanProj, ".clasp", "standard.draft.md")),
      JSON.stringify({ calls: cleanRun.calls, passes: cleanResult.report?.passes }),
    );

    // d3b — a regression case: a long complete compile, judged by
    // a model that reports missing sections because it saw only a truncated prefix. The bar must
    // be saved WITHOUT a repair pass (deterministic scan confirms all five sections; the
    // contradicted judge error is dropped).
    const falseMissingProj = makeProject();
    tempDirs.push(falseMissingProj);
    const falseMissingRun = distillProvider({
      paths: ["src/scheduler.ts"],
      compile: LONG_VALID_BAR,
      judgeOk: false,
      judgeIssues: [
        {
          code: "missing_sections",
          message:
            "The STANDARD contains only '### Outcome bar' and '### Craft principles' (the latter truncated mid-item); required sections '### Verification & honesty', '### Anti-patterns' and '### Range & non-repetition' are absent.",
          severity: "error",
        },
      ],
    });
    const falseMissingResult = await distillBaselineToStandard({
      projectRoot: falseMissingProj,
      baselineDir: baseline,
      provider: falseMissingRun.provider,
    });
    const falseMissingSaved = standardBodyOf(falseMissingProj);
    check(
      "(d3b) a long complete compile whose judge claims missing sections from a truncated view is saved with NO repair pass",
      falseMissingResult.ok === true &&
        falseMissingRun.calls.amend === 0 &&
        falseMissingRun.calls.judge === 1 &&
        STANDARD_REQUIRED_SECTIONS.every((h) => falseMissingSaved.includes(h)) &&
        standardStyleLeaks(standardBarBody(falseMissingSaved)).length === 0 &&
        !fs.existsSync(path.join(falseMissingProj, ".clasp", "standard.draft.md")),
      falseMissingResult.error || JSON.stringify({ calls: falseMissingRun.calls, passes: falseMissingResult.report?.passes }),
    );
    const cleanRead = cleanResult.report?.pathsRead || [];
    check(
      "(d4) focus-first reading: the survey opens only the focus call's valid picks (README/docs/tests/config/source) and never node_modules, lockfiles, dist or minified junk",
      cleanRead.includes("README.md") &&
        cleanRead.includes("docs/architecture.md") &&
        cleanRead.includes("tests/scheduler.test.ts") &&
        cleanRead.includes("package.json") &&
        cleanRead.indexOf("README.md") <= 1 &&
        !cleanRead.some((rel) => /node_modules|package-lock\.json|dist\/|app\.min\.js/.test(rel)),
      JSON.stringify(cleanRead),
    );
    const compileCall = cleanRun.provider.calls.find((messages) =>
      messages.some(
        (m) =>
          m.role === "system" &&
          /You distill a portable QUALITY standard/.test(String(m.content || "")),
      ),
    );
    const compileSystem = String(
      compileCall?.find((m) => m.role === "system")?.content || "",
    );
    check(
      "(d5) compile prompt forbids concrete colors/sizes/easing/fonts/brands/paths/identifiers, forbids 'more complexity is better', and names the five sections",
      /FORBIDDEN in the standard/.test(compileSystem) &&
        /concrete color\/px\/size\/easing\/timing\/token values/.test(compileSystem) &&
        /font names; library\/framework\/brand\/product\/stack names/.test(compileSystem) &&
        /project, folder, file, component, hook, symbol, selector or API names/.test(compileSystem) &&
        /more effects, libraries or complexity is not better/i.test(compileSystem) &&
        STANDARD_REQUIRED_SECTIONS.every((h) => compileSystem.includes(h)),
      compileSystem.slice(0, 160),
    );

    // d6 — style-locked compile + judge saying ok: ONE bounded repair, saved clean.
    const repairProj = makeProject();
    tempDirs.push(repairProj);
    const repairRun = distillProvider({
      paths: ["src/scheduler.ts"],
      compile: STYLE_LOCKED_OLD_STANDARD,
      amend: QUALITY_ONLY_DRAFT,
      judgeOk: true,
    });
    const repairResult = await distillBaselineToStandard({
      projectRoot: repairProj,
      baselineDir: baseline,
      provider: repairRun.provider,
    });
    const repairSaved = standardBodyOf(repairProj);
    check(
      "(d6) a style-locked compile is repaired by exactly one bounded rewrite and saved clean, even when the model judge says ok",
      repairResult.ok === true &&
        repairRun.calls.compile === 1 &&
        repairRun.calls.amend === 1 &&
        repairRun.calls.judge === 2 &&
        (repairResult.report?.passes || []).includes("style_leak_repair") &&
        (repairResult.report?.passes || []).includes("compile") &&
        standardStyleLeaks(standardBarBody(repairSaved)).length === 0 &&
        assessStandardQuality(standardBarBody(repairSaved)).ok === true &&
        !repairSaved.includes("Portable Quality & Complexity") &&
        !repairSaved.includes("Style families") &&
        !repairSaved.includes("sonner"),
      repairResult.error || JSON.stringify({ calls: repairRun.calls, passes: repairResult.report?.passes }),
    );
    const amendCall = repairRun.provider.calls.find((messages) =>
      messages.some(
        (m) =>
          m.role === "system" &&
          /Rewrite the STANDARD below as a style-agnostic/.test(String(m.content || "")),
      ),
    );
    const amendSystem = String(amendCall?.find((m) => m.role === "system")?.content || "");
    const amendUser = String(
      amendCall
        ?.filter((m) => m.role === "user")
        .map((m) => m.content)
        .join("\n") || "",
    );
    check(
      "(d7) the repair prompt carries the leak findings (kinds + lines) and the exact required headings",
      /Style-leak findings/.test(amendUser) &&
        /\[(?:legacy-framing|legacy-section|color-literal|library-or-brand|code-identifier|font-name)\] line \d+/.test(
          amendUser,
        ) &&
        /### Style-leak findings[\s\S]*#111|rgba\(255,255,255,0\.06\)/.test(amendUser) &&
        /Required headings \(exact\): ### Outcome bar \| ### Craft principles \| ### Verification & honesty \| ### Anti-patterns \| ### Range & non-repetition/.test(
          amendUser,
        ) &&
        /more effects, libraries or complexity is not better/i.test(amendSystem) &&
        /EXACTLY these five/.test(amendSystem),
      amendUser.slice(0, 200),
    );
    check(
      "(d8) the repaired run leaves no draft and reports the repair in gapNote",
      !fs.existsSync(path.join(repairProj, ".clasp", "standard.draft.md")) &&
        /style-leak repair applied/i.test(String(repairResult.report?.gapNote || "")),
      String(repairResult.report?.gapNote || ""),
    );

    // d9 — a still-leaky repair is rejected after the bounded passes.
    const rejectProj = makeProject();
    tempDirs.push(rejectProj);
    const rejectRun = distillProvider({
      paths: ["src/scheduler.ts"],
      compile: STYLE_LOCKED_OLD_STANDARD,
      amend: [STYLE_LOCKED_OLD_STANDARD, STYLE_LOCKED_OLD_STANDARD],
      judgeOk: true,
    });
    const rejectResult = await distillBaselineToStandard({
      projectRoot: rejectProj,
      baselineDir: baseline,
      provider: rejectRun.provider,
    });
    check(
      "(d9) a still-leaky repair is rejected — at most two repair passes, no unbounded loop",
      rejectResult.ok === false &&
        rejectRun.calls.amend === 2 &&
        rejectRun.calls.judge === 3 &&
        rejectRun.calls.compile === 1 &&
        /style-lock leak/i.test(String(rejectResult.error)),
      JSON.stringify({ calls: rejectRun.calls, error: String(rejectResult.error).slice(0, 160) }),
    );
    check(
      "(d10) rejection keeps a draft with the reason and does NOT write standard.md",
      !!rejectResult.draftFile &&
        fs.existsSync(rejectResult.draftFile) &&
        /quality gate refused/i.test(fs.readFileSync(rejectResult.draftFile, "utf8")) &&
        loadStandards(rejectProj).length === 0,
      String(rejectResult.draftFile),
    );

    // d9b — a still-bad FIRST repair gets one bounded second rewrite; if that one is clean, save.
    const secondProj = makeProject();
    tempDirs.push(secondProj);
    const secondRun = distillProvider({
      paths: ["src/scheduler.ts"],
      compile: STYLE_LOCKED_OLD_STANDARD,
      amend: [STYLE_LOCKED_OLD_STANDARD, QUALITY_ONLY_DRAFT],
      judgeOk: true,
    });
    const secondResult = await distillBaselineToStandard({
      projectRoot: secondProj,
      baselineDir: baseline,
      provider: secondRun.provider,
    });
    const secondSaved = standardBodyOf(secondProj);
    check(
      "(d9b) a still-bad first repair gets one bounded second rewrite and saves clean when that one passes",
      secondResult.ok === true &&
        secondRun.calls.amend === 2 &&
        secondRun.calls.judge === 3 &&
        STANDARD_REQUIRED_SECTIONS.every((h) => secondSaved.includes(h)) &&
        standardStyleLeaks(standardBarBody(secondSaved)).length === 0 &&
        !fs.existsSync(path.join(secondProj, ".clasp", "standard.draft.md")),
      secondResult.error || JSON.stringify({ calls: secondRun.calls }),
    );

    // d11 — missing outcome sections trigger the same single repair even when the judge says ok.
    const shapeProj = makeProject();
    tempDirs.push(shapeProj);
    const partialDraft = `# Portable QUALITY Standard

### Outcome bar
- Every delivery must demonstrate the requested outcome end to end and say how it was verified.

### Anti-patterns
- Reject template smell and unverified claims.
`;
    const shapeRun = distillProvider({
      paths: ["src/scheduler.ts"],
      compile: partialDraft,
      amend: QUALITY_ONLY_DRAFT,
      judgeOk: true,
    });
    const shapeResult = await distillBaselineToStandard({
      projectRoot: shapeProj,
      baselineDir: baseline,
      provider: shapeRun.provider,
    });
    const shapeSaved = standardBodyOf(shapeProj);
    check(
      "(d11) a draft missing outcome sections gets one repair even when the semantic judge says ok, then saves clean with all five headings",
      shapeResult.ok === true &&
        shapeRun.calls.amend === 1 &&
        shapeRun.calls.judge === 2 &&
        (shapeResult.report?.passes || []).includes("quality_amend") &&
        STANDARD_REQUIRED_SECTIONS.every((h) => shapeSaved.includes(h)) &&
        standardStyleLeaks(standardBarBody(shapeSaved)).length === 0,
      shapeResult.error || JSON.stringify({ calls: shapeRun.calls, passes: shapeResult.report?.passes }),
    );
    check(
      "(d12) the missing-sections repair reason names the missing headings in the repair request",
      (() => {
        const call = shapeRun.provider.calls.find((messages) =>
          messages.some(
            (m) =>
              m.role === "system" &&
              /Rewrite the STANDARD below as a style-agnostic/.test(String(m.content || "")),
          ),
        );
        const user = String(
          call
            ?.filter((m) => m.role === "user")
            .map((m) => m.content)
            .join("\n") || "",
        );
        return /missing required outcome-based section/i.test(user) && /### Craft principles/.test(user);
      })(),
      "",
    );

    // d13 — merge refuses to re-import a style-locked prior.
    const mergeOldProj = makeProject();
    tempDirs.push(mergeOldProj);
    saveStandard(mergeOldProj, "standard", `${STYLE_LOCKED_OLD_STANDARD}\n`);
    const mergeOldRun = distillProvider({ paths: ["src/scheduler.ts"], compile: QUALITY_ONLY_DRAFT });
    const mergeOldResult = await distillBaselineToStandard({
      projectRoot: mergeOldProj,
      baselineDir: baseline,
      provider: mergeOldRun.provider,
      mode: "merge",
    });
    const mergeOldSaved = standardBodyOf(mergeOldProj);
    check(
      "(d13) merge skips a style-locked prior standard instead of carrying its tokens/brands into the new saved bar",
      mergeOldResult.ok === true &&
        !mergeOldSaved.includes("Portable Quality & Complexity") &&
        !mergeOldSaved.includes("sonner") &&
        !mergeOldSaved.includes("Style families") &&
        !mergeOldSaved.includes("linear-gradient") &&
        /merge skipped: prior standard is not style-agnostic/i.test(String(mergeOldResult.report?.gapNote || "")) &&
        !(mergeOldResult.report?.passes || []).includes("merge_prior") &&
        STANDARD_REQUIRED_SECTIONS.every((h) => mergeOldSaved.includes(h)),
      String(mergeOldResult.report?.gapNote || "").slice(0, 160),
    );

    // d14 — a clean style-agnostic prior is merged; its bar + lived lessons survive, its old footer drops.
    const mergeNewProj = makeProject();
    tempDirs.push(mergeNewProj);
    const priorGood =
      `${QUALITY_ONLY_DRAFT}\n\n### Lived lessons\n\n` +
      "- When the user asks for an impress-me showcase, refuse stock SaaS hero patterns; pick one directed visual grammar and justify it.\n" +
      "  _Because: user said it looked generic._\n\n" +
      "---\n_Source: prior run · portable QUALITY+COMPLEXITY bar · passes map,structure_prioritize_\n";
    saveStandard(mergeNewProj, "standard", priorGood);
    const mergeNewRun = distillProvider({ paths: ["src/scheduler.ts"], compile: QUALITY_ONLY_DRAFT });
    const mergeNewResult = await distillBaselineToStandard({
      projectRoot: mergeNewProj,
      baselineDir: baseline,
      provider: mergeNewRun.provider,
      mode: "merge",
    });
    const mergeNewSaved = standardBodyOf(mergeNewProj);
    check(
      "(d14) a clean prior is merged: bar + lived lessons survive, old QUALITY+COMPLEXITY footer is dropped",
      mergeNewResult.ok === true &&
        /Prior bar \(retained/.test(mergeNewSaved) &&
        /Lived lessons/.test(mergeNewSaved) &&
        /Latest distill/.test(mergeNewSaved) &&
        !/QUALITY\+COMPLEXITY|QUALITY \+ COMPLEXITY/i.test(mergeNewSaved) &&
        !/merge skipped/i.test(String(mergeNewResult.report?.gapNote || "")) &&
        (mergeNewResult.report?.passes || []).includes("merge_prior") &&
        STANDARD_REQUIRED_SECTIONS.every((h) => mergeNewSaved.includes(h)),
      String(mergeNewResult.report?.gapNote || "").slice(0, 160),
    );

    // d15 — merge allows a clean prior whose lived lessons carry concrete critique terms (lessons are not bar requirements).
    check(
      "(d15) lived-lesson specificity is not misread as bar leakage: the prior bar gate exempts the lessons section",
      (() => {
        const priorWithNamedLesson =
          `${QUALITY_ONLY_DRAFT}\n\n### Lived lessons\n\n` +
          "- When the user asks for an impress-me showcase, refuse CDN Tailwind + indigo glass cards; pick one directed grammar.\n" +
          "  _Because: user said it looked generic._\n";
        const bar = standardBarBody(priorWithNamedLesson);
        return standardStyleLeaks(bar).length === 0 && assessStandardQuality(bar).ok === true;
      })(),
      "",
    );
  } finally {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort test cleanup */
      }
    }
  }
  if (failures.length) {
    console.error(`standard quality checks failed: ${failures.join(" | ")}`);
  }
}
