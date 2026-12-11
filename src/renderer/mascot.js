/* Clasp mascot renderer — mirrors src/claspide/tui/mascot.py (spec JSON is shared). */
"use strict";

const MOOD_ALIASES = {
  idle: "idle", done: "done", thinking: "thinking", plan: "thinking",
  compaction: "thinking", critique: "verify", inspect: "inspect", read: "inspect",
  search: "inspect", subagent: "inspect", tool: "tool", shell: "shell",
  edit: "edit", write: "edit", repair: "edit", verify: "verify", test: "verify",
  memory: "memory", ingest: "memory", distill: "memory", browser: "browser",
  error: "error", cancelled: "cancelled", planning: "thinking", inspecting: "inspect",
  researching: "browser", remembering: "memory", tooling: "tool", editing: "edit",
  verifying: "verify", consulting: "consulting", waiting: "waiting",
  success: "done", degraded: "degraded",
};

const DEFAULT_BIG_OPEN =
  "   ╭───╮   ╭───╮\n   │ {L} │   │ {R} │\n╭──┴───┴───┴───┴╮\n│ ╭───────────╮ │\n│ │ ╭──────   │ │\n│ │ ╰──────   │ │\n│ ╰───────────╯ │\n╰───────────────╯";
const DEFAULT_BIG_CLOSED =
  "   ╭───╮   ╭───╮\n   │ {L} │   │ {R} │\n╭──┴───┴───┴───┴╮\n│ ╭───────────╮ │\n│ │ ╭───────╮ │ │\n│ │ ╰───────╯ │ │\n│ ╰───────────╯ │\n╰───────────────╯";

function defaultSpec() {
  return {
    version: 2,
    eyes_open: "◉", eyes_blink: "˙", eyes_scan: "◐", blink_every: 14,
    idle_mouth: "ᗧ",
    mouths: {
      thinking: ["ᗧ", "ᗢ", "ᗧ", "◖"], inspect: ["ᗧ", "ᗧ", "ᗧ", "ᗢ"],
      edit: ["ᗧ", "ᗧ", "ᗢ", "◖"], verify: ["ᗧ", "ᗧ", "ᗢ", "ᗧ"],
      tool: ["ᗧ", "◖", "ᗢ", "◖"], error: ["ᗧ", "ᗧ", "◖", "ᗧ"],
    },
    aliases: { ...MOOD_ALIASES },
    big_frames: [DEFAULT_BIG_OPEN, DEFAULT_BIG_CLOSED],
    big_overrides: {},
    desktop_variant: "clasp-svg",
    palette: { paper: "#FBF9F4", ink: "#1A1A1A", cobalt: "#122BFF",
      hazard: "#FF5A00", success: "#CAFF00", error: "#FF2338" },
    motion: "full", motion_intensity: 1, desktop_enabled: true, tui_enabled: true,
    enabled_states: {},
  };
}

function normalizeSpec(raw) {
  const base = defaultSpec();
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    ...raw,
    mouths: { ...base.mouths, ...(raw.mouths || {}) },
    aliases: { ...MOOD_ALIASES, ...(raw.aliases || {}) },
    big_frames: (raw.big_frames && raw.big_frames.length) ? raw.big_frames : base.big_frames,
    big_overrides: raw.big_overrides || {},
    palette: { ...base.palette, ...(raw.palette || {}) },
    motion: ["full", "reduced", "off"].includes(raw.motion) ? raw.motion : base.motion,
    enabled_states: { ...base.enabled_states, ...(raw.enabled_states || {}) },
  };
}

function resolveMood(spec, mood) {
  return (spec.aliases || MOOD_ALIASES)[(mood || "thinking").toLowerCase()] || "thinking";
}

function framesForState(spec, mood) {
  const state = resolveMood(spec, mood);
  return spec.big_overrides[state] || spec.big_frames || [DEFAULT_BIG_OPEN];
}

function eyes(spec, tick, mood) {
  const m = resolveMood(spec, mood);
  const o = spec.eyes_open, b = spec.eyes_blink, scan = spec.eyes_scan;
  if (m === "error" || m === "done") return [o, o];
  if (m === "inspect") return tick % 4 < 2 ? [o, scan] : [scan, o];
  if (spec.blink_every && tick % spec.blink_every === 0) return [b, b];
  return [o, o];
}

function mouthFrame(spec, tick, talking, mood) {
  if (!talking) return spec.idle_mouth;
  const m = resolveMood(spec, mood);
  const frames = spec.mouths[m] || spec.mouths.thinking || [spec.idle_mouth];
  return frames[tick % frames.length];
}

function mascotInline(spec, tick, { talking = true, mood = "thinking" } = {}) {
  const [L, R] = eyes(spec, tick, mood);
  const mouth = mouthFrame(spec, tick, talking, mood);
  return `${L}${mouth}${R}`;
}

function renderFrame(spec, frames, idx, tick = 1) {
  if (!frames.length) return "";
  const i = Math.max(0, Math.min(idx, frames.length - 1));
  const blink = spec.blink_every && tick % spec.blink_every === 0;
  const eye = blink ? spec.eyes_blink : spec.eyes_open;
  return frames[i].replaceAll("{L}", eye).replaceAll("{R}", eye);
}

function mascotBig(spec, tick, { talking = true, mood = "thinking" } = {}) {
  const m = resolveMood(spec, mood);
  const [L, R] = eyes(spec, tick, mood);
  const frames = framesForState(spec, m);
  let idx = 0;
  if (talking && frames.length > 1) {
    if (frames.length === 2) idx = (Math.floor(tick / 2) % 2) ? 1 : 0;
    else idx = tick % frames.length;
  }
  return frames[idx].replaceAll("{L}", L).replaceAll("{R}", R);
}

let svgSerial = 0;
function createSvg(spec, { compact = false, className = "" } = {}) {
  const normalized = normalizeSpec(spec);
  const template = document.getElementById("claspMascotTemplate");
  if (!template || normalized.desktop_enabled === false) {
    const fallback = document.createElement("span");
    fallback.className = "mascot-svg-fallback";
    fallback.textContent = "[ CLASP ]";
    return fallback;
  }
  const root = template.content.firstElementChild.cloneNode(true);
  root.classList.toggle("compact", compact);
  if (className) root.classList.add(...className.split(/\s+/).filter(Boolean));
  const serial = `clasp-${++svgSerial}`;
  const ids = new Map();
  root.querySelectorAll("[id]").forEach((node) => {
    const old = node.id, next = `${old}-${serial}`;
    ids.set(old, next); node.id = next;
  });
  root.querySelectorAll("use[href]").forEach((node) => {
    const old = node.getAttribute("href").slice(1);
    if (ids.has(old)) node.setAttribute("href", `#${ids.get(old)}`);
  });
  const palette = normalized.palette || {};
  for (const [name, value] of Object.entries(palette)) {
    if (/^#[0-9a-f]{3,8}$/i.test(String(value))) root.style.setProperty(`--clasp-${name}`, value);
  }
  root.style.setProperty("--clasp-intensity", String(Math.max(0, Math.min(2,
    Number(normalized.motion_intensity ?? 1)))));
  root.dataset.motion = normalized.motion;
  setSvgActivity(root, "idle", { force: true });
  return root;
}

/** Gate rest angles — must match each activity animation's 0%/100% keyframe. */
const GATE_REST_DEG = {
  idle: 32,
  planning: 28,
  inspecting: 12,
  researching: 26,
  remembering: 26,
  tooling: 58,
  editing: 58,
  verifying: 12,
  consulting: 12,
  waiting: 54,
  success: 0,
  degraded: -7,
  error: -7,
  cancelled: 62,
};

const BRIDGE_MS = 320;

function activityState(activity) {
  if (["success", "error"].includes(activity)) return activity;
  if (["tooling", "editing"].includes(activity)) return "working";
  return "idle";
}

function clearBridge(root) {
  if (root._bridgeTimer) {
    window.clearTimeout(root._bridgeTimer);
    root._bridgeTimer = 0;
  }
  root.classList.remove("clasp-bridging", "clasp-bridge-out", "clasp-bridge-in");
  delete root.dataset.fromActivity;
  delete root.dataset.toActivity;
  releaseBridgePose(root);
}

/** Freeze live CSS-animated transform onto the element as an inline style. */
function freezeTransform(el) {
  if (!el) return;
  const computed = getComputedStyle(el).transform;
  el.style.animation = "none";
  el.style.transition = "none";
  el.style.transform = !computed || computed === "none" ? "none" : computed;
}

function releaseBridgePose(root) {
  const nodes = root.querySelectorAll(".clasp-root, .clasp-shadow, .clasp-gate, .sh-gate");
  nodes.forEach((el) => {
    el.style.animation = "";
    el.style.transition = "";
    el.style.transform = "";
  });
}

/**
 * Morph the current live pose into the next activity's rest pose, then start
 * that activity's loop from a matching 0% keyframe (no hard cut / dip).
 */
function bridgeToActivity(root, prev, next) {
  root.dataset.fromActivity = prev;
  root.dataset.toActivity = next;
  root.classList.add("clasp-bridging", "clasp-bridge-out");

  const claspRoot = root.querySelector(".clasp-root");
  const shadow = root.querySelector(".clasp-shadow");
  const gates = root.querySelectorAll(".clasp-gate, .sh-gate");

  freezeTransform(claspRoot);
  freezeTransform(shadow);
  gates.forEach(freezeTransform);

  // Kill FX layers via class (opacity transition in CSS) — keep body pose continuous.
  void root.offsetWidth;

  const rest = GATE_REST_DEG[next] ?? 28;
  const ease = "transform " + BRIDGE_MS + "ms cubic-bezier(.4, 0, .2, 1)";

  requestAnimationFrame(() => {
    root.classList.remove("clasp-bridge-out");
    root.classList.add("clasp-bridge-in");
    // Keep data-activity as prev during morph so we don't restart the old loop;
    // gate is frozen. Then swap activity after morph settles.
    if (claspRoot) {
      claspRoot.style.transition = ease;
      claspRoot.style.transform = "none";
    }
    if (shadow) {
      shadow.style.transition = ease;
      shadow.style.transform = "translate(17px, 17px)";
    }
    gates.forEach((el) => {
      el.style.transition = ease;
      el.style.transform = "rotate(" + rest + "deg)";
    });

    root._bridgeTimer = window.setTimeout(() => {
      // Drop bridge lock, then commit activity so the new loop starts from rest.
      releaseBridgePose(root);
      root.classList.remove("clasp-bridging", "clasp-bridge-out", "clasp-bridge-in");
      delete root.dataset.fromActivity;
      delete root.dataset.toActivity;
      root._bridgeTimer = 0;
      root.dataset.activity = next;
      root.dataset.state = activityState(next);
    }, BRIDGE_MS);
  });
}

function setSvgActivity(root, activity, { retrigger = false, force = false } = {}) {
  if (!root) return false;
  const known = new Set(["idle", "planning", "inspecting", "researching", "remembering",
    "tooling", "editing", "verifying", "consulting", "waiting", "success", "degraded",
    "error", "cancelled"]);
  const next = known.has(activity) ? activity : "tooling";
  const prev = root.dataset.activity || "";
  if (!force && prev === next && !retrigger) return false;

  const motionOff = root.dataset.motion === "off"
    || document.body?.dataset?.motion === "off";
  const shouldBridge = !force && !motionOff && prev && prev !== next && !retrigger;

  if (retrigger) {
    root.removeAttribute("data-activity");
    void root.offsetWidth;
  }

  clearBridge(root);

  if (shouldBridge) {
    bridgeToActivity(root, prev, next);
    return true;
  }

  root.dataset.activity = next;
  root.dataset.state = activityState(next);
  return true;
}

function renderFilmstrip(spec, frames, current) {
  if (!frames.length) return "(no frames)";
  return frames.map((f, i) => {
    const mark = i === current ? "▶" : " ";
    const art = f.replaceAll("{L}", spec.eyes_open).replaceAll("{R}", spec.eyes_open);
    return `${mark} Frame ${i + 1}/${frames.length}\n${art}`;
  }).join("\n\n");
}

window.Mascot = {
  defaultSpec, normalizeSpec, resolveMood, framesForState,
  mascotInline, renderFrame, mascotBig, renderFilmstrip, createSvg, setSvgActivity,
};
