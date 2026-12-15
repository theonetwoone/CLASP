/**
 * FOCUS TREE CHECKS — the compact link tree that baseline distillation shows to the focus call
 * (owner clarification 2026-12-14: "its just showing the simple link tree first to the ai so it
 * can tell where to focus this is just one document then its to look at the correct things after
 * no??" / "its not about the max caps its about showing and counting all the acutual right
 * htings").
 *
 * Arms (all temp fixtures, no network, no Electron, no user paths; cleaned up in `finally`):
 *   (a) fixture tree: exact deterministic text (header + kinds + nested dirs with recursive
 *       counts), README/docs/tests/src/styles/config present, src/utils collapse, image folder
 *       counts, junk/secret/START_HERE absent from text and arrays, kinds sum === textPaths,
 *       dirs/dirCounts include nested dirs, shownPaths > 0, not truncated.
 *   (b) collapse rules: 9 files in src/utils → ≤5 key files + `… (+N more files — pick this
 *       folder)`; 5 images in shots/ → `… (N images — pick this folder)`; ≤6 small dirs list every
 *       file; 7 non-key files collapse to a hint only; test files rank as key files; shots/
 *       images are visual candidates while shots text is excluded; `.benchmark_shots` /
 *       `benchmark_shots` / `reference_shots` are not collected.
 *   (c) cap/clamp/truncation: maxChars is clamped to 4,000..40,000; at the 4,000 floor the
 *       classic tree does not fit, so the project-aware layout lists every section heading first
 *       and the fair detail pass is cut (same depth for each section); `truncated` is true,
 *       treeChars ≤ 4,000 + final-line tolerance, the final line reports shown/remaining entries,
 *       and every array is still complete. maxFiles caps listed file entries the same way.
 *   (d) determinism + classifyTreePath mapping (tests/docs/ui/styles/data/configs/scripts/source/
 *       other) + START_HERE excluded from textPaths/kinds at root and nested, any case.
 *   (e) no content reads / secret safety: sentinels inside app/START_HERE/secret files never
 *       appear; readFileSync is never called while building; a missing root returns an empty tree
 *       instead of throwing.
 *   (f) project-aware breadth-first emission (Lead's real-corpus fix): two nested projects
 *       (ProjectA deep, ProjectB shallow) under `apps and websites/fully made projects`. In the
 *       classic depth-first tree ProjectB starts at char 4,803 — beyond the 4,000 floor — so a
 *       depth-first cap would hide ProjectB entirely. At maxChars 1500 (clamped to 4,000) both
 *       project roots, their next-level dirs/counts and key files must appear in the overview
 *       BEFORE the detail section, the detail pass must be fair/contiguous (ProjectA's subtree
 *       and ProjectB's files both present), and the final line must say "deeper detail omitted"
 *       (not that whole projects were dropped).
 *
 * The caller supplies the assertion sink, so this module never imports smoke4.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildLinkTree,
  classifyTreePath,
  type LinkTreeKinds,
  type LinkTreeResult,
} from "../core/context/baseline-tree";
import { isSamplableBaselineText, SAMPLING_IMAGE_EXT } from "../core/context/baseline-sampling";
import { shouldSkipBaselineInventoryName } from "../core/context/baseline-surface";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/* ------------------------------------------------------------------------- *
 * Fixture helpers + sentinels
 * ------------------------------------------------------------------------- */

const APP_SENTINEL = "APP_CONTENT_SENTINEL_2f7c1b";
const ORIENT_SENTINEL = "START_HERE_SENTINEL_9a4d";
const ENV_SENTINEL = "ENV_SECRET_SENTINEL_71bc";
const SECRETS_SENTINEL = "SECRETS_JSON_SENTINEL_54d2";
const PEM_SENTINEL = "PEM_SENTINEL_0e93";
const RSA_SENTINEL = "RSA_SENTINEL_bb17";
const CRED_SENTINEL = "CREDENTIALS_SENTINEL_3ac6";

function writeFixtureFile(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

const HEADER_LINE =
  "# Baseline tree — relevant paths only (no contents; env/keys/junk excluded; START_HERE omitted)";

/**
 * Fixture (a): a small mixed corpus. 16 eligible text files (6 docs-ish/config + 9 utils + ...),
 * 3 eligible images, plus junk and secret files that must never appear.
 */
function fillFixtureA(root: string): void {
  writeFixtureFile(root, "README.md", "# Demo corpus\n\nA small app used to check the focus tree.\n");
  writeFixtureFile(root, "START_HERE.md", `# Orientation\n\n${ORIENT_SENTINEL}\n`);
  writeFixtureFile(root, "docs/setup.md", "# Setup\n\nRun the checks.\n");
  writeFixtureFile(root, "docs/START_HERE.md", "orientation notes (must be omitted)\n");
  writeFixtureFile(root, "src/start_here.md", "orientation notes (must be omitted, lowercase)\n");
  writeFixtureFile(root, "package.json", JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2));
  writeFixtureFile(root, "src/app.ts", `export const appMarker = "${APP_SENTINEL}";\n`);
  writeFixtureFile(root, "src/components/Card.tsx", "export function Card() { return null; }\n");
  for (const name of ["constants", "dates", "errors", "format", "http", "index", "numbers", "schema", "strings"]) {
    writeFixtureFile(root, `src/utils/${name}.ts`, `export const ${name}Value = 1;\n`);
  }
  writeFixtureFile(root, "styles/main.css", "body { margin: 0; }\n");
  writeFixtureFile(root, "tests/scheduler.test.ts", "test('scheduler', () => {});\n");

  // Visual candidates + non-samplable image formats.
  writeFixtureFile(root, "shots/hero.png", Buffer.from("hero-png"));
  writeFixtureFile(root, "shots/preview.jpg", Buffer.from("preview-jpg"));
  writeFixtureFile(root, "shots/notes.md", "# shot notes (text in shots must be excluded)\n");
  writeFixtureFile(root, "shots/anim.gif", Buffer.from("GIF89a"));
  writeFixtureFile(root, "screenshots/ui.png", Buffer.from("ui-png"));
  writeFixtureFile(root, "screenshots/anim.gif", Buffer.from("GIF89a"));
  writeFixtureFile(root, "assets/favicon.ico", Buffer.from([0, 0, 1, 0]));

  // Junk / secrets: none of these paths or contents may appear.
  writeFixtureFile(root, "node_modules/x.js", "module.exports = 1;\n");
  writeFixtureFile(root, "dist/a.js", "console.log(1);\n");
  writeFixtureFile(root, "package-lock.json", "{}\n");
  writeFixtureFile(root, ".env", `API_TOKEN=${ENV_SENTINEL}\n`);
  writeFixtureFile(root, "secrets.json", JSON.stringify({ apiKey: SECRETS_SENTINEL }));
  writeFixtureFile(
    root,
    "keys/private.pem",
    `-----BEGIN PRIVATE KEY-----\n${PEM_SENTINEL}\n-----END PRIVATE KEY-----\n`,
  );
  writeFixtureFile(root, "keys/id_rsa", `ssh-rsa ${RSA_SENTINEL}\n`);
  writeFixtureFile(root, "config/credentials.yaml", `password: ${CRED_SENTINEL}\n`);
  writeFixtureFile(root, "assets/photo.csv", "name,size\nx,1\n");
}

/** Fixture (b): collapse/key-file thresholds, image-folder collapse, shot-pack exclusion. */
function fillFixtureB(root: string): void {
  const utilsFiles = [
    "README.md",
    "package.json",
    "tsconfig.json",
    "config.ts",
    "vite.config.ts",
    "index.ts",
    "main.ts",
    "app.ts",
    "helper.ts",
  ];
  for (const name of utilsFiles) {
    const content = name === "README.md" ? "# utils\n" : name.endsWith(".json") ? "{}\n" : "export const x = 1;\n";
    writeFixtureFile(root, `src/utils/${name}`, content);
  }

  // Five direct images → image-folder collapse hint. Text in shots/ is excluded.
  for (const name of ["hero.png", "preview.jpg", "home.jpeg", "detail.webp", "mobile.png"]) {
    writeFixtureFile(root, `shots/${name}`, Buffer.from("img"));
  }
  writeFixtureFile(root, "shots/shot-notes.md", "# shot notes\n");
  writeFixtureFile(root, "shots/README.md", "# shot readme\n");

  // Shot packs: images must NOT be collected (plain shots/ excepted above).
  writeFixtureFile(root, "shots/.benchmark_shots/hidden-nested.png", Buffer.from("img"));
  writeFixtureFile(root, "shots/reference_shots/ref-nested.png", Buffer.from("img"));
  writeFixtureFile(root, ".benchmark_shots/hidden.png", Buffer.from("img"));
  writeFixtureFile(root, "benchmark_shots/pack.png", Buffer.from("img"));
  writeFixtureFile(root, "reference_shots/ref.png", Buffer.from("img"));

  // Exactly six direct text files → all listed.
  for (const name of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]) {
    writeFixtureFile(root, `small/${name}`, "export {};\n");
  }
  // Seven non-key files → no key file to list, collapse hint only.
  for (let i = 1; i <= 7; i += 1) {
    writeFixtureFile(root, `many/f${i}.ts`, "export {};\n");
  }
}

/** Fixture (c): large enough that the 4,000-char floor truncates the listing. */
function fillFixtureC(root: string): void {
  writeFixtureFile(root, "README.md", "# Big corpus\n");
  for (let i = 1; i <= 48; i += 1) {
    const dir = `section-${String(i).padStart(2, "0")}`;
    for (let j = 1; j <= 6; j += 1) {
      writeFixtureFile(root, `${dir}/module-${String(j).padStart(2, "0")}.ts`, "export {};\n");
    }
  }
}

/**
 * Fixture (f): two nested projects under a container. ProjectA is deep enough that the classic
 * depth-first tree pushes ProjectB's heading to char ~4,803 (beyond the 4,000 floor); ProjectB
 * has next-level dirs (docs/src/tests) and key files (README.md, package.json).
 */
function fillFixtureD(root: string): void {
  const base = "apps and websites/fully made projects";
  writeFixtureFile(root, "README.md", "# Two nested projects\n");
  writeFixtureFile(root, `${base}/ProjectA/README.md`, "# Project A\n");
  writeFixtureFile(root, `${base}/ProjectA/package.json`, "{}\n");
  writeFixtureFile(root, `${base}/ProjectA/tsconfig.json`, "{}\n");
  for (let i = 1; i <= 32; i += 1) {
    const dir = `feature-module-${String(i).padStart(2, "0")}`;
    for (const suffix of ["alpha", "beta", "gamma"]) {
      writeFixtureFile(root, `${base}/ProjectA/src/${dir}/implementation-${suffix}.ts`, "export {};\n");
    }
  }
  writeFixtureFile(root, `${base}/ProjectB/README.md`, "# Project B\n");
  writeFixtureFile(root, `${base}/ProjectB/package.json`, "{}\n");
  writeFixtureFile(root, `${base}/ProjectB/src/main.ts`, "export const main = 1;\n");
  writeFixtureFile(root, `${base}/ProjectB/src/format.ts`, "export const format = 1;\n");
  writeFixtureFile(root, `${base}/ProjectB/docs/guide.md`, "# Guide\n");
  writeFixtureFile(root, `${base}/ProjectB/tests/app.test.ts`, "test('app', () => {});\n");
}

/* ------------------------------------------------------------------------- *
 * Expected fixture-(a) and fixture-(b) output
 * ------------------------------------------------------------------------- */

const EXPECTED_A_TEXT = [
  HEADER_LINE,
  "Kinds: docs 2 · tests 1 · source 9 · ui 1 · styles 1 · data 1 · configs 1 · scripts 0 · other 0 · images 3",
  "",
  "README.md",
  "package.json",
  "docs/  (1 text)",
  "  setup.md",
  "screenshots/  (1 images)",
  "  ui.png",
  "shots/  (2 images)",
  "  hero.png",
  "  preview.jpg",
  "src/  (11 text)",
  "  app.ts",
  "  components/  (1 text)",
  "    Card.tsx",
  "  utils/  (9 text)",
  "    index.ts",
  "    schema.ts",
  "    … (+7 more files — pick this folder)",
  "styles/  (1 text)",
  "  main.css",
  "tests/  (1 text)",
  "  scheduler.test.ts",
].join("\n");

const EXPECTED_A_TEXT_PATHS = [
  "README.md",
  "docs/setup.md",
  "package.json",
  "src/app.ts",
  "src/components/Card.tsx",
  "src/utils/constants.ts",
  "src/utils/dates.ts",
  "src/utils/errors.ts",
  "src/utils/format.ts",
  "src/utils/http.ts",
  "src/utils/index.ts",
  "src/utils/numbers.ts",
  "src/utils/schema.ts",
  "src/utils/strings.ts",
  "styles/main.css",
  "tests/scheduler.test.ts",
];

const EXPECTED_A_IMAGE_PATHS = ["screenshots/ui.png", "shots/hero.png", "shots/preview.jpg"];

const EXPECTED_A_DIRS = ["docs", "screenshots", "shots", "src", "src/components", "src/utils", "styles", "tests"];

const EXPECTED_A_DIR_COUNTS: Record<string, { text: number; images: number }> = {
  docs: { text: 1, images: 0 },
  screenshots: { text: 0, images: 1 },
  shots: { text: 0, images: 2 },
  src: { text: 11, images: 0 },
  "src/components": { text: 1, images: 0 },
  "src/utils": { text: 9, images: 0 },
  styles: { text: 1, images: 0 },
  tests: { text: 1, images: 0 },
};

const EXPECTED_A_KINDS: LinkTreeKinds = {
  docs: 2,
  tests: 1,
  ui: 1,
  styles: 1,
  data: 1,
  configs: 1,
  scripts: 0,
  source: 9,
  other: 0,
};

const EXPECTED_B_TEXT = [
  HEADER_LINE,
  "Kinds: docs 1 · tests 0 · source 17 · ui 0 · styles 0 · data 0 · configs 4 · scripts 0 · other 0 · images 5",
  "",
  "many/  (7 text)",
  "  … (+7 more files — pick this folder)",
  "shots/  (5 images)",
  "  … (5 images — pick this folder)",
  "small/  (6 text)",
  "  a.ts",
  "  b.ts",
  "  c.ts",
  "  d.ts",
  "  e.ts",
  "  f.ts",
  "src/  (9 text)",
  "  utils/  (9 text)",
  "    README.md",
  "    package.json",
  "    tsconfig.json",
  "    config.ts",
  "    vite.config.ts",
  "    … (+4 more files — pick this folder)",
].join("\n");

const EXPECTED_B_TEXT_PATHS = [
  "many/f1.ts",
  "many/f2.ts",
  "many/f3.ts",
  "many/f4.ts",
  "many/f5.ts",
  "many/f6.ts",
  "many/f7.ts",
  "small/a.ts",
  "small/b.ts",
  "small/c.ts",
  "small/d.ts",
  "small/e.ts",
  "small/f.ts",
  "src/utils/README.md",
  "src/utils/app.ts",
  "src/utils/config.ts",
  "src/utils/helper.ts",
  "src/utils/index.ts",
  "src/utils/main.ts",
  "src/utils/package.json",
  "src/utils/tsconfig.json",
  "src/utils/vite.config.ts",
];

const EXPECTED_B_IMAGE_PATHS = [
  "shots/detail.webp",
  "shots/hero.png",
  "shots/home.jpeg",
  "shots/mobile.png",
  "shots/preview.jpg",
];

const EXPECTED_B_DIRS = ["many", "shots", "small", "src", "src/utils"];

const EXPECTED_B_KINDS: LinkTreeKinds = {
  docs: 1,
  tests: 0,
  ui: 0,
  styles: 0,
  data: 0,
  configs: 4,
  scripts: 0,
  source: 17,
  other: 0,
};

/* ------------------------------------------------------------------------- *
 * classifyTreePath cases
 * ------------------------------------------------------------------------- */

type ClassifyCase = [string, keyof LinkTreeKinds];

const CLASSIFY_TESTS: ClassifyCase[] = [
  ["tests/scheduler.test.ts", "tests"],
  ["src/__tests__/util.ts", "tests"],
  ["src/foo.test.tsx", "tests"],
  ["src/foo.spec.ts", "tests"],
  ["e2e/login.ts", "tests"],
  ["test/helper.ts", "tests"],
  ["spec/model.ts", "tests"],
];

const CLASSIFY_DOCS: ClassifyCase[] = [
  ["README.md", "docs"],
  ["docs/setup.md", "docs"],
  ["documentation/guide.txt", "docs"],
  ["CHANGELOG.md", "docs"],
  ["SECURITY.md", "docs"],
  ["CONTRIBUTING.md", "docs"],
  ["notes.txt", "docs"],
  ["guide.mdx", "docs"],
  ["src/README", "docs"],
];

const CLASSIFY_UI: ClassifyCase[] = [
  ["src/components/Card.tsx", "ui"],
  ["src/App.jsx", "ui"],
  ["src/App.vue", "ui"],
  ["src/App.svelte", "ui"],
  ["index.html", "ui"],
  ["public/page.htm", "ui"],
];

const CLASSIFY_STYLES: ClassifyCase[] = [
  ["styles/main.css", "styles"],
  ["theme.scss", "styles"],
  ["theme.sass", "styles"],
  ["theme.less", "styles"],
];

const CLASSIFY_DATA: ClassifyCase[] = [
  ["db/schema.sql", "data"],
  ["api/schema.graphql", "data"],
  ["api/query.gql", "data"],
  ["proto/service.proto", "data"],
  ["db/migrations/001_init.sql", "data"],
  ["src/migrations/001.ts", "data"],
  ["src/schema/user.ts", "data"],
  ["src/schema.ts", "data"],
  ["schema.json", "data"],
];

const CLASSIFY_CONFIGS: ClassifyCase[] = [
  ["package.json", "configs"],
  ["tsconfig.json", "configs"],
  ["tsconfig.base.json", "configs"],
  ["vite.config.ts", "configs"],
  ["eslint.config.mjs", "configs"],
  ["jest.config.js", "configs"],
  ["config.yaml", "configs"],
  ["config.ts", "configs"],
  ["src/config/settings.yaml", "configs"],
  ["app.config.cjs", "configs"],
  // "config.*" is a basename rule: a source file INSIDE a config/ directory stays source.
  ["src/config/app.ts", "source"],
];

const CLASSIFY_SCRIPTS: ClassifyCase[] = [
  ["scripts/build.sh", "scripts"],
  ["scripts/run.ps1", "scripts"],
  ["setup.bat", "scripts"],
  ["deploy.zsh", "scripts"],
  ["tools/check.cmd", "scripts"],
  ["tools/x.bash", "scripts"],
];

const CLASSIFY_SOURCE: ClassifyCase[] = [
  ["src/app.ts", "source"],
  ["lib/index.js", "source"],
  ["main.py", "source"],
  ["cmd/main.go", "source"],
  ["src/lib.rs", "source"],
  ["src/App.java", "source"],
  ["src/app.mjs", "source"],
  ["src/app.cjs", "source"],
  ["src/app.mts", "source"],
  ["worker.rb", "source"],
  ["plugin.php", "source"],
  ["Main.kt", "source"],
  ["App.swift", "source"],
];

const CLASSIFY_OTHER: ClassifyCase[] = [
  ["LICENSE", "other"],
  ["assets/photo.csv", "other"],
  ["data/file.xyz", "other"],
  ["Makefile", "other"],
  ["Dockerfile", "other"],
  ["image.png", "other"],
  ["src/file.svg", "other"],
  ["notes.pdf", "other"],
];

function classifyFailures(cases: ClassifyCase[]): string[] {
  return cases
    .filter(([rel, want]) => classifyTreePath(rel) !== want)
    .map(([rel, want]) => `${rel}: got ${classifyTreePath(rel)}, want ${want}`);
}

/** Every ancestor directory of a rel path, from the top-level dir downward ([] for root files). */
function ancestorDirs(rel: string): string[] {
  const parts = rel.split("/");
  parts.pop();
  const out: string[] = [];
  let acc = "";
  for (const segment of parts) {
    acc = acc ? `${acc}/${segment}` : segment;
    out.push(acc);
  }
  return out;
}

const EXTRA_SKIP_DIR_RE =
  /^(?:build|out|coverage|lcov-report|vendor|target|__pycache__|venv|cache|caches|backup|backups|tmp|temp|logs?|junk|handoff|compiled-output)$/i;

/** True when a directory segment is a hidden/junk/shot-pack directory the tree must skip. */
function dirSegmentSkipped(seg: string): boolean {
  return shouldSkipBaselineInventoryName(seg) || EXTRA_SKIP_DIR_RE.test(seg);
}

/** True when no directory segment is a skipped directory name (hidden, junk or shot pack). */
function hasNoSkippedDirSegment(rel: string): boolean {
  return ancestorDirs(rel).every((seg) => !dirSegmentSkipped(seg));
}

/* ------------------------------------------------------------------------- *
 * The group
 * ------------------------------------------------------------------------- */

export async function runFocusTreeCheck(checkFn: CheckFn): Promise<void> {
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
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-focus-tree-a-"));
    tempDirs.push(rootA);
    fillFixtureA(rootA);
    const treeA = buildLinkTree(rootA);

    /* ------------------------------------------------------------ (a) tree content */
    check(
      "(a1) fixture tree: exact deterministic text — header, kinds, nested dirs with recursive counts, README/docs/tests/src/styles/config and image folder counts; not truncated",
      treeA.text === EXPECTED_A_TEXT &&
        treeA.truncated === false &&
        treeA.treeChars === EXPECTED_A_TEXT.length &&
        treeA.treeChars === treeA.text.length &&
        treeA.shownPaths === 20 &&
        treeA.totalText === 16 &&
        treeA.totalImages === 3 &&
        !treeA.text.includes("… (tree truncated"),
      JSON.stringify({
        exactText: treeA.text === EXPECTED_A_TEXT,
        shownPaths: treeA.shownPaths,
        totalText: treeA.totalText,
        totalImages: treeA.totalImages,
        treeChars: treeA.treeChars,
        head: treeA.text === EXPECTED_A_TEXT ? "" : treeA.text.slice(0, 500),
      }),
    );

    check(
      "(a2) src/utils with 9 direct text files collapses: only key files index.ts + schema.ts, then `… (+7 more files — pick this folder)`; non-key files are not listed",
      treeA.text.includes(
        "  utils/  (9 text)\n    index.ts\n    schema.ts\n    … (+7 more files — pick this folder)\nstyles/  (1 text)",
      ) &&
        ["constants.ts", "dates.ts", "errors.ts", "format.ts", "http.ts", "numbers.ts", "strings.ts"].every(
          (name) => !treeA.text.includes(name),
        ),
      treeA.text.slice(treeA.text.indexOf("  utils/"), treeA.text.indexOf("  utils/") + 120),
    );

    const allAPaths = [...treeA.textPaths, ...treeA.imagePaths, ...treeA.dirs];
    const junkTokens = [
      "node_modules",
      "dist/",
      "package-lock.json",
      ".env",
      "secrets.json",
      "private.pem",
      "id_rsa",
      "credentials.yaml",
      "photo.csv",
      "favicon.ico",
      "anim.gif",
      "shot notes",
      "START_HERE.md",
      "start_here.md",
    ];
    const junkHitsText = junkTokens.filter((token) => treeA.text.includes(token));
    const junkHitsArrays = junkTokens.filter((token) => allAPaths.some((p) => p.includes(token)));
    check(
      "(a3) junk/secret/START_HERE paths never appear in the text or in textPaths/imagePaths/dirs/dirCounts; notes.md in shots is excluded",
      junkHitsText.length === 0 &&
        junkHitsArrays.length === 0 &&
        !treeA.textPaths.some((p) => /(^|\/)(?:node_modules|dist|keys|config|assets)(\/|$)/.test(p)) &&
        !treeA.imagePaths.some((p) => /(^|\/)(?:node_modules|dist|keys|config|assets)(\/|$)/.test(p)) &&
        !treeA.dirs.some((p) => /^(?:node_modules|dist|keys|config|assets)(?:\/|$)/.test(p)) &&
        !treeA.textPaths.some((p) => /(^|\/)start_here\.md$/i.test(p)),
      JSON.stringify({ junkHitsText, junkHitsArrays }),
    );

    const kindsSumA = Object.values(treeA.kinds).reduce((sum, n) => sum + n, 0);
    check(
      "(a4) arrays are exact/sorted and complete: textPaths 16, imagePaths 3, dirs 8 incl. nested src/components + src/utils, dirCounts recursive, kinds sum === textPaths.length",
      JSON.stringify(treeA.textPaths) === JSON.stringify(EXPECTED_A_TEXT_PATHS) &&
        JSON.stringify(treeA.imagePaths) === JSON.stringify(EXPECTED_A_IMAGE_PATHS) &&
        JSON.stringify(treeA.dirs) === JSON.stringify(EXPECTED_A_DIRS) &&
        JSON.stringify(treeA.dirCounts) === JSON.stringify(EXPECTED_A_DIR_COUNTS) &&
        JSON.stringify(treeA.kinds) === JSON.stringify(EXPECTED_A_KINDS) &&
        kindsSumA === treeA.textPaths.length &&
        treeA.kinds.docs === 2 &&
        treeA.dirs.includes("src/components") &&
        treeA.dirs.includes("src/utils") &&
        treeA.dirCounts["src"].text === 11 &&
        treeA.dirCounts["src/utils"].text === 9 &&
        treeA.dirCounts["shots"].images === 2 &&
        treeA.dirCounts["screenshots"].images === 1 &&
        treeA.dirCounts["shots"].text === 0,
      JSON.stringify({
        textPathsOk: JSON.stringify(treeA.textPaths) === JSON.stringify(EXPECTED_A_TEXT_PATHS),
        imagePathsOk: JSON.stringify(treeA.imagePaths) === JSON.stringify(EXPECTED_A_IMAGE_PATHS),
        dirsOk: JSON.stringify(treeA.dirs) === JSON.stringify(EXPECTED_A_DIRS),
        dirCountsOk: JSON.stringify(treeA.dirCounts) === JSON.stringify(EXPECTED_A_DIR_COUNTS),
        kindsOk: JSON.stringify(treeA.kinds) === JSON.stringify(EXPECTED_A_KINDS),
        kindsSumA,
        textPathsLen: treeA.textPaths.length,
      }),
    );

    check(
      "(a5) eligibility: every textPath passes isSamplableBaselineText (no START_HERE, no skipped/secret segment), every imagePath is png/jpg/jpeg/webp only (gif/ico excluded), every ancestor dir is in dirs",
      treeA.textPaths.every(
        (p) =>
          isSamplableBaselineText(p) &&
          !/(^|\/)start_here\.md$/i.test(p) &&
          hasNoSkippedDirSegment(p) &&
          ancestorDirs(p).every((dir) => treeA.dirs.includes(dir)),
      ) &&
        treeA.imagePaths.every(
          (p) =>
            SAMPLING_IMAGE_EXT.test(p) &&
            // plain `shots/` is the one skipped-for-text dir whose images stay visual candidates.
            ancestorDirs(p).every((seg) => /^shots$/i.test(seg) || !dirSegmentSkipped(seg)) &&
            ancestorDirs(p).every((dir) => treeA.dirs.includes(dir)),
        ) &&
        treeA.imagePaths.every((p) => /\.(?:png|jpe?g|webp)$/i.test(p)) &&
        !treeA.imagePaths.some((p) => /\.(?:gif|ico|bmp|avif|svg)$/i.test(p)),
      JSON.stringify({
        badText: treeA.textPaths.filter((p) => !isSamplableBaselineText(p)),
        badImages: treeA.imagePaths.filter((p) => !SAMPLING_IMAGE_EXT.test(p)),
      }),
    );

    /* ------------------------------------------------------------ (b) collapse/key files */
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-focus-tree-b-"));
    tempDirs.push(rootB);
    fillFixtureB(rootB);
    const treeB = buildLinkTree(rootB);

    check(
      "(b1) collapse fixture text is exact: 9 files in src/utils → ≤5 key files + `… (+4 more files — pick this folder)`; 7 non-key files in many/ → hint only; small dirs list every file; 5 images in shots/ → `… (5 images — pick this folder)`",
      treeB.text === EXPECTED_B_TEXT &&
        treeB.truncated === false &&
        treeB.shownPaths === 16 &&
        treeB.totalText === 22 &&
        treeB.totalImages === 5 &&
        treeB.treeChars === treeB.text.length,
      JSON.stringify({
        exactText: treeB.text === EXPECTED_B_TEXT,
        shownPaths: treeB.shownPaths,
        totalText: treeB.totalText,
        totalImages: treeB.totalImages,
        head: treeB.text === EXPECTED_B_TEXT ? "" : treeB.text.slice(0, 500),
      }),
    );

    const utilsShown = ["README.md", "package.json", "tsconfig.json", "config.ts", "vite.config.ts"];
    const utilsHidden = ["index.ts", "main.ts", "app.ts", "helper.ts"];
    check(
      "(b2) key-file rule: exactly 5 ranked key files shown (README, package.json, tsconfig, config.*, vite.config.*); ≤5 key files + `… (+4 more`; non-key files not listed",
      utilsShown.every((name) => treeB.text.includes(`    ${name}\n`)) &&
        treeB.text.includes("    … (+4 more files — pick this folder)") &&
        utilsHidden.every((name) => !treeB.text.includes(name)) &&
        treeB.text.includes("    config.ts\n    vite.config.ts\n") &&
        treeB.textPaths.filter((p) => p.startsWith("src/utils/")).length === 9 &&
        treeB.kinds.configs === 4 &&
        treeB.kinds.docs === 1,
      JSON.stringify({
        shown: utilsShown.filter((name) => treeB.text.includes(`    ${name}\n`)),
        hiddenLeaks: utilsHidden.filter((name) => treeB.text.includes(name)),
      }),
    );

    check(
      "(b3) image-folder collapse + shots semantics: shots/ lists 5 images as `… (5 images — pick this folder)` (filenames hidden), heading shows recursive (5 images); shots images ARE visual candidates, shots text is excluded",
      treeB.text.includes("shots/  (5 images)\n  … (5 images — pick this folder)\n") &&
        ["hero.png", "preview.jpg", "home.jpeg", "detail.webp", "mobile.png"].every((name) => !treeB.text.includes(name)) &&
        JSON.stringify(treeB.imagePaths) === JSON.stringify(EXPECTED_B_IMAGE_PATHS) &&
        treeB.totalImages === 5 &&
        treeB.textPaths.every((p) => !p.startsWith("shots/")) &&
        !treeB.textPaths.includes("shots/README.md") &&
        !treeB.textPaths.includes("shots/shot-notes.md") &&
        !treeB.text.includes("shot-notes.md") &&
        !treeB.text.split("\n").includes("  README.md") &&
        treeB.text.includes("small/  (6 text)\n  a.ts\n  b.ts\n  c.ts\n  d.ts\n  e.ts\n  f.ts\nsrc/  (9 text)") &&
        treeB.text.includes("many/  (7 text)\n  … (+7 more files — pick this folder)\n") &&
        !["f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts", "f6.ts", "f7.ts"].some((name) => treeB.text.includes(name)),
      JSON.stringify({
        imagePaths: treeB.imagePaths,
        shotsText: treeB.textPaths.filter((p) => p.startsWith("shots/")),
      }),
    );

    const shotPackHits = [
      ...treeB.imagePaths.filter((p) => /(^|\/)(?:\.?benchmark[_-]?shots|reference[_-]?shots)(\/|$)/i.test(p)),
      ...treeB.dirs.filter((p) => /(^|\/)(?:\.?benchmark[_-]?shots|reference[_-]?shots)(\/|$)/i.test(p)),
      ...["benchmark_shots", "reference_shots", "hidden.png", "ref.png", "pack.png", "nested"].filter((token) =>
        treeB.text.includes(token),
      ),
    ];
    check(
      "(b4) `shots/` images are collected while `.benchmark_shots`, `benchmark_shots` and `reference_shots` images/dirs are NOT collected (outside and inside shots/)",
      shotPackHits.length === 0 &&
        JSON.stringify(treeB.imagePaths) === JSON.stringify(EXPECTED_B_IMAGE_PATHS) &&
        JSON.stringify(treeB.dirs) === JSON.stringify(EXPECTED_B_DIRS) &&
        treeB.kinds.docs === 1 &&
        treeB.kinds.source === 17 &&
        treeB.kinds.configs === 4,
      JSON.stringify({ shotPackHits, imagePaths: treeB.imagePaths, dirs: treeB.dirs }),
    );

    // Test files rank as key files when a directory collapses (README/package/config/tests).
    const rootE = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-focus-tree-e-"));
    tempDirs.push(rootE);
    writeFixtureFile(rootE, "pkg/README.md", "# pkg\n");
    writeFixtureFile(rootE, "pkg/package.json", "{}\n");
    writeFixtureFile(rootE, "pkg/helper.test.ts", "test('helper', () => {});\n");
    writeFixtureFile(rootE, "pkg/widget.test.ts", "test('widget', () => {});\n");
    for (const name of ["a", "b", "c", "d", "e"]) writeFixtureFile(rootE, `pkg/${name}.ts`, "export {};\n");
    const treeE = buildLinkTree(rootE);
    check(
      "(b5) key-file ranking includes tests: 9 files in pkg/ → README.md, package.json, helper.test.ts, widget.test.ts are listed (4 keys ≤ 5) + `… (+5 more files — pick this folder)`; plain source files stay collapsed",
      treeE.text.includes(
        "pkg/  (9 text)\n  README.md\n  package.json\n  helper.test.ts\n  widget.test.ts\n  … (+5 more files — pick this folder)",
      ) &&
        treeE.kinds.tests === 2 &&
        ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].every((name) => !treeE.text.includes(`  ${name}\n`)),
      JSON.stringify({
        keysShown: ["README.md", "package.json", "helper.test.ts", "widget.test.ts"].filter((name) =>
          treeE.text.includes(`  ${name}\n`),
        ),
        kinds: treeE.kinds,
      }),
    );

    /* ------------------------------------------------------------ (c) cap/truncation */
    const rootC = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-focus-tree-c-"));
    tempDirs.push(rootC);
    fillFixtureC(rootC);
    const treeC = buildLinkTree(rootC);
    const clamped = buildLinkTree(rootC, { maxChars: 1200 });
    const atFloor = buildLinkTree(rootC, { maxChars: 4000 });
    const classicTailRe =
      /… \(tree truncated at (\d+) entries; (\d+) more paths not shown — pick a folder to inspect its best files\)$/;
    const detailTailRe =
      /… \(tree truncated at (\d+) entries; (\d+) more paths not shown — deeper detail omitted; all projects\/areas above stay visible; pick a folder to inspect its best files\)$/;
    const cappedMatch = detailTailRe.exec(clamped.text);
    const totalC = treeC.textPaths.length + treeC.imagePaths.length + treeC.dirs.length;
    const detailC = clamped.text.indexOf("# Deeper detail — under each area above");
    const sectionHeadingsShown = clamped.text.match(/^section-\d\d\/  \(6 text\)$/gm) ?? [];

    check(
      "(c1) project-aware cap + clamp: maxChars 1200 clamps to the 4,000 floor; all 48 section headings are visible before the detail section; detail is cut fairly (same 2 files per section); truncated=true, treeChars ≤ 4,000 + final-line tolerance; final line says deeper detail was omitted",
      treeC.truncated === false &&
        treeC.text.length > 4000 &&
        clamped.truncated === true &&
        clamped.treeChars === clamped.text.length &&
        clamped.treeChars <= 4000 + 250 &&
        cappedMatch !== null &&
        Number(cappedMatch[1]) === clamped.shownPaths &&
        clamped.shownPaths > 0 &&
        Number(cappedMatch[2]) > 0 &&
        clamped.shownPaths + Number(cappedMatch[2]) === totalC &&
        clamped.text.startsWith(HEADER_LINE) &&
        detailC > 0 &&
        sectionHeadingsShown.length === 48 &&
        clamped.text.lastIndexOf("section-48/  (6 text)") < detailC &&
        clamped.text.slice(detailC).includes(
          "\nsection-01/\n  module-01.ts\n  module-02.ts\nsection-02/\n  module-01.ts\n  module-02.ts\n",
        ) &&
        clamped.text.slice(detailC).includes("\nsection-48/\n  module-01.ts\n  module-02.ts\n") &&
        clamped.shownPaths === 145 &&
        totalC === 337,
      JSON.stringify({
        fullChars: treeC.text.length,
        clamped: {
          truncated: clamped.truncated,
          treeChars: clamped.treeChars,
          shownPaths: clamped.shownPaths,
          match: cappedMatch ? [Number(cappedMatch[1]), Number(cappedMatch[2])] : null,
          totalC,
          sectionHeadings: sectionHeadingsShown.length,
          detailIndex: detailC,
        },
      }),
    );

    check(
      "(c2) truncation only affects the text: arrays/kinds/dirCounts are complete (289 textPaths, 48 dirs); maxChars 1200 and 4000 produce the identical min-cap tree; default 18,000 uses the classic tree and lists every entry of this fixture",
      clamped.text === atFloor.text &&
        clamped.truncated === true &&
        clamped.textPaths.length === 289 &&
        clamped.dirs.length === 48 &&
        clamped.kinds.docs === 1 &&
        clamped.kinds.source === 288 &&
        clamped.totalText === 289 &&
        clamped.totalImages === 0 &&
        JSON.stringify(clamped.textPaths) === JSON.stringify(treeC.textPaths) &&
        JSON.stringify(clamped.imagePaths) === JSON.stringify(treeC.imagePaths) &&
        JSON.stringify(clamped.dirs) === JSON.stringify(treeC.dirs) &&
        JSON.stringify(clamped.kinds) === JSON.stringify(treeC.kinds) &&
        JSON.stringify(clamped.dirCounts) === JSON.stringify(treeC.dirCounts) &&
        treeC.shownPaths === totalC &&
        treeC.treeChars === treeC.text.length &&
        treeC.truncated === false &&
        !treeC.text.includes("# Deeper detail") &&
        !treeC.text.includes("… (tree truncated") &&
        treeC.textPaths.length === 289 &&
        treeC.dirs.length === 48,
      JSON.stringify({
        clampedTextEqualsFloor: clamped.text === atFloor.text,
        textPaths: clamped.textPaths.length,
        dirs: clamped.dirs.length,
        fullShownPaths: treeC.shownPaths,
        classicAtDefault: !treeC.text.includes("# Deeper detail"),
        totalC,
      }),
    );

    // maxFiles with the default 18,000 cap stays on the classic tree: README.md, section-01
    // heading and 4 files; the cap stops the listing at a clean entry boundary.
    const maxFilesTree = buildLinkTree(rootC, { maxFiles: 5 });
    const maxFilesMatch = classicTailRe.exec(maxFilesTree.text);
    check(
      "(c3) maxFiles caps the file entries the classic text lists: README + section-01 heading + 4 files shown (shownPaths 6), remaining 331 paths reported, arrays still complete",
      maxFilesTree.truncated === true &&
        maxFilesTree.shownPaths === 6 &&
        maxFilesMatch !== null &&
        Number(maxFilesMatch[1]) === 6 &&
        Number(maxFilesMatch[2]) === totalC - 6 &&
        maxFilesTree.treeChars === maxFilesTree.text.length &&
        maxFilesTree.treeChars <= 18000 + 250 &&
        !maxFilesTree.text.includes("# Deeper detail") &&
        maxFilesTree.text.includes("README.md\n") &&
        maxFilesTree.text.includes("  module-04.ts\n") &&
        !maxFilesTree.text.includes("module-05.ts") &&
        JSON.stringify(maxFilesTree.textPaths) === JSON.stringify(treeC.textPaths) &&
        JSON.stringify(maxFilesTree.dirs) === JSON.stringify(treeC.dirs) &&
        JSON.stringify(maxFilesTree.kinds) === JSON.stringify(treeC.kinds),
      JSON.stringify({
        truncated: maxFilesTree.truncated,
        shownPaths: maxFilesTree.shownPaths,
        match: maxFilesMatch ? [Number(maxFilesMatch[1]), Number(maxFilesMatch[2])] : null,
        treeChars: maxFilesTree.treeChars,
        hasModule4: maxFilesTree.text.includes("  module-04.ts\n"),
        hasModule5: maxFilesTree.text.includes("module-05.ts"),
      }),
    );

    /* ------------------------------------------------------------ (d) determinism + kinds */
    const againA = buildLinkTree(rootA);
    const againB = buildLinkTree(rootB);
    check(
      "(d1) determinism: a second call on the same corpus gives identical text, arrays, kinds, dirCounts, shownPaths and treeChars (fixtures a and b)",
      againA.text === treeA.text &&
        JSON.stringify(againA.textPaths) === JSON.stringify(treeA.textPaths) &&
        JSON.stringify(againA.imagePaths) === JSON.stringify(treeA.imagePaths) &&
        JSON.stringify(againA.dirs) === JSON.stringify(treeA.dirs) &&
        JSON.stringify(againA.kinds) === JSON.stringify(treeA.kinds) &&
        JSON.stringify(againA.dirCounts) === JSON.stringify(treeA.dirCounts) &&
        againA.shownPaths === treeA.shownPaths &&
        againA.truncated === treeA.truncated &&
        againA.treeChars === treeA.treeChars &&
        againB.text === treeB.text &&
        JSON.stringify(againB.textPaths) === JSON.stringify(treeB.textPaths) &&
        JSON.stringify(againB.imagePaths) === JSON.stringify(treeB.imagePaths) &&
        JSON.stringify(againB.dirs) === JSON.stringify(treeB.dirs) &&
        againB.kinds.docs === treeB.kinds.docs,
      JSON.stringify({ aSame: againA.text === treeA.text, bSame: againB.text === treeB.text }),
    );

    const testsMiss = classifyFailures(CLASSIFY_TESTS);
    const docsMiss = classifyFailures(CLASSIFY_DOCS);
    check(
      "(d2) classifyTreePath: test dirs (tests/__tests__/spec/e2e) and *.test.*/*.spec.* → tests; md/mdx/txt, README*, docs/documentation dirs, CHANGELOG/CONTRIBUTING/SECURITY → docs",
      testsMiss.length === 0 && docsMiss.length === 0,
      testsMiss.concat(docsMiss).join("; ") || `${CLASSIFY_TESTS.length + CLASSIFY_DOCS.length} cases ok`,
    );

    const uiMiss = classifyFailures(CLASSIFY_UI);
    const styleMiss = classifyFailures(CLASSIFY_STYLES);
    const dataMiss = classifyFailures(CLASSIFY_DATA);
    check(
      "(d3) classifyTreePath: tsx/jsx/vue/svelte/html → ui; css/scss/sass/less → styles; sql/graphql/gql/proto, migrations/schema paths → data (schema.json is data, not config)",
      uiMiss.length === 0 && styleMiss.length === 0 && dataMiss.length === 0,
      uiMiss.concat(styleMiss, dataMiss).join("; ") ||
        `${CLASSIFY_UI.length + CLASSIFY_STYLES.length + CLASSIFY_DATA.length} cases ok`,
    );

    const configMiss = classifyFailures(CLASSIFY_CONFIGS);
    const scriptsMiss = classifyFailures(CLASSIFY_SCRIPTS);
    const sourceMiss = classifyFailures(CLASSIFY_SOURCE);
    const otherMiss = classifyFailures(CLASSIFY_OTHER);
    check(
      "(d4) classifyTreePath: json/yaml/... + package.json/tsconfig/config.*/vite.config.* → configs; sh/ps1/bat/zsh/cmd → scripts; other code → source; LICENSE/CSV/unknown → other",
      configMiss.length === 0 &&
        scriptsMiss.length === 0 &&
        sourceMiss.length === 0 &&
        otherMiss.length === 0,
      configMiss.concat(scriptsMiss, sourceMiss, otherMiss).join("; ") ||
        `${CLASSIFY_CONFIGS.length + CLASSIFY_SCRIPTS.length + CLASSIFY_SOURCE.length + CLASSIFY_OTHER.length} cases ok`,
    );

    const startHerePaths = [...treeA.textPaths, ...treeB.textPaths, ...treeC.textPaths].filter((p) =>
      /(^|\/)start_here\.md$/i.test(p),
    );
    check(
      "(d5) START_HERE.md (any case; root, docs/ and src/) is excluded from textPaths, kinds and the tree text; docs count proves it is not counted",
      startHerePaths.length === 0 &&
        treeA.textPaths.length === 16 &&
        treeA.kinds.docs === 2 &&
        treeB.kinds.docs === 1 &&
        !/start_here\.md/i.test(treeA.text) &&
        !/start_here\.md/i.test(treeB.text) &&
        treeA.textPaths.filter((p) => p.startsWith("docs/")).length === 1,
      JSON.stringify({
        startHerePaths,
        docsA: treeA.kinds.docs,
        entriesA: treeA.textPaths.length,
        docsFiles: treeA.textPaths.filter((p) => p.startsWith("docs/")),
      }),
    );

    /* ------------------------------------------------------------ (e) no content reads / secret safety */
    const secretSentinels = [ENV_SENTINEL, SECRETS_SENTINEL, PEM_SENTINEL, RSA_SENTINEL, CRED_SENTINEL, ORIENT_SENTINEL];
    const secretTokens = [".env", "secrets.json", "credentials.yaml", "private.pem", "id_rsa", "node_modules", "dist/a.js"];
    const secretHitsText = [APP_SENTINEL, ...secretSentinels, ...secretTokens].filter((token) =>
      treeA.text.includes(token),
    );
    check(
      "(e1) no content or secrets in the tree: app/START_HERE/secret-file sentinels never appear; secret paths absent from text and arrays",
      secretHitsText.length === 0 &&
        !treeA.text.includes("package-lock.json") &&
        !allAPaths.some((p) => secretTokens.some((token) => p.includes(token))),
      JSON.stringify({ secretHitsText }),
    );

    // Patch the real `fs` module object (the `import * as fs` view is a getter copy under
    // esModuleInterop, so assigning to it throws). If buildLinkTree read any file, this counts it.
    let reads = 0;
    let spyTree: LinkTreeResult | null = null;
    const rawFs = require("fs") as { readFileSync: (...args: unknown[]) => unknown };
    const realRead = rawFs.readFileSync;
    try {
      rawFs.readFileSync = (...args: unknown[]): unknown => {
        reads += 1;
        return (realRead as (...a: unknown[]) => unknown).apply(rawFs, args);
      };
      spyTree = buildLinkTree(rootA);
    } finally {
      rawFs.readFileSync = realRead;
    }
    check(
      "(e2) buildLinkTree never reads file contents: readFileSync is not called during the build and the resulting text is identical",
      reads === 0 && spyTree !== null && spyTree.text === treeA.text,
      JSON.stringify({ reads, identical: spyTree !== null && spyTree.text === treeA.text }),
    );

    const missing = buildLinkTree(path.join(rootA, "definitely-missing-dir"));
    const emptyText = [
      HEADER_LINE,
      "Kinds: docs 0 · tests 0 · source 0 · ui 0 · styles 0 · data 0 · configs 0 · scripts 0 · other 0 · images 0",
    ].join("\n");
    check(
      "(e3) missing root is safe (no throw): empty arrays/counts, zero shownPaths, truncated=false, header + all-zero kinds line exactly",
      missing.text === emptyText &&
        missing.totalText === 0 &&
        missing.totalImages === 0 &&
        missing.textPaths.length === 0 &&
        missing.imagePaths.length === 0 &&
        missing.dirs.length === 0 &&
        Object.keys(missing.dirCounts).length === 0 &&
        missing.kinds.docs === 0 &&
        missing.kinds.source === 0 &&
        missing.shownPaths === 0 &&
        missing.truncated === false &&
        missing.treeChars === missing.text.length,
      JSON.stringify({ text: missing.text.slice(0, 200), shownPaths: missing.shownPaths }),
    );

    /* ------------------------------------------------------------ (f) project-aware breadth-first */
    const rootD = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-focus-tree-d-"));
    tempDirs.push(rootD);
    fillFixtureD(rootD);
    const treeD = buildLinkTree(rootD);
    const deepD = buildLinkTree(rootD, { maxChars: 1500 });
    const totalD = treeD.textPaths.length + treeD.imagePaths.length + treeD.dirs.length;
    const detailIdxD = deepD.text.indexOf("# Deeper detail — under each area above");
    const projectAIdx = deepD.text.indexOf("ProjectA/  (99 text)");
    const projectBIdx = deepD.text.indexOf("ProjectB/  (6 text)");
    const tailD = detailTailRe.exec(deepD.text);
    const classicProjectBIdx = treeD.text.indexOf("ProjectB/  (");

    check(
      "(f1) nested projects, maxChars 1500 (clamped to 4,000): classic depth-first puts ProjectB at char 4,803 (beyond the 4,000 cap), but the project-aware overview shows BOTH project roots + next-level dirs/counts + key files BEFORE the detail section",
      treeD.truncated === false &&
        classicProjectBIdx > 4000 &&
        deepD.truncated === true &&
        deepD.treeChars === deepD.text.length &&
        deepD.treeChars <= 4000 + 250 &&
        projectAIdx >= 0 &&
        projectBIdx > projectAIdx &&
        detailIdxD > projectBIdx &&
        deepD.text.includes(
          "    ProjectA/  (99 text)\n      README.md\n      package.json\n      tsconfig.json\n      src/  (96 text)\n    ProjectB/  (6 text)\n      README.md\n      package.json\n      docs/  (1 text)\n      src/  (2 text)\n      tests/  (1 text)\n",
        ) &&
        deepD.text.includes("apps and websites/  (105 text)") &&
        deepD.text.includes("  fully made projects/  (105 text)") &&
        deepD.text.startsWith(`${HEADER_LINE}\nKinds: docs 4 · tests 1 · source 98 ·`),
      JSON.stringify({
        classicChars: treeD.treeChars,
        classicProjectBIndex: classicProjectBIdx,
        deepChars: deepD.treeChars,
        deepTruncated: deepD.truncated,
        projectAIndex: projectAIdx,
        projectBIndex: projectBIdx,
        detailIndex: detailIdxD,
      }),
    );

    const detailD = deepD.text.slice(detailIdxD);
    const detailFeatureCount = (detailD.match(/feature-module-\d\d\/  \(3 text\)/g) ?? []).length;
    check(
      "(f2) project-aware detail pass is fair and contiguous: ProjectA's deep feature subtree AND ProjectB's own docs/src/tests files are both present; the final line says `deeper detail omitted` (not that whole projects were dropped)",
      detailD.includes("apps and websites/fully made projects/ProjectA/\n  src/  (96 text)\n") &&
        detailD.includes(
          "apps and websites/fully made projects/ProjectB/\n  docs/  (1 text)\n    guide.md\n  src/  (2 text)\n    format.ts\n    main.ts\n  tests/  (1 text)\n    app.test.ts\n",
        ) &&
        detailFeatureCount === 26 &&
        detailD.includes("feature-module-26/  (3 text)\n      implementation-alpha.ts") &&
        !detailD.includes("feature-module-27/") &&
        tailD !== null &&
        Number(tailD[1]) === deepD.shownPaths &&
        Number(tailD[2]) > 0 &&
        Number(tailD[1]) + Number(tailD[2]) === totalD &&
        deepD.text.indexOf("# Deeper detail") === detailIdxD,
      JSON.stringify({
        detailFeatureCount,
        hasProjectBDetail: detailD.includes("apps and websites/fully made projects/ProjectB/\n"),
        tail: tailD ? [Number(tailD[1]), Number(tailD[2])] : null,
        shownPaths: deepD.shownPaths,
        totalD,
      }),
    );

    check(
      "(f3) nested-project fixture: arrays/kinds stay complete under truncation (106 text, 1 test, both project dirs); maxChars 1500 clamps to 4,000; default 18,000 stays on the classic tree (no detail section)",
      JSON.stringify(deepD.textPaths) === JSON.stringify(treeD.textPaths) &&
        JSON.stringify(deepD.dirs) === JSON.stringify(treeD.dirs) &&
        JSON.stringify(deepD.kinds) === JSON.stringify(treeD.kinds) &&
        deepD.totalText === 106 &&
        deepD.totalImages === 0 &&
        deepD.kinds.docs === 4 &&
        deepD.kinds.tests === 1 &&
        deepD.kinds.configs === 3 &&
        deepD.kinds.source === 98 &&
        deepD.textPaths.includes("apps and websites/fully made projects/ProjectB/src/main.ts") &&
        deepD.textPaths.includes("apps and websites/fully made projects/ProjectA/src/feature-module-32/implementation-gamma.ts") &&
        deepD.dirs.includes("apps and websites/fully made projects/ProjectA") &&
        deepD.dirs.includes("apps and websites/fully made projects/ProjectB") &&
        deepD.shownPaths === 122 &&
        deepD.shownPaths < totalD &&
        treeD.truncated === false &&
        !treeD.text.includes("# Deeper detail") &&
        treeD.treeChars === treeD.text.length &&
        deepD.text.indexOf("ProjectB/  (6 text)") >= 0 &&
        deepD.text.indexOf("ProjectB/  (6 text)") < detailIdxD,
      JSON.stringify({
        shownPaths: deepD.shownPaths,
        totalD,
        textPaths: deepD.textPaths.length,
        dirs: deepD.dirs.length,
        kinds: deepD.kinds,
        classicAtDefault: !treeD.text.includes("# Deeper detail"),
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    failures.push(`probe crashed: ${message}`);
    check("(probe) focus tree checks ran to completion without crashing", false, message);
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
    throw new Error(`${failures.length} focus-tree check(s) failed: ${failures.join("; ")}`);
  }
}

/** Direct run (`node dist/scripts/checks-focus-tree.js`) — the same checks, exit 1 on failure. */
if (require.main === module) {
  runFocusTreeCheck((name, ok, detail) => {
    console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
    if (!ok) process.exitCode = 1;
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
