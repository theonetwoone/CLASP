/**
 * RESET THE PAGE'S SCROLL POSITION BEFORE A FRAME IS TAKEN.
 *
 * WHY THIS EXISTS
 *
 * MEASURED — live user run `run_murejt47_hbk8i1`, 2026-10-02T20:15-20:31Z. The run made **14
 * `browse_page` + 3 `inspect_artifact`** calls, each of which opens an Electron window, because every
 * capture after the first came back mid-page. Its own narration names the cause: "Scroll-driven captures
 * are being confounded by Lenis mid-flight (the second shot caught motion)"; "The wide capture landed
 * mid-page — Lenis kept its position. Re-loading fresh to judge the desktop fold"; "The harness keeps
 * landing mid-scroll (the header's own hide/show transition is what those overlap artifacts were)";
 * "The mid-page captures are browser scroll restoration — loading a never-visited URL should land at the
 * top". `browse-page.ts` scrolls through lazy content and returns to the top on a FIRST capture, but a
 * reused/continued session keeps the previous position and NOTHING reset it before the shot.
 *
 * WHAT IT DOES: one bounded in-page reset — `history.scrollRestoration = "manual"`, a Lenis jump to 0 when
 * a Lenis instance is reachable, then `window.scrollTo(0, 0)` and both `scrollTop` writes — returning the
 * offset it actually landed at so the caller can state it in the shot's own note.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: it never throws, never blocks a capture, and never decides anything.
 * A page that refuses to scroll (or a script that fails) still produces its frame, with the offset it was
 * actually at reported as a fact. `CLASP_REVERT_CAPTURE_SCROLL_RESET=1` is read INSIDE
 * `resetCaptureScroll` and restores the previous behaviour exactly: no reset, no offset fact.
 */

/** The revert switch for this module's ONE behaviour, read inside the production function below. */
export const REVERT_CAPTURE_SCROLL_RESET_ENV = "CLASP_REVERT_CAPTURE_SCROLL_RESET";

/**
 * The script itself. Deliberately defensive: every step is independently guarded, and the LAST word is
 * what the page actually reports, not what we asked for. Lenis is looked up on both the common global
 * names and on the document element, because the library is mounted by the app in more than one way.
 */
export const CAPTURE_SCROLL_RESET_SCRIPT = `(() => {
  const report = { reset: true, scrollY: 0, lenis: false, restoration: "" };
  try {
    if ("scrollRestoration" in history) {
      history.scrollRestoration = "manual";
      report.restoration = String(history.scrollRestoration || "");
    }
  } catch {}
  try {
    const candidates = [window.lenis, window.__lenis, window.Lenis, document.documentElement.__lenis];
    for (const candidate of candidates) {
      const instance = candidate && candidate.__lenis ? candidate.__lenis : candidate;
      if (instance && typeof instance.scrollTo === "function") {
        instance.scrollTo(0, { immediate: true, force: true });
        report.lenis = true;
        break;
      }
    }
  } catch {}
  try { window.scrollTo(0, 0); } catch {}
  try { document.documentElement.scrollTop = 0; } catch {}
  try { if (document.body) document.body.scrollTop = 0; } catch {}
  try { report.scrollY = Math.round(Number(window.scrollY) || 0); } catch {}
  return report;
})()`;

/** What the reset observed. `reset: false` means the page was not asked to move (or the switch is on). */
export interface CaptureScrollReset {
  reset: boolean;
  scrollY: number;
  lenis: boolean;
  restoration: string;
}

/**
 * READ THE PAGE'S SCROLL POSITION WITHOUT MOVING IT.
 *
 * The reset below is right for a HERO frame and wrong for a frame whose whole purpose is the state the
 * caller just created. MEASURED (audit of `browse-page.ts`:1094 and this module's own history): the
 * reset ran unconditionally after `focus`/`actions` and before every capture, so a section-focused or
 * hovered observation was shot back at the top — the shot's own section-shaped filename did not mean
 * the pixels showed that section. This reader is what lets the caller keep a position it deliberately
 * created, and still state the offset the frame was actually taken at.
 */
export const CAPTURE_SCROLL_READ_SCRIPT = `(() => {
  const report = { scrollY: 0, lenis: false };
  try {
    const candidates = [window.lenis, window.__lenis, window.Lenis, document.documentElement.__lenis];
    report.lenis = candidates.some((candidate) => {
      const instance = candidate && candidate.__lenis ? candidate.__lenis : candidate;
      return !!instance && typeof instance.scrollTo === "function";
    });
  } catch {}
  try { report.scrollY = Math.round(Number(window.scrollY) || 0); } catch {}
  return report;
})()`;

/** The page's scroll position, as the page reports it. Never moves anything. */
export async function readCaptureScroll(
  win: { webContents: { executeJavaScript: (script: string) => Promise<unknown> } },
): Promise<CaptureScrollReset> {
  try {
    const raw = (await win.webContents.executeJavaScript(CAPTURE_SCROLL_READ_SCRIPT)) as
      | { scrollY?: number; lenis?: boolean }
      | undefined;
    return {
      reset: false,
      scrollY: Math.max(0, Math.round(Number(raw?.scrollY) || 0)),
      lenis: raw?.lenis === true,
      restoration: "",
    };
  } catch {
    return { reset: false, scrollY: 0, lenis: false, restoration: "" };
  }
}

/**
 * The production function every capture path calls before it takes a frame. Returns what the PAGE says,
 * so a caller can name the offset in the shot's own note rather than assume it.
 */
export async function resetCaptureScroll(
  win: { webContents: { executeJavaScript: (script: string) => Promise<unknown> } },
): Promise<CaptureScrollReset> {
  if (process.env[REVERT_CAPTURE_SCROLL_RESET_ENV] === "1") {
    return { reset: false, scrollY: 0, lenis: false, restoration: "" };
  }
  try {
    const raw = (await win.webContents.executeJavaScript(CAPTURE_SCROLL_RESET_SCRIPT)) as
      | Partial<CaptureScrollReset>
      | undefined;
    return {
      reset: true,
      scrollY: Math.max(0, Math.round(Number(raw?.scrollY) || 0)),
      lenis: raw?.lenis === true,
      restoration: String(raw?.restoration || ""),
    };
  } catch {
    // A capture is never worth failing for a scroll position.
    return { reset: true, scrollY: 0, lenis: false, restoration: "" };
  }
}

/** The sentence a shot's own note carries, so a frame is never silently taken mid-page. */
export function captureScrollNote(
  reset: CaptureScrollReset | undefined,
  /**
   * What this capture did with the scroll position.
   *
   *  · `"reset"` — the page was returned to the top (the default, and what a hero frame needs);
   *  · `"preserved"` — the position was READ, not moved, because the caller created it with `focus` or
   *    `actions` and the frame exists to show that state.
   *
   * The two produce different sentences on purpose: a note that says "captured at the top" for a
   * preserved mid-page frame is exactly the false claim this module exists to prevent.
   */
  policy: "reset" | "preserved" = "reset",
): string {
  if (!reset) return "";
  /**
   * THE PAGE WAS NOT ASKED TO MOVE (or the revert switch is on): there is no offset fact to author.
   * `reset.reset === false` is this module's own signal for that, and it must be honoured BEFORE the
   * policy is consulted — otherwise a reverted run (or a read-only reading) would be told "captured at
   * the top of the page", which is a claim about a page nobody asked about.
   */
  if (!reset.reset) return "";
  if (policy === "preserved") {
    return reset.scrollY > 0
      ? `captured at scrollY=${reset.scrollY}, the state the page was in after the requested focus/actions (position preserved, not reset)`
      : "captured at scrollY=0 after the requested focus/actions (position preserved, not reset)";
  }
  if (reset.scrollY > 0) {
    return `captured at scrollY=${reset.scrollY} (the page did not return to the top${reset.lenis ? ", Lenis was reset" : ""}) — the frame is NOT the top of the page`;
  }
  return `captured at the top of the page (scrollY=0${reset.lenis ? ", Lenis reset" : ""}${reset.restoration ? `, scrollRestoration=${reset.restoration}` : ""})`;
}
