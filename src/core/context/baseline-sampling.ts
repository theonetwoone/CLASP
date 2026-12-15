/**
 * BASELINE SAMPLING — first-pass relevance filter, secret-path denylist and
 * defense-in-depth redaction for distilled baseline corpora.
 *
 * Owner request (2026-12-14): "i think we should do a file based filter first so we only
 * show relavnt file extensions and also secure ourselves from exposing things like env's
 * and stuff right?? ... and i also think we need to see some of the images and stuff if
 * presented".
 *
 * Three independent layers, because any one alone leaks:
 *
 *  1. EXTENSION ALLOWLIST (`isSamplableBaselineText`, `SAMPLING_TEXT_EXT`): only relevant
 *     text/code/doc/config extensions enter the text sampler. CSV, SVG, PDFs, archives,
 *     maps, lockfiles, minified bundles, `.d.ts`, `.env*` and binaries never do.
 *  2. SECRET PATH DENYLIST (`isSecretLikeBaselinePath`): env files, dotfiles that hold
 *     registry tokens, private keys/certs/keystores, SSH keys and credential/token/auth
 *     data/config files are refused even if their extension is normally allowed.
 *     Name-pattern blocking applies ONLY to data/config extensions, so source code
 *     (`auth.ts`, `token-manager.ts`, `secrets.test.ts`) and docs (`SECURITY.md`,
 *     `secrets.md`) stay samplable.
 *  3. CONTENT REDACTION (`redactSecrets`): sampled text passes through pattern-based
 *     redaction before it can be sent to a model. This is a backstop, not the primary
 *     defence — it catches literal shapes (PEM blocks, vendor tokens, JWTs, Bearer
 *     headers, URL credentials and secret-named assignments) in files that were allowed.
 *
 * Plus image selection for the optional visual-evidence survey (`pickBaselineImages`,
 * `imageMimeForPath`): only png/jpg/jpeg/webp in a sane byte band, never icons, logos,
 * sprites, avatars, thumbnails, placeholders or QR codes, ranked toward screenshots /
 * previews / heroes / design evidence with a per-project bucket cap.
 *
 * Pure module: no fs, no Electron, no network. Deterministic (no clocks, no randomness,
 * no locale-dependent sorting). Every function is safe to call with malformed input.
 */

/* ------------------------------------------------------------------------- *
 * Extension allowlists + caps
 * ------------------------------------------------------------------------- */

/**
 * Relevant text/code/doc/config extensions for distillation.
 *
 * `(?<!\.d)` blocks TypeScript declaration files (`.d.ts`, `.d.mts`, …); `(?<!\.min)`
 * blocks minified bundles (`.min.js`, `.min.css`). Without those lookbehinds a
 * `types.d.ts` would pass as `.ts` and a 2 MB minified bundle as `.js`.
 */
export const SAMPLING_TEXT_EXT =
  /(?<!\.d)(?<!\.min)\.(?:md|mdx|markdown|txt|html?|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|py|rb|go|rs|php|java|kt|kts|swift|sql|json|jsonc|ya?ml|toml|xml|ini|cfg|conf|properties|sh|bash|zsh|bat|cmd|ps1|graphql|gql|proto)$/i;

/** Vision-sampled image extensions. GIF/ICO/BMP/AVIF are deliberately not sampled. */
export const SAMPLING_IMAGE_EXT = /\.(?:png|jpe?g|webp)$/i;

/** Default (and vision-pass) cap on images selected for one visual-evidence survey. */
export const MAX_IMAGE_SAMPLES = 6;
/** Largest image file worth sending to the vision survey. */
export const MAX_IMAGE_BYTES = 2_500_000;
/** Smaller images are almost always icons, tracking pixels or thumbnails. */
export const MIN_IMAGE_BYTES = 12_000;

/* ------------------------------------------------------------------------- *
 * Path helpers
 * ------------------------------------------------------------------------- */

function normalizeRel(rel: unknown): string {
  return String(rel ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function basenameOf(rel: string): string {
  const index = rel.lastIndexOf("/");
  return index >= 0 ? rel.slice(index + 1) : rel;
}

/* ------------------------------------------------------------------------- *
 * Secret-like paths — security denylist
 * ------------------------------------------------------------------------- */

/** Dotfiles that commonly store credentials, registry tokens or netrc/htpasswd secrets. */
const SECRET_DOTFILES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  ".pgpass",
  ".my.cnf",
]);

/** Well-known credential-store paths whose basename alone is not secret-like. */
const SECRET_PATH_RE =
  /(^|\/)(?:\.aws\/credentials|\.docker\/config\.json|\.kube\/config)$/i;

/** Private key, certificate and keystore extensions — blocked everywhere. */
const SECRET_KEY_EXT_RE = /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx|gpg|asc|crt|cer|der)$/i;

/** SSH private/public key basenames (id_rsa, id_ed25519.pub, …). */
const SECRET_SSH_KEY_RE = /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)/i;

/** Data/config extensions where a secret-like basename is refused. */
const SECRET_DATA_CONFIG_EXT_RE = /\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|properties|xml)$/i;

/**
 * Secret terms matched against the basename of data/config files: secret(s),
 * credential(s), token(s), auth, api-key/apikey, private-key, service-account,
 * adminsdk, firebase, google-services/GoogleService-Info, keyfile, keystore, wallet,
 * seed, mnemonic, passwd, password.
 *
 * Deliberately substring-based: a false positive costs one unsampled config file, a
 * false negative leaks a credential. Source and docs are never tested against it.
 */
const SECRET_DATA_NAME_RE =
  /(?:secret|credential|token|auth|api[-_]?key|private[-_]?key|service[-_]?account|adminsdk|firebase|google[-_]?services?|googleservice[-_]?info|keyfile|keystore|wallet|seed|mnemonic|passwd|password)/i;

/**
 * True when this project-relative path is secret-like and must never be read or
 * sampled as baseline evidence.
 *
 * Blocks:
 *  - any basename starting `.env` (`.env`, `.env.local`, `.env.production`,
 *    `.env.example`, …) and any `.yarnrc*`;
 *  - credential dotfiles (`.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`,
 *    `.htpasswd`, `.pgpass`, `.my.cnf`) and `.aws/credentials`, `.docker/config.json`,
 *    `.kube/config`;
 *  - private key / certificate / keystore extensions (`.pem .key .p12 .pfx .p8 .ppk
 *    .jks .keystore .kdbx .gpg .asc .crt .cer .der`);
 *  - `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`;
 *  - data/config files whose basename contains a secret term (see
 *    `SECRET_DATA_NAME_RE`). Source and docs are NOT name-blocked.
 */
export function isSecretLikeBaselinePath(rel: string): boolean {
  const p = normalizeRel(rel);
  if (!p) return false;
  const base = basenameOf(p).toLowerCase();
  if (!base) return false;
  if (base.startsWith(".env") || base.startsWith(".yarnrc")) return true;
  if (SECRET_DOTFILES.has(base)) return true;
  if (SECRET_PATH_RE.test(p)) return true;
  if (SECRET_KEY_EXT_RE.test(base)) return true;
  if (SECRET_SSH_KEY_RE.test(base)) return true;
  if (SECRET_DATA_CONFIG_EXT_RE.test(base) && SECRET_DATA_NAME_RE.test(base)) return true;
  return false;
}

/* ------------------------------------------------------------------------- *
 * Junk paths — union of distill's existing junk rules + the secret denylist
 * ------------------------------------------------------------------------- */

/**
 * Dependency/build/cache/runtime junk that must never be sampled as evidence.
 *
 * This is the union of the rules the distiller used before this module existed
 * (lockfiles, generated trees, snapshots, logs, backups, type declarations, minified
 * bundles) PLUS `isSecretLikeBaselinePath` so `.env`, SSH keys, credentials/secrets
 * files and key stores are also junk. The previous distiller's final rule only named a
 * handful of secret filenames; this keeps the intent and widens the net.
 */
export function isJunkBaselinePath(rel: string): boolean {
  const p = normalizeRel(rel).toLowerCase();
  if (!p) return false;
  const junk =
    /(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|cargo\.lock|poetry\.lock)$/.test(p) ||
    /(^|\/)(?:node_modules|coverage|lcov-report|intermediates|vendor|target|build|out|dist|\.git|\.next|\.nuxt|\.turbo|\.vercel|\.cache|__pycache__|venv|\.venv|backups?|handoff|compiled-[a-z0-9-]+|\.clasp)(\/|$)/.test(p) ||
    /\/backups\//.test(p) ||
    /android\/.*\/(?:r\.txt|stableids\.txt|baseline-prof)/.test(p) ||
    /\.min\.(?:js|css)$/.test(p) ||
    /\.(?:map|snap|lock|log|tmp|bak|orig|rej|pyc|d\.ts|sqlite3?|db)$/.test(p);
  return junk || isSecretLikeBaselinePath(p);
}

/**
 * THE FIRST-PASS GATE: only a relevant text/code/doc/config extension, and never
 * junk or secret-like (junk includes the secret denylist). Nothing outside this gate
 * is opened or sampled for the portable quality survey.
 */
export function isSamplableBaselineText(rel: string): boolean {
  const p = normalizeRel(rel);
  if (!p) return false;
  return SAMPLING_TEXT_EXT.test(p) && !isJunkBaselinePath(p);
}

/* ------------------------------------------------------------------------- *
 * Content redaction — defense in depth
 * ------------------------------------------------------------------------- */

const REDACTED = "[REDACTED]";
const REDACTED_KEY = "[REDACTED PRIVATE KEY]";

/** Full PEM private-key blocks (RSA/EC/OpenSSH/PGP/enveloped/encrypted). */
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

/**
 * Orphaned private-key header plus its base64 body (a truncated block with no END).
 * Without this, a file that lost its footer would leak the key material line by line.
 */
const PEM_ORPHAN_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\r?\n(?:[A-Za-z0-9+/=]{16,}\s*)+)?/g;

/** JWTs: base64url header `eyJ…` + payload `eyJ…` + signature. */
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;

/** OpenAI/Anthropic-style `sk-…` keys (incl. `sk-proj-`, `sk-ant-…`). */
const SK_TOKEN_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{6,}/g;

/** GitHub classic and fine-grained personal access tokens. */
const GITHUB_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{6,})/g;

/** Google API keys (`AIza…`). */
const GOOGLE_API_KEY_RE = /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{8,}/g;

/** AWS access key IDs. */
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;

/** Slack tokens (`xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-`). */
const SLACK_TOKEN_RE = /(?<![A-Za-z0-9_])xox[baprs]-[A-Za-z0-9-]{6,}/g;

/** GitLab personal access tokens. */
const GITLAB_TOKEN_RE = /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{6,}/g;

/**
 * Credentials embedded in a URL: `scheme://user:pass@host` →
 * `scheme://[REDACTED]@host` (empty user is covered too: `redis://:pass@host`).
 */
const URL_CREDENTIAL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/gi;

/** `Bearer <token>` where the token is at least 6 token-ish characters. */
const BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{6,})/gi;

/**
 * Secret-ish key words for env/config/code assignments. Matching is word-aware
 * (`tokenizer`, `author`, `oauth` are not confused): see `isSecretAssignmentKey`.
 */
const SECRET_ASSIGN_WORDS = new Set([
  "password",
  "passwords",
  "passwd",
  "passwds",
  "pwd",
  "secret",
  "secrets",
  "token",
  "tokens",
  "auth",
  "oauth",
  "oauth2",
  "credential",
  "credentials",
  "apikey",
  "dsn",
]);

/** Two-word compact forms (`api_key`, `accessKey`, `DATABASE_URL`, …). */
const SECRET_ASSIGN_PHRASES = new Set([
  "apikey",
  "apikeys",
  "accesskey",
  "accesskeys",
  "privatekey",
  "privatekeys",
  "clientsecret",
  "clientsecrets",
  "connectionstring",
  "connectionstrings",
  "databaseurl",
  "databaseurls",
]);

/** Primitive type names a TypeScript annotation can put after `key:`; not values. */
const TS_TYPE_NAMES = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
  "unknown",
  "any",
  "void",
  "never",
  "null",
  "undefined",
  "object",
]);

/**
 * Assignment-ish text: optional quoted key, key identifier/path, `:` or `=` (not `==`
 * / `=>`), then a quoted literal or a single unquoted token. Call expressions like
 * `getToken()` have whitespace or `(` after the token, so they never look like a
 * literal value.
 */
const ASSIGN_RE =
  /(?<![A-Za-z0-9_$.-])(["']?)([A-Za-z_$][A-Za-z0-9_$.-]*)\1(\s*(?::|=(?![=>]))\s*)(?:"((?:[^"\\\r\n]|\\.)*)"|'((?:[^'\\\r\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`|([^\s"'`,;(){}\[\]]+))/g;

function normalizeKeySegment(segment: string): string {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

/**
 * Word-aware secret-key test. Splits dotted paths and camelCase/snake_case/kebab-case
 * segments into words, then matches single keywords (`password`, `token`, `secret`,
 * `auth`, `oauth`, `credential(s)`, `dsn`, `apikey`, …) or known two-word phrases
 * (`api_key`, `access_key`, `private_key`, `client_secret`, `connection_string`,
 * `database_url`). `author`, `authorization`, `tokenizer`, `secrets.test` and prose
 * words are not matched.
 */
function isSecretAssignmentKey(key: string): boolean {
  for (const rawSegment of key.split(".")) {
    const segment = normalizeKeySegment(rawSegment);
    if (!segment) continue;
    const words = segment.split("_").filter(Boolean);
    for (const word of words) {
      if (SECRET_ASSIGN_WORDS.has(word)) return true;
    }
    for (let i = 0; i + 1 < words.length; i += 1) {
      if (SECRET_ASSIGN_PHRASES.has(words[i] + words[i + 1])) return true;
    }
    if (SECRET_ASSIGN_PHRASES.has(segment.replace(/_/g, ""))) return true;
  }
  return false;
}

/**
 * Redact secret-named assignments, keeping the key and the separator.
 *
 * The value is redacted when it is:
 *  - a quoted literal (`"…"`, `'…'`, `` `…` ``) — any non-empty content;
 *  - an unquoted single token of at least 6 chars that is followed by an assignment
 *    terminator (end of line/string, `#`, `;`, `,`, `)`, `]`, `}`, `//`) so prose
 *    like `Secrets: rotate and rotate again` is not touched;
 *  - not a dotted expression (`process.env.PASSWORD`, `config.token`) and not a call
 *    (`getToken()`), so code that merely READS credentials stays readable;
 *  - not a plain mixed-case identifier followed by code punctuation (`const password =
 *    thePassword;`) and not a TypeScript type name after `:` (`password: string`).
 *
 * Unquoted values that are plain lowercase words, all-caps words, digit-bearing tokens
 * (`abcd123456`, `hunter2`) or long opaque strings are redacted.
 */
function redactAssignments(text: string): string {
  return text.replace(
    ASSIGN_RE,
    (
      match: string,
      quote: string,
      key: string,
      sep: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      backtickQuoted: string | undefined,
      bare: string | undefined,
      offset: number,
      whole: string,
    ): string => {
      if (!isSecretAssignmentKey(key)) return match;
      const quoteChar =
        doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : backtickQuoted !== undefined ? "`" : "";
      if (quoteChar) {
        const inner = doubleQuoted ?? singleQuoted ?? backtickQuoted ?? "";
        if (!inner) return match;
        return `${quote}${key}${quote}${sep}${quoteChar}${REDACTED}${quoteChar}`;
      }
      const value = bare ?? "";
      if (value.length < 6) return match;
      const after = whole.slice(offset + match.length);
      // Prose continuation or call/index/member syntax: not a literal assignment value.
      if (!/^(?:\s*(?:$|[\r\n#;,)\]}])|\s+\/\/)/.test(after)) return match;
      // Dotted expressions/names are not literals (URLs with `://` are).
      if (value.includes(".") && !value.includes("://")) return match;
      const pureIdentifier = /^[A-Za-z][A-Za-z0-9]*$/.test(value);
      if (pureIdentifier) {
        // Type annotation (`password: string`, `apiKey: someType;`) — not a value.
        if (sep.trim() === ":" && TS_TYPE_NAMES.has(value.toLowerCase())) return match;
        const hasDigit = /[0-9]/.test(value);
        const allCaps = value === value.toUpperCase();
        if (!hasDigit && !allCaps && value.length < 20) {
          // A code expression/identifier is followed by code punctuation; an env/YAML
          // value sits at end of line. Keep code readable, still redact env values.
          if (/^\s*[;,)}\]]/.test(after)) return match;
        }
      }
      return `${quote}${key}${quote}${sep}${REDACTED}`;
    },
  );
}

/**
 * Redact secret-looking content from sampled text BEFORE it is sent to a model.
 *
 * Patterns, in order (order matters):
 *  1. PEM private-key blocks → `[REDACTED PRIVATE KEY]`; orphaned BEGIN headers + body
 *     → `[REDACTED PRIVATE KEY]`.
 *  2. JWTs (`eyJ….eyJ….…`) → `[REDACTED]`.
 *  3. Vendor tokens: `sk-…` (incl. `sk-proj-`/`sk-ant-`), `ghp_/gho_/ghu_/ghs_`,
 *     `github_pat_`, `AIza…`, `AKIA[0-9A-Z]{16}`, `xox[baprs]-…`, `glpat-…` → `[REDACTED]`.
 *  4. Secret-named assignments (`PASSWORD=`, `API_KEY=`, `CLIENT_SECRET:`,
 *     `DATABASE_URL=`, `AUTH_TOKEN`, `DB_PASSWORD`, `"apiKey":`, `dsn`, …) → value
 *     becomes `[REDACTED]` (quotes preserved). See `redactAssignments`.
 *  5. URL credentials `scheme://user:pass@host` → `scheme://[REDACTED]@host`.
 *  6. `Bearer <token>` → `Bearer [REDACTED]`.
 *
 * Deterministic and idempotent-enough: a second pass over redacted text finds no
 * secrets to match. Prose without values ("Auth flow, token refresh and secret
 * handling are tested") is left untouched, as are code references that only read a
 * credential (`const token = await getToken();`).
 */
export function redactSecrets(text: string): string {
  let out = String(text ?? "");
  if (!out) return out;
  out = out.replace(PEM_BLOCK_RE, REDACTED_KEY);
  out = out.replace(PEM_ORPHAN_RE, REDACTED_KEY);
  out = out.replace(JWT_RE, REDACTED);
  out = out.replace(SK_TOKEN_RE, REDACTED);
  out = out.replace(GITHUB_TOKEN_RE, REDACTED);
  out = out.replace(GOOGLE_API_KEY_RE, REDACTED);
  out = out.replace(AWS_ACCESS_KEY_RE, REDACTED);
  out = out.replace(SLACK_TOKEN_RE, REDACTED);
  out = out.replace(GITLAB_TOKEN_RE, REDACTED);
  out = redactAssignments(out);
  out = out.replace(URL_CREDENTIAL_RE, `$1${REDACTED}@`);
  out = out.replace(BEARER_RE, (_match: string, scheme: string) => `${scheme} ${REDACTED}`);
  return out;
}

/* ------------------------------------------------------------------------- *
 * Vision sample selection
 * ------------------------------------------------------------------------- */

/**
 * Names that mean "icon/decoration", not "this shows the design". Matches directory
 * segments (`icons/`, `logos/`, `thumbnails/`, `qr-codes/`) and file stems
 * (`icon.png`, `site-logo.webp`, `hero-thumb.png`, `avatar_1.png`). Bare names
 * (`favicon.png`, `icon.png`) are covered by allowing `[-_.]` after the stem.
 */
const IMAGE_SKIP_NAME_RE =
  /(^|\/)(?:icons?|logos?|favicons?|sprites?|avatars?|badges?|emoji|thumb(?:nail)?s?|placeholders?|qr[_-]?codes?)(?:[-_.]|\/|$)|[-_.](?:icon|logo|favicon|sprite|avatar|thumbnail|thumb)(?:[-_.]|$)/i;

/** Names that suggest a visual/craft artifact worth showing to the vision pass. */
const IMAGE_VALUE_TERM_RE =
  /(screen|shot|preview|design|hero|cover|mockup|page|site|visual|composition|poster|layout|ui|banner|editorial|artwork|plate|graphic|still)/gi;

/**
 * Directory segments that are containers, not projects. `projects/alpha/...` already
 * separates projects through the first two segments; but
 * `apps and websites/fully made projects/<name>/...` needs the third segment to
 * separate `<name>` projects, otherwise every project lands in one bucket.
 */
const BUCKET_CONTAINER_RE =
  /^(?:fully made projects?|made projects?|projects?|apps?|websites?|sites?|clients?|cases?|works?|work|corpus|baselines?)$/i;

/** Number of image samples allowed per bucket (first 2 path segments, or project). */
const MAX_PER_IMAGE_BUCKET = 2;

/**
 * Bucket for diversity: the first two directory segments, or the first one for a
 * shallow file; a project container (`apps and websites/fully made projects/<name>`)
 * adds one segment so each project is its own bucket. Root files share `(root)`.
 */
function imageBucket(rel: string): string {
  const dirs = normalizeRel(rel).split("/").slice(0, -1);
  if (!dirs.length) return "(root)";
  const take = dirs.length >= 3 && BUCKET_CONTAINER_RE.test(dirs[1]) ? 3 : Math.min(2, dirs.length);
  return dirs.slice(0, take).join("/");
}

function imageSignalCount(lowerPath: string): number {
  const terms = new Set<string>();
  for (const match of lowerPath.matchAll(IMAGE_VALUE_TERM_RE)) {
    terms.add((match[1] || "").toLowerCase());
  }
  return terms.size;
}

function comparePlain(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface BaselineImageCandidate {
  rel: string;
  bytes: number;
}

/**
 * Choose the images worth showing to the visual-evidence survey.
 *
 * Filter: allowed image extension; not junk/secret path; bytes in
 * [MIN_IMAGE_BYTES, MAX_IMAGE_BYTES]; not an icon/logo/favicon/sprite/avatar/badge/
 * thumbnail/placeholder/emoji/QR pattern; not `.min.`.
 *
 * Rank: more distinct visual-signal terms in the path (screen/shot/preview/design/
 * hero/cover/mockup/page/site/visual/composition/poster/layout/ui/banner/editorial/
 * artwork/plate/graphic/still), then shallower path, then larger file, then path name.
 *
 * Diversity: greedy in rank order with at most 2 images per bucket, so one project or
 * directory cannot fill the survey. Deterministic: the result depends only on the set
 * of candidates, not their input order. Never returns more than `limit` items; the
 * default limit is `MAX_IMAGE_SAMPLES` (6), which is what the vision pass uses.
 */
export function pickBaselineImages(
  candidates: BaselineImageCandidate[],
  limit: number = MAX_IMAGE_SAMPLES,
): BaselineImageCandidate[] {
  const cap =
    typeof limit === "number" && Number.isFinite(limit)
      ? Math.max(0, Math.floor(limit))
      : MAX_IMAGE_SAMPLES;
  if (cap === 0 || !Array.isArray(candidates)) return [];

  const seen = new Set<string>();
  const eligible: Array<BaselineImageCandidate & { norm: string; hits: number; depth: number }> = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.rel !== "string" || typeof candidate.bytes !== "number") continue;
    if (!Number.isFinite(candidate.bytes)) continue;
    const norm = normalizeRel(candidate.rel);
    if (!norm || seen.has(norm)) continue;
    if (!SAMPLING_IMAGE_EXT.test(norm)) continue;
    if (isJunkBaselinePath(norm)) continue;
    if (IMAGE_SKIP_NAME_RE.test(norm)) continue;
    if (/\.min\./i.test(norm)) continue;
    if (candidate.bytes < MIN_IMAGE_BYTES || candidate.bytes > MAX_IMAGE_BYTES) continue;
    seen.add(norm);
    eligible.push({
      rel: candidate.rel,
      bytes: candidate.bytes,
      norm,
      hits: imageSignalCount(norm.toLowerCase()),
      depth: Math.max(0, norm.split("/").length - 1),
    });
  }
  if (!eligible.length) return [];

  eligible.sort(
    (a, b) =>
      b.hits - a.hits ||
      a.depth - b.depth ||
      b.bytes - a.bytes ||
      comparePlain(a.rel, b.rel),
  );

  const perBucket = new Map<string, number>();
  const selected: BaselineImageCandidate[] = [];
  for (const item of eligible) {
    if (selected.length >= cap) break;
    const bucket = imageBucket(item.norm);
    const count = perBucket.get(bucket) ?? 0;
    if (count >= MAX_PER_IMAGE_BUCKET) continue;
    perBucket.set(bucket, count + 1);
    selected.push({ rel: item.rel, bytes: item.bytes });
  }
  return selected;
}

/**
 * MIME type for a vision-sampled image path: png → image/png, jpg/jpeg → image/jpeg,
 * webp → image/webp, anything else → null (gif/ico/bmp/avif/svg are not sampled).
 */
export function imageMimeForPath(rel: string): string | null {
  const p = normalizeRel(rel).toLowerCase();
  if (/\.png$/.test(p)) return "image/png";
  if (/\.jpe?g$/.test(p)) return "image/jpeg";
  if (/\.webp$/.test(p)) return "image/webp";
  return null;
}
