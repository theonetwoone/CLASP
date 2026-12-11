// Secret-file policy: which files the harness never reads, and how a secret that
// DOES reach a tool output is neutralised.
//
// Requirement (owner, round 16): CLASP must be able to USE the keys in `.env` /
// `.env.local` without ever showing them, and must not read those files at all.
// Two independent guarantees, because either alone is insufficient:
//
//  1. DENY the read. `.env*` secret-bearing files (plus private keys and cloud
//     credential stores) are refused at the single choke point every file tool
//     already goes through (`assertVisible` in tools/fs.ts), so list_files,
//     read_file/read_files, search_files, edit_file and write_file all refuse
//     them — including search, which otherwise leaks values one match at a time.
//  2. NEUTRALISE the value if it arrives anyway. A secret can reach a tool result
//     without any file tool being involved (a project script that prints its own
//     env, a failing command echoing a key, an error string). This module rewrites
//     any value that came from a secret file before it becomes evidence.
//
// The keys stay USABLE exactly as before: they load into `process.env` through the
// normal configuration path (`envOverrides()` in core/config.ts), which never goes
// through a file tool. Denying the READ does not deny the KEY.

import * as fs from "fs";
import * as path from "path";

/** Template files that are meant to be read: they carry names, not secrets. */
const TEMPLATE_NAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.defaults",
]);

/** Non-env files that hold credentials in every ecosystem this harness touches. */
const SECRET_FILE_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.[^/]+)?$/i, // .env, .env.local, .env.production …
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.htpasswd$/i,
  /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /\.(pem|p12|pfx|key)$/i,
  /(^|\/)credentials(\.json|\.yml|\.yaml)?$/i,
  /(^|\/)service-account[^/]*\.json$/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)\.docker\/config\.json$/i,
];

/** True when this project-relative path is a secret-bearing file. */
export function isSecretPath(relativePath: string): boolean {
  const rel = String(relativePath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!rel) return false;
  const base = (rel.split("/").pop() || "").toLowerCase();
  // Capability and lock files share a prefix with the secret store; they are not
  // secrets and blocking them would break ordinary dependency work.
  if (base.startsWith(".env.") && TEMPLATE_NAMES.has(base)) return false;
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(rel));
}

/** The refusal a file tool returns. Names the reason and the sanctioned route. */
export const SECRET_PATH_REFUSAL =
  "secret file: the values in this file are used by the harness but never read into the model context. " +
  "To use a value, reference it through the environment (the process already has it) or through the " +
  "configured provider settings — do not read the file. For the list of available NAMES without values, " +
  "use project_info's environment section.";

/** The refusal a shell command returns when it names a secret file. */
export const SECRET_COMMAND_REFUSAL =
  "refused: this command names a secret file. Its values are available to the process, so a command can USE " +
  "the environment variable without printing it — but reading the file (cat/type/Get-Content/head/source, a " +
  "redirection, or a glob that reaches it) is refused because the value would land in this conversation. " +
  "project_info lists the available NAMES without values.";

/**
 * Does a shell command name a secret file?
 *
 * `run_command` is a genuine second route to a value: no file tool is involved, so
 * the path check in tools/fs.ts never runs, and the printed value would sit in the
 * transcript. Redaction neutralises what becomes EVIDENCE, but it cannot unshow a
 * value the model has already read — so the read is refused at the source.
 *
 * This catches the ordinary forms (an explicit path, or a glob like `.env*` /
 * `*.pem`). It is deliberately NOT claimed to be exhaustive: an obfuscated read
 * (`python -c "print(open('.env').read())"`) needs a shell parser to catch, and the
 * evidence-boundary redaction remains the backstop for exactly that reason.
 */
export function commandNamesSecretFile(command: string): boolean {
  const text = String(command || "");
  if (!text.trim()) return false;
  const lowered = text.toLowerCase();
  // An `.env` name anywhere: bare (`.env`), qualified (`.env.local`), or with a
  // directory (`config/.env.production`). The match is tested from BOTH its own start
  // and one character later, because a leading-dot match is greedily part of the path
  // separate — `cat .env` must be seen as a `.env` name, not as the directory `cat .`
  // plus a stripped token, which is the bug the classifier check caught.
  for (const match of lowered.matchAll(/[\w./\\-]*\.env(?:\.[\w.-]+)?/g)) {
    for (const candidate of [match[0], match[0].slice(1)]) {
      const cleaned = candidate.replace(/\\/g, "/").replace(/^\.\//, "");
      if (!cleaned) continue;
      if (isSecretPath(cleaned) || isSecretPath(cleaned.split("/").pop() || "")) return true;
    }
  }
  // Credential file types.
  for (const match of lowered.matchAll(/[\w./\\-]+\.(?:pem|p12|pfx|key)\b/g)) {
    if (isSecretPath(match[0].replace(/\\/g, "/"))) return true;
  }
  // Named credential stores in any common form.
  if (/(^|[\s"'=/])(?:\.npmrc|\.pypirc|\.netrc|credentials(?:\.json)?|id_rsa|id_ed25519)\b/.test(lowered)) return true;
  // A glob that would sweep a secret file into a listing or a read.
  if (/(^|[\s"'=/])\.env\*/.test(lowered)) return true;
  if (/(^|[\s"'=/])\*\.(?:pem|p12|pfx|key)\b/.test(lowered)) return true;
  return false;
}

/** Is this a secret file we can read for REDACTION purposes only (never for output)? */
function readableSecretFile(abs: string): boolean {
  try {
    const stat = fs.statSync(abs);
    return stat.isFile() && stat.size > 0 && stat.size < 1_000_000;
  } catch {
    return false;
  }
}

/**
 * The literal values held by the project's secret files, for redaction.
 *
 * Values shorter than `MIN_SECRET_LENGTH` are skipped: redacting a two-character
 * coincidence would corrupt unrelated output, and a real credential is longer.
 */
const MIN_SECRET_LENGTH = 8;

export function secretValuesUnder(root: string, maxFiles = 24): string[] {
  const found = new Set<string>();
  let files = 0;
  const consider = (abs: string): void => {
    if (files >= maxFiles) return;
    if (!isSecretPath(path.relative(root, abs).split(path.sep).join("/"))) return;
    if (!readableSecretFile(abs)) return;
    files += 1;
    let text = "";
    try {
      text = fs.readFileSync(abs, "utf8");
    } catch {
      return;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      // Strip surrounding quotes and an inline comment, then keep the literal.
      let value = match[1].trim();
      const quoted = /^(['"])([\s\S]*)\1\s*(?:#.*)?$/.exec(value);
      value = quoted ? quoted[2] : value.replace(/\s+#.*$/, "").trim();
      if (value.length >= MIN_SECRET_LENGTH) found.add(value);
    }
  };

  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || files >= maxFiles) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files >= maxFiles) return;
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      consider(abs);
    }
  };
  walk(root, 0);
  return [...found].sort((a, b) => b.length - a.length);
}

/**
 * Replace every occurrence of a known secret value with a stable, non-reversible
 * placeholder. The PLACEHOLDER IS THE SAME FOR EVERY OCCURRENCE of one value, so a
 * reader can still correlate the same key across a transcript without learning it.
 */
export function redactSecrets(text: string, values: string[]): string {
  let out = String(text ?? "");
  if (!out || !values.length) return out;
  let index = 0;
  for (const value of values) {
    if (!value) continue;
    if (!out.includes(value)) {
      index += 1;
      continue;
    }
    out = out.split(value).join(`«secret#${index + 1}»`);
    index += 1;
  }
  return out;
}

/** A secret value shown as shape only: never the whole thing, never reversible. */
export function maskSecret(value: string): string {
  const text = String(value ?? "");
  if (!text) return "«empty»";
  if (text.length <= 4) return "«hidden»";
  const head = text.slice(0, Math.min(4, Math.floor(text.length / 4)));
  const tail = text.slice(-2);
  return `${head}…${tail} (${text.length} chars, value hidden)`;
}

/** Project-relative secret files that exist, for the sanctioned names-only report. */
export function listSecretFiles(root: string, maxFiles = 24): Array<{ path: string }> {
  const out: Array<{ path: string }> = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || out.length >= maxFiles) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (isSecretPath(rel)) out.push({ path: rel });
    }
  };
  walk(root, 0);
  return out;
}

/**
 * The NAMES defined by the project's secret files, with no values.
 *
 * Sorted, deduplicated and bounded, so this is safe to place in a prompt: it is a
 * key inventory, not a secret.
 */
export function secretFileKeys(root: string, maxFiles = 24, maxKeys = 64): Array<{ name: string }> {
  const names = new Set<string>();
  for (const file of listSecretFiles(root, maxFiles)) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(root, file.path), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (!match) continue;
      names.add(match[1]);
      if (names.size >= maxKeys) break;
    }
    if (names.size >= maxKeys) break;
  }
  return [...names].sort().map((name) => ({ name }));
}
