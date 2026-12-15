/* CLASP shared MODEL MANAGER.
   One modal used by classic SETUP (chat mode) and IDE mode. It is an overview,
   downloader and portable-profile surface — not a second source of model truth:
   the host's llamaModelOverview is authoritative. */
(() => {
  "use strict";
  const UI = () => window.UI || {};
  const fmtGb = (bytes) => {
    const n = Number(bytes || 0);
    if (!n) return "";
    return `${(n / (1024 ** 3)).toFixed(n > 10 * 1024 ** 3 ? 0 : 1)} GB`;
  };
  // ── download-center guidance data ────────────────────────────────────────
  // Exact sizes come from the host RPCs when they expose one (llamaModelOverview
  // catalog + integrationsList manifests). These constants are only fallbacks for
  // artifacts the build does not report a size for, pinned to the versions in
  // src/core/integrations/manifests.ts and the catalog: the managed llama.cpp
  // b10514 Windows x64 CPU build, Qwen3-Embedding 0.6B Q8, the Qwen4 top-pick
  // vision projector, the MIT WaveCut loop adapter (revision 5e13a906), and the
  // example NInfer base/Engram packs. They are display estimates, never policy:
  // install decisions still come from the manifests.
  const FALLBACK_SIZES = {
    runtimeWindowsX64: 18_506_877, // llama-b10514-bin-win-cpu-x64.zip
    embedding: 639_150_592, // Qwen3-Embedding-0.6B-Q8_0.gguf
    mmproj: 899_283_104, // mmproj-Qwen4-35B-A3B-F16.gguf
    loopAdapter: 51_261_440, // Looped-Qwen4-35B-A3B-adapter-ninfer-v3.ninfer
    ninferBase: 21_957_185_792, // Qwen4-35B-A3B-Heretic-V2 example pack
    ninferEngram: 11_520_262_144, // Qwen4-Engram-IQ4_NL example pack
  };
  const HF_TOKENS_URL = "https://huggingface.co/settings/tokens";
  const HF_ADAPTER_URL = "https://huggingface.co/WaveCut/Looped-Qwen4-35B-A3B-Adapter-NInfer-v3";
  const KNOWN_MMPROJ_FILENAME = "mmproj-Qwen4-35B-A3B-F16.gguf";

  /** Human size with a consistent base; "" when the build reports no size.
   *  Decimal units (1 GB = 1e9) to match the sizes published on Hugging Face/
   *  GitHub for these artifacts — this is user-facing disk guidance, the exact
   *  binary figure is not the point. */
  const fmtSize = (bytes) => {
    const n = Number(bytes || 0);
    if (!n) return "";
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 100e6 ? 0 : 1)} MB`;
    return `${Math.round(n / 1e3)} KB`;
  };
  const integrationFor = (snapshot, id) =>
    (snapshot?.integrations || []).find((row) => row && row.id === id) || null;
  const runtimeInstalled = (snapshot) =>
    snapshot?.runtime?.managedLlamaCppInstalled === true ||
    snapshot?.runtime?.llamaServerInstalled === true;
  const embeddingInstalled = (snapshot) => snapshot?.runtime?.embeddingInstalled === true;
const semanticEmbeddingActive = (snapshot) =>
  snapshot?.embeddingState?.resolved?.healthy === true ||
  (snapshot?.embeddingState?.models || []).some((choice) => choice.recognized === true && choice.healthy === true);
  const runtimeDownloadBytes = (snapshot) => {
    const manifest = integrationFor(snapshot, "llama.cpp");
    const reported = Number(manifest?.sizeBytes || 0);
    if (reported > 0) return reported;
    // The manifest intentionally carries no size for llama.cpp; the pinned
    // Windows x64 CPU build is the layout this app installs.
    const platform = String(window.clasp?.platform || "");
    return platform === "win32" ? FALLBACK_SIZES.runtimeWindowsX64 : 0;
  };
  const embeddingDownloadBytes = (snapshot) => {
    const manifest = integrationFor(snapshot, "qwen3-embedding-0.6b-q8");
    return Number(manifest?.sizeBytes || 0) || FALLBACK_SIZES.embedding;
  };
  const topPickProjectorBytes = (topPick) =>
    topPick?.mmprojFilename === KNOWN_MMPROJ_FILENAME ? FALLBACK_SIZES.mmproj : 0;

  // `--setup=downloads` is handled in main by auto-opening this modal before any
  // user gesture. The preload does not expose argv yet, so the renderer observes
  // that signal (first open with no pointer/key gesture) and also honours a
  // future `window.clasp.setupMode` flag. Normal MODELS clicks always land after
  // a gesture, so they never get the installer banner.
  const managerLoadedAt = Date.now();
  const SETUP_AUTO_OPEN_WINDOW_MS = 20_000;
  let sawUserGesture = false;
  for (const gesture of ["pointerdown", "keydown", "touchstart", "wheel"]) {
    window.addEventListener(gesture, () => { sawUserGesture = true; }, { capture: true, passive: true });
  }
  function detectSetupLaunch() {
    const flag = window.clasp && (window.clasp.setupMode === "downloads" || window.clasp.openDownloads === true);
    if (flag) return true;
    return !sawUserGesture && (Date.now() - managerLoadedAt) < SETUP_AUTO_OPEN_WINDOW_MS;
  }
  let overlay = null;
  let panel = null;
  let busy = false;
  let state = null;
  const onModelKey = event => {
    if (overlay && event.key === "Escape") close();
  };
  let selectedClasped = "";
  let releaseMeter, releaseRunState;
  let setupLaunch = false;
  let busyLabel = "";
  let busySince = 0;
  let busyTimer = null;
  let lastError = "";


  function ensureCss() {
    if (document.getElementById("clasp-model-manager-css")) return;
    const style = document.createElement("style");
    style.id = "clasp-model-manager-css";
    style.textContent = `
.mm-overlay{position:fixed;inset:0;z-index:10000;background:rgba(8,8,10,.72);backdrop-filter:blur(4px);display:flex;align-items:stretch;justify-content:center;padding:28px;box-sizing:border-box}
.mm-panel{width:min(1040px,100%);max-height:100%;overflow:auto;background:#111215;color:#f1f1ee;border:1px solid #4a4b4f;box-shadow:12px 12px 0 rgba(0,0,0,.45);font-family:'IBM Plex Mono',ui-monospace,monospace;display:flex;flex-direction:column;color-scheme:dark;scrollbar-color:#555 #111}
.mm-head{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:12px;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #3a3b3f;background:#16171a}
.mm-title{font:800 16px/1.1 'Archivo Black',sans-serif;letter-spacing:.04em;color:#f5f5f0}
.mm-sub{color:#b9b9b2;font-size:11px;margin-top:3px}
.mm-close{border:1px solid #666;background:transparent;color:#f5f5f0;padding:6px 10px;cursor:pointer;font:inherit}
.mm-body{padding:16px 18px 24px}
.mm-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:12px}
.mm-card{border:1px solid #3a3b3f;padding:12px;background:#18191d}
.mm-card h3{margin:0 0 8px;font:800 11px/1.2 'Archivo Black',sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#f0f0e8}
.mm-row{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:7px 0;border-top:1px dashed rgba(255,255,255,.14);font-size:12px;color:#e9e9e2}
.mm-row:first-of-type{border-top:0}
.mm-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#f4f4ec}
.mm-meta{font-size:10px;color:#a9aaa4;margin-top:2px;white-space:normal;word-break:break-all}
.mm-badge{font:700 9px/1 'IBM Plex Mono',monospace;border:1px solid currentColor;padding:3px 5px;white-space:nowrap;color:#cfd0c8}
.mm-badge.hot{color:#d8ff00;background:rgba(216,255,0,.1)}
.mm-badge.ok{color:#8af58a}
.mm-badge.warn{color:#ffb45e}
.mm-btn{border:1px solid #666;background:#1d1e22;color:#f1f1ea;font:inherit;font-size:11px;padding:5px 8px;cursor:pointer;white-space:nowrap}
.mm-btn:hover{border-color:#d8ff00;color:#d8ff00}
.mm-btn.primary{border-color:#d8ff00;color:#111;background:#d8ff00;font-weight:700}
.mm-btn:disabled{opacity:.35;cursor:not-allowed}
.mm-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}
.mm-input{background:#0c0d10;border:1px solid #55565b;color:#f1f1ea;font:inherit;font-size:11px;padding:6px 8px;min-width:220px;flex:1 1 260px}
.mm-note{font-size:11px;color:#b9bab2;line-height:1.5}
.mm-progress{font-size:11px;color:#d8ff00;min-height:16px;margin-top:8px}
.mm-empty{font-size:11px;color:#a4a59e;padding:6px 0}
.mm-section-title{font:800 12px/1.2 'Archivo Black',sans-serif;letter-spacing:.08em;text-transform:uppercase;margin:18px 0 6px;border-bottom:1px solid #3a3b3f;padding-bottom:6px;color:#f0f0e8}
.mm-top{border-color:#d8ff00;background:linear-gradient(135deg,rgba(216,255,0,.1),#18191d 60%)}
.mm-top .mm-name{font-weight:700;font-size:14px;white-space:normal;line-height:1.35}
.mm-clasped-head{display:flex;justify-content:space-between;align-items:baseline;gap:6px;flex-wrap:wrap}
.mm-clasped-head .mm-note{font-size:11px;color:#d3d4c9}
.mm-profiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;margin:12px 0}
.mm-profile{min-width:0;display:grid;gap:5px;border:1px solid #444740;color:#f6f5ee;background:#101114;padding:10px 12px;font:inherit;text-align:left;cursor:pointer}
.mm-profile:hover{border-color:#9c9f96}
.mm-profile[aria-pressed=true]{border-color:#d8ff00;box-shadow:inset 3px 0 #d8ff00;background:#202416}
.mm-profile:focus-visible{outline:2px solid #fff;outline-offset:1px}
.mm-profile:disabled{opacity:.55;cursor:default}
.mm-profile-row{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:4px 8px;line-height:1.25}
.mm-profile .mm-cap{font-size:11px;font-weight:700;color:#e3e3dc}
.mm-profile .mm-cap.images{color:#95ddee}
.mm-profile .mm-name{font-size:13px;overflow-wrap:anywhere}
.mm-profile .mm-badge{font-size:10px}
.mm-ctx{font-size:11px;color:#cccdc5;font-variant-numeric:tabular-nums}
.mm-ctx.over{color:#ffb45e}
.mm-ctx-track{height:3px;background:#383a35}
.mm-ctx-track span{height:100%;display:block;background:#cafd00}
.mm-ctx.over + .mm-ctx-track span{background:#ffb45e}
.mm-profile-speed{display:flex;align-items:baseline;gap:4px 8px;flex-wrap:wrap;font-size:11px;color:#dcddd4}
.mm-profile-speed b{font-size:15px;letter-spacing:-.03em;color:#f6f5ee}
.mm-speed-win{color:#d8ff00;font-size:10px;font-weight:bold}
.mm-clasped summary{cursor:pointer;color:#cecec8;line-height:1.55}
.mm-clasped details{margin-top:5px}
.mm-clasped details[open] summary{color:#d8ff00}
.mm-clasped .mm-meta{font-size:11px;word-break:normal;line-height:1.5;color:#dadad3}
.mm-clasped .mm-toolbar{margin:8px 0}
.mm-clasped .mm-btn{padding:7px 12px}
@media(max-width:720px){.mm-profiles{grid-template-columns:1fr}.mm-profile{gap:4px;padding:8px 10px}.mm-clasped .mm-btn{white-space:normal;flex:auto}}
.mm-setup{border:1px solid #d8ff00;background:linear-gradient(135deg,rgba(216,255,0,.16),#18191d 62%);padding:14px 16px;margin:0 0 16px}
.mm-setup h3{margin:0 0 4px;font:800 13px/1.2 'Archivo Black',sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#f5f5f0}
.mm-setup ol{margin:10px 0 8px;padding-left:20px;font-size:12px;line-height:1.65;color:#ecece4}
.mm-setup li{margin:0 0 3px}
.mm-setup .mm-actions-row{margin-top:10px}
.mm-alert{border:1px solid #ff6b6b;background:rgba(255,107,107,.08);color:#ffbcbc;font-size:11px;line-height:1.5;padding:8px 10px;margin:8px 0;white-space:pre-wrap;word-break:break-word}
.mm-dl{border:1px solid #3a3b3f;background:#18191d;margin:0 0 12px}
.mm-dl-head{padding:10px 12px;border-bottom:1px solid #3a3b3f;display:flex;gap:10px;align-items:baseline;justify-content:space-between;flex-wrap:wrap}
.mm-dl-head .mm-name{font:800 11px/1.2 'Archivo Black',sans-serif;letter-spacing:.08em;text-transform:uppercase;white-space:normal}
.mm-dl-row{display:flex;gap:12px;align-items:flex-start;justify-content:space-between;padding:11px 12px;border-top:1px dashed rgba(255,255,255,.14);flex-wrap:wrap}
.mm-dl-row:first-of-type{border-top:0}
.mm-dl-main{flex:1 1 240px;min-width:0}
.mm-dl-side{display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.mm-size{font:700 11px/1 'IBM Plex Mono',monospace;color:#d8ff00;white-space:nowrap}
.mm-dl-note{font-size:10px;color:#a9aaa4;margin-top:4px;line-height:1.5}
.mm-actions-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px}
.mm-linkish{background:none;border:0;color:#d8ff00;font:inherit;font-size:11px;text-decoration:underline;cursor:pointer;padding:0}
.mm-linkish:hover{color:#f5f5f0}
.mm-details{margin-top:6px}
.mm-details summary{cursor:pointer;font-size:11px;color:#cfd0c8}
.mm-details[open] summary{color:#d8ff00}
.mm-token-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px}
.mm-token-row .mm-input{flex:1 1 240px}
.mm-token-row .mm-btn{flex:0 0 auto}
.mm-hf-list{margin:8px 0 0;padding-left:18px;font-size:11px;line-height:1.6;color:#d7d7ce}
.mm-hf-list li{margin:0 0 3px}
.mm-pill{font:700 9px/1 'IBM Plex Mono',monospace;border:1px solid currentColor;padding:3px 5px;white-space:nowrap;color:#cfd0c8}
.mm-pill.ok{color:#8af58a}
.mm-pill.warn{color:#ffb45e}
.mm-pill.hot{color:#d8ff00;background:rgba(216,255,0,.1)}
@media(max-width:640px){.mm-overlay{padding:0}.mm-panel{border:0;box-shadow:none}.mm-body{padding:12px}.mm-dl-side{justify-content:flex-start}}
`;
    document.head.appendChild(style);
  }

  function close() {
    releaseMeter?.();
    releaseRunState?.();
    releaseMeter=releaseRunState=undefined;
    selectedClasped="";
    document.removeEventListener("keydown", onModelKey);
    if (overlay) overlay.remove();
    overlay = null;
    panel = null;
    if (busyTimer) {
      window.clearInterval(busyTimer);
      busyTimer = null;
    }
    busy = false;
    busyLabel = "";
    lastError = "";
  }

  function paintProgress() {
    if (!panel) return;
    const loading = panel.querySelector("[data-clasped-progress]");
    if (loading) {
      loading.hidden = !busy;
      if (busy) loading.textContent = busyLabel + " · " + Math.floor((Date.now() - busySince) / 1000) + "s";
    }
    const progress = panel.querySelector(".mm-progress");
    if (!progress) return;
    if (busy) {
      const seconds = Math.max(0, Math.round((Date.now() - busySince) / 1000));
      progress.textContent =
        `${busyLabel || "Working"} · ${seconds}s elapsed — keep CLASP open; large model downloads can take a long time.`;
    } else {
      progress.textContent = lastError ? `ERROR · ${lastError}` : "";
    }
  }

  function setBusy(next, label, errorMessage) {
    busy = next;
    if (next) {
      busyLabel = label || "";
      busySince = Date.now();
      lastError = "";
      if (!busyTimer) busyTimer = window.setInterval(paintProgress, 1000);
    } else {
      busyLabel = "";
      if (busyTimer) {
        window.clearInterval(busyTimer);
        busyTimer = null;
      }
      if (errorMessage) lastError = String(errorMessage);
    }
    if (!panel) return;
    panel.querySelectorAll("button[data-mm-action]").forEach((button) => {
      if (!button.dataset.mmWasDisabled) {
        button.dataset.mmWasDisabled = button.disabled ? "1" : "0";
        if (next) button.disabled = true;
      }
      if (!next) {
        button.disabled = button.dataset.mmWasDisabled === "1";
        delete button.dataset.mmWasDisabled;
      }
    });
    paintProgress();
    // A failed action leaves the error in the download-center banner as well as
    // the progress line, so it cannot be missed or overwritten by a re-render.
    if (!next && errorMessage) render();
  }

  function modelRow(row, kind) {
    const { el } = UI();
    const name = el("div", { class: "mm-name", title: row.path || row.label || row.filename || "" },
      el("div", {}, row.label && kind === "recommended" ? row.label : (row.filename || row.label || "model")),
      el("div", { class: "mm-meta" },
        [
          kind === "installed" ? (row.relPath || row.path || "") : (row.hfRepo ? `${row.hfRepo} / ${row.filename}` : row.filename || ""),
          fmtGb(row.sizeBytes),
          kind === "installed" && row.vision ? "VISION" : "",
          kind === "recommended" && row.vision ? "VISION" : "",
        ].filter(Boolean).join(" · ")));
    const badges = el("div", { style: "display:flex;gap:5px;align-items:center;flex-shrink:0" });
    if (kind === "recommended" && row.topPick) badges.append(el("span", { class: "mm-badge hot" }, "TOP PICK"));
    else if (kind === "recommended" && row.recommended) badges.append(el("span", { class: "mm-badge hot" }, "RECOMMENDED"));
    if (kind === "installed" && row.current) badges.append(el("span", { class: "mm-badge ok" }, "CURRENT"));
    if (kind === "installed" && state?.topPick?.filename === row.filename) badges.append(el("span", { class: "mm-badge hot" }, "TOP PICK"));
    if (kind === "installed" && row.quick) badges.append(el("span", { class: "mm-badge" }, "QUICK"));
    if (kind === "installed" && row.external) badges.append(el("span", { class: "mm-badge warn" }, "OUTSIDE FOLDER"));
    if (kind === "recommended" && row.installed) badges.append(el("span", { class: "mm-badge ok" }, "INSTALLED"));
    let action = null;
    if (kind === "recommended" && !row.installed) {
      action = el("button", {
        class: "mm-btn primary",
        type: "button",
        "data-mm-action": "download",
        title: `Download ${row.filename} from Hugging Face into the LM Studio folder layout`,
        onClick: () => void downloadCatalog(row),
      }, "DOWNLOAD");
    }
    return el("div", { class: "mm-row" }, name, badges, ...(action ? [action] : []));
  }

  // ── install essentials / download center ─────────────────────────────────
  // One row per artifact a normal installer user needs, with the existing RPC
  // actions behind it. Sizes prefer host data (catalog sizeBytes /
  // integrationsList manifest sizeBytes); the pinned-build constants above are
  // only a fallback for artifacts the build does not size.
  function openExternalUrl(url) {
    UI().rpc("openExternal", { url }).catch((error) => {
      UI().notify?.(error?.message || String(error), { tone: "error", title: "OPEN LINK" });
    });
  }

  function statusPill(text, tone) {
    const { el } = UI();
    return el("span", { class: `mm-pill ${tone || ""}`.trim() }, text);
  }

  function actionButton(label, onClick, { primary = true, title = "" } = {}) {
    const { el } = UI();
    return el("button", {
      class: primary ? "mm-btn primary" : "mm-btn",
      type: "button",
      "data-mm-action": "download-center",
      title,
      onClick,
    }, label);
  }

  function downloadRow({ title, meta, size, status, statusTone, note, actions = [] }) {
    const { el } = UI();
    return el("div", { class: "mm-dl-row" },
      el("div", { class: "mm-dl-main" },
        el("div", { class: "mm-name" }, title),
        meta ? el("div", { class: "mm-meta" }, meta) : "",
        note ? el("div", { class: "mm-dl-note" }, note) : ""),
      el("div", { class: "mm-dl-side" },
        size ? el("span", { class: "mm-size" }, size) : "",
        status ? statusPill(status, statusTone) : "",
        ...actions));
  }

  async function runUiAction(label, errorTitle, work) {
    if (busy) return;
    setBusy(true, label);
    let failure = "";
    try {
      await work();
    } catch (error) {
      failure = String(error?.message || error || "failed");
      UI().notify?.(failure, { tone: "error", title: errorTitle });
    } finally {
      setBusy(false, "", failure);
    }
  }

  /** Re-read the same three host views load() uses, without touching busy state. */
  async function refreshStateQuiet() {
    state = await fetchOverview();
    return state;
  }

  function setupBanner() {
    const { el } = UI();
    return el("div", { class: "mm-setup", role: "region", "aria-label": "Installer setup checklist" },
      el("h3", {}, "START HERE · INSTALLER SETUP"),
      el("p", { class: "mm-note", style: "margin:0" },
        "CLASP was started with --setup=downloads and opened the download center for you. Work down this list; each item is also reachable later from MODELS in the top bar, and nothing here blocks normal app use."),
      el("ol", {},
        el("li", {}, "Install the llama.cpp runtime (small managed engine)."),
        el("li", {}, "Semantic retrieval: your configured embedding backend is used; install the optional local Qwen3 embedding (~639 MB) only if you want it fully offline."),
        el("li", {}, "Download the recommended Qwen4 GGUF — the model that does the work."),
        el("li", {}, "Optional: add a Hugging Face READ token only for gated repositories."),
        el("li", {}, "Optional: the NInfer boost packs are large and are never downloaded automatically; see the explanation below.")),
      el("div", { class: "mm-actions-row" },
        actionButton("INSTALL ESSENTIALS", () => void installEssentials()),
        el("button", { class: "mm-btn", type: "button", onClick: close }, "CLOSE AND USE THE APP"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "refresh", onClick: () => void load(true) }, "REFRESH")));
  }

  async function installEssentials() {
    if (busy || !state) return;
    const top = state.topPick;
    const topInstalled = !!(top && state.catalog?.find((row) => row.id === top.id)?.installed);
    const steps = [];
    if (!runtimeInstalled(state)) steps.push("llama.cpp runtime");
    if (!semanticEmbeddingActive(state)) steps.push("embedding model");
    if (top && !topInstalled) steps.push(`recommended model (${fmtSize(top.sizeBytes)})`);
    if (!steps.length) {
      UI().notify?.("Essentials are already installed.", { tone: "ok", title: "MODELS" });
      return;
    }
    const proceed = window.confirm(
      `Install the missing essentials now?\n\n• ${steps.join("\n• ")}\n\nDownloads can take a long time; you can keep using the app while they run.`,
    );
    if (!proceed) return;
    setBusy(true, "Installing essentials…");
    let failure = "";
    try {
      if (!runtimeInstalled(state)) {
        const installed = await UI().rpc("llamaInstall");
        if (!installed?.ok) throw new Error(installed?.message || "llama.cpp install failed");
        await refreshStateQuiet();
        render();
      }
      if (!semanticEmbeddingActive(state)) {
        await UI().rpc("integrationInstall", { id: "qwen3-embedding-0.6b-q8" });
        await refreshStateQuiet();
        render();
      }
      const currentTop = state.topPick;
      const alreadyInstalled = !!(currentTop && state.catalog?.find((row) => row.id === currentTop.id)?.installed);
      if (currentTop && !alreadyInstalled) {
        const downloaded = await UI().rpc("llamaDownloadModel", {
          repo: currentTop.hfRepo,
          filename: currentTop.filename,
          catalogId: currentTop.id,
        });
        if (!downloaded?.ok) throw new Error(downloaded?.message || "model download failed");
      }
      await refreshStateQuiet();
      render();
      UI().notify?.("Essentials installed.", { tone: "ok", title: "MODELS" });
    } catch (error) {
      failure = String(error?.message || error || "install failed");
      render();
      UI().notify?.(failure, { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  async function refreshNinferStatus() {
    await runUiAction("Refreshing NInfer status…", "NINFER", async () => {
      state.ninfer = await UI().rpc("ninferStatus");
      render();
    });
  }

  /** Optional loop adapter: existing NInfer dialog + saveNinferConfig, no download call. */
  async function openLoopAdapterSetup() {
    const dialog = window.UI && window.UI.ninferQuickDialog;
    if (typeof dialog !== "function") {
      UI().notify?.("Open NInfer loop setup from SETUP.", { tone: "", title: "NINFER LOOP" });
      return;
    }
    try {
      const saved = await dialog({
        config: state.ninfer?.config || {},
        onSave: async (patch) => {
          await UI().rpc("saveNinferConfig", patch);
          UI().notify?.("NInfer loop settings saved. Press STOP/START NINFER to apply.", { tone: "ok", title: "NInfer loop" });
        },
      });
      if (saved) {
        state.ninfer = await UI().rpc("ninferStatus").catch(() => state.ninfer);
        render();
      }
    } catch (error) {
      UI().notify?.(error?.message || String(error), { tone: "error", title: "NINFER LOOP" });
    }
  }

  function downloadCenterCard() {
    const { el } = UI();
    const top = state.topPick;
    const topInstalled = !!(top && state.catalog?.find((row) => row.id === top.id)?.installed);
    const runtimeReady = runtimeInstalled(state);
    const embeddingReady = embeddingInstalled(state);
  const semanticActive = semanticEmbeddingActive(state);
  const semanticLabel = state.embeddingState?.resolved?.label || "";
    const runtimeBytes = runtimeDownloadBytes(state);
    const embeddingBytes = embeddingDownloadBytes(state);
    const projectorBytes = top ? topPickProjectorBytes(top) : 0;
    const runtimeVersion = state.runtime?.managedLlamaCppVersion || "";
    const loopPath = String(state.ninfer?.config?.loopAdapterPath || "").trim();
    const loopPasses = Number(state.ninfer?.config?.loopPasses || 0);
    const modelsNeeded = topInstalled ? 0 : Number(top?.sizeBytes || 0) + projectorBytes;
    const dataNeeded = (runtimeReady ? 0 : runtimeBytes) + (embeddingReady ? 0 : embeddingBytes);
    const readyCount = [runtimeReady, embeddingReady, topInstalled].filter(Boolean).length;
    const diskText = modelsNeeded || dataNeeded
      ? `Disk for essentials: ${modelsNeeded ? `≈ ${fmtSize(modelsNeeded)} free in ${state.modelsDir || "the models folder"}` : ""}` +
        `${modelsNeeded && dataNeeded ? " + " : ""}` +
        `${dataNeeded ? `≈ ${fmtSize(dataNeeded)} in the CLASP data folder` : ""}. ` +
        "Sizes are the pinned-build downloads; the runtime expands on disk and auto-tune measures the real fit."
      : "Essentials are installed — no essential downloads remain.";
    const rows = [
      downloadRow({
        title: "llama.cpp runtime (managed)",
        meta: `Managed llama-server engine${runtimeVersion ? ` · ${runtimeVersion}` : ""}`,
        size: runtimeReady ? "" : runtimeBytes ? `≈ ${fmtSize(runtimeBytes)} download` : "size not reported",
        status: runtimeReady ? (state.runtime?.managedLlamaCppHealthy ? "INSTALLED · HEALTHY" : "INSTALLED") : "MISSING",
        statusTone: runtimeReady ? "ok" : "warn",
        note: runtimeReady
          ? "Used for local GGUF models, embeddings, and helper services."
          : "Install this first: local models, embeddings, and helper services run on it.",
        actions: runtimeReady ? [] : [actionButton("INSTALL RUNTIME", () => void installRuntime())],
      }),
      downloadRow({
        title: "Local embedding model (managed)",
        meta: "Qwen3-Embedding 0.6B Q8 · offline semantic memory + file search",
        size: embeddingReady ? "" : `≈ ${fmtSize(embeddingBytes)}`,
        status: embeddingReady ? (state.runtime?.embeddingHealthy ? "INSTALLED · HEALTHY" : "INSTALLED") : semanticActive ? "OPTIONAL" : "MISSING",
        statusTone: embeddingReady ? "ok" : semanticActive ? "" : "warn",
        note: embeddingReady
          ? "Local embedding retrieval is ready."
          : semanticActive
            ? `Semantic retrieval is already active via ${semanticLabel || "the configured embedding provider"}; install this only for offline/local use.`
            : "No embedding backend is active; install this or configure an embedding provider for semantic memory and search.",
        actions: embeddingReady ? [] : [actionButton(semanticActive ? "INSTALL LOCAL" : "INSTALL EMBEDDING", () => void installEmbedding())],
      }),
      downloadRow({
        title: "Recommended GGUF model · Qwen4 top pick",
        meta: top ? `${top.hfRepo} / ${top.filename}` : "No top pick in this build",
        size: top
          ? `${top.sizeBytes ? fmtSize(top.sizeBytes) : "size not reported"}${projectorBytes ? ` + ${fmtSize(projectorBytes)} vision projector` : ""}`
          : "",
        status: top ? (topInstalled ? "INSTALLED" : "MISSING") : "UNAVAILABLE",
        statusTone: top ? (topInstalled ? "ok" : "warn") : "warn",
        note: "Coding/research model with vision projector; hardware auto-tune picks the final -c/-ngl for this machine. Large download.",
        actions: top && !topInstalled ? [actionButton(`DOWNLOAD · ${fmtSize(top.sizeBytes)}`, () => void downloadCatalog(top))] : [],
      }),
      downloadRow({
        title: "NInfer loop adapter (optional, small)",
        meta: "MIT · WaveCut Looped-Qwen4-35B-A3B adapter",
        size: `≈ ${fmtSize(FALLBACK_SIZES.loopAdapter)}`,
        status: loopPath ? (loopPasses > 1 ? `CONFIGURED · ×${loopPasses}` : "CONFIGURED") : "OPTIONAL · NOT SET",
        statusTone: loopPath ? "ok" : "",
        note: "Adds recurrent depth to the NInfer boost server. CLASP never auto-downloads it: get the .ninfer adapter from Hugging Face, then choose the file with SET UP LOOP. Restart NInfer to apply.",
        actions: [
          ...(window.UI && typeof window.UI.ninferQuickDialog === "function"
            ? [actionButton("SET UP LOOP", () => void openLoopAdapterSetup(), { primary: false })]
            : []),
          actionButton("GET ADAPTER ↗", () => openExternalUrl(HF_ADAPTER_URL), { primary: false }),
        ],
      }),
      downloadRow({
        title: "NInfer base + Engram packs (large, optional)",
        meta: "Qwen4-35B-A3B Heretic V2 pack + Engram IQ4_NL · paths come from your NInfer settings",
        size: `≈ ${fmtSize(FALLBACK_SIZES.ninferBase)} + ${fmtSize(FALLBACK_SIZES.ninferEngram)}`,
        status: state.ninfer?.installed ? (state.ninfer?.healthy ? "RUNTIME RUNNING" : "RUNTIME INSTALLED") : "NOT CONFIGURED",
        statusTone: state.ninfer?.installed ? "ok" : "",
        note: "Never downloaded automatically. These packs are tens of gigabytes and machine-specific: install them once, point NInfer at the paths in SETUP, then use NINFER BOOST below.",
        actions: [actionButton("NINFER STATUS", () => void refreshNinferStatus(), { primary: false })],
      }),
    ];
    return el("div", { class: "mm-dl" },
      el("div", { class: "mm-dl-head" },
        el("div", { class: "mm-name" }, `INSTALL ESSENTIALS · ${readyCount}/3 READY`),
        el("div", { class: "mm-note", style: "margin:0" }, diskText)),
      lastError ? el("div", { class: "mm-alert" }, lastError) : "",
      ...rows,
      el("details", { class: "mm-details" },
        el("summary", {}, "Why are the large NInfer packs not one-click downloads?"),
        el("p", { class: "mm-dl-note", style: "margin:6px 0 0" },
          "The NInfer base and Engram packs are tens of gigabytes and are provisioned outside the model catalog (their paths live in SETUP → NInfer). Auto-downloading them would commit that disk space without consent, so CLASP only explains and verifies them here. The small loop adapter is separate: its size and license are shown, but it stays a manual download because it is optional.")),
      el("div", { class: "mm-progress", "aria-live": "polite" }));
  }

  function hfAccessCard() {
    const { el } = UI();
    const configured = state.hfTokenConfigured === true;
    const input = el("input", {
      class: "mm-input",
      type: "password",
      autocomplete: "off",
      spellcheck: "false",
      "data-mm-token": "1",
      "aria-label": "Hugging Face read token",
      placeholder: configured
        ? "token stored — leave blank to keep, or paste a new token"
        : "paste a READ token (only gated repositories need one)",
    });
    const save = el("button", { class: "mm-btn primary", type: "button", "data-mm-action": "hf-save", onClick: () => void saveHfTokenFromCard(input) }, "SAVE TOKEN");
    const clear = el("button", { class: "mm-btn", type: "button", "data-mm-action": "hf-clear", onClick: () => void clearHfToken(), hidden: !configured }, "CLEAR TOKEN");
    const link = el("button", { class: "mm-btn", type: "button", "data-mm-action": "hf-link", onClick: () => openExternalUrl(HF_TOKENS_URL) }, "CREATE READ TOKEN ↗");
    return el("div", { class: "mm-card" },
      el("h3", {}, "HUGGING FACE ACCESS"),
      el("div", { class: "mm-toolbar", style: "margin:0 0 6px" }, statusPill(configured ? "TOKEN CONFIGURED" : "NO TOKEN", configured ? "ok" : "")),
      el("p", { class: "mm-note", style: "margin:0" },
        "Public models download without a token. Add one only for gated repositories so CLASP can fetch them during install or profile import."),
      el("ul", { class: "mm-hf-list" },
        el("li", {}, "Create a token at huggingface.co/settings/tokens (button below) → New token."),
        el("li", {}, "Use READ access only: a classic token with the read role, or a fine-grained token with “Read access to public gated repositories”. Never create a write token for CLASP."),
        el("li", {}, "CLASP keeps the token on this PC and never writes it into portable profiles, exports, or logs. After saving, the field stays blank and the app shows TOKEN CONFIGURED instead of the value.")),
      el("div", { class: "mm-token-row" }, input, save, clear, link));
  }

  async function saveHfTokenFromCard(input) {
    const token = String(input?.value || "").trim();
    if (!token) {
      UI().notify?.("Paste a READ token first. Leave the field blank to keep the stored token.", { tone: "", title: "HUGGING FACE" });
      return;
    }
    await runUiAction("Saving Hugging Face token…", "HUGGING FACE", async () => {
      await UI().rpc("saveLlamaConfig", { hfToken: token });
      if (input) input.value = "";
      state.hfTokenConfigured = true;
      await refreshStateQuiet();
      render();
      UI().notify?.("Hugging Face token saved. The field stays blank and the token is never shown again.", { tone: "ok", title: "HUGGING FACE" });
    });
  }

  async function clearHfToken() {
    if (!window.confirm("Remove the stored Hugging Face token from this PC?")) return;
    await runUiAction("Clearing Hugging Face token…", "HUGGING FACE", async () => {
      await UI().rpc("saveLlamaConfig", { hfToken: "" });
      state.hfTokenConfigured = false;
      await refreshStateQuiet();
      render();
      UI().notify?.("Hugging Face token removed.", { tone: "ok", title: "HUGGING FACE" });
    });
  }

  function profileCard() {
    const { el } = UI();
    const runtimeReady = runtimeInstalled(state);
    const embeddingReady = embeddingInstalled(state);
    return el("div", { class: "mm-card" },
      el("h3", {}, "PORTABLE PROFILE"),
      el("p", { class: "mm-note", style: "margin:0" },
        "Portable profile = installed model list + Hugging Face sources + mmproj + quick picks + model settings. It contains NO HF token or provider API keys. Import it on another computer, paste a READ token there, and CLASP downloads missing files into the models folder. Hardware tuning is re-evaluated locally."),
      el("div", { class: "mm-toolbar", style: "margin:8px 0" },
        el("label", { class: "mm-note", style: "display:flex;gap:6px;align-items:center" },
          el("input", { type: "checkbox", "data-mm-runtime": "1", checked: runtimeReady, disabled: runtimeReady }),
          runtimeReady ? "llama.cpp detected" : "also install llama.cpp"),
        el("label", { class: "mm-note", style: "display:flex;gap:6px;align-items:center" },
          el("input", { type: "checkbox", "data-mm-embedding": "1", checked: embeddingReady, disabled: embeddingReady }),
          embeddingReady ? "embedding detected" : "also install embedding"),
        el("label", { class: "mm-note", style: "display:flex;gap:6px;align-items:center" },
          el("input", { type: "checkbox", "data-mm-all": "1" }), "download every library model")),
      el("div", { class: "mm-toolbar" },
        el("button", { class: "mm-btn primary", type: "button", "data-mm-action": "export", onClick: () => void exportProfile() }, "EXPORT PORTABLE PROFILE"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "import", onClick: () => void importProfile() }, "IMPORT PROFILE"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "refresh", onClick: () => void load(true) }, "REFRESH")));
  }

  function claspedCard() {
    const { el, rpc, notify } = UI();
    const data = state.clasped;
    if (!data || (!data.available && !data.selected)) return "";
    const number = n => Number(n).toLocaleString("en-US");
    const inputs = p => p.vision ? "Text + images" : "Text only";
    const warmRate = p => p.speed?.warm && p.speed.warm.context===p.context ? p.speed.warm.output : 0;
    const rows = [...data.profiles].sort((a,b)=>Number(b.installed)-Number(a.installed)||
      warmRate(b)-warmRate(a)||(b.speed?.output||0)-(a.speed?.output||0)||b.context-a.context);
    // Keep both ways of using the same checkpoint together without sharing benchmarks.
    const visionIndex=rows.findIndex(row=>row.id==="qwen4-abliterated-vision");
    if (visionIndex>=0) {
      const [vision]=rows.splice(visionIndex,1);
      const textIndex=rows.findIndex(row=>row.id==="qwen4-abliterated");
      rows.splice(textIndex<0 ? rows.length : textIndex+1,0,vision);
    }
    const active = rows.find(row=>row.id===data.selected);
    const current = data.active || active;
    const heading=el("div",{class:"mm-clasped-head"},el("h3", {}, "CLASPED / QWEN4 35B-A3B"));
    const card = el("section", { class:"mm-card mm-top mm-clasped", "aria-label":"Clasped local runtime" },
      heading,el("div", { class:"mm-name" }, data.selected
        ? (data.disconnected ? "Disconnected · " : "Selected · ") + (active?.label || data.selected) +
          (current?.context ? "  /  "+inputs(current)+" · "+number(current.context)+" CTX" : "")
        : "Choose a local model"));
    if (data.external) {
      card.append(el("p", {class:"mm-note"}, "This session belongs to the Clasped launcher. Use that window to manage the model."));
      return card;
    }
    const grid=el("div",{class:"mm-profiles",role:"group","aria-label":"Clasped model"});
    const hasUsage=Number.isFinite(data.usage?.used)&&data.usage.used>=0;
    const used=hasUsage ? Math.ceil(data.usage.used) : 0;
    heading.append(el("span",{class:"mm-note"},hasUsage ?
      (data.usage.source==="provider"?"Last prompt · ":"Estimated context · ")+number(used)+" tokens" : "Token estimate unavailable"));
    const preferred = rows.find(r=>r.id==="qwen4-heretic" && r.installed && r.vision && r.context>100000);
    let candidate = [selectedClasped,data.selected,preferred?.id,rows.find(r=>r.installed)?.id]
      .map(id=>rows.find(r=>r.installed && r.id===id)).find(Boolean);
    const info=el("div",{class:"mm-meta","aria-live":"polite"});
    const status=el("div",{class:"mm-note",role:"status"});
    const apply = el("button",{class:"mm-btn primary",type:"button","data-mm-action":"clasped-use"},"LOAD & USE");
    const restore = el("button",{class:"mm-btn",type:"button","data-mm-action":"clasped-release"},"RESTORE SAVED PROVIDER");
    const options=new Map();
    const measured=rows.filter(r=>r.installed&&r.speed);
    const comparable=measured.filter(r=>warmRate(r)>0);
    const fastest=comparable.length>1 ? Math.max(...comparable.map(warmRate)) : 0;
    const leader=comparable.filter(r=>fastest>0&&warmRate(r)>=fastest*0.98);
    const details=el("details",{class:"mm-note"},el("summary",{},"How speed was measured · RTX 4090"),
      el("div",{},"Warm JS uses the same short JavaScript prompt after warm-up, reasoning off, 256 output tokens. Mixed runs include first requests and different prompts or load settings. Compare like measurements. First text excludes model load. Larger contexts, tool calls and competing workloads can change the ranking."));
    if(leader.length>1){
      card.append(el("div",{class:"mm-note"},"Fastest warm JS results are within 2% · "+leader.map(p=>p.label).join(" and ")+"."));
    }else if(leader.length===1){
      card.append(el("div",{class:"mm-note"},"Fastest on short code after warm-up · "+leader[0].label+
        "  /  ≈ "+number(fastest)+" tokens per second across "+comparable.length+" tested profiles."));
    }
    const sync=()=>{
      const row=candidate;
      for(const [id,button] of options) button.setAttribute("aria-pressed",String(id===row?.id));
      apply.disabled = !row?.installed || data.running || data.busy;
      restore.disabled = data.running || data.busy;
      apply.textContent = row && row.id===data.selected ? (data.disconnected ? "RECONNECT" : "RELOAD IF IDLE") : data.selected ? "SWITCH MODEL" : "LOAD & USE";
      info.textContent = row ? [row.label,inputs(row),number(row.context)+" tokens",row.draft.toUpperCase(),"T"+row.depth].join("  ·  ") : "No model files available";
      if(row && row.id===data.selected && !data.disconnected && data.expertCacheMiB) {
        info.textContent+=" · Expert cache at load "+number(data.expertCacheMiB)+" MiB";
      }
      status.textContent = data.running ? "Finish or cancel the current run to switch models."
        : data.placement==="disk" ? "Disk experts active. Free system memory, then restore and reload for speed."
        : state.ninfer?.running ? "NInfer is running separately. Stop it before loading Clasped to free GPU memory."
        : row && used>=row.context ? "This context may require compaction. Choose a larger window to keep more history."
        : row && row.context<98304 ? "Short tasks only · choose a larger window for long sessions. Your saved provider stays unchanged."
        : "Applies to Chat and IDE for this session. Your saved provider stays unchanged.";
    };
    for(const row of rows) {
      const remaining=row.context-used;
      const recommended=row===preferred;
      const tag=!row.installed?"FILES MISSING":row.id===data.selected&&!data.disconnected?"ACTIVE":recommended?"RECOMMENDED":"";
      const cap=el("span",{class:"mm-cap"+(row.vision?" images":"")},inputs(row).toUpperCase());
      const estimate=hasUsage ? (remaining<0 ? "≈ "+number(-remaining)+" over" : "≈ "+number(remaining)+" left") : "Usage unknown";
      const s=row.speed;
      const badge = leader.includes(row) ? (leader.length===1?"FASTEST WARM JS":"TOP WARM JS · WITHIN 2%") : "";
      const rate=s ? el("span",{class:"mm-profile-speed"},
        el("b",{},(warmRate(row)?"Warm JS":"Mixed")+" ≈ "+number(warmRate(row)||s.output)+" tok/s"),
        badge?el("span",{class:"mm-speed-win"},badge):"",
        warmRate(row)?el("span",{},"Mixed "+number(s.output)+" tok/s"):el("span",{},"Warm JS unmeasured"),
        row.context!==s.context?el("span",{},"tested at "+number(s.context)+" CTX"):"")
        : el("span",{class:"mm-profile-speed"},"Speed unmeasured");
      if (s) details.append(el("div",{},row.label+" · "+number(s.context)+" CTX · "+(warmRate(row)?s.warm.samples+" warm samples · ":"")+s.samples+" mixed samples, "+s.low+"–"+s.high+
        " tok/s · "+(s.long ? s.long.toFixed(2)+"s to first text at 37K input" : "37K input unmeasured")));
      const button=el("button",{type:"button",class:"mm-profile","data-mm-action":"clasped-pick","data-profile":row.id,
        disabled:!row.installed || data.busy || data.running},
        el("span",{class:"mm-profile-row"},cap,tag?el("span",{class:"mm-badge "+(!row.installed?"warn":tag==="ACTIVE"?"ok":"hot")},tag):""),
        el("span",{class:"mm-name"},row.label+(row.context<98304?" · Short tasks":"")),rate,
        !row.vision ? el("span",{class:"mm-ctx"},"No screenshot review · source and runtime checks only") : "",
        row.id==="qwen4-abliterated-vision" ? el("span",{class:"mm-ctx"},"CPU image encoding · longer requests move 4 layers to RAM") : "",
        s?.warm?.cache && warmRate(row) ? el("span",{class:"mm-ctx"},
          "Warm JS · "+number(s.warm.cache)+" MiB cache "+number(s.warm.output)+" tok/s · "+number(s.warm.compactCache)+" MiB "+number(s.warm.compact)+" tok/s") : "",
        s?el("span",{class:"mm-ctx"},"First text · 7K input "+s.first.toFixed(2)+"s"+(s.long?" / 37K input "+s.long.toFixed(2)+"s":"")):"",
        el("span",{class:"mm-profile-row mm-ctx"+(remaining<=0?" over":"")},
          el("span",{},number(row.context)+" CTX"),el("span",{},estimate)),
        el("span",{class:"mm-ctx-track","aria-hidden":"true"},el("span",{style:"width:"+Math.min(100,used*100/row.context)+"%"})));
      button.addEventListener("click",()=>{if(!busy){selectedClasped=row.id;candidate=row;sync();}});
      options.set(row.id,button);
      grid.append(button);
    }
    const change=async id=>runUiAction(id?"Loading Clasped…":"Releasing Clasped…","Clasped",async()=>{
      state.clasped=await rpc(id?"claspedSelect":"claspedRelease",id?{id}:{});
      selectedClasped=id;
      await window.ClaspApp?.refreshChrome?.();
      window.dispatchEvent(new CustomEvent("clasped-selection",{detail:{id,usage:state.clasped.usage}}));
      render();
      notify?.(id?"Clasped is ready · "+id:"Restored the saved provider",{title:"Clasped",tone:"ok"});
    });
    apply.addEventListener("click",()=>{if(candidate)void change(candidate.id);});
    restore.addEventListener("click",()=>void change(""));
    sync();
    card.append(grid,info,el("div",{class:"mm-toolbar"},apply,data.selected?restore:""),
      el("div",{class:"mm-progress-inline","data-clasped-progress":"",role:"status",hidden:true,style:"margin-top:6px;color:#d8ff00"}),
      status,el("div",{class:"mm-note"},"Space left is estimated before new input, tools, images and reply tokens."),
      measured.length?details:"");
    return card;
  }

  function render() {
    if (!panel) return;
    const { el } = UI();
    const body = panel.querySelector(".mm-body");
    body.textContent = "";
    if (!state) {
      body.append(el("p", { class: "mm-note" },
        lastError ? `Model overview unavailable: ${lastError}` : "Loading model overview…"));
      return;
    }
    const top = state.topPick;
    const runtimeState = state.runtime || {};
    const llamaDetected = runtimeState.llamaServerInstalled === true || runtimeState.managedLlamaCppInstalled === true;
    const embeddingDetected = runtimeState.embeddingInstalled === true;
    const topInstalled = top && state.catalog.find((row) => row.id === top.id)?.installed;
    const topCard = el("div", { class: "mm-card mm-top" },
      el("h3", {}, "LLAMA.CPP  /  TOP PICK"),
      el("div", { class: "mm-name" }, top ? top.label : "Qwen4 top pick not available in this build"),
      el("div", { class: "mm-meta" },
        top
          ? `${top.hfRepo} / ${top.filename} · ${fmtGb(top.sizeBytes)} · ${top.vision ? "vision + mmproj" : "text"} · ${topInstalled ? "installed" : "download available"}`
          : ""),
      el("p", { class: "mm-note", style: "margin:8px 0 0" },
        "Current recommended local model for coding, research and RE. Qwen4 35B-A3B MoE, 98,304-token tested profile, vision projector, q8_0 KV. Hardware auto-tune chooses the final -c/-ngl for this machine."),
      el("div", { class: "mm-toolbar" },
        !topInstalled
          ? el("button", { class: "mm-btn primary", type: "button", "data-mm-action": "download", onClick: () => top && void downloadCatalog(top) }, "DOWNLOAD TOP PICK")
          : el("span", { class: "mm-badge ok" }, "TOP PICK INSTALLED")));

    const current = el("div", { class: "mm-card" },
      el("h3", {}, "LLAMA.CPP  /  CURRENT"),
      el("div", { class: "mm-name" }, state.currentModel?.filename || "No local model selected"),
      el("div", { class: "mm-meta" }, state.currentModel?.path || `models folder: ${state.modelsDir || "(not configured)"}`),
      el("div", { class: "mm-meta" }, state.modelsDir ? `models folder: ${state.modelsDir}` : ""),
      el("div", { class: "mm-meta" }, state.modelsDirIsLmStudio ? "LM Studio layout detected" : "folder is not ~/.lmstudio/models — downloads use LM Studio publisher/model folders inside it"),
      el("div", { class: "mm-toolbar" },
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "folder", onClick: () => void chooseFolder() }, "CHANGE MODELS FOLDER"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "refresh", onClick: () => void load(true) }, "REFRESH")));

    const runtime = el("div", { class: "mm-card" },
      el("h3", {}, "RUNTIME / ADDONS"),
      el("div", { class: "mm-note" },
        `llama-server: ${runtimeState.llamaServerInstalled ? "detected" : "missing"}${runtimeState.configuredServerBinary ? ` · ${runtimeState.configuredServerBinary}` : ""}`),
      el("div", { class: "mm-note" },
        `managed llama.cpp: ${runtimeState.managedLlamaCppInstalled ? `installed${runtimeState.managedLlamaCppVersion ? ` · ${runtimeState.managedLlamaCppVersion}` : ""}${runtimeState.managedLlamaCppHealthy ? " · healthy" : ""}` : "not installed"}`),
      el("div", { class: "mm-note" },
        `embedding: ${embeddingDetected ? `installed${runtimeState.embeddingVersion ? ` · ${runtimeState.embeddingVersion}` : ""}${runtimeState.embeddingHealthy ? " · healthy" : ""}` : "not installed"}`),
      el("div", { class: "mm-toolbar" },
        el("button", {
          class: llamaDetected ? "mm-btn" : "mm-btn primary",
          type: "button",
          "data-mm-action": "runtime",
          disabled: llamaDetected,
          title: llamaDetected ? "llama.cpp is already detected on this machine" : "Install the managed llama.cpp runtime",
          onClick: () => void installRuntime(),
        }, llamaDetected ? "LLAMA.CPP DETECTED" : "INSTALL LLAMA.CPP"),
        el("button", {
          class: embeddingDetected ? "mm-btn" : "mm-btn primary",
          type: "button",
          "data-mm-action": "embedding",
          disabled: embeddingDetected,
          title: embeddingDetected ? "The local embedding model is already installed" : "Install the managed embedding model",
          onClick: () => void installEmbedding(),
        }, embeddingDetected ? "EMBEDDING DETECTED" : "INSTALL EMBEDDING")));

    const embeddingCard = (() => {
    const { rpc, notify } = UI();
    const embeddingState = state.embeddingState || {};
    const choices = Array.isArray(embeddingState.models) ? embeddingState.models : [];
    const recognized = choices.filter((choice) => choice.recognized === true && choice.installed !== false);
    const activeId = embeddingState.resolved?.id || "";
    const activeLabel = embeddingState.resolved?.label || "";
    const activeSource = embeddingState.resolved?.ref?.source || "";
    const activeRow = embeddingState.resolved
      ? el("div", { class: "mm-row" },
          el("div", {},
            el("div", { class: "mm-name" }, `ACTIVE BACKEND · ${activeLabel}`),
            el("div", { class: "mm-meta" }, `${activeSource} embedding · ${embeddingState.resolved.healthy ? "healthy" : "unhealthy"}`),
            el("div", { class: "mm-note" }, activeSource === "provider"
              ? "This is a cloud/provider embedding backend. Installing the local embedding model makes semantic retrieval work offline."
              : "This backend is used for semantic retrieval now.")),
          statusPill("ACTIVE", "ok"))
      : "";
    const row = (choice) => {
      const isActive = choice.id === activeId;
      const use = el("button", {
        class: isActive ? "mm-btn" : "mm-btn primary",
        type: "button",
        "data-mm-action": "embedding-use",
        disabled: isActive,
        title: `Use ${choice.label} for semantic retrieval`,
        onClick: async () => {
          use.disabled = true;
          try {
            await rpc("saveEmbeddingConfig", { embedding: { mode: "selected", selected: choice.ref } });
            try { await rpc("embeddingProbe", { ref: choice.ref }); }
            catch (error) { notify(`Selected, but probe failed: ${error.message || error}`, { tone: "warn", title: "EMBEDDING" }); }
            state.embeddingState = await rpc("embeddingModels").catch(() => state.embeddingState);
            render();
            notify(`Embedding: ${choice.label}`, { tone: "ok", title: "EMBEDDING" });
          } catch (error) { notify(error.message || String(error), { tone: "error", title: "EMBEDDING" }); }
          finally { use.disabled = false; }
        },
      }, isActive ? "ACTIVE" : "USE");
      return el("div", { class: "mm-row" },
        el("div", {},
          el("div", { class: "mm-name" }, choice.label || "(embedding model)"),
          el("div", { class: "mm-meta" }, `${choice.ref?.source === "managed" ? "managed" : "local file"}${choice.sizeBytes ? ` · ${fmtGb(choice.sizeBytes)}` : ""}`),
          el("div", { class: "mm-note" }, choice.reason || (choice.recognized ? "recognized embedding family" : "not recognized as an embedding model"))),
        el("div", { class: "mm-toolbar" }, use));
    };
    const auto = el("button", { class: "mm-btn", type: "button", "data-mm-action": "embedding-auto" }, "AUTO");
    auto.addEventListener("click", async () => {
      auto.disabled = true;
      try {
        await rpc("saveEmbeddingConfig", { embedding: { mode: "auto" } });
        state.embeddingState = await rpc("embeddingModels").catch(() => state.embeddingState);
        render();
        notify("Embedding selection: AUTO", { tone: "ok", title: "EMBEDDING" });
      } catch (error) { notify(error.message || String(error), { tone: "error", title: "EMBEDDING" }); }
      finally { auto.disabled = false; }
    });
    return el("div", { class: "mm-card" },
      el("h3", {}, "LOCAL EMBEDDING MODELS"),
      el("div", { class: "mm-name" }, activeLabel ? `ACTIVE: ${activeLabel}` : "NO ACTIVE EMBEDDING"),
      el("div", { class: "mm-note" },
        "Embeddings add a semantic vector lane to capsule / know-how retrieval; they do not change model generation by themselves. " +
        "Only Qwen-Embedding, Nomic-Embed and EmbeddingGemma GGUF families are recognized here — instruct/chat models are intentionally ignored."),
      activeRow,
      el("div", { class: "mm-toolbar" }, auto),
      ...(recognized.length
        ? recognized.map(row)
        : [el("div", { class: "mm-empty" },
            activeSource === "provider"
              ? `No local embedding GGUF found (${choices.filter((choice) => !choice.recognized).length} chat/instruct GGUF files ignored). Semantic retrieval currently uses ${activeLabel} (${activeSource}); ordinary instruct/chat models are not embedding models.`
              : `No recognized embedding model found (${choices.filter((choice) => !choice.recognized).length} chat/instruct GGUF files ignored). Install the managed embedding or place an embedding GGUF in the configured models folder.`)]),
      ...(choices.some((choice) => !choice.recognized)
        ? [el("details", { class: "mm-details" },
            el("summary", {}, "Other GGUF files were not treated as embeddings"),
            el("p", { class: "mm-note" },
              "Files whose names do not identify an embedding family are ignored for embedding use. This is why instruct/chat models do not appear above."))]
        : []));
  })();

  // NInfer card. It is built inside an IIFE that RETURNS the card: appending
    // to `ninferCard` from an initializer of that same const is a temporal dead
    // zone ReferenceError, and the old version also called bare rpc()/notify()
    // where only `el` was in scope — together they made render() throw and the
    // whole model manager show "Model overview unavailable".
    const ninferCard = (() => {
      const { rpc, notify } = UI();
      const card = el("div", { class: "mm-card mm-top" },
        el("h3", {}, "NINFER BOOST — QUICK START"),
        el("div", { class: "mm-name" }, "Qwen4-35B-A3B Heretic V2 · uncensored · 200K"),
        el("div", { class: "mm-meta" }, "DFlash2 K6 · host experts · Engram IQ4_NL · port 8090"),
        el("p", { class: "mm-note", style: "margin:8px 0 0" },
          "Local NInfer engine for this machine. Quick start stops llama.cpp, loads the .ninfer pack, waits for the server, then makes NInfer the active provider. Switch back any time in SETUP."));
      const status = el("div", { class: "mm-note", style: "margin-top:8px" }, "Checking NInfer…");
      const use = el("button", { class: "mm-btn primary", type: "button", "data-mm-action": "ninfer-use" }, "START & USE NINFER");
      const stop = el("button", { class: "mm-btn", type: "button", "data-mm-action": "ninfer-stop" }, "STOP NINFER");
      const refreshBtn = el("button", { class: "mm-btn", type: "button", "data-mm-action": "ninfer-refresh" }, "REFRESH STATUS");
      const paint = (st) => {
        if (!st) {
          status.textContent = "NInfer status unavailable — the overview read did not return a status.";
          use.disabled = true;
          stop.disabled = true;
          return;
        }
        status.textContent = st.message || (st.healthy ? `running at ${st.url}` : "not running");
        use.disabled = !!st.healthy || !!state.clasped?.selected;
        if (state.clasped?.selected) use.title = "Restore the saved provider before starting standalone NInfer.";
        stop.disabled = !st.managed;
      };
      use.addEventListener("click", async () => {
        use.disabled = true;
        status.textContent = "Starting NInfer and stopping llama.cpp…";
        try {
          const st = await rpc("ninferStart");
          paint(st);
          if (!st?.healthy) throw new Error(st?.message || "NInfer did not start");
          const port = st.port || 8090;
          await rpc("saveConfig", {
            provider: {
              provider: "ninfer",
              model: "qwen4-35b-a3b",
              contextWindow: st.config?.maxContext || 204800,
              baseUrl: `http://127.0.0.1:${port}/v1`,
              vision: true,
              useServerDefaults: true,
              apiKey: "ninfer",
            },
          });
          state.ninfer = st;
          notify("NInfer is active — model qwen4-35b-a3b", { tone: "ok", title: "NInfer boost" });
          window.ClaspApp?.refreshChrome?.();
        } catch (err) {
          notify(err.message || String(err), { tone: "error", title: "NInfer boost" });
        } finally {
          use.disabled = false;
          void refreshNinferStatus();
        }
      });
      stop.addEventListener("click", async () => {
        stop.disabled = true;
        try {
          await rpc("ninferStop");
          state.ninfer = await rpc("ninferStatus").catch(() => state.ninfer);
          paint(state.ninfer || null);
          notify("NInfer stopped", { tone: "ok", title: "NInfer boost" });
        } catch (err) {
          notify(err.message || String(err), { tone: "error", title: "NInfer boost" });
        } finally {
          stop.disabled = false;
        }
      });
      refreshBtn.addEventListener("click", () => void refreshNinferStatus());
      card.append(el("div", { class: "mm-toolbar" }, use, stop, refreshBtn), status);
      paint(state.ninfer || null);
      return card;
    })();
    const installed = el("div", { class: "mm-card" },
      el("h3", {}, `INSTALLED (${state.installed?.length || 0})`),
      ...(state.installed?.length
        ? state.installed.map((row) => modelRow(row, "installed"))
        : [el("div", { class: "mm-empty" }, "No GGUF weights found in the configured models folder.")]));

    const recommendations = el("div", { class: "mm-card" },
      el("h3", {}, "RECOMMENDED CATALOG"),
      ...(state.catalog?.filter((row) => !state.installed?.some((installedRow) => installedRow.filename === row.filename)).slice(0, 10).map((row) => modelRow(row, "recommended")) || []),
      el("div", { class: "mm-empty" }, "Recommended models can be downloaded directly; download progress appears in the RUN log/status."));

    body.append(
      setupLaunch ? setupBanner() : "",
      claspedCard(),
      state.overviewError ? el("div", { class:"mm-note", role:"alert" }, "GGUF overview unavailable · "+state.overviewError) : "",
      el("div", { class: "mm-section-title" }, "INSTALL ESSENTIALS · DOWNLOAD CENTER"),
      downloadCenterCard(),
      el("div", { class: "mm-section-title" }, "HUGGING FACE ACCESS"),
      hfAccessCard(),
      el("div", { class: "mm-grid" }, topCard, current, runtime, embeddingCard, ninferCard),
      el("div", { class: "mm-section-title" }, "PORTABLE PROFILE"),
      profileCard(),
      el("div", { class: "mm-section-title" }, "INSTALLED + QUICK PICKS"),
      installed,
      el("div", { class: "mm-section-title" }, "CATALOG"),
      recommendations);
  }

  /** One authoritative read of the three host views this modal shows. */
  async function fetchOverview() {
    const { rpc } = UI();
    const [overview, integrations, ninfer, embeddingState, clasped] = await Promise.all([
    rpc("llamaModelOverview").catch(error=>({catalog:[],installed:[],overviewError:error.message})),
    rpc("integrationsList").catch(() => []),
    rpc("ninferStatus").catch(() => null),
    rpc("embeddingModels").catch(() => null),
    rpc("claspedStatus").catch(() => null),
  ]);
    return {
      ...(overview || {}),
      integrations: Array.isArray(integrations) ? integrations : [],
      ninfer: ninfer || null,
      embeddingState, clasped,
    };
  }

  async function load(showNotice) {
    const { notify } = UI();
    if (busy) return;
    setBusy(true, "Reading model library…");
    let failure = "";
    try {
      state = await fetchOverview();
      render();
      if (showNotice) notify("Model overview refreshed", { tone: "ok", title: "MODELS" });
    } catch (error) {
      failure = String(error?.message || error || "model overview unavailable");
      state = null;
      render();
      notify(failure, { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  async function downloadCatalog(row) {
    const { rpc, notify } = UI();
    if (busy || !row) return;
    const projectorBytes = topPickProjectorBytes(row);
    const totalBytes = Number(row.sizeBytes || 0) + projectorBytes;
    if (totalBytes >= 5 * 1024 ** 3) {
      const proceed = window.confirm(
        `Download ${row.filename}?\n\n≈ ${fmtSize(totalBytes)}${projectorBytes ? " (model + vision projector)" : ""}. ` +
          "Large downloads can take a long time — keep CLASP open while the download runs.",
      );
      if (!proceed) return;
    }
    setBusy(true, `Downloading ${row.filename}…`);
    let failure = "";
    try {
      const result = await rpc("llamaDownloadModel", { repo: row.hfRepo, filename: row.filename, catalogId: row.id });
      if (!result?.ok) throw new Error(result?.message || "download failed");
      await refreshStateQuiet();
      render();
      notify(result.message || "Model downloaded", { tone: "ok", title: "MODELS" });
    } catch (error) {
      failure = String(error?.message || error || "download failed");
      notify(failure, { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  async function exportProfile() {
    const { rpc, notify } = UI();
    if (busy) return;
    setBusy(true, "Building portable profile…");
    let failure = "";
    try {
      const result = await rpc("exportModelProfile");
      if (result?.canceled) return;
      if (!result?.ok) throw new Error(result?.message || "export failed");
      notify(`Exported ${result.path}`, { tone: "ok", title: "MODEL PROFILE" });
    } catch (error) {
      failure = String(error?.message || error || "export failed");
      notify(failure, { tone: "error", title: "MODEL PROFILE" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  async function importProfile() {
    const { rpc, notify } = UI();
    if (busy) return;
    const token = panel && panel.querySelector('input[data-mm-token]')?.value || "";
    const installRuntime = !!(panel && panel.querySelector('input[data-mm-runtime]')?.checked);
    const installEmbedding = !!(panel && panel.querySelector('input[data-mm-embedding]')?.checked);
    const downloadAll = !!(panel && panel.querySelector('input[data-mm-all]')?.checked);
    setBusy(true, "Choose a portable profile JSON file…");
    let failure = "";
    try {
      const result = await rpc("importModelProfile", {
        ...(token.trim() ? { hfToken: token.trim() } : {}),
        installRuntime,
        installEmbedding,
        downloadAll,
      });
      if (result?.canceled) return;
      if (!result?.ok) throw new Error(result?.message || "import failed");
      await refreshStateQuiet();
      render();
      notify(result.message || "Model profile imported", { tone: "ok", title: "MODEL PROFILE" });
    } catch (error) {
      failure = String(error?.message || error || "import failed");
      notify(failure, { tone: "error", title: "MODEL PROFILE" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  async function chooseFolder() {
    const { rpc, notify } = UI();
    if (busy) return;
    let failure = "";
    try {
      const picked = await rpc("pickLlamaPath", { kind: "modelsDir" });
      if (!picked?.path) return;
      setBusy(true, "Updating models folder…");
      await rpc("saveLlamaConfig", { modelsDir: picked.path });
      await refreshStateQuiet();
      render();
    } catch (error) {
      failure = String(error?.message || error || "models folder change failed");
      notify(failure, { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  async function installRuntime() {
    const { rpc, notify } = UI();
    if (busy) return;
    setBusy(true, "Installing managed llama.cpp…");
    let failure = "";
    try {
      const result = await rpc("llamaInstall");
      if (!result?.ok) throw new Error(result?.message || "install failed");
      await refreshStateQuiet();
      render();
      notify(result.message || "llama.cpp installed", { tone: "ok", title: "MODELS" });
    } catch (error) {
      failure = String(error?.message || error || "install failed");
      notify(failure, { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  async function installEmbedding() {
    const { rpc, notify } = UI();
    if (busy) return;
    setBusy(true, "Installing managed embedding model…");
    let failure = "";
    try {
      const result = await rpc("integrationInstall", { id: "qwen3-embedding-0.6b-q8" });
      if (result && result.ok === false) throw new Error(result.error || result.message || "embedding install failed");
      await refreshStateQuiet();
      render();
      notify("Embedding model installed", { tone: "ok", title: "MODELS" });
    } catch (error) {
      failure = String(error?.message || error || "embedding install failed");
      notify(failure, { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "", failure);
    }
  }

  function open() {
    if (overlay) {
      void load(false);
      return;
    }
    setupLaunch = detectSetupLaunch();
    ensureCss();
    const { el } = UI();
    panel = el("div", { class: "mm-panel", role: "dialog", "aria-modal": "true", "aria-label": "CLASP model manager" });
    const closeButton = el("button", { class: "mm-close", type: "button", title: "Close model manager", onClick: close }, "CLOSE ×");
    panel.append(
      el("div", { class: "mm-head" },
        el("div", {},
          el("div", { class: "mm-title" }, "MODEL MANAGER"),
          el("div", { class: "mm-sub" }, setupLaunch
            ? "installer download center · start here"
            : "Clasped · local models · downloads · portable profile")),
        closeButton),
      el("div", { class: "mm-body" }));
    overlay = el("div", { class: "mm-overlay" });
    overlay.append(panel);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    document.addEventListener("keydown", onModelKey);
    document.body.append(overlay);
    // Keep comparisons current while a turn is running. Update only the
    // disabled comparison panel and leave download forms and scroll intact.
    const updateComparison=()=>{
      const current=panel?.querySelector(".mm-clasped");
      if(!current || busy || !state?.clasped)return;
      const fresh=claspedCard();
      if(!fresh)return;
      if(current.querySelector("details[open]"))fresh.querySelector("details")?.setAttribute("open","");
      current.replaceWith(fresh);
    };
    releaseMeter=window.clasp?.onContextUsage?.(usage=>{
      const c=state?.clasped;
      if(!c || !Number.isFinite(usage?.used) || (c.usage?.used===usage.used && c.usage?.source===usage.source))return;
      c.usage=usage;
      updateComparison();
    });
    releaseRunState=window.ClaspApp?.run?.onState?.(({running})=>{
      if(!state?.clasped || state.clasped.running===running || typeof running!=="boolean")return;
      state.clasped.running=running;
      updateComparison();
    });
    render();
    void load(false);
  }

  // --- integrated model/stop controls -----------------------------------------
  // These belong in the application chrome. A floating button over the composer
  // looked bolted-on and could cover SEND, so the controls live in the existing
  // topbar (classic + IDE) and the IDE statusbar.
  let quickStopTimer = null;
  let classicStop = null;
  let ideStop = null;
  let topbarModels = null;

  function ensureChromeControls() {
    if (!topbarModels) {
      const modelCell = document.querySelector(".model-cell");
      if (modelCell) {
        topbarModels = document.createElement("button");
        topbarModels.id = "topbarModels";
        topbarModels.type = "button";
        topbarModels.className = "btn mini topbar-models";
        topbarModels.textContent = "MODELS";
        topbarModels.title = "Model manager — install essentials (runtime, embedding, recommended model), Hugging Face access, portable profiles";
        topbarModels.addEventListener("click", open);
        Object.assign(topbarModels.style, { marginLeft: "8px", flexShrink: "0" });
        modelCell.append(topbarModels);
      }
    }
    if (!classicStop) {
      const stopCell = document.querySelector(".stop-cell");
      if (stopCell && !document.querySelector("#clasp-classic-llama-stop")) {
        classicStop = document.createElement("button");
        classicStop.id = "clasp-classic-llama-stop";
        classicStop.type = "button";
        classicStop.className = "btn danger mini";
        classicStop.textContent = "■ LLAMA";
        classicStop.title = "Stop the local llama-server (asks for confirmation)";
        classicStop.hidden = true;
        classicStop.addEventListener("click", () => void stopLlamaConfirmed());
        stopCell.insertBefore(classicStop, stopCell.querySelector("#stopRun") || null);
      } else {
        classicStop = document.querySelector("#clasp-classic-llama-stop");
      }
    }
    if (!ideStop || !ideStop.isConnected) {
      ideStop = document.querySelector("#ideStatusbar .ide-llama-status");
    }
  }

  function setChromeStopVisibility(show, status) {
    const title = show
      ? `Stop local llama-server${status?.port ? ` on port ${status.port}` : ""} (asks for confirmation)`
      : "Stop the local llama-server (asks for confirmation)";
    for (const button of [classicStop, ideStop]) {
      if (!button) continue;
      button.hidden = !show;
      button.title = title;
    }
  }

  async function syncQuickStop() {
    const { rpc } = UI();
    ensureChromeControls();
    try {
      const state = await rpc("getState");
      const provider = state?.provider?.provider || "";
      if (provider !== "llamacpp") {
        setChromeStopVisibility(false);
        return;
      }
      const status = await rpc("getLlamaStatus");
      setChromeStopVisibility(!!status?.running, status);
    } catch {
      setChromeStopVisibility(false);
    }
  }

  async function stopLlamaConfirmed() {
    const { rpc, notify, permissionDialog } = UI();
    if (!permissionDialog) return;
    try {
      const status = await rpc("getLlamaStatus");
      if (!status?.running) {
        notify("No local llama-server is running.", { tone: "info", title: "LLAMA" });
        await syncQuickStop();
        return;
      }
    } catch {
      /* the confirmation below still protects the stop action */
    }
    const decision = await permissionDialog({
      title: "■ STOP LOCAL LLAMA?",
      tool: "llamaStop",
      summary: "Stop the running llama-server process and unload the local model.",
      reason: "The model must be reloaded before the next local request. In-flight generations and any current local run will fail. Nothing is deleted.",
      explicit: true,
    });
    if (decision !== "allow" && decision !== "always" && decision !== "approve") return;
    try {
      await rpc("llamaStop");
      notify("Local llama-server stopped", { tone: "ok", title: "LLAMA" });
      await syncQuickStop();
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "LLAMA" });
    }
  }

  function installQuickStop() {
    ensureChromeControls();
    if (quickStopTimer) return;
    void syncQuickStop();
    quickStopTimer = window.setInterval(() => { void syncQuickStop(); }, 20_000);
    window.addEventListener("beforeunload", () => {
      if (quickStopTimer) window.clearInterval(quickStopTimer);
    });
  }

  window.ClaspModelManager = {
    open,
    close,
    refresh: () => load(true),
    stopLlama: stopLlamaConfirmed,
    syncStop: syncQuickStop,
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", installQuickStop, { once: true });
  else installQuickStop();
})();
