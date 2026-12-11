// Optional Instatic CMS config — all fields optional; enabled defaults false.

export interface InstaticConfig {
  /** When false/undefined, tools are not registered. */
  enabled?: boolean;
  /** Legacy archive field. Ignored; installs always live under CLASP_HOME/integrations. */
  dirName?: string;
  /** Dev server port. Default: 5173 */
  port?: number;
  /** Legacy archive field. Ignored; unpinned repositories are never installed. */
  repoUrl?: string;
}

export const DEFAULT_INSTATIC: Required<InstaticConfig> = {
  enabled: false,
  dirName: "managed",
  port: 5173,
  repoUrl: "managed-component-catalog-only",
};

export function normalizeInstaticConfig(raw: unknown): Required<InstaticConfig> {
  const o =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const portRaw = Number(o.port);
  return {
    enabled: o.enabled === true,
    dirName: DEFAULT_INSTATIC.dirName,
    port:
      Number.isFinite(portRaw) && portRaw > 0 && portRaw < 65536
        ? Math.floor(portRaw)
        : DEFAULT_INSTATIC.port,
    repoUrl: DEFAULT_INSTATIC.repoUrl,
  };
}

export function isInstaticEnabled(cfg: { instatic?: InstaticConfig } | null | undefined): boolean {
  return normalizeInstaticConfig(cfg?.instatic).enabled;
}
