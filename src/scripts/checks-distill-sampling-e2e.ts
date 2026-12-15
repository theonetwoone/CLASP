/**
 * END-TO-END CHECKS for the baseline sampling filter, secret redaction and visual evidence pass
 * inside the real distiller (sample selection):
 *
 *  - the first-pass file filter only treats relevant text/code/doc/config extensions as craft
 *    evidence; secret-like files (.env*, keys, credential/token configs) are never read/listed;
 *  - secret-looking values embedded in allowed files are redacted before ANY provider call
 *    (START_HERE, sampled files, compile/judge prompts, image notes);
 *  - when the provider advertises vision, a bounded set of images is sent to the visual pass and
 *    its notes reach the compile as evidence only (never as a template to copy); the style gate
 *    and judge still run on the compiled bar;
 *  - without vision (or with no images) the survey still succeeds and records an honest skip;
 *  - baseline_read/list path resolution refuses the same secret-like files.
 *
 * All fixtures are synthetic temp dirs; no network, no user paths.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MockProvider } from "../core/providers/mock";
import { distillBaselineToStandard, mapCorpus } from "../core/context/distill";
import { resolveBaselineReadPath } from "../core/tools/baseline";
import {
  assessStandardQuality,
  STANDARD_REQUIRED_SECTIONS,
  standardBarBody,
  standardStyleLeaks,
} from "../core/context/standard-quality";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const CLEAN_BAR = `# Portable QUALITY Standard

### Outcome bar
- Every delivery makes the requested outcome work end to end, and a reviewer can verify each claimed outcome from the artifact and the checks that were actually run.
- The result fits the brief it was given: scope, tone and structure follow the ask rather than a house template, and anything the brief left open is decided deliberately and explained.

### Craft principles
- Hierarchy is legible at a glance: the primary action and the main content read first, and secondary detail stays available without competing.
- The layout adapts across phone, tablet and desktop widths without clipped content, hidden controls or horizontal scrolling, including long content and empty states.

### Verification & honesty
- High-risk behaviour is covered by checks that exercise the real implementation; claimed verification names what was run, and untested behaviour is labelled as assumed or unverified.
- Error, empty and loading states are exercised; failures say what happened, what remains true and how to continue.

### Anti-patterns
- Placeholder content, dead controls and success claims without evidence.
- Reusing a previous delivery's look or layout instead of choosing one that fits the brief.

### Range & non-repetition
- Judge outcomes, not resemblance to any corpus; different briefs may legitimately choose different visual languages, stacks and structures.
- The corpus is evidence of craft, never a template or a required feature set.
`;

/** Every literal value below must never reach a provider prompt or the report. */
const SENTINELS = {
  readmeSk: "sk-proj-READMESECRET1234567890abcdef",
  startSk: "sk-proj-STARTHERE_SENTINEL_1234567890",
  dbPass: "DBPASS_SENTINEL_987654",
  bearer: "BEARER_SENTINEL_abcdefghijklmnop",
  password: "PASSWORD_SENTINEL_abc123",
  env: "ENV_SENTINEL_ZZZ",
  envLocal: "ENVLOCAL_SENTINEL_ZZZ",
  secretsJson: "SECRETSJSON_SENTINEL_ZZZ",
  credYaml: "CREDYAML_SENTINEL_ZZZ",
  serviceAccount: "SAJSON_SENTINEL_ZZZ",
  pem: "PEM_SENTINEL_ZZZ",
  idRsa: "IDRSA_SENTINEL_ZZZ",
  tokenJson: "TOKENJSON_SENTINEL_ZZZ",
  nodeModules: "NODE_MODULES_SENTINEL_ZZZ",
  dist: "DIST_SENTINEL_ZZZ",
  lock: "LOCK_SENTINEL_ZZZ",
  csv: "CSV_SENTINEL_ZZZ",
  svg: "SVG_SENTINEL_ZZZ",
};

const VISION_NOTE_SENTINEL = "VISUAL_NOTE_SENTINEL_XYZ";

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function buildBaseline(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-distill-filter-e2e-"));
  writeFile(
    root,
    "README.md",
    [
      "# Demo project",
      "",
      "A small app used to check the survey filter. It stores an API key and a database URL in docs.",
      "",
      `OPENAI_API_KEY=${SENTINELS.readmeSk}`,
      `DATABASE_URL=postgres://alice:${SENTINELS.dbPass}@db.example.com/app`,
      `Authorization: Bearer ${SENTINELS.bearer}`,
      `password: "${SENTINELS.password}"`,
      "",
      "The auth flow, token refresh and secret handling are tested.",
    ].join("\n"),
  );
  writeFile(
    root,
    "START_HERE.md",
    `# Orientation\n\nEmbedded credential for testing: OPENAI_API_KEY=${SENTINELS.startSk}\n`,
  );
  writeFile(root, "src/app.ts", "export async function refreshToken() {\n  const token = await getToken();\n  return token;\n}\n");
  writeFile(root, "docs/guide.md", "# Guide\n\nUse the documented flow and verify with the checks.\n");
  writeFile(root, "package.json", JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2));

  // Secret-like files: none of these sentinels may appear anywhere a model sees.
  writeFile(root, ".env", `API_TOKEN=${SENTINELS.env}\n`);
  writeFile(root, ".env.local", `API_TOKEN=${SENTINELS.envLocal}\n`);
  writeFile(root, "config/secrets.json", JSON.stringify({ apiKey: SENTINELS.secretsJson }));
  writeFile(root, "config/credentials.yaml", `password: ${SENTINELS.credYaml}\n`);
  writeFile(root, "keys/service-account-key.json", JSON.stringify({ private_key: SENTINELS.serviceAccount }));
  writeFile(root, "keys/private.pem", `-----BEGIN PRIVATE KEY-----\n${SENTINELS.pem}\n-----END PRIVATE KEY-----\n`);
  writeFile(root, "keys/id_rsa", `-----BEGIN OPENSSH PRIVATE KEY-----\n${SENTINELS.idRsa}\n-----END OPENSSH PRIVATE KEY-----\n`);
  writeFile(root, "data/token.json", JSON.stringify({ access_token: SENTINELS.tokenJson }));

  // Junk / non-craft files.
  writeFile(root, "node_modules/pkg/index.js", `module.exports = "${SENTINELS.nodeModules}";\n`);
  writeFile(root, "dist/bundle.js", `console.log("${SENTINELS.dist}");\n`);
  writeFile(root, "package-lock.json", JSON.stringify({ lockfileVersion: 3, note: SENTINELS.lock }));
  writeFile(root, "assets/photo.csv", `col\n${SENTINELS.csv}\n`);
  writeFile(root, "assets/vector.svg", `<svg><text>${SENTINELS.svg}</text></svg>`);

  // Images: two proper candidates, one icon (excluded by name) and one tiny asset (excluded by size).
  writeFile(root, "shots/hero.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20_000, 7)]));
  writeFile(root, "shots/preview.jpg", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(15_000, 9)]));
  writeFile(root, "shots/icon.png", Buffer.alloc(15_000, 3));
  writeFile(root, "shots/tiny.png", Buffer.alloc(100, 3));
  return root;
}

interface ScriptedProvider {
  provider: MockProvider;
  captures: {
    pathPick: string;
    familyNotes: string;
    visionUser: string;
    visionAttachments: Array<{ mime: string; data: string; name?: string }>;
    compileUser: string;
    compileSystem: string;
    amendUser: string;
    judgeUser: string;
  };
}

function scriptedProvider(opts: { vision: boolean; longFamilyNotes?: boolean }): ScriptedProvider {
  const captures: ScriptedProvider["captures"] = {
    pathPick: "",
    familyNotes: "",
    visionUser: "",
    visionAttachments: [],
    compileUser: "",
    compileSystem: "",
    amendUser: "",
    judgeUser: "",
  };
  const joinAll = (all: Array<{ role?: string; content?: unknown }>) =>
    all.map((m) => String(m.content || "")).join("\n");
  const provider = new MockProvider([
    {
      match: (_last, all) =>
        all.some(
          (m) => m.role === "system" && /You plan a baseline QUALITY survey/.test(String(m.content || "")),
        ),
      reply: (_last, all) => {
        captures.pathPick = joinAll(all);
        return {
          text: JSON.stringify({
            paths: ["README.md", "src/app.ts", "docs/guide.md", "package.json", "config/secrets.json", ".env"],
            themes: ["outcome clarity", "verification honesty"],
            priorityNotes: "prioritized docs, source and configs; secrets are never opened",
          }),
        };
      },
    },
    {
      match: (_last, all) =>
        all.some((m) => m.role === "system" && /FAMILY NOTES/.test(String(m.content || ""))),
      reply: (_last, all) => {
        captures.familyNotes = joinAll(all);
        if (opts.longFamilyNotes) {
          // > FAMILY_NOTE_CAP per batch: with several batches the capped family notes would fill
          // the compile's 36k character budget, so visual notes must be sent outside that cap.
          return {
            text:
              "- Outcome: " +
              "docs describe outcomes, errors and verification honestly; ".repeat(220),
          };
        }
        return {
          text: "- Outcome: samples show keyboard-first flows, honest errors and a test suite; do not carry over sample fonts, tokens or stacks.",
        };
      },
    },
    {
      match: (_last, all) =>
        all.some(
          (m) =>
            m.role === "system" &&
            /VISUAL EVIDENCE pass of a portable QUALITY survey/.test(String(m.content || "")),
        ),
      reply: (_last, all) => {
        const user = all.find((m) => m.role === "user");
        captures.visionUser = String(user?.content || "");
        captures.visionAttachments = (user?.attachments || []).map((a) => ({
          mime: a.mime,
          data: a.data,
          name: a.name,
        }));
        return {
          text:
            "- Visual craft: a clear focal hierarchy anchors each composition → the primary action reads first without competing detail → avoids generic layouts that bury the main task. " +
            VISION_NOTE_SENTINEL,
        };
      },
    },
    {
      match: (_last, all) =>
        all.some(
          (m) =>
            m.role === "system" &&
            /You distill a portable QUALITY standard/.test(String(m.content || "")),
        ),
      reply: (_last, all) => {
        captures.compileSystem = all
          .filter((m) => m.role === "system")
          .map((m) => String(m.content || ""))
          .join("\n");
        captures.compileUser = all
          .filter((m) => m.role === "user")
          .map((m) => String(m.content || ""))
          .join("\n");
        return { text: CLEAN_BAR };
      },
    },
    {
      match: (_last, all) =>
        all.some(
          (m) =>
            m.role === "system" &&
            /Rewrite the STANDARD below as a style-agnostic/.test(String(m.content || "")),
        ),
      reply: (_last, all) => {
        captures.amendUser = all.map((m) => String(m.content || "")).join("\n");
        return { text: CLEAN_BAR };
      },
    },
    {
      match: (last) => /^Kind: standard\b/.test(String(last.content || "")),
      reply: (last) => {
        captures.judgeUser = String(last.content || "");
        return {
          text: JSON.stringify({ ok: true, issues: [], rationale: "outcome-based and portable" }),
        };
      },
    },
  ]);
  if (opts.vision) {
    const caps = provider.capabilities();
    provider.capabilities = () => ({ ...caps, vision: true });
  }
  return { provider, captures };
}

function allMessageText(provider: MockProvider): string {
  return provider.calls
    .map((messages) =>
      messages
        .map((m) => {
          const attachmentNames = (m.attachments || []).map((a) => a.name || "").join(",");
          return `${m.role}: ${String(m.content || "")}\n[attachments:${attachmentNames}]`;
        })
        .join("\n"),
    )
    .join("\n\n");
}

export async function runDistillSamplingE2ECheck(checkFn: CheckFn): Promise<void> {
  const tempDirs: string[] = [];
  const failures: string[] = [];
  const check: CheckFn =
    typeof checkFn === "function"
      ? checkFn
      : (name, ok, detail) => {
          if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
          console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  [${detail}]` : ""}`);
        };

  try {
    // ---------------------------------------------------------------- (a) map + first-pass filter
    const baseline = buildBaseline();
    tempDirs.push(baseline);
    const map = mapCorpus(baseline);
    const listed = [
      ...(map.largestText || []).map((f) => f.rel),
      ...(map.docPaths || []),
      ...(map.testPaths || []),
      ...(map.configPaths || []),
      ...(map.imagePaths || []).map((i) => i.rel),
    ];
    const blocked = [
      ".env",
      ".env.local",
      "config/secrets.json",
      "config/credentials.yaml",
      "keys/service-account-key.json",
      "keys/private.pem",
      "keys/id_rsa",
      "data/token.json",
    ];
    const junk = [
      "node_modules/pkg/index.js",
      "dist/bundle.js",
      "package-lock.json",
      "assets/photo.csv",
      "assets/vector.svg",
    ];
    check(
      "(e1) map counts only relevant text/code/doc/config files as craft text; secret-like files are counted as blocked; shots/ images are visual candidates only",
      map.textFiles === 5 &&
        map.secretFiles === 8 &&
        map.imageFiles === 0 &&
        map.shotImages === 4 &&
        (map.imagePaths || []).length === 4 &&
        (map.domains || []).includes("imagery"),
      JSON.stringify({
        textFiles: map.textFiles,
        secretFiles: map.secretFiles,
        imageFiles: map.imageFiles,
        shotImages: map.shotImages,
        candidates: map.imagePaths,
        byExt: map.byExt,
      }),
    );
    check(
      "(e2) no secret-like or junk file appears in evidence candidates, largest text or image candidates",
      [...blocked, ...junk].every((rel) => !listed.includes(rel)) &&
        (map.imagePaths || []).every((i) => /^shots\/(hero\.png|preview\.jpg|icon\.png|tiny\.png)$/.test(i.rel)),
      JSON.stringify(listed),
    );
    check(
      "(e3) evidence candidates still sense the real docs/source/config (README, docs, package.json)",
      (map.docPaths || []).includes("README.md") &&
        (map.docPaths || []).includes("docs/guide.md") &&
        (map.configPaths || []).includes("package.json") &&
        (map.largestText || []).some((f) => f.rel === "src/app.ts"),
      JSON.stringify({ docs: map.docPaths, configs: map.configPaths }),
    );

    // ---------------------------------------------------------------- (b) distill with vision
    const projectV = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-distill-filter-projv-"));
    tempDirs.push(projectV);
    const runV = scriptedProvider({ vision: true });
    const resultV = await distillBaselineToStandard({
      projectRoot: projectV,
      baselineDir: baseline,
      provider: runV.provider,
    });
    const reportV = resultV.report;
    const savedV = fs.existsSync(path.join(projectV, ".clasp", "standard.md"))
      ? fs.readFileSync(path.join(projectV, ".clasp", "standard.md"), "utf8")
      : "";
    const notesV = fs.existsSync(path.join(projectV, ".clasp", "distill-family-notes.md"))
      ? fs.readFileSync(path.join(projectV, ".clasp", "distill-family-notes.md"), "utf8")
      : "";
    const providerTextV = allMessageText(runV.provider);
    const sentinelValues = Object.values(SENTINELS);

    check(
      "(e4) vision-capable distill succeeds, samples the two proper images (not icon/tiny), and records the visual pass",
      resultV.ok === true &&
        reportV?.imagePass === "done" &&
        JSON.stringify([...(reportV?.imagesRead || [])].sort()) ===
          JSON.stringify(["shots/hero.png", "shots/preview.jpg"]) &&
        (reportV?.passes || []).includes("visual_notes") &&
        (reportV?.passes || []).includes("compile") &&
        reportV?.secretFilesBlocked === 8 &&
        (reportV?.budget?.sampleBudget ?? 999) <= 36 &&
        (reportV?.imagesRead || []).length <= 4 &&
        reportV?.focus?.source === "ai" &&
        (reportV?.focus?.items?.length ?? 0) >= 4 &&
        reportV?.tree?.textFiles === 4,
      resultV.error || JSON.stringify({ imagePass: reportV?.imagePass, imagesRead: reportV?.imagesRead, passes: reportV?.passes }),
    );
    const sortedAttachments = runV.captures.visionAttachments.map((a) => `${a.name}:${a.mime}`).sort();
    const heroBytes = fs.readFileSync(path.join(baseline, "shots/hero.png"));
    const previewBytes = fs.readFileSync(path.join(baseline, "shots/preview.jpg"));
    const attByData = new Map(runV.captures.visionAttachments.map((a) => [a.name, a.data]));
    check(
      "(e5) the vision call carries exactly the selected images as user attachments with matching base64 + mime",
      sortedAttachments.length === 2 &&
        sortedAttachments[0] === "hero.png:image/png" &&
        sortedAttachments[1] === "preview.jpg:image/jpeg" &&
        attByData.get("hero.png") === heroBytes.toString("base64") &&
        attByData.get("preview.jpg") === previewBytes.toString("base64") &&
        runV.captures.visionUser.includes("stills cannot prove") &&
        runV.captures.visionUser.includes("never a style"),
      JSON.stringify(sortedAttachments),
    );
    check(
      "(e6) visual notes reach the compile prompt as evidence ONLY (anti-copy rule present, notes present)",
      runV.captures.compileUser.includes(VISION_NOTE_SENTINEL) &&
        runV.captures.compileUser.includes("Visual evidence notes") &&
        runV.captures.compileUser.includes("Visual evidence rule") &&
        /never prescribe copying/i.test(runV.captures.compileUser) &&
        runV.captures.compileUser.includes("never a style, palette, typography, layout or asset to copy") &&
        runV.captures.compileUser.includes("Where the survey looked") &&
        runV.captures.compileUser.includes("How to ground the bar") &&
        runV.captures.compileUser.includes("relevant text by kind:") &&
        runV.captures.compileUser.includes("tests 0"),
      runV.captures.compileUser.slice(0, 300),
    );
    check(
      "(e7) NO secret sentinel reaches any provider call; sampled text carries [REDACTED] and the blocked files were never listed/opened",
      sentinelValues.every((value) => !providerTextV.includes(value)) &&
        !providerTextV.includes("READMESECRET") &&
        !providerTextV.includes("STARTHERE_SENTINEL") &&
        providerTextV.includes("[REDACTED]") &&
        !(reportV?.pathsRead || []).some((rel) => blocked.includes(rel)),
      JSON.stringify({
        leaked: sentinelValues.filter((value) => providerTextV.includes(value)).map((v) => v.slice(0, 20)),
        hasRedacted: providerTextV.includes("[REDACTED]"),
      }),
    );
    check(
      "(e8) notes file + report record visual evidence and secret blocking; saved bar is clean and complete",
      notesV.includes("Visual evidence notes") &&
        notesV.includes(VISION_NOTE_SENTINEL) &&
        notesV.includes("secret-like blocked=8") &&
        reportV?.imageNote === undefined &&
        STANDARD_REQUIRED_SECTIONS.every((h) => savedV.includes(h)) &&
        assessStandardQuality(standardBarBody(savedV)).ok === true &&
        standardStyleLeaks(standardBarBody(savedV)).length === 0 &&
        /images 2/.test(savedV),
      resultV.error || "check report/notes",
    );

    // ---------------------------------------------------------------- (c) no-vision provider
    const projectN = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-distill-filter-projn-"));
    tempDirs.push(projectN);
    const runN = scriptedProvider({ vision: false });
    const resultN = await distillBaselineToStandard({
      projectRoot: projectN,
      baselineDir: baseline,
      provider: runN.provider,
    });
    const providerTextN = allMessageText(runN.provider);
    check(
      "(e9) a non-vision provider still succeeds: images are skipped honestly, no visual attachments are sent, notes absent from compile",
      resultN.ok === true &&
        resultN.report?.imagePass === "no-vision" &&
        resultN.report?.imagesRead === undefined &&
        !(resultN.report?.passes || []).includes("visual_notes") &&
        runN.captures.visionUser === "" &&
        runN.captures.compileUser.includes("0 image(s) shown (no-vision)") &&
        !runN.captures.compileUser.includes("Visual evidence notes") &&
        !providerTextN.includes(VISION_NOTE_SENTINEL),
      resultN.error || JSON.stringify({ imagePass: resultN.report?.imagePass, passes: resultN.report?.passes }),
    );
    check(
      "(e10) the non-vision run is equally leak-free (secrets never leave the machine)",
      Object.values(SENTINELS).every((value) => !providerTextN.includes(value)) &&
        providerTextN.includes("[REDACTED]"),
    );

    // ---------------------------------------------------------------- (d) baseline tool path gate
    const readEnv = resolveBaselineReadPath(baseline, ".env");
    const readSecrets = resolveBaselineReadPath(baseline, "config/secrets.json");
    const readPem = resolveBaselineReadPath(baseline, "keys/private.pem");
    const readApp = resolveBaselineReadPath(baseline, "src/app.ts");
    check(
      "(e11) baseline_read resolution refuses secret-like files (same denylist) and still resolves normal source",
      "missing" in readEnv &&
        readEnv.suggestions.length === 0 &&
        "missing" in readSecrets &&
        readSecrets.suggestions.length === 0 &&
        "missing" in readPem &&
        "abs" in readApp &&
        readApp.rel === "src/app.ts",
      JSON.stringify({ env: readEnv, app: readApp }),
    );

    // ---------------------------------------------------------------- (e) visual notes vs family-note cap
    // Many family batches fill the compile's 36k family-note budget; visual notes are PRIMARY
    // evidence for visual craft and must still reach the compile (sent in their own section).
    const capBaseline = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-distill-filter-cap-"));
    tempDirs.push(capBaseline);
    // Files are deliberately long (>4k chars) so the per-excerpt cap (1,800) and the total sampled
    // character cap (40,000) actually bind when 48 files are requested.
    const longBody = "Outcome and verification evidence for the quality bar. ".repeat(90);
    for (let i = 1; i <= 20; i++) {
      writeFile(capBaseline, `docs/guide-${i}.md`, `# Guide ${i}\n\n${longBody}\n`);
      writeFile(capBaseline, `src/mod-${i}.ts`, `// module ${i}\nexport const value${i} = ${i};\n${"export const note" + i + " = '" + longBody.replace(/'/g, "") + "';\n"}`);
      writeFile(capBaseline, `tests/mod-${i}.test.ts`, `// check ${i}\n${longBody}\nif (!verify${i}()) throw new Error("check ${i}");\n`);
    }
    writeFile(capBaseline, "shots/hero.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20_000, 7)]));
    writeFile(capBaseline, "shots/preview.jpg", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(15_000, 9)]));
    writeFile(capBaseline, "shots/overview.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(18_000, 7)]));
    const capProject = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-distill-filter-projcap-"));
    tempDirs.push(capProject);
    const capRun = scriptedProvider({ vision: true, longFamilyNotes: true });
    // Manual 48 samples (auto is ≤36) → 4 family batches × 3,500-char notes = 14,000 chars, which
    // exceeds the compile's 14,000-char family-note cap once separators count. Visual notes must
    // still reach the compile; sampledChars must stay within the 90,000-char per-run guard and
    // each excerpt ≤2,500 chars (1,875 = floor(90,000/48)).
    // NOTE: this fixture has no paths named by the scripted focus reply, so the run exercises the
    // evidence-first FALLBACK selection (the same 48-slot / 90k-char reading logic applies).
    const capResult = await distillBaselineToStandard({
      projectRoot: capProject,
      baselineDir: capBaseline,
      provider: capRun.provider,
      tokenBudgets: { distillSampleBudget: 48, distillMaxBatches: 4 },
    });
    const capBatches = (capResult.report?.passes || []).filter((p) => /^family_notes_/.test(p)).length;
    const capSampled = capResult.report?.budget?.sampledChars ?? -1;
    const familyCalls = capRun.provider.calls
      .map((messages) => messages.map((m) => String(m.content || "")).join("\n"))
      .filter((text) => text.includes("FAMILY NOTES"));
    check(
      "(e12) focused/fallback reading: 48 files stay within the 90k sampled-chars guard; family notes are capped at 14k into the compile; visual notes still reach the compile in their own section",
      capResult.ok === true &&
        capBatches >= 4 &&
        capSampled > 0 &&
        capSampled <= 90_000 &&
        capRun.captures.compileUser.includes(VISION_NOTE_SENTINEL) &&
        capRun.captures.compileUser.includes("Visual evidence notes (PRIMARY evidence for visual craft") &&
        capRun.captures.compileUser.includes("Family notes batch 1") &&
        !capRun.captures.compileUser.includes("Family notes batch 4") &&
        familyCalls.length >= 4 &&
        capResult.report?.budget?.sampleCharCap === 90_000 &&
        capResult.report?.budget?.sampleBudget === 48 &&
        (capResult.report?.imagesRead || []).length === 2,
      capResult.error ||
        JSON.stringify({
          batches: capBatches,
          sampledChars: capSampled,
          sampleBudget: capResult.report?.budget?.sampleBudget,
          imagesRead: capResult.report?.imagesRead,
          compilePromptLen: capRun.captures.compileUser.length,
          hasVisual: capRun.captures.compileUser.includes(VISION_NOTE_SENTINEL),
          hasBatch4: capRun.captures.compileUser.includes("Family notes batch 4"),
        }),
    );
    // ---------------------------------------------------------------- (f) balance/quota failure
    // MEASURED 2026-12-14 14:32: DeepSeek answered HTTP 402 "Insufficient Balance" mid-survey.
    // The distiller must stop at the first confirmed balance error (no 7 more failing batches,
    // no vision call, no compile), keep any prior standard, and name the cause + fix.
    const balProject = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-distill-filter-bal-"));
    tempDirs.push(balProject);
    const balanceErr =
      'HTTP 402: {"error":{"message":"Insufficient Balance (request_id: test-balance)","type":"insufficient_balance_error","param":null,"code":"insufficient_balance_error"}}';
    const balanceProvider = new MockProvider([
      {
        match: (_last, all) =>
          all.some((m) => m.role === "system" && /You plan a baseline QUALITY survey/.test(String(m.content || ""))),
        reply: {
          text: JSON.stringify({
            paths: ["README.md", "src/app.ts", "docs/guide.md", "package.json"],
            themes: ["outcome clarity"],
            priorityNotes: "test",
          }),
        },
      },
      {
        match: (_last, all) => all.some((m) => m.role === "system" && /FAMILY NOTES/.test(String(m.content || ""))),
        reply: () => {
          throw new Error(balanceErr);
        },
      },
      {
        match: (_last, all) =>
          all.some((m) => m.role === "system" && /VISUAL EVIDENCE pass of a portable QUALITY survey/.test(String(m.content || ""))),
        reply: { text: "- visual note" },
      },
      {
        match: (_last, all) =>
          all.some((m) => m.role === "system" && /You distill a portable QUALITY standard/.test(String(m.content || ""))),
        reply: { text: CLEAN_BAR },
      },
      {
        match: (last) => /^Kind: standard\b/.test(String(last.content || "")),
        reply: { text: JSON.stringify({ ok: true, issues: [], rationale: "outcome-based" }) },
      },
    ]);
    const balCaps = balanceProvider.capabilities();
    balanceProvider.capabilities = () => ({ ...balCaps, vision: true });
    // Hermetic home: the balance error says "(previous checklist still in place)" when the user's
    // real ~/.clasp/standard.md exists. This probe asserts the no-prior-standard wording, so it
    // must not read the machine's live global standard (the owner now has one from 2026-12-14).
    const prevBalHome = process.env.CLASP_HOME;
    process.env.CLASP_HOME = path.join(balProject, ".clasp-home");
    let balResult: Awaited<ReturnType<typeof distillBaselineToStandard>>;
    try {
      balResult = await distillBaselineToStandard({
        projectRoot: balProject,
        baselineDir: baseline,
        provider: balanceProvider,
      });
    } finally {
      if (prevBalHome === undefined) delete process.env.CLASP_HOME;
      else process.env.CLASP_HOME = prevBalHome;
    }
    const balCalls = balanceProvider.calls.map((messages) =>
      messages.map((m) => String(m.content || "")).join("\n"),
    );
    const balTriedCompile = balCalls.some((t) => t.includes("You distill a portable QUALITY standard"));
    const balTriedVision = balCalls.some((t) => t.includes("VISUAL EVIDENCE pass of a portable QUALITY survey"));
    const balFamilyCalls = balCalls.filter((t) => t.includes("FAMILY NOTES")).length;
    const balNotesPath = path.join(balProject, ".clasp", "distill-family-notes.md");
    check(
      "(e13) an insufficient-balance error stops the survey at once (no extra batches, no vision, no compile), keeps the prior standard, and names the cause + fix",
      balResult.ok === false &&
        balFamilyCalls === 1 &&
        !balTriedVision &&
        !balTriedCompile &&
        /balance|quota/i.test(String(balResult.error)) &&
        /HTTP 402|Insufficient Balance/i.test(String(balResult.error)) &&
        /Top up|switch provider/i.test(String(balResult.error)) &&
        !/previous checklist still in place/i.test(String(balResult.error)) &&
        !fs.existsSync(path.join(balProject, ".clasp", "standard.md")) &&
        fs.existsSync(balNotesPath),
      JSON.stringify({
        error: String(balResult.error || "").slice(0, 260),
        familyCalls: balFamilyCalls,
        triedVision: balTriedVision,
        triedCompile: balTriedCompile,
      }),
    );
  } catch (error) {
    failures.push(`probe crashed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  } finally {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
  if (typeof checkFn !== "function" && failures.length) {
    throw new Error(failures.join("\n"));
  }
}
