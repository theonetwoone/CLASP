// Check first-pass file selection, secret redaction, image selection and the visual-evidence
// survey.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  imageMimeForPath,
  isJunkBaselinePath,
  isSamplableBaselineText,
  isSecretLikeBaselinePath,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_SAMPLES,
  MIN_IMAGE_BYTES,
  pickBaselineImages,
  redactSecrets,
  SAMPLING_IMAGE_EXT,
  SAMPLING_TEXT_EXT,
} from "../core/context/baseline-sampling";
import {
  providerSupportsVision,
  surveyBaselineImages,
  VISION_NOTE_CAP,
  type DistillImage,
  type VisionSurveyResult,
} from "../core/context/distill-vision";
import type { ChatMessage, ChatOpts, Provider, ToolSpec } from "../core/providers/types";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

/* ------------------------------------------------------------------------- *
 * (a) fixtures
 * ------------------------------------------------------------------------- */

const TEXT_SHOULD_ALLOW = [
  "README.md",
  "SECURITY.md",
  "secrets.md",
  "docs/architecture.md",
  "docs/auth.md",
  "notes.txt",
  "guide.mdx",
  "docs/page.markdown",
  "index.html",
  "about.htm",
  "styles/main.css",
  "styles/theme.scss",
  "styles/_vars.sass",
  "styles/legacy.less",
  "src/app.tsx",
  "src/index.ts",
  "src/util.mts",
  "src/old.cts",
  "src/main.js",
  "src/widget.jsx",
  "src/esm.mjs",
  "src/cjs.cjs",
  "src/App.vue",
  "src/Widget.svelte",
  "auth.ts",
  "token-manager.ts",
  "secrets.test.ts",
  "src/author.ts",
  "src/tokenizer.ts",
  "src/services/auth-service.ts",
  "scripts/run.py",
  "lib/task.rb",
  "cmd/main.go",
  "src/lib.rs",
  "public/index.php",
  "src/Main.java",
  "src/App.kt",
  "build.gradle.kts",
  "ios/App.swift",
  "supabase/migrations/001.sql",
  "package.json",
  "tsconfig.json",
  "data/settings.jsonc",
  "config/app.yml",
  "config/app.yaml",
  "Cargo.toml",
  "config/app.ini",
  "config/app.cfg",
  "config/app.conf",
  "gradle.properties",
  "AndroidManifest.xml",
  "bin/run.sh",
  "bin/run.bash",
  "bin/run.zsh",
  "bin/run.bat",
  "bin/run.cmd",
  "bin/run.ps1",
  "schema.graphql",
  "schema.gql",
  "api/service.proto",
];

const TEXT_SHOULD_REJECT = [
  // env files — blocked regardless of extension
  ".env",
  ".env.local",
  ".env.production",
  ".env.example",
  ".env.development",
  "config/.env",
  "apps/web/.env.test",
  // private keys / certificates / keystores
  "keys/server.pem",
  "certs/server.key",
  "secrets.p12",
  "cert.pfx",
  "AuthKey.p8",
  "key.ppk",
  "cert.jks",
  "store.keystore",
  "vault.kdbx",
  "backup.gpg",
  "sig.asc",
  "server.crt",
  "client.cer",
  "key.der",
  // SSH keys
  "id_rsa",
  ".ssh/id_rsa",
  "id_rsa.pub",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "keys/id_ed25519.pub",
  // secret-named data/config
  "secrets.json",
  "config/secrets.yaml",
  "credentials.json",
  "credentials.yaml",
  "token.json",
  "auth.json",
  "config/auth.yaml",
  "service-account-key.json",
  "firebase-adminsdk-x.json",
  "google-services.json",
  "GoogleService-Info.json",
  "api-key.json",
  "apikey.json",
  "private-key.json",
  "wallet.json",
  "seed.json",
  "mnemonic.json",
  "password.json",
  "passwd.toml",
  "keyfile.ini",
  "keystore.cfg",
  "client-secret.properties",
  "access_token.json",
  // credential dotfiles / stores
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  ".pgpass",
  ".my.cnf",
  ".yarnrc",
  ".yarnrc.yml",
  ".aws/credentials",
  ".docker/config.json",
  ".kube/config",
  // lockfiles, generated trees, junk extensions
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "composer.lock",
  "Cargo.lock",
  "poetry.lock",
  "types.d.ts",
  "src/types.d.ts",
  "app.min.js",
  "styles.min.css",
  "bundle.js.map",
  "node_modules/pkg/index.js",
  "dist/app.js",
  "dist/bundle.js",
  "build/out.js",
  "coverage/report.html",
  "vendor/lib.js",
  "target/debug/main.rs",
  "apps/web/dist/main.js",
  ".next/server/app.js",
  ".cache/data.json",
  "__pycache__/x.py",
  "venv/lib/x.py",
  ".turbo/cache.json",
  ".clasp/state.json",
  ".git/config",
  "lcov-report/index.html",
  "intermediates/out.json",
  "src/app.log",
  "db.sqlite",
  "data.sqlite3",
  "data/local.db",
  "archive.zip",
  "doc.pdf",
  "shot.png",
  "icon.svg",
  "data.csv",
  "notes.lock",
  "notes.tmp",
  "notes.bak",
  "notes.orig",
  "notes.rej",
  "old.pyc",
  "foo.snap",
  "android/app/src/main/R.txt",
  "android/app/stableIds.txt",
  "android/app/baseline-prof.txt",
  "backups/app.ts",
  "handoff/notes.md",
  "compiled-output/app.js",
];

/* ------------------------------------------------------------------------- *
 * (b) fixtures
 * ------------------------------------------------------------------------- */

const PEM_BLOCK = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEA7V9qJ9jS3cr3tK3yM4t3r14l000000000000000000000000000000000000",
  "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdEfGhIjKlMnOpQrStUvWxYz01234567",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

const JWT_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhbGljZSIsInJvbGUiOiJhZG1pbiJ9.c2lnbmF0dXJlLXZhbHVlLTEyMzQ1Ng";
const SK_TOKEN = "sk-proj-AbCdEf1234567890AbCdEf12";
const GH_TOKEN = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const GH_PAT = "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GOOGLE_KEY = "AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvW";
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const SLACK_TOKEN = "xoxb-FAKE00"; // Minimum match length for the redactor, invalid as a credential.
const GITLAB_TOKEN = "glpat-AbCdEf1234567890xyz";
const BEARER_TOKEN = "test-bearer-token-12345";
const URL_SECRET = "urlsecret99";
const HEADER_VALUE = "headerkey12345";
const JSON_SECRET = "jsonhunter2";

const SECRETFUL_TEXT = [
  "Example corpus file with planted secrets.",
  PEM_BLOCK,
  `id_token: ${JWT_TOKEN}`,
  `OPENAI_API_KEY=${SK_TOKEN}`,
  `GH_TOKEN=${GH_TOKEN}`,
  `GH_PAT=${GH_PAT}`,
  `GOOGLE=${GOOGLE_KEY}`,
  `AWS_ACCESS_KEY_ID=${AWS_KEY}`,
  `SLACK=${SLACK_TOKEN}`,
  `GITLAB=${GITLAB_TOKEN}`,
  `Authorization: Bearer ${BEARER_TOKEN}`,
  "Authorization: Bearer plainwordtoken",
  "DATABASE_URL=postgres://dbuser:dbpass@dbhost.internal/appdb",
  "cache: redis://:redissecret@cache.internal/0",
  'PASSWORD="hunter2"',
  "API_KEY=abcd123456",
  "CLIENT_SECRET: xyz12345",
  `X-API-Key: ${HEADER_VALUE}`,
  `{"password": "${JSON_SECRET}", "author": "Jane Doe"}`,
  "SERVICE_PASSWORD=hunter",
  `deploy: https://deploy:${URL_SECRET}@example.com/path`,
].join("\n");

const SECRET_VALUES = [
  "MIIEowIBAAKCAQEA",
  "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/",
  JWT_TOKEN,
  SK_TOKEN,
  GH_TOKEN,
  GH_PAT,
  GOOGLE_KEY,
  AWS_KEY,
  SLACK_TOKEN,
  GITLAB_TOKEN,
  BEARER_TOKEN,
  "plainwordtoken",
  "dbuser:dbpass",
  "redissecret",
  "hunter2",
  "abcd123456",
  "xyz12345",
  HEADER_VALUE,
  JSON_SECRET,
  URL_SECRET,
];

const REDACTED_EXPECT = [
  "[REDACTED PRIVATE KEY]",
  "OPENAI_API_KEY=[REDACTED]",
  "GH_TOKEN=[REDACTED]",
  "GH_PAT=[REDACTED]",
  "GOOGLE=[REDACTED]",
  "AWS_ACCESS_KEY_ID=[REDACTED]",
  "SLACK=[REDACTED]",
  "GITLAB=[REDACTED]",
  "Authorization: Bearer [REDACTED]",
  "DATABASE_URL=[REDACTED]",
  "cache: redis://[REDACTED]@cache.internal/0",
  'PASSWORD="[REDACTED]"',
  "API_KEY=[REDACTED]",
  "CLIENT_SECRET: [REDACTED]",
  "X-API-Key: [REDACTED]",
  '{"password": "[REDACTED]", "author": "Jane Doe"}',
  "SERVICE_PASSWORD=[REDACTED]",
  "deploy: https://[REDACTED]@example.com/path",
];

const HARMLESS_TEXT = [
  "Auth flow, token refresh and secret handling are tested.",
  "The corpus uses tokens, auth and secret handling as craft evidence.",
  "const token = await getToken();",
  "const token = getToken();",
  "const password = thePassword;",
  "const refreshToken = await refreshSession();",
  "const accessToken = process.env.ACCESS_TOKEN;",
  "password: string;",
  "token: string;",
  "Author: Jane Doe",
  "The secret is in how the layout holds tension.",
].join("\n");

/* ------------------------------------------------------------------------- *
 * (c) fixtures
 * ------------------------------------------------------------------------- */

const PROJECTS = "apps and websites/fully made projects";

const IMAGE_CANDIDATES: Array<{ rel: string; bytes: number }> = [
  { rel: `${PROJECTS}/alpha/screenshot-hero.png`, bytes: 600_000 },
  { rel: `${PROJECTS}/alpha/hero-cover.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/screenshot.png`, bytes: 800_000 },
  { rel: `${PROJECTS}/alpha/hero-preview.png`, bytes: 700_000 },
  { rel: `${PROJECTS}/alpha/screens/deep-home-hero.png`, bytes: 1_200_000 },
  { rel: `${PROJECTS}/alpha/contact.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/beta/preview-dashboard.jpg`, bytes: 800_000 },
  { rel: `${PROJECTS}/beta/page-landing.jpeg`, bytes: 700_000 },
  { rel: `${PROJECTS}/beta/design-system.webp`, bytes: 600_000 },
  { rel: `${PROJECTS}/beta/pricing.png`, bytes: 500_000 },
  { rel: `${PROJECTS}/gamma/hero.png`, bytes: 400_000 },
  { rel: `${PROJECTS}/gamma/cover.png`, bytes: 300_000 },
  { rel: `${PROJECTS}/delta/random-art-1.png`, bytes: 500_000 },
  { rel: `${PROJECTS}/delta/random-art-2.png`, bytes: 500_000 },
  { rel: `${PROJECTS}/epsilon/design.png`, bytes: 350_000 },
  { rel: `${PROJECTS}/epsilon/preview.png`, bytes: 340_000 },
];

const IMAGE_EXCLUDED: Array<{ rel: string; bytes: number }> = [
  { rel: `${PROJECTS}/alpha/screenshot-icon.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/logo-hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/favicon.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/icons/hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/thumbnails/hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/sprites/hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/avatar-hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/badge-hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/placeholder-hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/qr-code-hero.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/hero-thumb.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/hero.min.png`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/hero.gif`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/hero.svg`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/hero.ico`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/hero.bmp`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/hero.avif`, bytes: 900_000 },
  { rel: `${PROJECTS}/alpha/tiny-hero.png`, bytes: 5_000 },
  { rel: `${PROJECTS}/alpha/huge-hero.png`, bytes: 3_000_000 },
  { rel: "node_modules/pkg/hero.png", bytes: 900_000 },
  { rel: "dist/hero.png", bytes: 900_000 },
  { rel: `${PROJECTS}/beta/dist/hero.png`, bytes: 900_000 },
];

const IMAGE_DEFAULT_EXPECTED = [
  `${PROJECTS}/alpha/screenshot-hero.png`,
  `${PROJECTS}/alpha/hero-cover.png`,
  `${PROJECTS}/beta/preview-dashboard.jpg`,
  `${PROJECTS}/beta/page-landing.jpeg`,
  `${PROJECTS}/gamma/hero.png`,
  `${PROJECTS}/epsilon/design.png`,
];

const IMAGE_LIMIT_TEN_EXPECTED = [
  ...IMAGE_DEFAULT_EXPECTED,
  `${PROJECTS}/epsilon/preview.png`,
  `${PROJECTS}/gamma/cover.png`,
  `${PROJECTS}/delta/random-art-1.png`,
  `${PROJECTS}/delta/random-art-2.png`,
];

/** Mirror of the selection bucket: first 2 dirs, or 3 inside a project container. */
function imageBucketInCheck(rel: string): string {
  const dirs = rel.split("/").slice(0, -1);
  if (!dirs.length) return "(root)";
  const take = dirs.length >= 3 && /^fully made projects$/i.test(dirs[1]) ? 3 : Math.min(2, dirs.length);
  return dirs.slice(0, take).join("/");
}

/* ------------------------------------------------------------------------- *
 * (d) mock provider
 * ------------------------------------------------------------------------- */

interface CapturedCall {
  messages: ChatMessage[];
  tools: ToolSpec[];
  opts: ChatOpts | undefined;
}

function makeVisionProvider(options: { vision?: boolean; reply?: string; error?: Error } = {}): {
  provider: Provider;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const provider: Provider = {
    name: "mock-vision",
    capabilities: () => ({
      streaming: false,
      nativeTools: false,
      vision: options.vision !== false,
    }),
    estimateTokens: (text: string) => Math.ceil(String(text ?? "").length / 4),
    chat: async (messages: ChatMessage[], tools: ToolSpec[], chatOpts?: ChatOpts) => {
      calls.push({ messages, tools, opts: chatOpts });
      if (options.error) throw options.error;
      return { text: options.reply ?? "", toolCalls: [], usage: { prompt: 10, completion: 5 } };
    },
  };
  return { provider, calls };
}

function findUserMessage(messages: ChatMessage[]): ChatMessage | undefined {
  return messages.find((message) => message.role === "user");
}

function findSystemMessage(messages: ChatMessage[]): ChatMessage | undefined {
  return messages.find((message) => message.role === "system");
}

function sameList(actual: unknown, expected: unknown): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

/* ------------------------------------------------------------------------- *
 * The group
 * ------------------------------------------------------------------------- */

export async function runBaselineSamplingCheck(checkFn: CheckFn): Promise<void> {
  const failures: string[] = [];
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok, detail) => {
        if (!ok) failures.push(name);
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  /* ------------------------------------------------------------------ (a) allowlist */
  const missedAllowed = TEXT_SHOULD_ALLOW.filter((rel) => !isSamplableBaselineText(rel));
  check(
    "(a1) relevant text/code/doc/config extensions and non-secret source/docs are samplable",
    missedAllowed.length === 0,
    missedAllowed.length
      ? `rejected: ${JSON.stringify(missedAllowed)}`
      : `${TEXT_SHOULD_ALLOW.length} allowed (incl. auth.ts, token-manager.ts, secrets.test.ts, SECURITY.md, secrets.md)`,
  );

  const leakedRejected = TEXT_SHOULD_REJECT.filter((rel) => isSamplableBaselineText(rel));
  check(
    "(a2) env/key/cert/SSH/secret-data/dotfile/junk/binary paths are refused by the first-pass gate",
    leakedRejected.length === 0,
    leakedRejected.length
      ? `LEAKED: ${JSON.stringify(leakedRejected)}`
      : `${TEXT_SHOULD_REJECT.length} rejected`,
  );

  const secretMust = [
    ".env",
    ".env.local",
    ".env.example",
    "id_rsa",
    "id_ed25519.pub",
    "credentials.yaml",
    "secrets.json",
    "token.json",
    "auth.json",
    ".npmrc",
    ".yarnrc.yml",
    "server.pem",
    "server.key",
    "google-services.json",
    "service-account-key.json",
    "firebase-adminsdk-x.json",
    "GoogleService-Info.json",
  ];
  const secretMustNot = [
    "auth.ts",
    "token-manager.ts",
    "secrets.test.ts",
    "SECURITY.md",
    "secrets.md",
    "docs/auth.md",
    "src/author.ts",
    "src/tokenizer.ts",
    "package.json",
    "config/app.yml",
  ];
  const secretMissed = secretMust.filter((rel) => !isSecretLikeBaselinePath(rel));
  const secretOverblocked = secretMustNot.filter((rel) => isSecretLikeBaselinePath(rel));
  check(
    "(a3) secret denylist blocks env/keys/credential data but never source or docs",
    secretMissed.length === 0 && secretOverblocked.length === 0,
    JSON.stringify({ missed: secretMissed, overblocked: secretOverblocked }),
  );

  const junkMust = [
    "node_modules/pkg/index.js",
    "dist/app.js",
    "build/out.js",
    ".env",
    "id_rsa",
    "credentials.json",
    "secrets.json",
    "package-lock.json",
    "types.d.ts",
    "app.min.js",
    "styles.min.css",
    "bundle.js.map",
    "src/app.log",
    "db.sqlite",
    "backups/app.ts",
    "handoff/notes.md",
    ".clasp/state.json",
  ];
  const junkMustNot = ["src/app.ts", "README.md", "package.json", "config/app.yml"];
  const junkMissed = junkMust.filter((rel) => !isJunkBaselinePath(rel));
  const junkOverblocked = junkMustNot.filter((rel) => isJunkBaselinePath(rel));
  check(
    "(a4) junk rules are the union of old distill junk + secret paths (distill can import this)",
    junkMissed.length === 0 && junkOverblocked.length === 0,
    JSON.stringify({ missed: junkMissed, overblocked: junkOverblocked }),
  );

  const textExtAllow = ["src/app.tsx", "README.md", "package.json", "styles/main.css", "supabase/migrations/001.sql"];
  const textExtDeny = [
    "app.min.js",
    "styles.min.css",
    "types.d.ts",
    "src/types.d.mts",
    ".env",
    ".env.local",
    ".env.example",
    "shot.png",
    "data.csv",
    "icon.svg",
    "doc.pdf",
    "archive.zip",
    "db.sqlite",
  ];
  const textExtMissed = textExtAllow.filter((rel) => !SAMPLING_TEXT_EXT.test(rel));
  const textExtLeaked = textExtDeny.filter((rel) => SAMPLING_TEXT_EXT.test(rel));
  const imageExtAllow = ["a.png", "b.jpg", "c.jpeg", "d.webp", "E.PNG"];
  const imageExtDeny = ["a.gif", "a.ico", "a.bmp", "a.avif", "a.svg", "a.pdf", "a.ts"];
  const imageExtMissed = imageExtAllow.filter((rel) => !SAMPLING_IMAGE_EXT.test(rel));
  const imageExtLeaked = imageExtDeny.filter((rel) => SAMPLING_IMAGE_EXT.test(rel));
  check(
    "(a5) extension regexes themselves exclude .min/.d.ts/.env and non-vision images",
    textExtMissed.length === 0 &&
      textExtLeaked.length === 0 &&
      imageExtMissed.length === 0 &&
      imageExtLeaked.length === 0,
    JSON.stringify({ textMissed: textExtMissed, textLeaked: textExtLeaked, imageMissed: imageExtMissed, imageLeaked: imageExtLeaked }),
  );

  /* ------------------------------------------------------------------ (b) redaction */
  const redacted = redactSecrets(SECRETFUL_TEXT);
  const leakedValues = SECRET_VALUES.filter((value) => redacted.includes(value));
  check(
    "(b1) PEM, vendor tokens, JWT, Bearer, URL creds and secret assignments lose their secret values",
    leakedValues.length === 0,
    leakedValues.length ? `LEAKED: ${JSON.stringify(leakedValues)}` : `${SECRET_VALUES.length} planted secret values absent`,
  );

  const missingMarkers = REDACTED_EXPECT.filter((marker) => !redacted.includes(marker));
  check(
    "(b2) redaction keeps keys/separators and marks every redacted value with [REDACTED] / [REDACTED PRIVATE KEY]",
    missingMarkers.length === 0,
    missingMarkers.length ? `missing markers: ${JSON.stringify(missingMarkers)}` : `${REDACTED_EXPECT.length} markers present`,
  );

  const harmlessOut = redactSecrets(HARMLESS_TEXT);
  check(
    "(b3) harmless prose/craft vocabulary and code that only READS credentials are unchanged",
    harmlessOut === HARMLESS_TEXT,
    harmlessOut === HARMLESS_TEXT
      ? `${HARMLESS_TEXT.split("\n").length} lines byte-identical`
      : `changed to: ${JSON.stringify(harmlessOut.slice(0, 260))}`,
  );

  const secondPass = redactSecrets(redacted);
  const orphanOut = redactSecrets(
    "-----BEGIN EC PRIVATE KEY-----\nAbCdEfGhIjKlMnOpQrStUvWxYz0123456789\n",
  );
  check(
    "(b4) redaction is idempotent and an unterminated PEM block still loses its key body",
    secondPass === redacted &&
      orphanOut === "[REDACTED PRIVATE KEY]" &&
      !orphanOut.includes("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789") &&
      redactSecrets("") === "",
    JSON.stringify({ idempotent: secondPass === redacted, orphan: orphanOut.slice(0, 80) }),
  );

  /* ------------------------------------------------------------------ (c) pickBaselineImages */
  const allCandidates = [...IMAGE_CANDIDATES, ...IMAGE_EXCLUDED];
  const pickedDefault = pickBaselineImages(allCandidates);
  const pickedDefaultRels = pickedDefault.map((entry) => entry.rel);
  check(
    "(c1) default pick prefers project screenshots/previews/heroes, filters icons/logos/sizes/extensions and respects the 6-sample default",
    sameList(pickedDefaultRels, IMAGE_DEFAULT_EXPECTED) && pickedDefault.length <= MAX_IMAGE_SAMPLES,
    JSON.stringify(pickedDefaultRels),
  );

  const pickedTwo = pickBaselineImages(allCandidates, 2).map((entry) => entry.rel);
  const pickedOne = pickBaselineImages(allCandidates, 1).map((entry) => entry.rel);
  const pickedTen = pickBaselineImages(allCandidates, 10).map((entry) => entry.rel);
  const pickedZero = pickBaselineImages(allCandidates, 0);
  check(
    "(c2) limit is honored exactly (1, 2, 10) and 0 returns nothing",
    sameList(pickedTwo, IMAGE_DEFAULT_EXPECTED.slice(0, 2)) &&
      sameList(pickedOne, IMAGE_DEFAULT_EXPECTED.slice(0, 1)) &&
      sameList(pickedTen, IMAGE_LIMIT_TEN_EXPECTED) &&
      pickedZero.length === 0,
    JSON.stringify({ one: pickedOne, two: pickedTwo, ten: pickedTen.length, zero: pickedZero.length }),
  );

  const bucketCounts = new Map<string, number>();
  for (const rel of pickedTen) {
    const bucket = imageBucketInCheck(rel);
    bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1);
  }
  const overCapBuckets = [...bucketCounts.entries()].filter(([, count]) => count > 2);
  const projectBuckets = [...bucketCounts.keys()].filter((bucket) => bucket.endsWith("/alpha") || bucket.endsWith("/beta") || bucket.endsWith("/gamma") || bucket.endsWith("/epsilon") || bucket.endsWith("/delta"));
  check(
    "(c3) bucket diversity: each project is its own bucket and gets at most 2 images (extra alpha/beta candidates are skipped)",
    overCapBuckets.length === 0 &&
      projectBuckets.length === 5 &&
      pickedTen.includes(`${PROJECTS}/alpha/screenshot-hero.png`) &&
      pickedTen.includes(`${PROJECTS}/alpha/hero-cover.png`) &&
      !pickedTen.some((rel) => rel.includes("/alpha/screenshot.png")) &&
      !pickedTen.some((rel) => rel.includes("/alpha/hero-preview.png")) &&
      !pickedTen.some((rel) => rel.includes("/alpha/contact.png")) &&
      !pickedTen.some((rel) => rel.includes("/beta/design-system.webp")),
    JSON.stringify({ counts: [...bucketCounts.entries()], overCap: overCapBuckets }),
  );

  const reversed = pickBaselineImages([...allCandidates].reverse()).map((entry) => entry.rel);
  const rotated = pickBaselineImages([...allCandidates.slice(9), ...allCandidates.slice(0, 9)]).map((entry) => entry.rel);
  check(
    "(c4) selection is deterministic and independent of candidate input order",
    sameList(reversed, pickedDefaultRels) &&
      sameList(rotated, pickedDefaultRels) &&
      sameList(pickBaselineImages(allCandidates).map((entry) => entry.rel), pickedDefaultRels),
    JSON.stringify({ reversedMatches: sameList(reversed, pickedDefaultRels), rotatedMatches: sameList(rotated, pickedDefaultRels) }),
  );

  const selectedAll = new Set([...pickedDefaultRels, ...pickedTen]);
  const leakedExcluded = IMAGE_EXCLUDED.map((entry) => entry.rel).filter((rel) => selectedAll.has(rel));
  const rootPicked = pickBaselineImages(
    [
      { rel: "hero.png", bytes: 200_000 },
      { rel: "cover.png", bytes: 200_000 },
      { rel: "preview.png", bytes: 200_000 },
    ],
    6,
  ).map((entry) => entry.rel);
  const depthOrder = pickBaselineImages(
    [
      { rel: "deep/a/b/c/screens/hero.png", bytes: 500_000 },
      { rel: "screens/hero.png", bytes: 100_000 },
    ],
    6,
  ).map((entry) => entry.rel);
  const sizeOrder = pickBaselineImages(
    [
      { rel: "shots/hero-1.png", bytes: 100_000 },
      { rel: "shots/hero-2.png", bytes: 200_000 },
    ],
    6,
  ).map((entry) => entry.rel);
  check(
    "(c5) icon/logo/thumb/gif/oversize/junk exclusions hold; root bucket caps at 2; shallower then larger wins ties",
    leakedExcluded.length === 0 &&
      sameList(rootPicked, ["cover.png", "hero.png"]) &&
      sameList(depthOrder, ["screens/hero.png", "deep/a/b/c/screens/hero.png"]) &&
      sameList(sizeOrder, ["shots/hero-2.png", "shots/hero-1.png"]),
    JSON.stringify({ leakedExcluded, rootPicked, depthOrder, sizeOrder }),
  );

  /* ------------------------------------------------------------------ (d) surveyBaselineImages */
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-baseline-sampling-"));
  try {
    const rendersDir = path.join(tmpRoot, "renders");
    fs.mkdirSync(rendersDir, { recursive: true });
    const heroAbs = path.join(rendersDir, "hero.png");
    const webpAbs = path.join(rendersDir, "editorial.webp");
    const emptyAbs = path.join(rendersDir, "empty.png");
    const hugeAbs = path.join(rendersDir, "huge.png");
    const missingAbs = path.join(rendersDir, "missing.png");
    const heroBuf = Buffer.from(`hero-png-bytes-${"A".repeat(240)}`);
    const webpBuf = Buffer.from(`editorial-webp-bytes-${"B".repeat(240)}`);
    fs.writeFileSync(heroAbs, heroBuf);
    fs.writeFileSync(webpAbs, webpBuf);
    fs.writeFileSync(emptyAbs, Buffer.alloc(0));
    const hugeFd = fs.openSync(hugeAbs, "w");
    fs.ftruncateSync(hugeFd, MAX_IMAGE_BYTES + 1);
    fs.closeSync(hugeFd);

    const heroImage: DistillImage = { rel: "renders/hero.png", abs: heroAbs, bytes: heroBuf.length, mime: "image/png" };
    const webpImage: DistillImage = { rel: "renders/editorial.webp", abs: webpAbs, bytes: webpBuf.length, mime: "image/webp" };
    const images: DistillImage[] = [
      heroImage,
      { rel: "renders/missing.png", abs: missingAbs, bytes: 100, mime: "image/png" },
      { rel: "renders/empty.png", abs: emptyAbs, bytes: 0, mime: "image/png" },
      webpImage,
      { rel: "renders/huge.png", abs: hugeAbs, bytes: MAX_IMAGE_BYTES + 1, mime: "image/png" },
    ];
    const missingOnly: DistillImage[] = [
      { rel: "renders/missing.png", abs: missingAbs, bytes: 100, mime: "image/png" },
      { rel: "renders/empty.png", abs: emptyAbs, bytes: 0, mime: "image/png" },
      { rel: "renders/huge.png", abs: hugeAbs, bytes: MAX_IMAGE_BYTES + 1, mime: "image/png" },
    ];

    const successReply = "1. Focal hierarchy is evident.\n2. Type roles stay distinct.";
    const successMock = makeVisionProvider({ reply: successReply });
    const success = await surveyBaselineImages({ provider: successMock.provider, images, timeoutMs: 750 });
    const successCall = successMock.calls[0];
    const successUser = successCall ? findUserMessage(successCall.messages) : undefined;
    const successSystem = successCall ? findSystemMessage(successCall.messages) : undefined;
    const successAttachments = successUser?.attachments ?? [];
    check(
      "(d1) readable images are sent once as attachments; missing/empty/oversized files are skipped; base64 matches the file",
      success.ok === true &&
        success.usedModel === true &&
        sameList(success.imagesSent, ["renders/hero.png", "renders/editorial.webp"]) &&
        success.notes === successReply &&
        successMock.calls.length === 1 &&
        successAttachments.length === success.imagesSent.length &&
        successAttachments[0]?.name === "hero.png" &&
        successAttachments[0]?.mime === "image/png" &&
        successAttachments[0]?.data === heroBuf.toString("base64") &&
        successAttachments[1]?.name === "editorial.webp" &&
        successAttachments[1]?.mime === "image/webp" &&
        successAttachments[1]?.data === webpBuf.toString("base64"),
      JSON.stringify({
        ok: success.ok,
        imagesSent: success.imagesSent,
        attachments: successAttachments.map((a) => `${a.name}:${a.mime}:${a.data.length}`),
        notes: success.notes.slice(0, 60),
        reason: success.reason,
      }),
    );

    const promptBlob = `${successSystem?.content ?? ""}\n${successUser?.content ?? ""}`;
    check(
      "(d2) prompt carries the anti-copy/no-style-lock rules, image rel names and 'stills cannot prove'; tools are [] and call is bounded",
      !!successUser &&
        !!successSystem &&
        /VISUAL EVIDENCE/.test(promptBlob) &&
        /not a style/i.test(promptBlob) &&
        /template to copy/i.test(promptBlob) &&
        /corpus-specific examples/i.test(promptBlob) &&
        /never requirements/i.test(promptBlob) &&
        /stills cannot prove/i.test(promptBlob) &&
        /Do not name brands/i.test(promptBlob) &&
        /file paths/i.test(promptBlob) &&
        /Images shown: 2/.test(successUser.content) &&
        successUser.content.includes("renders/hero.png") &&
        successUser.content.includes("renders/editorial.webp") &&
        /composition/i.test(successSystem.content) &&
        /typography/i.test(successSystem.content) &&
        /12 bullets/i.test(successSystem.content) &&
        (successCall?.tools.length ?? -1) === 0 &&
        successCall?.opts?.timeoutMs === 750 &&
        successCall?.opts?.maxTokens === 16384 &&
        successCall?.opts?.signal instanceof AbortSignal,
      JSON.stringify({
        roles: successCall?.messages.map((m) => m.role),
        tools: successCall?.tools.length,
        opts: successCall?.opts ? { timeoutMs: successCall.opts.timeoutMs, maxTokens: successCall.opts.maxTokens, signal: successCall.opts.signal instanceof AbortSignal } : null,
        promptChars: promptBlob.length,
      }),
    );

    const longReply = "x".repeat(VISION_NOTE_CAP + 300);
    const capMock = makeVisionProvider({ reply: longReply });
    const capped = await surveyBaselineImages({ provider: capMock.provider, images: [heroImage], timeoutMs: 500 });
    const trimMock = makeVisionProvider({ reply: "  \n  bullet notes  \n " });
    const trimmed = await surveyBaselineImages({ provider: trimMock.provider, images: [heroImage], timeoutMs: 500 });
    const defaultMock = makeVisionProvider({ reply: "default-timeout notes" });
    const defaultResult = await surveyBaselineImages({ provider: defaultMock.provider, images: [heroImage] });
    check(
      "(d3) notes are trimmed and hard-capped at VISION_NOTE_CAP; the default chat timeout is 150s with a signal",
      capped.ok === true &&
        capped.notes.length === VISION_NOTE_CAP &&
        capped.notes === "x".repeat(VISION_NOTE_CAP) &&
        trimmed.ok === true &&
        trimmed.notes === "bullet notes" &&
        defaultResult.ok === true &&
        defaultResult.notes === "default-timeout notes" &&
        defaultMock.calls[0]?.opts?.timeoutMs === 150_000 &&
        defaultMock.calls[0]?.opts?.signal instanceof AbortSignal,
      JSON.stringify({
        cappedLength: capped.notes.length,
        trimmed: trimmed.notes,
        defaultTimeout: defaultMock.calls[0]?.opts?.timeoutMs,
      }),
    );

    const emptyReplyMock = makeVisionProvider({ reply: "  \n\t " });
    const emptyReply = await surveyBaselineImages({ provider: emptyReplyMock.provider, images: [heroImage], timeoutMs: 500 });
    check(
      "(d4) an empty model response is a failure with reason 'empty vision notes', not a fabricated note",
      emptyReply.ok === false &&
        emptyReply.notes === "" &&
        emptyReply.usedModel === true &&
        emptyReply.reason === "empty vision notes" &&
        sameList(emptyReply.imagesSent, ["renders/hero.png"]),
      JSON.stringify(emptyReply),
    );

    const noVisionMock = makeVisionProvider({ vision: false, reply: "must not be used" });
    const noVision = await surveyBaselineImages({ provider: noVisionMock.provider, images: [heroImage], timeoutMs: 500 });
    const emptyImagesMock = makeVisionProvider({ reply: "must not be used" });
    const noImages = await surveyBaselineImages({ provider: emptyImagesMock.provider, images: [], timeoutMs: 500 });
    check(
      "(d5) no-vision providers and empty image lists return ok:false with a reason and make no model call",
      noVision.ok === false &&
        noVision.usedModel === false &&
        noVision.notes === "" &&
        noVision.imagesSent.length === 0 &&
        /vision/i.test(noVision.reason ?? "") &&
        noVisionMock.calls.length === 0 &&
        noImages.ok === false &&
        noImages.usedModel === false &&
        noImages.reason === "no images selected" &&
        emptyImagesMock.calls.length === 0,
      JSON.stringify({ noVision: { reason: noVision.reason, calls: noVisionMock.calls.length }, noImages: { reason: noImages.reason, calls: emptyImagesMock.calls.length } }),
    );

    const unreadableMock = makeVisionProvider({ reply: "must not be used" });
    const unreadable = await surveyBaselineImages({ provider: unreadableMock.provider, images: missingOnly, timeoutMs: 500 });
    check(
      "(d6) when every file is missing/empty/oversized the survey fails cleanly with no model call",
      unreadable.ok === false &&
        unreadable.usedModel === false &&
        unreadable.notes === "" &&
        unreadable.imagesSent.length === 0 &&
        /no readable images/i.test(unreadable.reason ?? "") &&
        unreadableMock.calls.length === 0,
      JSON.stringify(unreadable),
    );

    const throwingMock = makeVisionProvider({ error: new Error("vision transport exploded") });
    let throwResult: VisionSurveyResult | null = null;
    let didThrow = false;
    try {
      throwResult = await surveyBaselineImages({ provider: throwingMock.provider, images, timeoutMs: 500 });
    } catch {
      didThrow = true;
    }
    check(
      "(d7) a throwing provider returns ok:false with the error message and never rejects",
      didThrow === false &&
        throwResult?.ok === false &&
        throwResult.usedModel === false &&
        throwResult.notes === "" &&
        throwResult.reason === "vision transport exploded" &&
        sameList(throwResult.imagesSent, ["renders/hero.png", "renders/editorial.webp"]) &&
        throwingMock.calls.length === 1,
      JSON.stringify({ didThrow, result: throwResult }),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  /* ------------------------------------------------------------------ (e) helpers + constants */
  const mimeCases: Array<[string, string | null]> = [
    ["hero.png", "image/png"],
    ["HERO.PNG", "image/png"],
    ["renders/shot.jpg", "image/jpeg"],
    ["renders/shot.jpeg", "image/jpeg"],
    ["renders/design.webp", "image/webp"],
    ["hero.gif", null],
    ["hero.ico", null],
    ["hero.bmp", null],
    ["hero.avif", null],
    ["hero.svg", null],
    ["hero.pdf", null],
    ["app.ts", null],
    ["README.md", null],
    ["", null],
  ];
  const mimeMismatch = mimeCases.filter(([rel, expected]) => imageMimeForPath(rel) !== expected);
  check(
    "(e1) imageMimeForPath maps only png/jpg/jpeg/webp and returns null for every other type",
    mimeMismatch.length === 0,
    mimeMismatch.length ? JSON.stringify(mimeMismatch.map(([rel, expected]) => `${rel}: expected ${expected}, got ${imageMimeForPath(rel)}`)) : `${mimeCases.length} cases`,
  );

  const visionMock = makeVisionProvider({ vision: true });
  const noVisionMock = makeVisionProvider({ vision: false });
  const missingFlagProvider = {
    name: "mock-missing-flag",
    capabilities: () => ({ streaming: false, nativeTools: false }) as never,
    estimateTokens: () => 0,
    chat: async () => ({ text: "", toolCalls: [], usage: { prompt: 0, completion: 0 } }),
  } as Provider;
  const nonBooleanFlagProvider = {
    name: "mock-non-boolean",
    capabilities: () => ({ streaming: false, nativeTools: false, vision: "yes" }) as never,
    estimateTokens: () => 0,
    chat: async () => ({ text: "", toolCalls: [], usage: { prompt: 0, completion: 0 } }),
  } as Provider;
  const throwingCapsProvider = {
    name: "mock-throwing-caps",
    capabilities: (): never => {
      throw new Error("capabilities exploded");
    },
    estimateTokens: () => 0,
    chat: async () => ({ text: "", toolCalls: [], usage: { prompt: 0, completion: 0 } }),
  } as Provider;
  check(
    "(e2) providerSupportsVision is true only for capabilities().vision === true and never throws",
    providerSupportsVision(visionMock.provider) === true &&
      providerSupportsVision(noVisionMock.provider) === false &&
      providerSupportsVision(missingFlagProvider) === false &&
      providerSupportsVision(nonBooleanFlagProvider) === false &&
      providerSupportsVision(throwingCapsProvider) === false,
    JSON.stringify({
      true: providerSupportsVision(visionMock.provider),
      false: providerSupportsVision(noVisionMock.provider),
      missing: providerSupportsVision(missingFlagProvider),
      nonBoolean: providerSupportsVision(nonBooleanFlagProvider),
      throws: providerSupportsVision(throwingCapsProvider),
    }),
  );

  check(
    "(e3) constants are sane: 6 image samples, 2.5MB cap, ~12KB floor, 6000-char note cap, RegExp allowlists",
    MAX_IMAGE_SAMPLES === 6 &&
      MAX_IMAGE_BYTES === 2_500_000 &&
      MIN_IMAGE_BYTES >= 8_000 &&
      MIN_IMAGE_BYTES <= 16_000 &&
      VISION_NOTE_CAP === 6000 &&
      SAMPLING_TEXT_EXT instanceof RegExp &&
      SAMPLING_IMAGE_EXT instanceof RegExp,
    JSON.stringify({ MAX_IMAGE_SAMPLES, MAX_IMAGE_BYTES, MIN_IMAGE_BYTES, VISION_NOTE_CAP }),
  );

  if (typeof checkFn !== "function" && failures.length) {
    throw new Error(`${failures.length} baseline-sampling check(s) failed: ${failures.join("; ")}`);
  }
}

/** Direct run (`node dist/scripts/checks-baseline-sampling.js`) — the same checks, exit 1 on failure. */
if (require.main === module) {
  runBaselineSamplingCheck((name, ok, detail) => {
    console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
    if (!ok) process.exitCode = 1;
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
