// Configuration: global ~/.clasp/config.json deep-merged with per-project
// .clasp/config.json, then CLASP_PROVIDER_* environment overrides on top.
// Precedence (low → high): defaults < global < project < env.

import * as fs from "fs";
import * as path from "path";

import { claspHome } from "./paths";
import { desktopRuntime } from "./integrations/clasped";
import {
  normalizeToolAccessLevel,
  normalizeToolPolicy,
  ToolAccessLevel,
  ToolPolicy,
  DEFAULT_TOOL_POLICY,
} from "./tools/policy";
import {
  BrainJudgmentMode,
  normalizeBrainJudgment,
} from "./agent/brain-judgment";
import {
  DEFAULT_TOKEN_BUDGETS,
  normalizeTokenBudgets,
  TokenBudgetSettings,
} from "./context/token-budgets";
import type { InstaticConfig } from "./integrations/instatic/types";
import type { LlamaCppConfig } from "./integrations/llamacpp/types";
import { normalizeNinferConfig, type NinferConfig } from "./integrations/ninfer";
import {
  normalizeProviderProfiles,
  profileFor,
  type ProviderProfiles,
} from "./provider-profiles";
import { getProviderApiKey, migrateLegacyHfToken, resolveAndMigrateApiKey, isRuntimeCredential } from "./secure-secrets";
import {
  DEFAULT_REASONING_CONFIG,
  EmbeddingConfigSchema,
  normalizeReasoningConfig,
  type EmbeddingConfig,
  type ReasoningConfig,
} from "./kernel/contracts";

export type ProviderName = "anthropic" | "openai" | "gemini" | "deepseek" | "llamacpp" | "ninfer" | "mock";
export type ToolMode = "native" | "text" | "auto";
/** Soft research bias — not a fixed phase. auto=judge; eager=prefer probing; off=minimal. */
export type ResearchStance = "auto" | "eager" | "deep" | "off";
/** Deep-fetch gate: ungated = current free fetch; gated = only approved research sources (+ config allowlist). */
export type ResearchGate = "gated" | "ungated";
/** Post-run learning: pending-only proposals; never mutates approved memory. */
export type SelfImproveMode = "auto" | "on" | "off";
export type { BrainJudgmentMode };
export type { ToolAccessLevel, ToolPolicy };

/**
 * Managed llama.cpp base URLs must not stick when the user switches to Gemini/Anthropic.
 * OpenAI may keep localhost (LM Studio). Cloud providers never use 127.0.0.1.
 */
export function isLocalLoopbackBaseUrl(url: string | undefined | null): boolean {
  const u = String(url || "").trim().toLowerCase();
  if (!u) return false;
  try {
    const parsed = new URL(u.includes("://") ? u : `http://${u}`);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1"
    );
  } catch {
    return /127\.0\.0\.1|localhost/i.test(u);
  }
}

/**
 * Drop cross-provider leaks (llama localhost on Gemini, placeholder apiKey, etc.).
 * Call on load and before makeProvider.
 * Frontier cloud temperature follows the provider default. Legacy
 * thinking/effort fields are normalized here, then derived from ReasoningConfig.
 */
export function sanitizeProviderConfig(raw: ProviderConfig): ProviderConfig {
  const p: ProviderConfig = { ...raw };
  const name = String(p.provider || "").toLowerCase() as ProviderName;
  p.provider = name;

  if (name === "gemini" || name === "anthropic" || name === "deepseek") {
    if (isLocalLoopbackBaseUrl(p.baseUrl)) delete p.baseUrl;
    if (p.apiKey === "llamacpp") delete p.apiKey;
  }
  if (name === "openai") {
    if (p.apiKey === "llamacpp" && !isLocalLoopbackBaseUrl(p.baseUrl)) delete p.apiKey;
  }
  if (name === "llamacpp") {
    // Managed — factory fills baseUrl from llama config if missing.
    if (!p.apiKey) p.apiKey = "llamacpp";
  }
  if (name === "ninfer") {
    // Local OpenAI-compatible boost server. It needs no API key and its
    // context is the server's --max-context, not a managed llama contextSize.
    if (!String(p.baseUrl || "").trim()) p.baseUrl = "http://127.0.0.1:8090/v1";
    if (!String(p.model || "").trim()) p.model = "qwen4-35b-a3b";
    if (!(Number(p.contextWindow) > 0)) p.contextWindow = 204800;
    p.apiKey = "ninfer";
  }
  if (name !== "llamacpp" && p.apiKey === "llamacpp") delete p.apiKey;

  if (name === "anthropic" || name === "openai" || name === "gemini" || name === "deepseek") {
    // Frontier APIs are calibrated around their native sampling default.
    // Migrate legacy CLASP 0/0.1/0.2 values instead of allowing old helper
    // settings to poison every later run. Provider adapters decide whether
    // the native representation is an explicit 1.0 or an omitted field.
    p.temperature = 1.0;
    const effort = String(p.reasoningEffort || "").toLowerCase();
    if (
      effort !== "minimal" &&
      effort !== "low" &&
      effort !== "medium" &&
      effort !== "high"
    ) {
      delete p.reasoningEffort;
    } else {
      p.reasoningEffort = effort as ProviderConfig["reasoningEffort"];
    }
    if (p.thinking != null) p.thinking = !!p.thinking;
  }

  return p;
}

export interface ProviderConfig {
  provider: ProviderName;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  contextWindow?: number;
  vision?: boolean;
  /**
   * When true, omit max_tokens / exotic sampling and let the API decide those.
   * Frontier models still send temperature (provider default 1.0) + thinking/effort knobs.
   * Most useful for local OpenAI-compatible servers.
   */
  useServerDefaults?: boolean;
  /** native = API tool calling, text = render tools into the prompt and parse
   *  the reply, auto = try native, fall back to text on tool-related 4xx. */
  toolMode?: ToolMode;
  /** Sampling temperature. Frontier default follows the provider (1.0). */
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  /** e.g. Qwen3 `{ enable_thinking: false }` for llama-server jinja. */
  chatTemplateKwargs?: Record<string, unknown>;
  /**
   * Legacy migration/output field. Runtime authority is ClaspConfig.reasoning.
   */
  thinking?: boolean;
  /** Legacy adapter compatibility field derived from ClaspConfig.reasoning. */
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
}

export interface ClaspConfig {
  provider: ProviderConfig;
  /** Canonical deliberation control shared by every provider and run surface. */
  reasoning: ReasoningConfig;
  /** One application-wide local or hosted semantic retrieval model selection. */
  embedding: EmbeddingConfig;
  /** Check GitHub Releases for a newer installer at startup; user-toggleable. */
  autoUpdateCheck?: boolean;
  /**
   * Optional independent model used only for the fresh no-tools completion
   * audit. Empty model = use the run provider in a fresh context.
   */
  taskAuditProvider?: ProviderConfig;
  /**
   * Optional alternate provider/model used ONLY when RUN → PLAN MODE is on.
   * Empty model = fall back to main provider. Api key/baseUrl inherit from main when omitted.
   */
  planProvider?: ProviderConfig;
  /**
   * Optional Capsule Architect provider for ingest compile (GRASP).
   * When unset, the run model edits from the richer INGEST BRIEF.
   * When set (e.g. local Qwen 35B), hosts may route ingest distillation here.
   */
  architectProvider?: ProviderConfig;
/**
 * Optional peel-calibration JUDGE provider (blind semantic scorer).
 * Receiver under test always uses the main SETUP provider.
 * Empty model = judge uses the same provider as the receiver.
 */
  peelJudgeProvider?: ProviderConfig;
  /**
   * Calibrated peel serving mode (2.4). Replaces/extends receiverPeelEnabled:
   * "off" = stock dose depth; "shadow" = serve uncapped but log what the cap
   * WOULD have been into the context_receipt (A/B evidence before promotion);
   * "live" = apply receiver_profile through_band caps. Migration: boolean
   * receiverPeelEnabled true→"live", false→"off"; unset → "shadow" (new default).
   */
  receiverPeelMode?: "off" | "shadow" | "live";
  /**
   * Legacy boolean form of receiverPeelMode (kept for older configs/UI).
   * true → "live", false → "off" when receiverPeelMode is unset.
   */
  receiverPeelEnabled?: boolean;
  /** Optional host allowlist for the fetch_url tool (empty = all hosts). */
  fetchAllowlist?: string[];
  /** Default iteration budget for the agent loop. */
  maxIterations?: number;
  /**
   * Default cumulative run token budget (prompt+completion summed across turns).
   * 0 = no cap. Distinct from per-call max_tokens / context window.
   */
  maxRunTokens?: number;
  /** Absolute path to an expectations/baseline corpus (read-only for the agent).
   *  For a git baseline this holds the effective local corpus path: the shallow clone
   *  (plus selected subfolder) under ~/.clasp/baseline-cache — so every existing
   *  consumer (compiler expectations, baseline_* tools, distill, estimates) reads it
   *  like a folder. */
  baselineDir?: string;
  /**
   * Where the baseline corpus comes from: a local folder (default) or a git repository
   * (the user's own or someone else's public repo). When "git", the repo is shallow-cloned
   * cached under ~/.clasp/baseline-cache and baselineDir points at the clone (or its subfolder).
   */
  baselineSource?: "local" | "git";
  /** Git repository URL for the baseline corpus (https/ssh/file URL, owner/repo, or git@host:owner/repo). */
  baselineGitUrl?: string;
  /** Optional branch, tag or commit for the git baseline ("" = remote default branch). */
  baselineGitRef?: string;
  /** Optional subfolder inside the git repo to use as the corpus root. */
  baselineGitSubdir?: string;
  /**
   * Soft research bias for runs (overridable per RUN).
   * auto = model judges when to probe; eager = prefer research when unsure; off = no bias block.
   */
  researchStance?: ResearchStance;
  /** @deprecated Read compatibility only. The universal task loop is always active. */
  adaptiveTaskLoop?: boolean;
  /**
   * Closed-learning review after completed non-trivial runs.
   * auto = review evidenced work; on = also review small runs; off = no review.
   * Reviews create pending micro amendments / macro spines only.
   */
  selfImproveMode?: SelfImproveMode;
  /**
   * Deep-fetch gate for web research.
   * ungated = fetch any host (subject to fetchAllowlist if set).
   * gated = only approved research sources (+ fetchAllowlist hosts).
   */
  researchGate?: ResearchGate;
  /**
   * Intent clarify before tools (overridable per RUN).
   * auto = when messy/attachments; on = always; off = regex only.
   */
  intentClarify?: "auto" | "on" | "off";
  /**
   * When true, approving a memory asks the live model once whether the capsule
   * is actually usable. Requires a configured AI provider.
   */
  probeOnPromote?: boolean;
  /**
   * Optional reminder for the multi-select mechanical integrity pass. The
   * pass never chooses roles/coalition edges; auto is quiet because the
   * compound reconstruction pipeline already performs automatic integrity.
   */
  ingestSanitizeRecommend?: "auto" | "on" | "off";
  /**
   * When false (default), finish(coveragePartialAck) is refused on ingest asks
   * until coverage is COMPLETE, unless the user asked for a survey/sample or
   * explicitly accepts a named unavailable gap.
   */
  ingestAllowEarlyPartialAck?: boolean;
  /**
   * Craft taste, STANDARD/lesson/memory quality, and field re-rank (overridable per RUN).
   * auto|on = cheap model judge owns verdict when parse succeeds; off = heuristics only.
   */
  brainJudgment?: BrainJudgmentMode;
  /**
   * Ceiling for which tools CLASP may call. Dangerous tools still need
   * per-call approval. Custom tools require level "full" + SETUP approve.
   */
  toolPolicy?: ToolPolicy;
  /**
   * Adjustable token / coverage budgets for DISTILL STANDARD and research capsuling.
   * 0 on distill fields = auto from corpus scale. See token-budgets.ts.
   */
  tokenBudgets?: TokenBudgetSettings;
  /**
   * Optional GitHub/GitLab (or compatible) personal access token for private
   * skill_import / git clones. Never returned in clear by getConfig.
   */
  gitToken?: string;
  /**
   * When true, npm/pip/npx skills package installs skip the approval prompt.
   * Installs still rewrite into the project (.venv / node_modules) — never global.
   */
  autoApprovePackageInstalls?: boolean;
  /**
   * Schema rev for deliberation defaults. &lt;1 → promote frontier thinking ON once.
   */
  thinkingDefaultsRev?: number;
  /**
   * Optional Instatic CMS capability (opt-in). Its pinned runtime is installed and
   * owned under CLASP_HOME/integrations; workspaces receive references only.
   */
  instatic?: InstaticConfig;
  /**
   * Managed llama.cpp settings (used when provider.provider === "llamacpp").
   * Framework-owned binaries/models live under CLASP_HOME/integrations;
   * explicit user-owned model paths remain readable but are never installed into.
   */
  llama?: LlamaCppConfig;
  /** Optional local NInfer boost server (separate port, .ninfer packs). */
  ninfer?: NinferConfig;
  /**
   * LEGACY READ-ONLY field. The Hugging Face token now lives in the OS-encrypted
   * secret vault; `loadConfig` migrates any plaintext value found here (or in
   * `llama.hfToken`) into the vault and scrubs the config files. Never write this
   * field — `stripProviderApiKeys` removes it from every persisted patch.
   */
  hfToken?: string;
  /**
   * Per-provider SETUP prefs (base URL + recent models). API keys are NOT here —
   * they live in the encrypted provider-secrets vault under claspHome.
   */
  providerProfiles?: ProviderProfiles;
  /**
   * When true, CLASP hosts a localhost MCP bridge so other agents/IDEs can use
   * memory, research, ingest, skills, and curated tools for this project.
   */
  mcpServerEnabled?: boolean;
  /** Local MCP HTTP port (default 7878). Bound to 127.0.0.1 only. */
  mcpServerPort?: number;
  /** Desktop quick-assistant compact HUD (does not start MCP). */
  assistantModeEnabled?: boolean;
  /**
   * Hidden developer-only system-control settings. Both default off. The
   * per-run ELEVATED CONTROL toggle is only offered after elevatedControl is
   * enabled here; allowElevatedShell additionally exposes the arbitrary UAC
   * shell tool (never on by default).
   */
  developer?: {
    elevatedControl?: boolean;
    allowElevatedShell?: boolean;
  };
  /** TTS engine for assistant speak-on-done. UI offers native|gemini; local is hidden. */
  ttsEngine?: "native" | "gemini" | "local";
  ttsSpeakOnDone?: boolean;
  /** Prebuilt Gemini TTS voice name (e.g. Kore). */
  ttsGeminiVoice?: string;
  /** Gemini TTS model id (default gemini-3.1-flash-tts-preview). */
  ttsGeminiModel?: string;
  /** Native speechSynthesis voice URI / name. */
  ttsNativeVoice?: string;
  /**
   * Playback speed for assistant TTS (native utterance.rate + Gemini audio rate).
   * 1 = normal; typical range 0.5–2.
   */
  ttsRate?: number;
  /** Reserved for local TTS stub (hidden). */
  ttsLocalPort?: number;
}

export const DEFAULT_CONFIG: ClaspConfig = {
  provider: {
    provider: "anthropic",
    model: "",
    contextWindow: 32768,
    temperature: 1.0,
    useServerDefaults: false,
    thinking: true,
    reasoningEffort: "medium",
  },
  reasoning: { ...DEFAULT_REASONING_CONFIG },
  embedding: { mode: "auto" },
  fetchAllowlist: [],
  maxIterations: 60,
  maxRunTokens: 0,
  baselineSource: "local",
  researchStance: "auto",
  adaptiveTaskLoop: true,
  selfImproveMode: "auto",
  researchGate: "ungated",
  intentClarify: "auto",
  // Approved capsules steer later runs, so prove Cue/Grasp/Enact can actually
  // reconstruct before promotion. Operators can opt out explicitly.
  probeOnPromote: true,
  ingestSanitizeRecommend: "auto",
  ingestAllowEarlyPartialAck: false,
  brainJudgment: "auto",
  // receiverPeelEnabled / receiverPeelMode deliberately ABSENT from defaults:
  // normalizeReceiverPeelMode migrates explicit booleans (true→live, false→off)
  // and defaults keyless configs to "shadow" (protocol item 23).
  toolPolicy: { ...DEFAULT_TOOL_POLICY },
  tokenBudgets: { ...DEFAULT_TOKEN_BUDGETS },
  autoApprovePackageInstalls: false,
  /** Bumped when we change deliberation defaults (thinking on). */
  thinkingDefaultsRev: 1,
  mcpServerEnabled: false,
  mcpServerPort: 7878,
  assistantModeEnabled: false,
  ttsEngine: "native",
  ttsSpeakOnDone: false,
  ttsGeminiVoice: "Kore",
  ttsGeminiModel: "gemini-3.1-flash-tts-preview",
  ttsRate: 1,
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Recursive merge; plain objects merge, everything else is replaced. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : (override as T));
  }
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

function readJsonFile(file: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return {}; // Missing or malformed config is not fatal — defaults win.
  }
}

function envOverrides(): Record<string, unknown> {
  const e = process.env;
  const provider: Record<string, unknown> = {};
  if (e.CLASP_PROVIDER_PROVIDER) provider.provider = e.CLASP_PROVIDER_PROVIDER;
  if (e.CLASP_PROVIDER_MODEL) provider.model = e.CLASP_PROVIDER_MODEL;
  if (e.CLASP_PROVIDER_API_KEY) provider.apiKey = e.CLASP_PROVIDER_API_KEY;
  if (e.CLASP_PROVIDER_BASE_URL) provider.baseUrl = e.CLASP_PROVIDER_BASE_URL;
  if (e.CLASP_PROVIDER_CONTEXT_WINDOW) {
    const n = Number(e.CLASP_PROVIDER_CONTEXT_WINDOW);
    if (Number.isFinite(n) && n > 0) provider.contextWindow = n;
  }
  if (e.CLASP_PROVIDER_VISION) provider.vision = /^(1|true|yes)$/i.test(e.CLASP_PROVIDER_VISION);
  if (e.CLASP_PROVIDER_USE_SERVER_DEFAULTS) {
    provider.useServerDefaults = /^(1|true|yes)$/i.test(e.CLASP_PROVIDER_USE_SERVER_DEFAULTS);
  }
  if (e.CLASP_PROVIDER_TOOL_MODE) provider.toolMode = e.CLASP_PROVIDER_TOOL_MODE;
  const out: Record<string, unknown> = {};
  if (Object.keys(provider).length) out.provider = provider;
  const taskAuditProvider: Record<string, unknown> = {};
  if (e.CLASP_TASK_AUDIT_PROVIDER) taskAuditProvider.provider = e.CLASP_TASK_AUDIT_PROVIDER;
  if (e.CLASP_TASK_AUDIT_MODEL) taskAuditProvider.model = e.CLASP_TASK_AUDIT_MODEL;
  if (e.CLASP_TASK_AUDIT_BASE_URL) taskAuditProvider.baseUrl = e.CLASP_TASK_AUDIT_BASE_URL;
  if (Object.keys(taskAuditProvider).length) out.taskAuditProvider = taskAuditProvider;
  if (e.CLASP_BASELINE_DIR) out.baselineDir = e.CLASP_BASELINE_DIR;
  if (e.CLASP_RESEARCH_STANCE) {
    const s = e.CLASP_RESEARCH_STANCE.trim().toLowerCase();
    if (s === "auto" || s === "eager" || s === "deep" || s === "off") out.researchStance = s;
  }
  if (e.CLASP_SELF_IMPROVE_MODE) {
    const s = e.CLASP_SELF_IMPROVE_MODE.trim().toLowerCase();
    if (s === "auto" || s === "on" || s === "off") out.selfImproveMode = s;
  }
  if (e.CLASP_RESEARCH_GATE) {
    const s = e.CLASP_RESEARCH_GATE.trim().toLowerCase();
    if (s === "gated" || s === "ungated") out.researchGate = s;
  }
  if (e.CLASP_INTENT_CLARIFY) {
    const s = e.CLASP_INTENT_CLARIFY.trim().toLowerCase();
    if (s === "auto" || s === "on" || s === "off") out.intentClarify = s;
  }
  if (e.CLASP_PROBE_ON_PROMOTE) {
    out.probeOnPromote = /^(1|true|yes)$/i.test(e.CLASP_PROBE_ON_PROMOTE);
  }
  if (e.CLASP_BRAIN_JUDGMENT) {
    out.brainJudgment = normalizeBrainJudgment(e.CLASP_BRAIN_JUDGMENT);
  }
  if (e.CLASP_TOOL_ACCESS) {
    out.toolPolicy = { level: normalizeToolAccessLevel(e.CLASP_TOOL_ACCESS) };
  }
  if (e.CLASP_GIT_TOKEN) out.gitToken = e.CLASP_GIT_TOKEN;
  if (e.CLASP_AUTO_APPROVE_INSTALLS) {
    out.autoApprovePackageInstalls = /^(1|true|yes)$/i.test(e.CLASP_AUTO_APPROVE_INSTALLS);
  }
  if (e.CLASP_REASONING_LEVEL || e.CLASP_REASONING_GUIDANCE) {
    out.reasoning = {
      level: e.CLASP_REASONING_LEVEL,
      guidance: e.CLASP_REASONING_GUIDANCE || "",
    };
  }
  return out;
}

export function globalConfigPath(): string {
  // Respect CLASP_HOME so smokes/tests stay hermetic.
  return path.join(claspHome(), "config.json");
}

/**
 * Secrets live in the encrypted vault — never in config.json.
 *
 * Provider API keys are scrubbed from the five provider blocks. The Hugging Face
 * token is scrubbed from BOTH places older builds could have written it: the
 * top-level `hfToken` and `llama.hfToken`. This runs on every config write, so a
 * future caller cannot reintroduce a plaintext token even by passing one in a
 * patch; `loadConfig` migrates any token already on disk into the vault.
 */
function stripProviderApiKeys(obj: Record<string, unknown>): boolean {
  let changed = false;
  const scrub = (key: string) => {
    const block = obj[key];
    if (!block || typeof block !== "object") return;
    const p = block as Record<string, unknown>;
    if ("apiKey" in p) {
      delete p.apiKey;
      changed = true;
    }
  };
  scrub("provider");
  scrub("taskAuditProvider");
  scrub("planProvider");
  scrub("architectProvider");
  scrub("peelJudgeProvider");
  const scrubHfToken = (block: object | undefined): void => {
    if (!block) return;
    const record = block as Record<string, unknown>;
    if ("hfToken" in record) {
      delete record.hfToken;
      changed = true;
    }
  };
  scrubHfToken(obj);
  scrubHfToken(obj.llama as object | undefined);
  return changed;
}

export const RUNTIME_ENDPOINT = "http://127.0.0.1:18084/v1";
export const RUNTIME_TEMPORARY_NOTICE =
  "Clasped is temporary. Restore the saved provider from Models before editing its connection.";

export function activeRuntimeProfile(): string | undefined {
  return desktopRuntime()?.id || (process.env.CLASP_RUNTIME_SESSION ? process.env.CLASP_RUNTIME_PROFILE || undefined : undefined);
}

/** Partial forms can lose the endpoint or change the model independently. Neither
 * value should enter a hosted provider profile or be sent to a different server. */
export function usesRuntimeConnection(p?: Partial<ProviderConfig> | null): boolean {
  if (!p) return false;
  if (isRuntimeCredential(p.apiKey)) return true;
  const profile = activeRuntimeProfile();
  if (p.provider && String(p.provider).trim().toLowerCase() !== "openai") return false;
  if (profile && String(p.model || "").trim() === profile) return true;
  try {
    const url = new URL(String(p.baseUrl || ""));
    return url.port === "18084" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch { return false; }
}

export function assertPersistableProvider(p?: Partial<ProviderConfig> | null): void {
  if (usesRuntimeConnection(p)) throw new Error(RUNTIME_TEMPORARY_NOTICE);
}

function writeConfigFile(file: string, patch: Partial<ClaspConfig>): void {
  // A full settings snapshot may contain the local overlay alongside unrelated
  // edits. Persist those edits while keeping both saved providers untouched.
  const safe: Partial<ClaspConfig> & { runtimeProfile?: string } = { ...patch };
  delete safe.runtimeProfile; // transient getConfig() presentation metadata
  for (const role of ["provider", "planProvider", "taskAuditProvider", "architectProvider", "peelJudgeProvider"] as const) {
    if (usesRuntimeConnection(safe[role])) delete safe[role];
  }
  const openai = safe.providerProfiles?.openai;
  const runtime = activeRuntimeProfile();
  if (openai && runtime && (usesRuntimeConnection({ model: openai.lastModel, baseUrl: openai.baseUrl }) ||
      openai.recentModels?.includes(runtime) || openai.availableModels?.includes(runtime))) {
    safe.providerProfiles = { ...safe.providerProfiles };
    delete safe.providerProfiles.openai;
    if (!Object.keys(safe.providerProfiles).length) delete safe.providerProfiles;
  }
  if (Object.keys(patch).length && !Object.keys(safe).length) return;
  patch = safe;
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    // Missing/malformed — start fresh.
  }
  const merged = deepMerge(existing, patch as Record<string, unknown>) as Record<string, unknown>;
  // Allow clearing baselineDir with empty string / undefined.
  if ("baselineDir" in patch && !patch.baselineDir) delete merged.baselineDir;
  // Same for the git baseline fields: an empty string in the patch means "unset".
  for (const key of ["baselineGitUrl", "baselineGitRef", "baselineGitSubdir"] as const) {
    if (key in patch && !patch[key]) delete merged[key];
  }
  // A llama run preset replaces the optional sampling slice. A thinking
  // preset can intentionally omit a penalty used by its no-think sibling
  // (for example Qwen presence_penalty=1.5). Treat an explicitly-present
  // undefined llama key as a deletion; absent keys still retain old values.
  const llamaPatch = (patch as Record<string, unknown>).llama;
  const mergedLlama = merged.llama;
  if (isPlainObject(llamaPatch) && isPlainObject(mergedLlama)) {
    for (const [key, value] of Object.entries(llamaPatch)) {
      if (value === undefined) delete mergedLlama[key];
    }
  }
  stripProviderApiKeys(merged);
  // Also strip from the incoming patch's provider objects before merge leftovers.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
  fs.renameSync(tmp, file);
}

/** One-shot: migrate leftover plaintext apiKey out of on-disk config files. */
export function scrubPersistedApiKeys(projectRoot?: string): void {
  const files = [globalConfigPath()];
  if (projectRoot) files.push(path.join(projectRoot, ".clasp", "config.json"));
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (!stripProviderApiKeys(raw)) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(raw, null, 2));
      fs.renameSync(tmp, file);
    } catch {
      /* missing / malformed */
    }
  }
}

/** Persist a project-level field into `<root>/.clasp/config.json`. */
export function saveProjectConfig(projectRoot: string, patch: Partial<ClaspConfig>): void {
  writeConfigFile(path.join(projectRoot, ".clasp", "config.json"), patch);
}

/** Persist into global `~/.clasp/config.json` (survives project switches / restarts). */
export function saveGlobalConfig(patch: Partial<ClaspConfig>): void {
  writeConfigFile(globalConfigPath(), patch);
}

/**
 * Persist baselineDir to both project and global config so it survives restarts
 * and remains available when opening a new empty project folder.
 */
export function saveBaselineDirEverywhere(
  projectRoot: string,
  baselineDir: string | undefined,
): void {
  const value = baselineDir?.trim() || undefined;
  saveProjectConfig(projectRoot, { baselineDir: value });
  saveGlobalConfig({ baselineDir: value });
}

/**
 * Persist the baseline SOURCE (local folder or git repo) to project + global config.
 *
 * The git fields and the effective local corpus path travel together: when switching to
 * git, the engine syncs the clone first and passes the clone/subfolder path as baselineDir;
 * when switching back to local, empty git strings delete the old fields (writeConfigFile
 * treats "" as unset). A fresh project folder inherits the global source just like before.
 */
export function saveBaselineSourceEverywhere(
  projectRoot: string,
  patch: {
    baselineSource?: "local" | "git" | "";
    baselineDir?: string;
    baselineGitUrl?: string;
    baselineGitRef?: string;
    baselineGitSubdir?: string;
  },
): void {
  const value: Partial<ClaspConfig> = {};
  if ("baselineSource" in patch) value.baselineSource = patch.baselineSource === "git" ? "git" : "local";
  if ("baselineDir" in patch) value.baselineDir = patch.baselineDir?.trim() || undefined;
  if ("baselineGitUrl" in patch) value.baselineGitUrl = (patch.baselineGitUrl || "").trim();
  if ("baselineGitRef" in patch) value.baselineGitRef = (patch.baselineGitRef || "").trim();
  if ("baselineGitSubdir" in patch) value.baselineGitSubdir = (patch.baselineGitSubdir || "").trim();
  saveProjectConfig(projectRoot, value);
  saveGlobalConfig(value);
}

/** Load the effective config for a project root (root may be omitted for
 *  global-only contexts). */
export function loadConfig(projectRoot?: string, savedSettingsOnly = false): ClaspConfig {
  const globalInput = readJsonFile(globalConfigPath());
  const projectInput = projectRoot
    ? readJsonFile(path.join(projectRoot, ".clasp", "config.json"))
    : {};
  const environmentInput = envOverrides();
  let config: unknown = DEFAULT_CONFIG;
  config = deepMerge(config, globalInput);
  config = deepMerge(config, projectInput);
  config = deepMerge(config, environmentInput);
  const cfg = config as ClaspConfig;
  // Baseline source: anything other than explicit "git" behaves as a local folder.
  cfg.baselineSource = cfg.baselineSource === "git" ? "git" : "local";
  // Normalize the retired adaptive-loop toggle. Old config files remain readable,
  // but no entrypoint may disable the invariant contract/evidence loop.
  cfg.adaptiveTaskLoop = true;
  const hasCanonicalReasoning =
    isPlainObject(globalInput.reasoning) ||
    isPlainObject(projectInput.reasoning) ||
    isPlainObject(environmentInput.reasoning);
  cfg.reasoning = normalizeReasoningConfig(
    hasCanonicalReasoning ? cfg.reasoning : undefined,
    cfg.provider,
  );
  const embedding = EmbeddingConfigSchema.safeParse(cfg.embedding);
  cfg.embedding = embedding.success ? embedding.data : { mode: "auto" };
  if (typeof cfg.autoUpdateCheck !== "boolean") cfg.autoUpdateCheck = true;
  if (
    cfg.selfImproveMode !== "auto" &&
    cfg.selfImproveMode !== "on" &&
    cfg.selfImproveMode !== "off"
  ) {
    cfg.selfImproveMode = "auto";
  }
  cfg.toolPolicy = normalizeToolPolicy(cfg.toolPolicy);
  cfg.ninfer = normalizeNinferConfig(cfg.ninfer, projectRoot);
  cfg.tokenBudgets = normalizeTokenBudgets(cfg.tokenBudgets);
  cfg.providerProfiles = normalizeProviderProfiles(cfg.providerProfiles);
  if (cfg.provider) cfg.provider = sanitizeProviderConfig(cfg.provider);
  if (cfg.taskAuditProvider) cfg.taskAuditProvider = sanitizeProviderConfig(cfg.taskAuditProvider);
  if (cfg.planProvider) cfg.planProvider = sanitizeProviderConfig(cfg.planProvider);
  if (cfg.architectProvider) cfg.architectProvider = sanitizeProviderConfig(cfg.architectProvider);
  if (cfg.peelJudgeProvider) cfg.peelJudgeProvider = sanitizeProviderConfig(cfg.peelJudgeProvider);
  // Legacy adapter fields remain readable for old files, but they are no
  // longer independent settings. Derive them from the one canonical composer
  // control so auxiliary/provider-fallback calls cannot disagree with a run.
  const applyCanonicalReasoning = (provider?: ProviderConfig): void => {
    if (!provider) return;
    provider.thinking = cfg.reasoning.level !== "off";
    if (cfg.reasoning.level === "off") delete provider.reasoningEffort;
    else if (cfg.reasoning.level === "low") provider.reasoningEffort = "low";
    else if (cfg.reasoning.level === "xhigh") provider.reasoningEffort = "high";
    else provider.reasoningEffort = "medium";
  };
  applyCanonicalReasoning(cfg.provider);
  applyCanonicalReasoning(cfg.taskAuditProvider);
  applyCanonicalReasoning(cfg.planProvider);
  applyCanonicalReasoning(cfg.architectProvider);
  applyCanonicalReasoning(cfg.peelJudgeProvider);

  /**
   * HUGGING FACE TOKEN — MIGRATE PLAINTEXT INTO THE OS-ENCRYPTED VAULT.
   *
   * Older builds wrote the token to `hfToken` and later to `llama.hfToken` in
   * config.json (project or global). That is a plaintext credential next to the
   * settings, so on load we move it to the vault and then scrub both config
   * files. The token never survives in `cfg` after a successful migration, so
   * every consumer that logs or serializes config cannot leak it.
   *
   * If encryption is unavailable (plain node/CLI, OS vault broken), migration
   * fails safely: the token stays in memory for THIS session only and the disk
   * copy is left untouched for a later Electron load to migrate. Deleting it
   * here would destroy the only copy of a credential the user cannot re-read
   * from the UI.
   */
  const legacyHfToken = String(
    (cfg.llama && typeof (cfg.llama as { hfToken?: unknown }).hfToken === "string"
      ? (cfg.llama as { hfToken?: string }).hfToken
      : "") ||
    (typeof (cfg as ClaspConfig & { hfToken?: unknown }).hfToken === "string"
      ? String((cfg as ClaspConfig & { hfToken?: unknown }).hfToken)
      : ""),
  ).trim();
  let migratedHfToken = false;
  if (legacyHfToken && legacyHfToken !== "••••••••") {
    migratedHfToken = migrateLegacyHfToken(legacyHfToken);
    if (migratedHfToken) {
      delete (cfg as ClaspConfig & { hfToken?: string }).hfToken;
      if (cfg.llama) cfg.llama = { ...cfg.llama, hfToken: undefined };
    } else {
      (cfg as ClaspConfig & { hfToken?: string }).hfToken = legacyHfToken;
      if (cfg.llama) cfg.llama = { ...cfg.llama, hfToken: legacyHfToken };
    }
  }

  // Hydrate API keys from OS-encrypted vault (migrate plaintext out of config).
  const hadPlain =
    !!(cfg.provider && String(cfg.provider.apiKey || "").trim() &&
      cfg.provider.apiKey !== "••••••••" &&
      cfg.provider.apiKey !== "llamacpp") ||
    !!(cfg.taskAuditProvider && String(cfg.taskAuditProvider.apiKey || "").trim() &&
      cfg.taskAuditProvider.apiKey !== "••••••••" &&
      cfg.taskAuditProvider.apiKey !== "llamacpp") ||
    !!(cfg.planProvider && String(cfg.planProvider.apiKey || "").trim() &&
      cfg.planProvider.apiKey !== "••••••••" &&
      cfg.planProvider.apiKey !== "llamacpp") ||
    !!(cfg.architectProvider && String(cfg.architectProvider.apiKey || "").trim() &&
      cfg.architectProvider.apiKey !== "••••••••" &&
      cfg.architectProvider.apiKey !== "llamacpp") ||
    !!(cfg.peelJudgeProvider && String(cfg.peelJudgeProvider.apiKey || "").trim() &&
      cfg.peelJudgeProvider.apiKey !== "••••••••" &&
      cfg.peelJudgeProvider.apiKey !== "llamacpp");
  if (cfg.provider) {
    const key = resolveAndMigrateApiKey(cfg.provider.provider, cfg.provider.apiKey);
    if (key) cfg.provider.apiKey = key;
    else delete cfg.provider.apiKey;
  }
  if (cfg.taskAuditProvider) {
    const sameProvider = cfg.taskAuditProvider.provider === cfg.provider?.provider;
    const auditKey = resolveAndMigrateApiKey(
      cfg.taskAuditProvider.provider,
      cfg.taskAuditProvider.apiKey || (sameProvider ? cfg.provider?.apiKey : undefined),
    );
    if (auditKey) cfg.taskAuditProvider.apiKey = auditKey;
  }
  if (cfg.planProvider) {
    const sameProvider = cfg.planProvider.provider === cfg.provider?.provider;
    const planKey = resolveAndMigrateApiKey(
      cfg.planProvider.provider,
      cfg.planProvider.apiKey || (sameProvider ? cfg.provider?.apiKey : undefined),
    );
    if (planKey) cfg.planProvider.apiKey = planKey;
  }
  if (cfg.architectProvider) {
    const sameProvider = cfg.architectProvider.provider === cfg.provider?.provider;
    const archKey = resolveAndMigrateApiKey(
      cfg.architectProvider.provider,
      cfg.architectProvider.apiKey || (sameProvider ? cfg.provider?.apiKey : undefined),
    );
    if (archKey) cfg.architectProvider.apiKey = archKey;
  }
  if (cfg.peelJudgeProvider) {
    const sameProvider = cfg.peelJudgeProvider.provider === cfg.provider?.provider;
    const judgeKey = resolveAndMigrateApiKey(
      cfg.peelJudgeProvider.provider,
      cfg.peelJudgeProvider.apiKey || (sameProvider ? cfg.provider?.apiKey : undefined),
    );
    if (judgeKey) cfg.peelJudgeProvider.apiKey = judgeKey;
  }
  if (hadPlain || migratedHfToken) scrubPersistedApiKeys(projectRoot);
  // The launcher or the in-app picker supplies these process-local values.
  // Apply after vault hydration. Never migrate a runtime token into a provider vault.
  const runtime = activeRuntimeProfile();
  if (runtime && !savedSettingsOnly) {
    const managed = desktopRuntime();
    const contextWindow = managed?.context ?? Number(process.env.CLASP_RUNTIME_CONTEXT);
    if (!/^qwen4-[a-z0-9-]{1,60}$/.test(runtime) ||
        !Number.isInteger(contextWindow) || contextWindow < 8192 || contextWindow > 1048576) {
      throw new Error("Invalid CLASP Runtime profile or context size.");
    }
    // Resolve configured specialist defaults against the original provider.
    // The local session uses the OpenAI transport but has no cloud identity.
    for (const role of [cfg.planProvider, cfg.taskAuditProvider, cfg.architectProvider, cfg.peelJudgeProvider]) {
      if (!role?.model) continue;
      if (!role.provider) role.provider = cfg.provider.provider;
      if (role.provider === "openai" && cfg.provider.provider === "openai" && !role.baseUrl && cfg.provider.baseUrl) {
        role.baseUrl = cfg.provider.baseUrl;
      }
    }
    cfg.provider = {
      provider: "openai", model: runtime, apiKey: "clasp-local",
      baseUrl: RUNTIME_ENDPOINT, contextWindow,
      vision: managed?.vision ?? (process.env.CLASP_RUNTIME_VISION === "1"),
      useServerDefaults: true, toolMode: "auto", thinking: cfg.reasoning?.level !== "off",
    };
  }
  return cfg;
}

/**
 * Resolve the provider for PLAN MODE only.
 * Returns null when no plan-specific model is configured (use main provider).
 */
export function resolvePlanProviderConfig(config: ClaspConfig): ProviderConfig | null {
  const p = config.planProvider;
  if (!p || typeof p !== "object") return null;
  const model = String(p.model || "").trim();
  if (!model) return null;
  const rawName = String(p.provider || config.provider.provider || "openai").trim().toLowerCase();
  const provider = (
    rawName === "anthropic" ||
    rawName === "openai" ||
    rawName === "gemini" ||
    rawName === "deepseek" ||
    rawName === "llamacpp" ||
    rawName === "ninfer" ||
    rawName === "mock"
      ? rawName
      : config.provider.provider
  ) as ProviderName;
  const sameProvider = provider === config.provider.provider && !usesRuntimeConnection(config.provider);
  const savedProfile = profileFor(config.providerProfiles, provider);
  return {
    provider,
    model,
    apiKey:
      provider === "llamacpp"
        ? "llamacpp"
        : String(p.apiKey || "").trim() ||
          getProviderApiKey(provider) ||
          (sameProvider ? String(config.provider.apiKey || "").trim() : "") ||
          undefined,
    baseUrl:
      String(p.baseUrl || "").trim() ||
      (sameProvider ? String(config.provider.baseUrl || "").trim() : "") ||
      String(savedProfile.baseUrl || "").trim() ||
      undefined,
    contextWindow:
      Number(p.contextWindow) > 0
        ? Number(p.contextWindow)
        : sameProvider
          ? config.provider.contextWindow
          : savedProfile.contextWindow,
    vision:
      p.vision === true ? true : p.vision === false ? false : sameProvider ? config.provider.vision : undefined,
    useServerDefaults:
      p.useServerDefaults === true
        ? true
        : p.useServerDefaults === false
          ? false
          : sameProvider
            ? config.provider.useServerDefaults
            : undefined,
    toolMode: p.toolMode || (sameProvider ? config.provider.toolMode : undefined),
  };
}

/**
 * Resolve the optional provider used only for the no-tools task completion
 * audit. The transport stays on CLASP's provider interface; no Codex/Claude
 * CLI adapter or provider-specific orchestration is introduced.
 */
export function resolveTaskAuditProviderConfig(config: ClaspConfig): ProviderConfig | null {
  const p = config.taskAuditProvider;
  if (!p || typeof p !== "object") return null;
  const model = String(p.model || "").trim();
  if (!model) return null;
  const rawName = String(p.provider || config.provider.provider || "openai")
    .trim()
    .toLowerCase();
  const provider = (
    rawName === "anthropic" ||
    rawName === "openai" ||
    rawName === "gemini" ||
    rawName === "deepseek" ||
    rawName === "llamacpp" ||
    rawName === "ninfer" ||
    rawName === "mock"
      ? rawName
      : config.provider.provider
  ) as ProviderName;
  const sameProvider = provider === config.provider.provider && !usesRuntimeConnection(config.provider);
  const savedProfile = profileFor(config.providerProfiles, provider);
  const apiKey =
    provider === "llamacpp"
      ? "llamacpp"
      : String(p.apiKey || "").trim() ||
        getProviderApiKey(provider) ||
        (sameProvider ? String(config.provider.apiKey || "").trim() : "") ||
        undefined;
  return {
    provider,
    model,
    apiKey,
    baseUrl:
      String(p.baseUrl || "").trim() ||
      (sameProvider ? String(config.provider.baseUrl || "").trim() : "") ||
      String(savedProfile.baseUrl || "").trim() ||
      undefined,
    contextWindow:
      Number(p.contextWindow) > 0
        ? Number(p.contextWindow)
        : sameProvider
          ? config.provider.contextWindow
          : savedProfile.contextWindow,
    vision: false,
    useServerDefaults:
      typeof p.useServerDefaults === "boolean" ? p.useServerDefaults : undefined,
    toolMode: "text",
    thinking: typeof p.thinking === "boolean" ? p.thinking : false,
    reasoningEffort: p.reasoningEffort,
    temperature: p.temperature != null ? Number(p.temperature) : 0,
  };
}

/**
 * Resolve optional Capsule Architect provider for ingest compile.
 * Returns null when unset (run model edits from the richer INGEST BRIEF).
 */
export function resolveArchitectProviderConfig(config: ClaspConfig): ProviderConfig | null {
  const p = config.architectProvider;
  if (!p || typeof p !== "object") return null;
  const model = String(p.model || "").trim();
  if (!model) return null;
  const rawName = String(p.provider || config.provider.provider || "openai").trim().toLowerCase();
  const provider = (
    rawName === "anthropic" ||
    rawName === "openai" ||
    rawName === "gemini" ||
    rawName === "deepseek" ||
    rawName === "llamacpp" ||
    rawName === "ninfer" ||
    rawName === "mock"
      ? rawName
      : config.provider.provider
  ) as ProviderName;
  const sameProvider = provider === config.provider.provider && !usesRuntimeConnection(config.provider);
  return {
    provider,
    model,
    apiKey:
      provider === "llamacpp"
        ? "llamacpp"
        : String(p.apiKey || "").trim() ||
          getProviderApiKey(provider) ||
          (sameProvider ? String(config.provider.apiKey || "").trim() : "") ||
          undefined,
    baseUrl:
      String(p.baseUrl || "").trim() ||
      (sameProvider ? String(config.provider.baseUrl || "").trim() : "") ||
      undefined,
    contextWindow:
      Number(p.contextWindow) > 0
        ? Number(p.contextWindow)
        : sameProvider
          ? config.provider.contextWindow
          : undefined,
    vision:
      p.vision === true ? true : p.vision === false ? false : sameProvider ? config.provider.vision : undefined,
    useServerDefaults:
      p.useServerDefaults === true
        ? true
        : p.useServerDefaults === false
          ? false
          : sameProvider
            ? config.provider.useServerDefaults
            : undefined,
    toolMode: p.toolMode || (sameProvider ? config.provider.toolMode : undefined),
  };
}

/**
 * Resolve peel-calibration JUDGE provider.
 * Returns null when unset (judge = receiver / main SETUP provider).
 */
export function resolvePeelJudgeProviderConfig(config: ClaspConfig): ProviderConfig | null {
  const p = config.peelJudgeProvider;
  if (!p || typeof p !== "object") return null;
  const model = String(p.model || "").trim();
  if (!model) return null;
  const rawName = String(p.provider || config.provider.provider || "openai")
    .trim()
    .toLowerCase();
  const provider = (
    rawName === "anthropic" ||
    rawName === "openai" ||
    rawName === "gemini" ||
    rawName === "deepseek" ||
    rawName === "llamacpp" ||
    rawName === "ninfer" ||
    rawName === "mock"
      ? rawName
      : config.provider.provider
  ) as ProviderName;
  const apiKey =
    provider === "llamacpp"
      ? "llamacpp"
      : String(p.apiKey || "").trim() ||
        getProviderApiKey(provider) ||
        (provider === config.provider.provider && !usesRuntimeConnection(config.provider) ? String(config.provider.apiKey || "").trim() : "") ||
        undefined;
  return {
    provider,
    model,
    apiKey,
    baseUrl: String(p.baseUrl || "").trim() || undefined,
    contextWindow: Number(p.contextWindow) > 0 ? Number(p.contextWindow) : undefined,
    vision: typeof p.vision === "boolean" ? p.vision : undefined,
    useServerDefaults:
      typeof p.useServerDefaults === "boolean" ? p.useServerDefaults : undefined,
    toolMode: "text",
    thinking: false,
    temperature: p.temperature != null ? Number(p.temperature) : 0.1,
  };
}

export type ReceiverPeelMode = "off" | "shadow" | "live";

/**
 * Calibrated peel serving mode with legacy boolean migration (2.4).
 * Explicit receiverPeelMode wins; boolean receiverPeelEnabled maps
 * true→"live" / false→"off" so existing configs are unaffected;
 * keyless (fresh) configs default to "shadow" per protocol item 23.
 */
export function normalizeReceiverPeelMode(config: ClaspConfig): ReceiverPeelMode {
  const m = config.receiverPeelMode;
  if (m === "off" || m === "shadow" || m === "live") return m;
  if (config.receiverPeelEnabled === false) return "off";
  if (config.receiverPeelEnabled === true) return "live";
  return "shadow";
}
