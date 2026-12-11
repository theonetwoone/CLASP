// Run-scoped browser session plan.
//
// The HTML inspect path used to build a fresh BrowserWindow on every call, so a
// multi-step flow could never be observed: a tab opened in one call was gone in
// the next, form values reset, and the whole interaction had to be crammed into
// a single action list. URL browsing already kept a live page per run; local
// artifacts — the common case here — did not.
//
// Whether to continue the live page or start a fresh one is decided from
// observable state only (loaded URL, artifact bytes, idle time), never from task
// wording, and the reason is reported to the model as evidence.

/** Live page held for one run. `usedAt` is an epoch-ms stamp of the last call. */
export interface BrowserSessionState {
  /** Fully resolved load target, route (query/hash) included. */
  url: string;
  /** sha256 of the artifact bytes, or "" when there is no local file. */
  sourceHash: string;
  usedAt: number;
}

export type SessionFreshReason =
  | "cold"
  | "requested"
  | "expired"
  | "url-changed"
  | "source-changed"
  | "reread";

export interface SessionReuseDecision {
  /** True: run the new actions against the page that is already live. */
  reuse: boolean;
  reason: SessionFreshReason | "live";
  /** Model-facing explanation. Always states which state it starts from. */
  note: string;
}

const DEFAULT_IDLE_MS = 300_000;

/** How long an unused live page is kept before it is released. */
export function browserSessionIdleMs(): number {
  const raw = Number(process.env.CLASP_BROWSER_IDLE_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_IDLE_MS;
  return Math.max(1_000, Math.min(3_600_000, Math.floor(raw)));
}

function truncate(value: string, max = 120): string {
  const text = String(value || "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The load target without its query/hash route. */
function stripRoute(url: string): string {
  const text = String(url || "");
  const cut = text.search(/[?#]/);
  return cut < 0 ? text : text.slice(0, cut);
}

/**
 * Decide whether this inspection continues the live page or reloads it.
 *
 * A reload throws away every interaction the model has already performed, so it
 * only happens when the live page can no longer be the page under observation:
 * there is none, it idle-expired, it shows a different URL, the artifact bytes
 * changed on disk, or the model explicitly asked for a reload.
 */
export function decideSessionReuse(input: {
  session?: BrowserSessionState | undefined;
  /** Resolved target for this call, route included. */
  url: string;
  /** sha256 of the artifact bytes ("" when there is no local file). */
  sourceHash: string;
  forceReload?: boolean;
  now?: number;
  idleMs?: number;
}): SessionReuseDecision {
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const idleMs =
    Number.isFinite(input.idleMs) && Number(input.idleMs) > 0
      ? Number(input.idleMs)
      : browserSessionIdleMs();
  const forceReload = input.forceReload === true;
  const session = input.session;
  if (!session || !session.url) {
    return {
      reuse: false,
      reason: "cold",
      note: "SESSION: fresh load — this run has no live page for this artifact yet.",
    };
  }
  const idleFor = now - (Number.isFinite(session.usedAt) ? session.usedAt : 0);
  if (forceReload) {
    // The model asked to start over: report its own instruction as the reason,
    // not a mechanical fact it may not care about.
    return {
      reuse: false,
      reason: "requested",
      note: "SESSION: fresh load — a reload was requested. Earlier interaction state is gone.",
    };
  }
  if (idleFor >= idleMs) {
    return {
      reuse: false,
      reason: "expired",
      note: `SESSION: fresh load — the live page was released after ${Math.round(idleMs / 1000)}s idle. Earlier interaction state is gone.`,
    };
  }
  if (session.url !== input.url) {
    const sameTarget = stripRoute(session.url) === stripRoute(input.url);
    return {
      reuse: false,
      reason: "url-changed",
      note: sameTarget
        ? `SESSION: fresh load — same file, different route (${truncate(input.url)}). A route change is a new document, so earlier interaction state is gone.`
        : `SESSION: fresh load — the target changed from ${truncate(session.url)} to ${truncate(input.url)}. That is a different page, not a continuation.`,
    };
  }
  if (forceReload) {
    // The model asked to start over: report its own instruction as the reason,
    // not a mechanical fact it may not care about.
    return {
      reuse: false,
      reason: "requested",
      note: "SESSION: fresh load — a reload was requested. Earlier interaction state is gone.",
    };
  }
  if (String(session.sourceHash || "") !== String(input.sourceHash || "")) {
    return {
      reuse: false,
      reason: "source-changed",
      note: "SESSION: fresh load — the artifact changed on disk since the last inspection (sha256 differs). Earlier interaction state is gone; repeat the steps that matter.",
    };
  }
  return {
    reuse: true,
    reason: "live",
    note: `SESSION: continued the live page (same target, artifact bytes unchanged, last used ${Math.max(0, Math.round(idleFor / 1000))}s ago). Interactions already performed are still in effect.`,
  };
}

/**
 * Decide the same question for an explicit navigation call.
 *
 * A read wants the page as it is *now*: re-loading a remote or served target is
 * the honest default, because nothing local proves the live page still matches.
 * A call that declares actions wants the page as the model *left* it: reloading
 * there would silently discard the interaction the model is continuing.
 */
export function decideNavigationReuse(input: {
  session?: BrowserSessionState | undefined;
  url: string;
  sourceHash: string;
  forceReload?: boolean;
  /** The call declares interactions to perform on the page. */
  hasActions?: boolean;
  now?: number;
  idleMs?: number;
}): SessionReuseDecision {
  const base = decideSessionReuse(input);
  if (!base.reuse) return base;
  if (input.hasActions) return base;
  if (String(input.sourceHash || "")) {
    // The bytes on disk are identical to what is loaded, so a reload would
    // produce the same document; keeping the live page saves the round trip.
    return base;
  }
  return {
    reuse: false,
    reason: "reread",
    note: "SESSION: fresh load — a read must reflect the page as it is now and there is no local artifact to compare it against. Declare actions to continue the live page instead.",
  };
}

/**
 * Which viewports can share the live page.
 *
 * One run holds one live page, so only the first requested viewport can continue
 * it. The others are separate documents and must be reported as fresh: a narrow
 * shot taken from a clean load shows none of the interactions the continued page
 * carries, and silently mixing the two would misrepresent the evidence.
 */
export function viewportSessionPlan(
  viewports: string[],
  hasSession: boolean,
): Array<{ viewport: string; continuesLivePage: boolean }> {
  return viewports.map((viewport, index) => ({
    viewport,
    continuesLivePage: !!hasSession && index === 0,
  }));
}

/** Viewports that could not continue the live page (empty without a session). */
export function freshViewportsOf(
  plan: Array<{ viewport: string; continuesLivePage: boolean }>,
  hasSession: boolean,
): string[] {
  if (!hasSession) return [];
  return plan.filter((entry) => !entry.continuesLivePage).map((entry) => entry.viewport);
}

/** Compact session report for the tool result and trace. */export function describeSessionDecision(
  decision: SessionReuseDecision,
  extra?: { viewportsFresh?: string[] },
): string {
  const fresh = (extra?.viewportsFresh || []).filter(Boolean);
  if (!fresh.length) return decision.note;
  return `${decision.note} Additional viewport(s) ${fresh.join(", ")} were loaded fresh (responsive check only) and do not carry this state.`;
}
