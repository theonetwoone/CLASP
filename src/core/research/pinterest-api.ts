/**
 * Official Pinterest API research path (bring-your-own developer token).
 *
 * Pinterest's developer guidelines allow locally stored, user-supplied API
 * credentials ("bring-your-own-key") but prohibit scraping and soliciting
 * passwords/session cookies. This module only calls the official API with the
 * user's own token; it does not read Pinterest pages, cookies or credentials.
 */
import { getExtraSecret } from "../secure-secrets";

export const PINTEREST_TOKEN_SECRET = "pinterestApiToken";
const API_BASE = "https://api.pinterest.com/v5";

export function getPinterestApiToken(): string {
  return String(getExtraSecret(PINTEREST_TOKEN_SECRET) || "").trim();
}

export interface PinterestPin {
  id: string;
  title: string;
  description: string;
  link?: string;
  image?: string;
  board?: string;
  pinUrl: string;
}

export async function searchPinterestPins(
  query: string,
  limit = 12,
  signal?: AbortSignal,
): Promise<{ ok: true; pins: PinterestPin[] } | { ok: false; error: string }> {
  const token = getPinterestApiToken();
  if (!token) {
    return {
      ok: false,
      error:
        "Pinterest API is not connected. Create a Pinterest developer app, obtain an access token with pin read access, " +
        "then paste the token in SETUP → AGENT DEFAULTS → PINTEREST API. For visual browsing without an API, use " +
        "PINTEREST INSPIRATION (user-assisted browser picker).",
    };
  }
  const q = String(query || "").trim().slice(0, 200);
  if (!q) return { ok: false, error: "Pinterest search needs a query" };
  const pageSize = Math.max(1, Math.min(25, Math.floor(Number(limit) || 12)));
  const url = new URL(`${API_BASE}/search/pins`);
  url.searchParams.set("query", q);
  url.searchParams.set("page_size", String(pageSize));
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    return { ok: false, error: `Pinterest API request failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    return {
      ok: false,
      error:
        `Pinterest API returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}. ` +
        "Check that the token has pin-read/search access and that the Pinterest developer app is approved.",
    };
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, error: "Pinterest API returned malformed JSON" };
  }
  const items = Array.isArray((data as { items?: unknown[] })?.items)
    ? (data as { items: Array<Record<string, unknown>> }).items
    : [];
  const pins: PinterestPin[] = items
    .map((item) => {
      const media = item.media && typeof item.media === "object" ? (item.media as Record<string, unknown>) : {};
      const images = media.images && typeof media.images === "object" ? (media.images as Record<string, Record<string, unknown>>) : {};
      const image =
        String(images["600x"]?.url || images.originals?.url || images["400x300"]?.url || "").trim() || undefined;
      const id = String(item.id || "");
      return {
        id,
        title: String(item.title || "").slice(0, 300),
        description: String(item.description || "").slice(0, 600),
        ...(item.link ? { link: String(item.link).slice(0, 500) } : {}),
        ...(image ? { image } : {}),
        ...(item.board_id ? { board: String(item.board_id) } : {}),
        pinUrl: id ? `https://www.pinterest.com/pin/${id}/` : "",
      };
    })
    .filter((pin) => pin.id || pin.title || pin.image)
    .slice(0, pageSize);
  return { ok: true, pins };
}

export function renderPinterestPins(query: string, pins: PinterestPin[]): string {
  const lines = [
    `## PINTEREST API RESULTS — ${query}`,
    "Official API, user-supplied token. Use as visual/creative research; no Pinterest data is stored in the project.",
    ...pins.map((pin, index) =>
      `${index + 1}. ${pin.title || "(untitled)"}${pin.description ? ` — ${pin.description.slice(0, 180)}` : ""}\n` +
      `${pin.image ? `   image: ${pin.image}\n` : ""}` +
      `${pin.pinUrl ? `   pin: ${pin.pinUrl}\n` : ""}` +
      `${pin.link ? `   source: ${pin.link}\n` : ""}`,
    ),
  ];
  return lines.join("\n").trim();
}
