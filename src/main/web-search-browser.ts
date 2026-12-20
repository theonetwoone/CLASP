// Public search results and curated listings use isolated Chromium windows.
import { type Session } from "electron";
import { researchWindow } from "./research-window";
import { GALLERY_SOURCES } from "../core/research/gallery-candidates";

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
  // Lightweight HTML search surface.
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

  const win = researchWindow("search", {width:1280, height:900, show:false}, restrictPermissions);

  try {
    await win.loadURL(loadUrl).catch((error: unknown) => {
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

// Normal Chromium navigation for curated listing pages. Its session is separate
// from the user's browser, workspace preview and search results. The gallery
// reader cannot navigate to a candidate. That still requires a browse tool call.
function restrictPermissions(guest: Session) {
  guest.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  guest.setPermissionCheckHandler(() => false);
  guest.on("will-download", event => event.preventDefault());
}

function gallerySession(guest: Session) {
  restrictPermissions(guest);
  guest.webRequest.onBeforeRequest((request, answer) => {
    const { resourceType: kind, url } = request;
    const skip = kind === "mainFrame" ? !GALLERY_SOURCES.some(source => source.url === url) :
      kind === "subFrame" || kind === "media" || kind === "image" || kind === "font" || !url.startsWith("https://");
    answer({ cancel: skip });
  });
}
webSearchBrowserElectron.readGallery = async function readGallery(url: string, signal?: AbortSignal): Promise<Response> {
  if (!GALLERY_SOURCES.some(source => source.url === url)) throw new Error("Unregistered gallery");
  signal?.throwIfAborted();
  const win = researchWindow("gallery", {
    show: false, width: 1280, height: 900, skipTaskbar: true,
  }, gallerySession);
  const web = win.webContents;
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  let status = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    web.setWindowOpenHandler(() => ({action: "deny"}));
    web.on("will-navigate", event => event.preventDefault());
    web.on("will-redirect", event => event.preventDefault());
    web.on("did-navigate", (_event, target, code) => { if (target === url) status = code; });
    signal?.addEventListener("abort", close, {once:true});
    const read = async () => {
      await win.loadURL(url);
      if (web.getURL() !== url || status < 200 || status > 599) throw new Error("Unverified listing");
      if (status !== 200) return new Response(null, {status});
      await new Promise(resolve => setTimeout(resolve, 600));
      signal?.throwIfAborted();
      if (web.getURL() !== url) throw new Error("Listing moved");
      const html = await web.executeJavaScriptInIsolatedWorld(421, [{
        code: "document.documentElement.outerHTML.slice(0, 6000000)",
      }]);
      return new Response(String(html));
    };
    return await Promise.race([read(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Gallery load timeout")), 9500);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", close);
    close();
  }
};
