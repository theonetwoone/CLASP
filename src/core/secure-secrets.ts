// Per-provider API key vault — OS-encrypted via Electron safeStorage when available.
// File: <claspHome>/provider-secrets.json  (never returned clear by getConfig)

import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { claspHome } from "./paths";
import { desktopRuntime } from "./integrations/clasped";
import type { ProfileProvider } from "./provider-profiles";

export type SecretProvider = ProfileProvider;

interface SecretsFile {
  version: 1;
  /** Map provider → enc:<b64> | plain:<text> */
  keys: Partial<Record<SecretProvider, string>>;
  /** Non-provider secrets (e.g. TTS Gemini override). */
  extra?: Record<string, string>;
}

const SECRET_PROVIDERS: SecretProvider[] = [
  "anthropic",
  "openai",
  "gemini",
  "deepseek",
  "llamacpp",
  "ninfer",
];

function secretsPath(): string {
  return path.join(claspHome(), "provider-secrets.json");
}

function readFile(): SecretsFile {
  try {
    const raw = JSON.parse(fs.readFileSync(secretsPath(), "utf8")) as SecretsFile;
    if (!raw || typeof raw !== "object" || !raw.keys || typeof raw.keys !== "object" || Array.isArray(raw.keys)) throw new Error("invalid vault schema");
    return {
      version: 1,
      keys: raw.keys && typeof raw.keys === "object" ? raw.keys : {},
      extra: raw.extra && typeof raw.extra === "object" ? raw.extra : {},
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, keys: {}, extra: {} };
    throw new Error(`Credential vault needs repair; original file preserved: ${secretsPath()}`);
  }
}

function writeFile(data: SecretsFile): void {
  const dir = claspHome();
  fs.mkdirSync(dir, { recursive: true });
  const file = secretsPath();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* windows */
  }
}

type SafeStorageLike = {
  isEncryptionAvailable: () => boolean;
  encryptString: (s: string) => Buffer;
  decryptString: (b: Buffer) => string;
};

function trySafeStorage(): SafeStorageLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as { safeStorage?: SafeStorageLike };
    if (electron?.safeStorage?.isEncryptionAvailable?.()) {
      return electron.safeStorage;
    }
  } catch {
    /* CLI / smoke — no Electron */
  }
  return null;
}

export function encryptSecret(plain: string): string {
  const text = String(plain || "");
  if (!text) return "";
  const ss = trySafeStorage();
  if (ss) {
    try {
      const buf = ss.encryptString(text);
      return `enc:${buf.toString("base64")}`;
    } catch {
      /* fall through */
    }
  }
  return `plain:${text}`;
}

export function decryptSecret(stored: string | undefined): string | undefined {
  const s = String(stored || "");
  if (!s) return undefined;
  if (s.startsWith("enc:")) {
    const ss = trySafeStorage();
    if (!ss) return undefined;
    try {
      return ss.decryptString(Buffer.from(s.slice(4), "base64"));
    } catch {
      return undefined;
    }
  }
  if (s.startsWith("plain:")) return s.slice(6) || undefined;
  return s;
}

function asSecretProvider(name: string): SecretProvider | null {
  const n = String(name || "").toLowerCase() as SecretProvider;
  return SECRET_PROVIDERS.includes(n) ? n : null;
}

export function getProviderApiKey(provider: string): string | undefined {
  const name = asSecretProvider(provider);
  if (!name) return undefined;
  if (name === "llamacpp") return "llamacpp";
  const file = readFile();
  return decryptSecret(file.keys[name]);
}

/** These values belong to one local runtime process, never to an API provider. */
export function isRuntimeCredential(value: unknown): boolean {
  const key = String(value ?? "").trim();
  return key === "clasp-local" || (!!key && (key === process.env.CLASP_RUNTIME_SESSION || key === desktopRuntime()?.session));
}

export function setProviderApiKey(provider: string, apiKey: string | undefined): void {
  if (isRuntimeCredential(apiKey)) return;
  const name = asSecretProvider(provider);
  if (!name || name === "llamacpp") return;
  const file = readFile();
  const key = String(apiKey || "").trim();
  if (!key || key === "••••••••") {
    return;
  }
  file.keys[name] = encryptSecret(key);
  writeFile(file);
}

export function clearProviderApiKey(provider: string): void {
  const name = asSecretProvider(provider);
  if (!name || name === "llamacpp") return;
  const file = readFile();
  if (file.keys[name]) {
    delete file.keys[name];
    writeFile(file);
  }
}

export function hasProviderApiKey(provider: string): boolean {
  if (String(provider).toLowerCase() === "llamacpp") return true;
  const name = asSecretProvider(provider);
  if (!name) return false;
  // Presence in the vault file counts — UI must not say "not set" when a blob
  // exists even if decrypt momentarily fails.
  return !!readFile().keys[name];
}

/** Extra named secrets (TTS override, etc.) — encrypted like provider keys. */
export function getExtraSecret(name: string): string | undefined {
  const key = String(name || "").trim();
  if (!key) return undefined;
  const file = readFile();
  return decryptSecret(file.extra?.[key]);
}

// ---------------------------------------------------------------------------
// Hugging Face token — a download credential, never a config field
// ---------------------------------------------------------------------------

/**
 * Non-provider secret slot for the Hugging Face token.
 *
 * WHY THIS IS STRICTER THAN setExtraSecret: `encryptSecret` falls back to
 * `plain:<token>` when Electron safeStorage is unavailable (CLI/smoke). That is
 * acceptable for a provider key entered in a desktop app, but the HF token is
 * the credential a gated 20 GB download depends on, and the requirement here is
 * "no plaintext token storage" — so this path refuses to write at all rather
 * than persist a readable token. `getHfToken` is internal: engine-session hands
 * the raw value only to the HTTPS download layer. The public RPC surface
 * (getHfTokenStatus / saveHfToken / clearHfToken) reports CONFIGURED STATE only.
 */
const HF_TOKEN_SECRET = "hf:token";

function strictEncrypted(value: string, label: string): string {
  const encrypted = encryptSecret(value);
  if (!encrypted.startsWith("enc:")) {
    throw new Error(`${label} was not saved: OS-encrypted storage is unavailable on this machine`);
  }
  return encrypted;
}

/** Raw token for the download layer only. Never return this to a renderer. */
export function getHfToken(): string | undefined {
  try {
    return decryptSecret(readFile().extra?.[HF_TOKEN_SECRET]);
  } catch {
    return undefined;
  }
}

export function hfTokenConfigured(): boolean {
  try {
    return !!readFile().extra?.[HF_TOKEN_SECRET];
  } catch {
    return false;
  }
}

export type HfTokenVaultState = "missing" | "ready" | "unavailable";

export function hfTokenState(): HfTokenVaultState {
  try {
    const stored = readFile().extra?.[HF_TOKEN_SECRET];
    if (!stored) return "missing";
    return decryptSecret(stored) ? "ready" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/** Store the HF token encrypted. Throws (and writes nothing) when encryption is unavailable. */
export function setHfToken(token: string | undefined): void {
  const value = String(token || "").trim();
  if (!value || value === "••••••••") return;
  const file = readFile();
  if (!file.extra) file.extra = {};
  file.extra[HF_TOKEN_SECRET] = strictEncrypted(value, "Hugging Face token");
  writeFile(file);
}

export function clearHfToken(): void {
  try {
    const file = readFile();
    if (file.extra?.[HF_TOKEN_SECRET]) {
      delete file.extra[HF_TOKEN_SECRET];
      writeFile(file);
    }
  } catch {
    /* a corrupt vault must not crash token clearing; surfaced by hfTokenState */
  }
}

/**
 * One-way migration of a legacy plaintext token into the vault.
 * Returns false (without throwing) when the vault cannot encrypt, so the caller
 * can keep the token in memory for this session and retry on a later load.
 */
export function migrateLegacyHfToken(token: string | undefined): boolean {
  const value = String(token || "").trim();
  if (!value || value === "••••••••") return false;
  try {
    setHfToken(value);
    return true;
  } catch {
    return false;
  }
}


/** Explicit desktop credentials never fall back to plaintext. */
export function saveDesktopSecret(value: string): string {
  if (!value || value.length > 65_536) throw new Error("desktop secret must contain 1–65536 characters");
  const encrypted = encryptSecret(value);
  if (!encrypted.startsWith("enc:")) throw new Error("OS-encrypted storage unavailable; desktop secret was not saved");
  const ref = `desktop:${randomUUID()}`, file = readFile();
  file.extra ||= {}; file.extra[ref] = encrypted; writeFile(file);
  return ref;
}

/** OAuth and integration credentials must never use the legacy plaintext fallback. */
export function setEncryptedExtraSecret(name: string, value: string): void {
  if (!name.startsWith("mcp:")) throw new Error("invalid managed credential namespace");
  const encrypted = encryptSecret(value);
  if (!encrypted.startsWith("enc:")) throw new Error("OS-encrypted vault unavailable; credential was not persisted");
  const file = readFile(); file.extra ||= {}; file.extra[name] = encrypted; writeFile(file);
}

export function setExtraSecret(name: string, value: string | undefined): void {
  const key = String(name || "").trim();
  if (!key) return;
  const file = readFile();
  if (!file.extra) file.extra = {};
  const v = String(value || "").trim();
  if (!v || v === "••••••••") {
    delete file.extra[key];
  } else {
    file.extra[key] = encryptSecret(v);
  }
  writeFile(file);
}

export function clearExtraSecret(name: string): void {
  const key = String(name || "").trim();
  if (!key) return;
  const file = readFile();
  if (file.extra?.[key]) {
    delete file.extra[key];
    writeFile(file);
  }
}

export function hasExtraSecret(name: string): boolean {
  const key = String(name || "").trim();
  if (!key) return false;
  return !!readFile().extra?.[key];
}

/** Which providers have a stored key (never returns the key itself). */
export function providerApiKeyFlags(): Partial<Record<SecretProvider, boolean>> {
  const file = readFile();
  const out: Partial<Record<SecretProvider, boolean>> = {};
  for (const name of SECRET_PROVIDERS) {
    if (name === "llamacpp") {
      out[name] = true;
      continue;
    }
    out[name] = !!file.keys[name];
  }
  return out;
}

/** Presence and usability differ: preserve an unreadable encrypted blob, but
 * make the need to re-enter it visible instead of reporting a working key. */
export function providerApiKeyStates(): Partial<Record<SecretProvider, "missing" | "ready" | "unavailable">> {
  const file = readFile();
  return Object.fromEntries(SECRET_PROVIDERS.map(name => [name,
    name === "llamacpp" ? "ready" : !file.keys[name] ? "missing" : decryptSecret(file.keys[name]) ? "ready" : "unavailable",
  ])) as Partial<Record<SecretProvider, "missing" | "ready" | "unavailable">>;
}

/**
 * Prefer vault key; if config still has plaintext, migrate into vault.
 * Returns the resolved apiKey for the active provider (in-memory only).
 */
export function resolveAndMigrateApiKey(
  provider: string,
  configApiKey: string | undefined,
): string | undefined {
  const name = asSecretProvider(provider);
  if (!name) return configApiKey;
  if (name === "llamacpp") return "llamacpp";

  const vault = getProviderApiKey(name);
  const fromConfig = String(configApiKey || "").trim();
  if (fromConfig && fromConfig !== "••••••••" && fromConfig !== "llamacpp" && !isRuntimeCredential(fromConfig)) {
    if (!vault || vault !== fromConfig) {
      setProviderApiKey(name, fromConfig);
    }
    return fromConfig;
  }
  return vault || undefined;
}
