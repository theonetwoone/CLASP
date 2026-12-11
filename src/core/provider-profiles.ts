// Per-provider SETUP prefs — base URL + recent model ids (non-secret).
// API keys live in secure-secrets.ts (OS-encrypted when Electron safeStorage works).

export const RECENT_MODELS_MAX = 5;

export type ProfileProvider = "anthropic" | "openai" | "gemini" | "deepseek" | "llamacpp" | "ninfer";

export interface ProviderProfile {
  /** Custom base URL; omit/empty = provider default. */
  baseUrl?: string;
  /** Most-recent first, capped at RECENT_MODELS_MAX. */
  recentModels?: string[];
  /** Last model used with this provider. */
  lastModel?: string;
  /** Last non-secret context window preference. */
  contextWindow?: number;
  /** Provider-discovered models; separate from the user's recent list. */
  availableModels?: string[];
  modelsRefreshedAt?: number;
}

export type ProviderProfiles = Partial<Record<ProfileProvider, ProviderProfile>>;

const PROFILE_PROVIDERS: ProfileProvider[] = [
  "anthropic",
  "openai",
  "gemini",
  "deepseek",
  "llamacpp",
  "ninfer",
];

export function defaultBaseUrlHint(provider: string): string {
  switch (String(provider || "").toLowerCase()) {
    case "anthropic":
      return "https://api.anthropic.com";
    case "openai":
      return "https://api.openai.com/v1";
    case "gemini":
      return "https://generativelanguage.googleapis.com/v1beta";
    case "deepseek":
      return "https://api.deepseek.com";
    case "llamacpp":
    case "ninfer":
      return "http://127.0.0.1:8090/v1";
    default:
      return "";
  }
}

export function normalizeProviderProfiles(raw: unknown): ProviderProfiles {
  if (!raw || typeof raw !== "object") return {};
  const out: ProviderProfiles = {};
  for (const name of PROFILE_PROVIDERS) {
    const row = (raw as Record<string, unknown>)[name];
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    const recent = Array.isArray(o.recentModels)
      ? o.recentModels
          .map((m) => String(m || "").trim())
          .filter(Boolean)
          .slice(0, RECENT_MODELS_MAX)
      : [];
    const baseUrl = typeof o.baseUrl === "string" ? o.baseUrl.trim() : "";
    const lastModel = typeof o.lastModel === "string" ? o.lastModel.trim() : "";
    const ctx = Number(o.contextWindow);
    const availableModels = Array.isArray(o.availableModels)
      ? o.availableModels.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 500)
      : [];
    const modelsRefreshedAt = Number(o.modelsRefreshedAt);
    out[name] = {
      baseUrl: baseUrl || undefined,
      recentModels: recent.length ? recent : undefined,
      lastModel: lastModel || undefined,
      contextWindow: Number.isFinite(ctx) && ctx > 0 ? Math.floor(ctx) : undefined,
      availableModels: availableModels.length ? availableModels : undefined,
      modelsRefreshedAt: Number.isFinite(modelsRefreshedAt) && modelsRefreshedAt > 0
        ? Math.floor(modelsRefreshedAt)
        : undefined,
    };
  }
  return out;
}

/** Push model to front of recent list (dedupe, cap). */
export function pushRecentModel(
  profiles: ProviderProfiles,
  provider: ProfileProvider,
  model: string,
): ProviderProfiles {
  const m = String(model || "").trim();
  if (!m) return profiles;
  const prev = profiles[provider] || {};
  const recent = [m, ...(prev.recentModels || []).filter((x) => x !== m)].slice(
    0,
    RECENT_MODELS_MAX,
  );
  return {
    ...profiles,
    [provider]: {
      ...prev,
      lastModel: m,
      recentModels: recent,
    },
  };
}

export function upsertProviderProfile(
  profiles: ProviderProfiles,
  provider: ProfileProvider,
  patch: Partial<ProviderProfile>,
): ProviderProfiles {
  const prev = profiles[provider] || {};
  const next: ProviderProfile = { ...prev };
  if (patch.baseUrl !== undefined) {
    const b = String(patch.baseUrl || "").trim();
    next.baseUrl = b || undefined;
  }
  if (patch.lastModel !== undefined) {
    const m = String(patch.lastModel || "").trim();
    next.lastModel = m || undefined;
  }
  if (patch.contextWindow !== undefined) {
    const n = Number(patch.contextWindow);
    next.contextWindow = Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }
  if (patch.recentModels) {
    next.recentModels = patch.recentModels
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .slice(0, RECENT_MODELS_MAX);
  }
  if (patch.availableModels) {
    next.availableModels = [...new Set(
      patch.availableModels.map((x) => String(x || "").trim()).filter(Boolean),
    )].slice(0, 500);
  }
  if (patch.modelsRefreshedAt !== undefined) {
    const n = Number(patch.modelsRefreshedAt);
    next.modelsRefreshedAt = Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }
  return { ...profiles, [provider]: next };
}

export function profileFor(
  profiles: ProviderProfiles | undefined,
  provider: string,
): ProviderProfile {
  const name = String(provider || "").toLowerCase() as ProfileProvider;
  return (profiles && profiles[name]) || {};
}

export function isProfileProvider(name: string): name is ProfileProvider {
  return PROFILE_PROVIDERS.includes(String(name || "").toLowerCase() as ProfileProvider);
}
