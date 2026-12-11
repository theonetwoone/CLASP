// Source ambiguity — when a URL/topic and local files may collide (same brand
 // token), prefer brain judgment + one clarifying question over hard rules.

export interface LiveSiteTarget {
  /** Hostname lowercased, no leading www. */
  host: string;
  /** Preferred browse URL (https). */
  url: string;
}

/** Extract http(s) URLs and bare www.hosts from task text. */
export function extractLiveSiteTargets(task: string): LiveSiteTarget[] {
  const t = String(task || "");
  const out: LiveSiteTarget[] = [];
  const seen = new Set<string>();

  const pushHost = (rawHost: string, rawUrl?: string) => {
    let host = String(rawHost || "")
      .trim()
      .toLowerCase()
      .replace(/^www\./, "");
    if (!host || !host.includes(".")) return;
    if (/\.(png|jpe?g|gif|webp|svg|html?|css|js|json|md)$/i.test(host)) return;
    if (seen.has(host)) return;
    seen.add(host);
    const url =
      rawUrl && /^https?:\/\//i.test(rawUrl)
        ? rawUrl
        : `https://www.${host}`;
    out.push({ host, url });
  };

  for (const m of t.matchAll(/\bhttps?:\/\/[^\s)\]"'<>]+/gi)) {
    try {
      const u = new URL(m[0].replace(/[.,;:]+$/g, ""));
      pushHost(u.hostname, u.href);
    } catch {
      /* ignore */
    }
  }
  for (const m of t.matchAll(/\bwww\.([a-z0-9.-]+\.[a-z]{2,})\b/gi)) {
    pushHost(m[1], `https://www.${m[1]}`);
  }
  return out;
}

export function normalizeResearchHost(urlOrHost: string): string | null {
  const s = String(urlOrHost || "").trim().toLowerCase();
  if (!s) return null;
  try {
    if (/^https?:\/\//i.test(s)) {
      return new URL(s).hostname.replace(/^www\./, "") || null;
    }
  } catch {
    /* fall through */
  }
  const host = s.replace(/^www\./, "").split("/")[0];
  return host.includes(".") ? host : null;
}

/** Local paths whose basename shares a token with a named host (possible mix-up). */
export function brandSimilarLocalPaths(
  targets: LiveSiteTarget[],
  localHtmlHints: string[],
): string[] {
  return (localHtmlHints || [])
    .map((p) => p.replace(/\\/g, "/"))
    .filter((p) => {
      const base = p.replace(/^.*\//, "").toLowerCase();
      return targets.some((tg) => {
        const token = tg.host.split(".")[0];
        return token.length >= 4 && base.includes(token);
      });
    })
    .slice(0, 12);
}

/**
 * Soft hint only — no required tool order. When workspace files look related to
 * a named URL/topic, think about the ask first; if coalescence is unclear, ask.
 */
export function renderSourceAmbiguityHint(
  task: string,
  opts?: { localHtmlHints?: string[]; targets?: LiveSiteTarget[] },
): string {
  const targets =
    opts?.targets?.length ? opts.targets : extractLiveSiteTargets(task);
  if (!targets.length) return "";

  const brandish = brandSimilarLocalPaths(targets, opts?.localHtmlHints || []);
  if (!brandish.length) return "";

  return [
    "## SOURCE AMBIGUITY (judgment — not a hard rule)",
    "Your ask mentions a live URL/host, and this workspace also has similarly named local files:",
    ...brandish.map((p) => `- ${p}`),
    `Live URL(s) in the ask: ${targets.map((t) => t.url).join(", ")}`,
    "",
    "Think about the USER ASK first. Local files and the live site may be related, unrelated,",
    "or only loosely named alike — do not assume.",
    "If a new/thin session leaves you unsure whether local work should count as evidence for",
    "the live property (or the reverse): finish(blocked=true) with ONE short clarifying question",
    "(e.g. report from the live site only, from local files only, or both with clear labels).",
    "If the ask is already clear, proceed — deep-read the sources that match that intent.",
  ].join("\n");
}
