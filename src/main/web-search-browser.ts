// Local Chromium SERP — navigate DuckDuckGo / Bing in a hidden Electron
// BrowserWindow and return HTML for parsing. No API keys; real browser
// fingerprint (far less CAPTCHA than bare fetch).

import { BrowserWindow } from "electron";

export type BrowserSearchEngine = "duckduckgo" | "bing";

export interface BrowserSearchPageResult {
  engine: BrowserSearchEngine;
  url: string;
  finalUrl: string;
  title: string;
  html: string;
}

function searchUrl(engine: BrowserSearchEngine, query: string): string {
  const q = query.trim();
  if (engine === "bing") {
    return (
      "https://www.bing.com/search?" +
      new URLSearchParams({ q, setLang: "en" }).toString()
    );
  }
  // html.duckduckgo.com is the scrape-friendly SERP; Chromium still loads it
  // with a real browser TLS/JA3 fingerprint.
  return (
    "https://html.duckduckgo.com/html/?" +
    new URLSearchParams({ q }).toString()
  );
}

/**
 * WHY A FAILED NAVIGATION MUST NAME ITSELF.
 *
 * `win.loadURL` rejects with Electron's own network error, and the product run's log carried it
 * verbatim: `Chromium search failed: duckduckgo: ERR_CONNECTION_TIMED_OUT (-118) loading
 * 'https://html.duckduckgo.com/html/?q=…'; bing: no search hits parsed …`. The charset is the same
 * but the two facts are not: a TIMED-OUT ENGINE and an ENGINE THAT ANSWERED WITH MARKUP THIS CODE
 * COULD NOT READ need different next steps (retry/market vs. fix the parser), and the reader has to
 * know which engine produced which one.
 *
 * The engine label is already added by the chain in `core/research/web-search.ts`; what this adds is
 * the FAILURE KIND, from the error code Electron hands back, so the note reads
 * `duckduckgo: engine unreachable — ERR_CONNECTION_TIMED_OUT (-118)` instead of a bare message.
 *
 * NO REVERT SWITCH HERE, deliberately. An earlier version of this fix carried
 * `CLASP_REVERT_BROWSER_NAV_REASON=1`, but this module imports Electron at module scope and therefore
 * cannot be loaded by a Node check, so the switch was unreachable by any assertion and reddened
 * nothing — the §22 lesson ("a switch that proves nothing is worse than no switch"). The behaviour is
 * covered by a labelled source contract in `checks-web-search.ts` instead, which says so.
 */
function browserNavigationFailure(engine: BrowserSearchEngine, url: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const code = /(ERR_[A-Z_]+(?:\s*\(-?\d+\))?)/.exec(message)?.[1] || "";
  const kind = code
    ? "engine unreachable"
    : /timeout|timed out/i.test(message)
      ? "engine unreachable (timeout)"
      : "navigation failed";
  return new Error(`${engine}: ${kind} — ${code || message} loading '${url}'`);
}

/**
 * Load a search results page in sandboxed Chromium and return outer HTML.
 */
export async function webSearchBrowserElectron(opts: {
  query: string;
  engine?: BrowserSearchEngine;
  settleMs?: number;
}): Promise<BrowserSearchPageResult> {
  const q = opts.query.trim();
  if (!q) throw new Error("query is empty");
  const engine = opts.engine ?? "duckduckgo";
  const loadUrl = searchUrl(engine, q);

  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    await win.loadURL(loadUrl, {
      httpReferrer: "https://www.google.com/",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    }).catch((error: unknown) => {
      // Rethrown with the engine and the failure kind named, so the chain's note is diagnosable.
      throw browserNavigationFailure(engine, loadUrl, error);
    });
    await new Promise((r) => setTimeout(r, opts.settleMs ?? 900));

    const title = win.webContents.getTitle() || "";
    const finalUrl = win.webContents.getURL() || loadUrl;
    const html = await win.webContents.executeJavaScript(
      `(() => {
        try {
          return document.documentElement
            ? document.documentElement.outerHTML
            : (document.body && document.body.outerHTML) || "";
        } catch (e) {
          return String(e);
        }
      })()`,
      true,
    );

    return {
      engine,
      url: loadUrl,
      finalUrl,
      title: String(title || ""),
      html: String(html || ""),
    };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}
