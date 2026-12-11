// fetch_url: read-only HTTP GET with a hard timeout, size cap, HTML→text
// extraction, and an optional host allowlist from config.

import * as fs from "fs";
import * as path from "path";
import { Registry, ToolResult } from "./registry";
import {
  effectiveFetchAllowlist,
  normalizeResearchGate,
  ResearchGate,
  ResearchHologram,
} from "../research/hologram";

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_CHARS = 20_000;
const MAX_RESEARCH_CHARS = 240_000;

const FILE_CONTENT_TYPE =
  /^(?:application\/(?:pdf|zip|x-7z-compressed|x-rar-compressed|x-tar|gzip|x-bzip2|x-msdownload|x-msdos-program|x-shockwave-flash|octet-stream|vnd\.)|image\/|video\/|audio\/|font\/)/i;
const TEXT_CONTENT_TYPE =
  /^(?:text\/|application\/(?:json|ld\+json|xml|xhtml\+xml|javascript|ecmascript|rss\+xml|atom\+xml|yaml|x-yaml|x-ndjson|sql))/i;

/**
 * Is this response body readable text?
 *
 * The URL lane used to decode whatever came back as UTF-8, so a PDF URL returned
 * 20 k chars of compressed bytes (8 427 of them replacement characters) as a
 * *successful* result, and an ingest built a 117 k-char brief from that. Bytes that
 * are not text are refused with the declared type and the route that does work,
 * instead of being presented as content.
 */
export function binaryBodyReason(buf: Buffer, contentType: string): string | null {
  const declared = String(contentType || "").split(";")[0].trim().toLowerCase();
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let nul = false;
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) nul = true;
    else if (byte !== 9 && byte !== 10 && byte !== 13 && byte < 32) control += 1;
  }
  const sniffed = nul || (sample.length > 0 && control / sample.length > 0.02);
  const declaredFile = FILE_CONTENT_TYPE.test(declared);
  const declaredText = TEXT_CONTENT_TYPE.test(declared);
  // A declared text type wins unless the bytes themselves are plainly binary; a
  // declared file type counts even when the sniff is inconclusive (short bodies).
  if (!declaredFile && !(sniffed && !declaredText)) return null;
  if (declaredText && !sniffed) return null;
  const label = declared || "unlabelled bytes";
  if (/^application\/pdf/.test(declared)) {
    return (
      `this URL serves a PDF (${label}), not a page: ingest it as a URL so the media pipeline fetches and ` +
      `extracts its text, or download it and ingest the local .pdf path`
    );
  }
  if (/^(?:image|video|audio)\//.test(declared)) {
    return `this URL serves ${label}, not text: attach the file to a run (vision/media lane), or ingest it by local path`;
  }
  return (
    `this URL serves ${label}, not text; the body is not readable as a document — download it and ingest the ` +
    `extracted text, or ingest it by path when the format has a reader (PDF, EPUB, subtitles)`
  );
}

export type FetchUrlTextOpts = {
  /** Internal research may retain more text before focused extraction. */
  maxChars?: number;
  /** Internal ingest retains full bounded responses on disk, not inline previews. */
  retainFullText?: boolean;
  signal?: AbortSignal;
};

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

/** Fetch a URL and return its text as a ToolResult. Exported so other tools
 *  (ingest) reuse the same transport, caps, and allowlist policy. */
export async function fetchUrlText(
  url: string,
  allowlist: string[],
  opts: FetchUrlTextOpts = {},
): Promise<ToolResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, output: "", error: `invalid URL: ${url}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, output: "", error: `only http/https URLs are allowed (got ${parsed.protocol})` };
  }
  if (allowlist.length && !allowlist.includes(parsed.hostname)) {
    return {
      ok: false,
      output: "",
      error: `host ${parsed.hostname} is not in the fetch allowlist (${allowlist.join(", ")})`,
    };
  }
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        // Browser-like UA — many live sites (esp. galleries/docs) starve clasp-agent/* bots.
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) {
      return { ok: false, output: "", error: `HTTP ${res.status} fetching ${url}` };
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_BYTES) {
      return { ok: false, output: "", error: `response too large (${declared} bytes, cap ${MAX_BYTES})` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) {
      return { ok: false, output: "", error: `response too large (${buf.length} bytes, cap ${MAX_BYTES})` };
    }
    const contentType = res.headers.get("content-type") ?? "";
    const binaryReason = binaryBodyReason(buf, contentType);
    if (binaryReason) {
      return { ok: false, output: "", error: binaryReason, data: { status: res.status, bytes: buf.length, contentType } };
    }
    const raw = buf.toString("utf8");
    let text = /html|xml/i.test(contentType) ? htmlToText(raw) : raw.trim();
    const maxChars = Math.max(
      1_000,
      opts.retainFullText ? MAX_BYTES : Math.min(MAX_RESEARCH_CHARS, Math.floor(opts.maxChars ?? MAX_CHARS)),
    );
    let truncated = false;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    return {
      ok: true,
      output: `${url} (${res.status}, ${contentType || "unknown type"})\n${text}${truncated ? `\n… truncated at ${maxChars} chars` : ""}`,
      data: { status: res.status, bytes: buf.length, truncated },
    };
  } catch (err) {
    return {
      ok: false,
      output: "",
      error: `fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export type FetchAllowlistOpts = {
  /** Static config allowlist (empty = all hosts when ungated). */
  allowlist?: string[];
  getGate?: () => ResearchGate;
  getRoot?: () => string;
};

/** Resolve effective host allowlist (gated merges approved research hosts). */
export async function resolveFetchAllowlist(
  opts: FetchAllowlistOpts,
): Promise<string[]> {
  const configAllowlist = opts.allowlist ?? [];
  const gate = normalizeResearchGate(opts.getGate?.() ?? "ungated");
  if (gate === "ungated" || !opts.getRoot) {
    return effectiveFetchAllowlist({
      gate,
      configAllowlist,
      approvedHosts: [],
    });
  }
  try {
    const h = await ResearchHologram.open(opts.getRoot());
    const approvedHosts = h.approvedHosts();
    h.close();
    return effectiveFetchAllowlist({ gate, configAllowlist, approvedHosts });
  } catch {
    return effectiveFetchAllowlist({
      gate,
      configAllowlist,
      approvedHosts: [],
    });
  }
}

export function registerFetchTool(
  registry: Registry,
  allowlistOrOpts: string[] | FetchAllowlistOpts = [],
): void {
  const opts: FetchAllowlistOpts = Array.isArray(allowlistOrOpts)
    ? { allowlist: allowlistOrOpts }
    : allowlistOrOpts;
  registry.register({
    name: "fetch_url",
    description:
      "HTTP text fallback for one known http(s) URL (HTML stripped, ~20k cap). Prefer browse_page mode=text " +
      "for ordinary page reading because Chromium handles redirects, JavaScript, and bot-sensitive sites. " +
      "Good for locating/reading a known primary after SERP — not a substitute for directed multi-page brief " +
      "or visual inspect. Prefer research_brief when you need structured sources/gaps across pages. " +
      "If the body is an empty SPA shell, prefer research_brief (auto Chromium text) or browse_page mode=text — " +
      "do not escalate to screenshots for text facts. " +
      "In gated research mode, host must be an approved research source (or config allowlist).",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "http or https URL to fetch" } },
      required: ["url"],
    },
    handler: async (args, ctx) => {
      const list = await resolveFetchAllowlist(opts);
      const gate = normalizeResearchGate(opts.getGate?.() ?? "ungated");
      // Gated with empty effective list → refuse all deep fetches.
      if (gate === "gated" && list.length === 0) {
        return {
          ok: false,
          output: "",
          error:
            "research is GATED and no hosts are approved yet. " +
            "web_search for candidates, call research_source_propose with the chosen URL, then approve " +
            "the exact source.id returned by that call before browsing or fetching it.",
        };
      }
      const url = String(args.url ?? "");
      const result = await fetchUrlText(url, list);
      if (!result.ok) {
        const accessFailure = /HTTP\s+(401|403|429)\b|bot|forbidden|access denied/i.test(
          String(result.error || ""),
        );
        if (accessFailure && ctx.browsePage) {
          const decision = await ctx.approval({
            tool: "browse_page",
            args: { url, mode: "text", fallbackFor: "fetch_url" },
            summary: `open ${url} in the managed browser after direct fetch was denied`,
            reason: "the direct HTTP request failed; this prepared fallback reads rendered page text",
          });
          if (decision !== "deny") {
            const outDir = path.join(ctx.root, ".clasp", "runs", ctx.runId, "browse", `fetch-${Date.now()}`);
            fs.mkdirSync(outDir, { recursive: true });
            try {
              const page = await ctx.browsePage({
                url,
                outDir,
                viewports: [],
                sessionId: ctx.runId,
                captureShots: false,
              });
              const text = String(page.text || page.outline || "").trim();
              if (text) {
                return {
                  ok: true,
                  output: `${page.finalUrl || url} (managed browser fallback)\n${text.slice(0, MAX_CHARS)}`,
                  data: { transport: "browser", fetchError: result.error, finalUrl: page.finalUrl, title: page.title },
                };
              }
            } catch (error) {
              return {
                ok: false,
                output: "",
                error: `direct fetch failed (${result.error}); managed browser fallback also failed: ${error instanceof Error ? error.message : String(error)}`,
              };
            }
          }
        }
        return {
          ...result,
          error: `${result.error || "fetch_url failed"}. Next appropriate tool: browse_page({ url, mode: "text" })`,
          data: { ...(result.data || {}), nextTool: "browse_page", nextArgs: { url, mode: "text" } },
        };
      }
      return result;
    },
    toolsets: ["web"],
  });
}
