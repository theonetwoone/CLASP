/* CLASP shared MODEL MANAGER.
   One modal used by classic SETUP (chat mode) and IDE mode. It is an overview,
   downloader and portable-profile surface — not a second source of model truth:
   the host's llamaModelOverview is authoritative. */
(() => {
  "use strict";
  const UI = () => window.UI || {};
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
  let activeSection = "";
  let previousFocus;
  let setupTimer;
  let profileSelection;
  let modelSearch = "";
  const onModelKey = event => {
    if (!overlay || document.querySelector("#dialogRoot .dialog")) return;
    if (event.key === "Escape") { event.preventDefault(); close(); }
    if (event.key !== "Tab") return;
    const items = Array.from(panel.querySelectorAll("button:not(:disabled),input:not(:disabled),summary"))
      .filter(node => node.getClientRects().length);
    if (!items.length) return;
    const edge = event.shiftKey ? items[0] : items.at(-1);
    if (!panel.contains(document.activeElement) || document.activeElement === edge) {
      event.preventDefault();
      (event.shiftKey ? items.at(-1) : items[0]).focus();
    }
  };
  let selectedClasped = "";
  let releaseMeter, releaseRunState;
  let setupLaunch = false;
  let busyLabel = "";
  let busySince = 0;
  let busyTimer = null;
  let lastError = "";


  function close() {
    window.clearTimeout(setupTimer);
    activeSection = modelSearch = "";
    profileSelection = null;
    if(!busy)state=null;
    releaseMeter?.();
    releaseRunState?.();
    releaseMeter=releaseRunState=undefined;
    selectedClasped="";
    tuningDraft=null;
    document.removeEventListener("keydown", onModelKey);
    if (overlay) overlay.remove();
    overlay = null;
    panel = null;
    if (previousFocus?.isConnected) previousFocus.focus();
    previousFocus=undefined;
    // A long download can finish while the dialog is closed. Retain the
    // operation lock so reopening it cannot request another copy.
    window.clearInterval(busyTimer);
    busyTimer = null;
    lastError = "";
  }

  function paintProgress() {
    if (!panel) return;
    const progress = panel.querySelector(".mm-progress");
    if (!progress) return;
    progress.hidden = !busy && !lastError;
    progress.classList.toggle("mm-alert",!!lastError);
    const seconds = Math.max(0, Math.round((Date.now() - busySince) / 1000));
    progress.textContent = busy ? (busyLabel || "Working")+" · "+seconds+"s" : lastError;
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
    if (!panel) { if(!next)state=null; return; }
    lockActions(next);
    syncGpuButtons();
    paintProgress();
    if (!next && errorMessage) render();
  }

  function lockActions(locked) {
    panel.querySelectorAll("[data-mm-action]").forEach((control) => {
      if (locked && !control.dataset.mmWasDisabled) {
        control.dataset.mmWasDisabled = control.disabled ? "1" : "0";
        control.disabled = true;
      } else if (!locked && control.dataset.mmWasDisabled) {
        control.disabled = control.dataset.mmWasDisabled === "1";
        delete control.dataset.mmWasDisabled;
      }
    });
  }

  function modelRow(row, kind) {
    const { el } = UI();
    const installed = kind === "installed";
    const projector = topPickProjectorBytes(row);
    const size = row.sizeBytes ? fmtSize(Number(row.sizeBytes) + projector) : "Size unknown";
    const title = installed ? row.filename : row.label || row.filename;
    const meta = [
      row.vision ? "Text + images" : "Text only",
      row.suggestedCtx ? Number(row.suggestedCtx).toLocaleString("en-US")+" suggested context" : "",
      installed ? row.relPath || row.path : row.hfRepo,
      !installed && row.mmprojFilename ? (projector ? "Includes projector" : "Plus projector") : ""
    ].filter(Boolean).join(" · ");
    const control = installed
      ? el("button",{class:"mm-btn",type:"button","data-mm-action":"select",
        disabled:!!state.clasped?.selected || !!state.clasped?.running || !runtimeInstalled(state),
        onClick:()=>void useLocalModel(row)}, "Select")
      : el("button",{class:"mm-btn",type:"button","data-mm-action":"download",
        disabled:!!state.clasped?.selected || !!state.clasped?.running,
        title:"Download "+row.filename+" from Hugging Face",onClick:()=>void downloadCatalog(row)},"Download…");
    return el("div", { class:"mm-row mm-gguf" },
      el("div", { class:"mm-name",title:row.path || row.filename }, title,
        el("div",{class:"mm-meta"},meta)),
      el("div",{class:"mm-actions-row"},
        row.current ? statusPill("CURRENT","ok") : "",
        row.quick ? statusPill("QUICK") : "",
        row.external ? statusPill("EXTERNAL","warn") : "",
        row.topPick ? statusPill("TOP PICK","hot") : "",
        el("span",{class:"mm-size"},size),control));
  }

  async function useLocalModel(row) {
    if (busy || !row.path || !window.confirm("Use "+row.filename+" with llama.cpp?\n\nThis changes your saved provider and tunes this file for this PC.")) return;
    await runUiAction("Selecting "+row.filename, "llama.cpp", async () => {
      const {rpc,notify}=UI();
      const tuned=await rpc("llamaAutoTune",{modelPath:row.path,force:true});
      if (tuned?.ok===false) throw Error(tuned.message || "Auto-tune failed");
      await rpc("saveConfig",{provider:{provider:"llamacpp",model:row.filename,
        contextWindow:tuned.llama.contextSize, useServerDefaults:false,
        toolMode:tuned.profile?.toolMode,vision:!!tuned.llama.mmprojPath && tuned.llama.visionMmproj!==false}});
      await window.ClaspApp?.refreshChrome?.();
      await refreshStateQuiet();
      render();
      notify?.("Selected "+row.filename,{tone:"ok",title:"llama.cpp"});
    });
  }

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

  function localWorker(data) {
    return !!data?.selected && !data.remote && !data.external && !data.disconnected;
  }
  function canRelease(data) {
    return localWorker(data) && !data.running && !data.busy && data.setup?.phase!=="running";
  }
  function syncGpuButtons() {
    const data=state?.clasped;
    panel?.querySelectorAll('[data-mm-action="clear-gpu"],[data-mm-action="clasped-clear-gpu"]').forEach(button=>{
      button.hidden=!localWorker(data);
      button.disabled=busy || !canRelease(data);
    });
  }

  /** Release the local Clasped worker from anywhere in Models, including CONFIG. */
  async function releaseGpu() {
    if (busy || !canRelease(state?.clasped)) return;
    const selected=state.clasped.selected;
    await runUiAction("Releasing Clasped…", "Clasped", async () => {
      // Another window can switch to a linked PC while the picker is open.
      // The generic release RPC would disconnect that PC instead.
      const current=await UI().rpc("claspedStatus");
      if (!canRelease(state?.clasped) || !canRelease(current) || current.selected!==selected) {
        if(state)state.clasped=current;
        render();
        return;
      }
      let next;
      try { next = await UI().rpc("claspedRelease", {}); }
      catch (error) {
        const latest = await UI().rpc("claspedStatus").catch(() => null);
        if (state && latest) state.clasped = latest;
        throw error;
      }
      tuningDraft = null;
      if (state) {
        state.clasped = next;
        state.provider = (await UI().rpc("getState").catch(() => null))?.provider;
      }
      selectedClasped = "";
      await window.ClaspApp?.refreshChrome?.();
      window.dispatchEvent(new CustomEvent("clasped-selection", { detail: { id: "", usage: next?.usage } }));
      if (state) render(); else await load(false);
      if (next && !next.selected) UI().notify?.("Local Clasped model unloaded", { title: "Clasped", tone: "ok" });
    });
  }

  /** Refresh without changing the operation lock. */
  async function refreshStateQuiet() {
    state = await fetchOverview();
    return state;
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

  function engineCard() {
    const ready=runtimeInstalled(state), runtime=state.runtime || {};
    const version=runtime.managedLlamaCppVersion;
    return downloadRow({
      title:"llama.cpp engine", meta:ready ?
        [version, runtime.configuredServerBinary || "Local GGUF inference"].filter(Boolean).join(" · ") :
        "Install this engine to run GGUF models on this PC.",
      size:ready ? "" : fmtSize(runtimeDownloadBytes(state)),
      status:ready ? "Detected" : "Required for GGUF", statusTone:ready?"ok":"",
      actions:ready ? [] : [actionButton("Install engine",()=>void installRuntime())],
    });
  }

  function embeddingDownload() {
    const ready=embeddingInstalled(state), online=semanticEmbeddingActive(state);
    return downloadRow({
      title:"Qwen3 Embedding 0.6B", meta:"Optional local search for files and capsules",
      status:ready ? (state.runtime?.embeddingHealthy ? "Healthy" : "Installed") : online?"Optional":"Available",
      statusTone:ready?"ok":"",size:ready?"":fmtSize(embeddingDownloadBytes(state)),
      actions:ready?[]:[actionButton("Install embedding",()=>void installEmbedding())],
    });
  }

  function ninferDownloads() {
    const {el}=UI();
    const loopPath=state.ninfer?.config?.loopAdapterPath;
    return el("div", {class:"mm-card"},
      downloadRow({
        title:"Base + Engram example packs",
        meta:"Heretic V2 + Engram IQ4_NL",
        size:fmtSize(FALLBACK_SIZES.ninferBase)+" + "+fmtSize(FALLBACK_SIZES.ninferEngram),
        note:"For standalone NInfer, choose the paths to your own files in Setup.",
      }),
      downloadRow({
        title:"Optional loop adapter",
        meta:"WaveCut Looped-Qwen4-35B-A3B · MIT",
        size:fmtSize(FALLBACK_SIZES.loopAdapter),
        status:loopPath ? "Configured" : "Optional",statusTone:loopPath?"ok":"",
        note:"Choose the adapter file in Loop settings and restart NInfer to apply.",
        actions:[
          ...(typeof UI().ninferQuickDialog==="function" ?
            [actionButton("Loop settings",()=>void openLoopAdapterSetup(),{primary:false})]:[]),
          actionButton("Get adapter ↗",()=>openExternalUrl(HF_ADAPTER_URL),{primary:false})
        ]
      })
    );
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
    const {el}=UI();
    const importButton=el("input",{type:"file",accept:".json,application/json",hidden:true,
      "aria-label":"Select a portable CLASP profile","data-mm-file":"1",
      onChange:()=>void previewProfile(importButton.files?.[0])});
    const card=el("section",{class:"mm-card"},
      el("h3",{},"Portable GGUF profile"),
      el("p",{class:"mm-note"},"Move model references and quick picks to another PC. Exports exclude weights and credentials. Only import a profile from a trusted source."),
      el("div",{class:"mm-toolbar"},importButton,
        el("button",{type:"button",class:"mm-btn primary","data-mm-action":"import",onClick:()=>importButton.click()},"Choose profile…"),
        el("button",{type:"button",class:"mm-btn","data-mm-action":"export",onClick:()=>void exportProfile()},"Export profile")));
    const preview=profileSelection;
    if (!preview) return card;
    const {profile,selected}=preview;
    const total=el("div",{class:"mm-note",role:"status"});
    const submit=el("button",{class:"mm-btn primary",type:"button","data-mm-action":"import-selected",
      onClick:()=>void importProfile()},"Import selected");
    const modelList=el("div",{class:"mm-import-list"});
    const update=()=>{
      let size=0,unknown=false;
      for(const row of preview.rows) if(selected.has(row.model.id)){
        if(!row.installed){
          if(!row.model.sizeBytes)unknown=true;
          size+=Number(row.model.sizeBytes||0);
        }
        if(row.projector){
          if(!topPickProjectorBytes(row.model))unknown=true;
          size+=topPickProjectorBytes(row.model);
        }
      }
      total.textContent=selected.size+" of "+profile.models.length+" chosen · "+
        (size?fmtSize(size)+" in model downloads":"")+(unknown?(size?" + ":"")+"additional sizes unknown":size?"":"No model download");
      submit.disabled=!selected.size;
    };
    for(const row of preview.rows){
      const m=row.model;
      const check=el("input",{type:"checkbox","data-mm-choice":m.id,"data-mm-action":"choose",
        checked:selected.has(m.id), disabled:!row.available});
      check.addEventListener("change",()=>{if(check.checked)selected.add(m.id);else selected.delete(m.id);update()});
      modelList.append(el("label",{class:"mm-check"},check,
        el("span",{},String(m.label||m.filename||m.id),
          el("span",{class:"mm-meta"},row.installed?"Installed"+(row.projector?" · Fetch "+m.mmprojFilename+" from "+m.hfRepo:""):row.available?
            [m.hfRepo,m.filename,m.mmprojFilename?"Includes "+m.mmprojFilename:"",fmtSize(m.sizeBytes)].filter(Boolean).join(" · "):
            "Local file unavailable"))));
    }
    const addon=(key,label,size)=>el("label",{class:"mm-check"},
      el("input",{type:"checkbox","data-mm-action":"choose",checked:preview[key],
        onChange:e=>{preview[key]=e.target.checked}}),label+" · "+fmtSize(size));
    card.append(el("h3",{},preview.file),modelList,
      !runtimeInstalled(state)?addon("runtime","Also install llama.cpp",runtimeDownloadBytes(state)):"",
      !embeddingInstalled(state)?addon("embedding","Also install local embedding",embeddingDownloadBytes(state)):"",
      el("p",{class:"mm-note"},"Only selected entries are imported. Quick picks and the current GGUF selection may change."),total,
      el("div",{class:"mm-toolbar"},submit,actionButton("Cancel",()=>{profileSelection=null;render()},{primary:false})));
    update();
    return card;
  }

  async function previewProfile(file) {
    if (!file || busy) return;
    const currentPanel=panel;
    profileSelection=null;
    try {
      if(file.size>4*1024*1024)throw Error("Choose a portable JSON profile under 4 MB.");
      const profile=JSON.parse(await file.text());
      if(!panel || panel!==currentPanel) return;
      if(profile?.kind!=="clasp-model-profile"||profile.schemaVersion!==1||!Array.isArray(profile.models))
        throw Error("Choose a CLASP model profile JSON file.");
      if(!profile.models.length || profile.models.length>1024)throw Error("Choose a profile with 1 to 1,024 entries.");
      const rows=profile.models.map(model=>{
        if(!model || typeof model.id!=="string" || !model.id ||
          ["label","filename","hfRepo","mmprojFilename","relativePath"].some(k=>model[k]!=null && typeof model[k]!=="string") ||
          (model.sizeBytes!=null && (!Number.isSafeInteger(model.sizeBytes)||model.sizeBytes<0)))
          throw Error("This profile has an invalid model entry.");
        const installed=model.filename && state.installed?.find(m=>!m.external && m.filename.toLowerCase()===model.filename.toLowerCase());
        const available=!!(installed || (!model.localOnly && model.hfRepo && model.filename));
        const projector=model.mmprojFilename && !model.localOnly && model.hfRepo &&
          installed?.mmprojPath?.split(/[\\/]/).pop().toLowerCase()!==model.mmprojFilename.toLowerCase();
        return {model,installed,available,projector};
      });
      if(new Set(rows.map(r=>r.model.id)).size!==rows.length)throw Error("This profile contains duplicate model IDs.");
      profileSelection={profile,file:file.name,rows,selected:new Set()};
      lastError="";
    }catch(error){lastError=String(error.message||error)}
    render();
  }

  const number = n => Number(n).toLocaleString("en-US");
  const inputs = p => p.vision ? "Text + images" : "Text only";
  const warmRate = p => p.speed?.warm && p.speed.warm.context===p.context ? p.speed.warm.output : 0;
  const setupRunning = () => state?.clasped?.setup?.phase==="running";
  const launchBlocked = () => setupRunning() || state?.clasped?.running || state?.clasped?.busy;

  function scheduleSetupPoll() {
    window.clearTimeout(setupTimer);
    const target=panel;
    if(!target || !setupRunning()) return;
    setupTimer=window.setTimeout(async()=>{
      if(panel!==target) return;
      if(busy){scheduleSetupPoll();return}
      const previous=state.clasped;
      try{
        const data=await UI().rpc("claspedStatus");
        if(panel!==target || state?.clasped!==previous || busy) return;
        state.clasped=data;
        if(!setupRunning()){
          if(data.setup?.phase==="complete"){
            const pack=data.catalog?.find(row=>row.key===data.setup.key);
            const added=data.profiles?.filter(row=>row.installed && pack?.profiles.includes(row.id));
            selectedClasped=(added?.find(row=>row.vision)||added?.[0])?.id || selectedClasped;
          }
          render();
        }else paintSetup();
      }catch(error){
        if(panel===target)paintSetup("Checking setup again… "+String(error.message||error));
      }finally{if(panel===target)scheduleSetupPoll()}
    },1000);
  }

  function paintSetup(override) {
    const message=panel?.querySelector(".mm-transfer-message");
    const job=state?.clasped?.setup;
    if(!message || !job)return;
    const label=state.clasped.catalog?.find(c=>c.key===job.key)?.label || job.key;
    const display={running:"Setting up",complete:"Ready",cancelled:"Cancelled",failed:"Setup failed"};
    const text=override || [display[job.phase],label,job.message].filter(Boolean).join(" · ");
    if(message.textContent!==text)message.textContent=text;
  }

  async function setupClasped(key,mode) {
    if(busy || (key && (launchBlocked() || state.clasped?.selected)))return;
    await runUiAction(key?"Choose the model folder…":"Cancelling setup…","Clasped",async()=>{
      const next=await UI().rpc(key?"claspedSetup":"claspedSetupCancel",key?{key,mode}:{});
      if(!state)return;
      if(next && !next.canceled && !next.cancelled)state.clasped=next;
      render();
    });
  }

  function claspedCatalog(data) {
    const {el}=UI();
    const available=data.catalog?.filter(entry=>!entry.installed)||[];
    if(!data.bundled || !available.length)return "";
    const section=el("section",{class:"mm-card mm-catalog","aria-label":"Available Clasped models"},
      el("h3",{},"Available to install"),
      el("p",{class:"mm-note"},"Download one model or verify files you already have. Sizes include adapters. Engine libraries may need extra space and internet access."));
    if(data.selected)section.append(el("p",{class:"mm-note"},"Restore the saved provider above to set up another model."));
    for(const entry of available){
      const modes=(data.profiles||[]).filter(row=>entry.profiles.includes(row.id));
      const button=(mode,text)=>el("button",{class:"mm-btn"+(mode==="download"?" mm-download":""),type:"button",
        "data-mm-action":"clasped-"+mode,"data-key":entry.key,"aria-label":text+" "+entry.label,
        disabled:launchBlocked() || !!data.selected,onClick:()=>void setupClasped(entry.key,mode)},text+"…");
      const source=el("details",{class:"mm-details"},
        el("summary",{},"Files and licenses"),
        ...entry.sources.map(item=>el("div",{class:"mm-meta"},String(item.repo)+" · "+String(item.license),
          /^https:\/\/huggingface\.co\//i.test(item.url)?
            el("button",{class:"mm-linkish",type:"button",onClick:()=>openExternalUrl(item.url)},"View ↗"):"")));
      section.append(el("div",{class:"mm-package","data-package":entry.key},
        el("div",{},el("div",{class:"mm-pack-title"},entry.label),
          ...modes.sort((a,b)=>Number(b.vision)-Number(a.vision)).map(row=>
            el("div",{class:"mm-pack-mode"},el("span",{class:"mm-cap"+(row.vision?" images":"")},inputs(row)),
              " · "+number(row.context)+" CTX"+
              (warmRate(row)?" · ≈ "+number(warmRate(row))+" tok/s warm JS":
                row.speed?" · ≈ "+number(row.speed.output)+" tok/s mixed"+(row.context===row.speed.context?"":" at "+number(row.speed.context)+" CTX"):""))),
          modes.length>1?el("div",{class:"mm-note"},"Both modes share this download."):"",
          source),
        el("div",{class:"mm-pack-actions"},el("strong",{class:"mm-size",title:number(entry.bytes)+" bytes"},fmtSize(entry.bytes)),
          button("import","Use files"),button("download","Download"))));
    }
    if(launchBlocked()&&!setupRunning())section.append(el("p",{class:"mm-note"},"Finish the current run or model change before starting setup."));
    return section;
  }

  // The companion owns pairing, consent and revocation. These shortcuts only
  // bring its window forward, even while the desktop agent is running.
  const phoneLinkAvailable = () => window.clasp?.platform === "win32" && typeof window.clasp.openPhoneLink === "function";
  let openingPhoneLink = false;
  async function openPhoneLink(event) {
    if (openingPhoneLink) return;
    const button = event.currentTarget;
    openingPhoneLink = true;
    button.setAttribute("aria-busy","true");
    try {
      const reply = await window.clasp.openPhoneLink();
      if (!reply?.ok) throw new Error(reply?.error || "Could not open CLASP Link.");
    } catch (error) {
      UI().notify(error.message || String(error), { title:"Pair phone", tone:"error" });
    } finally {
      openingPhoneLink = false;
      button.removeAttribute("aria-busy");
    }
  }

  function phoneLinkButton(compact) {
    const { el } = UI();
    const ns = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(ns,"svg");
    icon.setAttribute("viewBox","0 0 24 24");
    icon.setAttribute("aria-hidden","true");
    const path = document.createElementNS(ns,"path");
    path.setAttribute("d","M5 2h9q2 0 2 2v16q0 2-2 2H5q-2 0-2-2V4q0-2 2-2ZM8 5h3M9 19h1M19 8q2 4 0 8M22 5q3 7 0 14");
    icon.append(path);
    return el("button", {
      type:"button", class:compact ? "btn mini phone-link" : "mm-btn phone-link",
      title:"Pair a phone or manage sharing in CLASP Link", "aria-label":"Pair phone",
      onClick:openPhoneLink
    }, icon, el("span", {}, "Pair phone"));
  }

  let laptopPending=false;
  const laptopAvailable=()=>window.clasp?.platform==="win32" && typeof window.clasp.openLaptopLink==="function";
  function laptopCard() {
    const {el,rpc,notify}=UI();
    const data=state.clasped;
    const pc=data?.laptop;
    if(!pc)return el("p",{class:"mm-note"},state.claspedError || "Refresh Models to check PC linking.");
    const locked=!!(data.running || data.busy || setupRunning());
    const local=!!(data.external || (data.selected && !data.remote));
    const button=(label,action,primary=false,disabled=locked)=>{
      const btn=el("button",{class:"mm-btn"+(primary?" primary":""),type:"button",
        "data-mm-action":"linked-pc",onClick:action},label);
      btn.disabled=disabled;
      return btn;
    };
    const note=text=>el("p",{class:"mm-note"},text);
    const client=el("section",{class:"mm-card"},
      el("div",{class:"mm-row"},el("h3",{},"Use another PC’s model"),
        statusPill(data.remote ? (data.disconnected?"DISCONNECTED":"LINKED") : (pc.remembered?"SAVED":"PAIR"),pc.connected?"ok":"")));
    const actions=el("div",{class:"mm-actions-row"});
    const progress=el("div",{class:"mm-actions-row",role:"status"},
      note("Connecting… Approve pairing on the sharing PC if prompted."),
      el("button",{type:"button",class:"mm-btn",onClick:()=>void rpc("claspedLaptop",{action:"cancel"}).catch(()=>{})},"Cancel"));
    progress.hidden=!laptopPending;
    function change(action,options={}) {
      return runUiAction(action==="pair"?"Waiting for PC approval…":"Updating link…","Linked PC",async()=>{
        laptopPending=["pair","reconnect","refresh"].includes(action);
        progress.hidden=!laptopPending;
        try {
          const next=await rpc("claspedLaptop",{action,...options});
          if(!next.cancelled) {
            if(state) {
              state.clasped=next;
              state.provider=(await rpc("getState").catch(()=>null))?.provider;
            }
            selectedClasped="";
            await window.ClaspApp?.refreshChrome?.();
            window.dispatchEvent(new CustomEvent("clasped-selection",{detail:{id:next.selected,usage:next.usage}}));
            notify?.(next.remote?"Using "+next.selected+" on "+next.laptop.name:
              (action==="forget"?"Pairing removed from this PC":"Saved provider restored"),{title:"Linked PC",tone:"ok"});
          }
        } catch(error) {
          const latest=await rpc("claspedStatus").catch(()=>null);
          if(state && latest)state.clasped=latest;
          throw error;
        } finally {
          laptopPending=false;
          progress.hidden=true;
          if(panel)render();
        }
      });
    }
    if(local) {
      client.append(note("Release the local model in Clasped before connecting. You can still share this model below."));
    } else {
      if(locked)client.append(note("Finish the current run or setup before changing the connection."));
      if(data.remote || pc.remembered) {
        client.append(el("div",{class:"mm-name"},[pc.name,pc.address].filter(Boolean).join(" · ") || "Saved PC"));
        if(data.remote) {
          const active=data.active;
          client.append(note(data.selected+" · "+(active?.vision?"Text + images":"Text only")+" · "+
            Number(active?.context || pc.contextTokens).toLocaleString("en-US")+" context tokens"),
            note("Requests go to this PC. Files and commands remain under your laptop’s control. Check the model after switching it on the host."));
          if(pc.connected)actions.append(button("Check model",()=>change("refresh"),true));
          actions.append(button("Disconnect",()=>change("disconnect")));
        } else {
          client.append(note("Enable sharing on the other PC and keep it awake."));
          actions.append(button("Reconnect & use",()=>change("reconnect"),true));
        }
        if(pc.remembered)actions.append(button("Forget",()=>change("forget")));
      } else {
        const input=el("input",{class:"mm-input",type:"password",autocomplete:"off",spellcheck:"false",
          "aria-label":"One-time laptop pairing code",placeholder:"Paste a one-time laptop code","data-mm-action":"pc-code"});
        const remember=el("input",{type:"checkbox","data-mm-action":"pc-remember"});
        remember.checked=true;
        const pair=button("Pair & use",()=>{
          const code=input.value.trim();
          if(!code){input.focus();return;}
          input.value="";
          void change("pair",{code,remember:remember.checked});
        },true);
        input.addEventListener("keydown",event=>{if(event.key==="Enter"){event.preventDefault();event.stopPropagation();pair.click();}});
        client.append(note("On your desktop, load a Clasped model and select Share this PC. Copy its laptop code here and approve on the desktop."),
          el("div",{class:"mm-token-row"},input,pair),
          el("label",{class:"mm-check"},remember,"Remember this PC for reconnect"));
      }
    }
    client.append(actions,progress);
    const share=button("Share this PC",()=>void runUiAction("Opening CLASP Link…","CLASP Link",async()=>{
      const result=await window.clasp.openLaptopLink();
      if(!result?.ok)throw Error(result?.error || "Could not open CLASP Link.");
    }),false,!!data.remote || !local || data.disconnected);
    const host=el("section",{class:"mm-card"},el("h3",{},"Share this PC’s model"),
      note(data.remote?"Disconnect before hosting a local model.":local?"Keep CLASP and CLASP Link open while sharing. The laptop gets model access only.":
        "Load a local model in Clasped to enable sharing."),share);
    return [el("h2",{},"Linked PC"),client,host,
      note("Away from home? Connect both PCs to the same private Tailscale network and choose the Tailscale address in CLASP Link before pairing. No router port forwarding is needed.")];
  }

  // A draft is private to the open card. Only Apply changes the main process.
  let tuningDraft=null;
  function showModelCard(focus) {
    render();
    const content=panel?.querySelector(".mm-content");
    if(content)content.scrollTop=0;
    content?.querySelector(focus)?.focus({preventScroll:true});
  }
  function tuningCard(row,data,apply) {
    const {el}=UI();
    const values=tuningDraft.values;
    const initial=row.tuning||{};
    const fields=new Map();
    const labels={
      context:["Context · tokens","Memory / Speed","Larger windows keep more history. Long prompts take more memory and time to read."],
      expertCacheMiB:["GPU expert cache · MiB","Memory / Speed","Lower frees VRAM for other apps. Fetching weights from RAM can slow generation."],
      cpuMoe:["CPU expert layers","Memory / Speed","Higher moves more work to system RAM and CPU, freeing VRAM at the cost of speed."],
      temperature:["Temperature","Quality","Lower favors predictable answers. Higher adds variety but can make tool calls less reliable."],
      topP:["Top P","Quality","Lower narrows the likely choices. Higher allows more unexpected wording."],
      topK:["Top K","Quality","Lower limits each step to fewer choices. Higher keeps more candidates in play."],
      minP:["Min P","Quality","Higher filters out unlikely choices relative to the strongest one. Zero disables this filter."],
      presencePenalty:["Presence penalty","Quality","Positive reduces repetition but can disrupt code names. Negative favors reuse."],
      maxOutputTokens:["Max reply · tokens","Speed / Quality","Lower can cut off code, reasoning or tools. Actual replies may be shorter."],
    };
    const closeConfig=()=>{
      if(busy)return;
      tuningDraft=null;
      showModelCard("[data-mm-action=clasped-config]");
      panel?.querySelector("[data-mm-action=clasped-config]")?.scrollIntoView({block:"nearest"});
    };
    const changed=k=>values[k]!==initial[k];
    const restore=el("button",{type:"button",class:"mm-btn","data-mm-action":"tuning-defaults",
      onClick:()=>{for(const key of Object.keys(values))delete values[key];refresh();}},"Restore defaults");
    const save=el("button",{type:"button",class:"mm-btn primary","data-mm-action":"tuning-apply",onClick:()=>{
      if(busy||launchBlocked())return;
      for(const field of fields.values())if(!field.input.reportValidity())return;
      void apply({...values});
    }});
    const note=el("div",{class:"mm-note",role:"status"});
    const grid=el("fieldset",{class:"mm-tune-grid","data-mm-action":"tuning-fields","aria-label":"Model settings"});
    const form=el("section",{class:"mm-clasped mm-tuner","aria-label":"Configure "+row.label},
      el("div",{class:"mm-tune-top"},el("button",{type:"button",class:"mm-btn","data-mm-action":"tuning-back",onClick:closeConfig},"← Models"),
        el("div",{},el("h2",{},row.label),el("div",{class:"mm-note"},"Clasped · "+inputs(row)+" · This app session")),restore),
      grid);
    const ctx=()=>values.context??row.context;
    function refresh(editing) {
      const bound=Math.min(32768,Math.floor(ctx()/1024)*256);
      if(values.maxOutputTokens>bound)values.maxOutputTokens=bound;
      for(const [key,f] of fields) {
        const {slider,input,reset,badge,hint,spec}=f;
        const max=key==="maxOutputTokens"?bound:spec.max;
        const value=values[key]??(key==="maxOutputTokens"?max:
          key==="presencePenalty"&&values.temperature===0?0:spec.initial);
        slider.max=input.max=String(max);
        slider.value=String(value);
        slider.setAttribute("aria-valuetext",number(value)+(key==="expertCacheMiB"?" MiB":""));
        const automatic=(key==="cpuMoe"||key==="expertCacheMiB")&&values[key]===undefined;
        input.required=!automatic;
        input.placeholder=automatic?"Auto":"";
        if(input!==editing)input.value=automatic?"":String(value);
        slider.style.setProperty("--filled",100*(value-spec.min)/Math.max(1,max-spec.min)+"%");
        const auto=values[key]===undefined;
        const placement=key==="cpuMoe"||key==="expertCacheMiB";
        badge.textContent=spec.locked?"Fixed":auto?(placement?"Auto":key==="maxOutputTokens"?"Auto limit":"Default"):"Custom";
        reset.disabled=auto || !!spec.locked;
        f.line.classList.toggle("custom",!auto);
        hint.textContent=labels[key][2];
        if(key==="temperature" && value===0)hint.textContent="Greedy decoding favors the most likely token. Top P, Top K and Min P have little or no effect.";
        if(key==="expertCacheMiB" && !auto)
          hint.textContent="Up to "+number(value)+" MiB for experts. Lower caps save VRAM but can slow generation.";
        if(key==="cpuMoe" && !auto)
          hint.textContent="At least "+value+" layers use CPU experts. Higher saves VRAM but usually runs slower.";
        if(key==="presencePenalty" && value===0)hint.textContent="Off. Positive discourages repetition. Negative makes repeated terms more likely.";
        if(key==="context" && !auto)hint.textContent="Shorter windows can save memory. Earlier context may need to be summarized sooner.";
        if(key==="maxOutputTokens" && !auto)hint.textContent="Up to "+number(value)+" tokens including reasoning. Short limits risk unfinished tools.";
        if(key==="context" && Number.isFinite(data.usage?.used) && data.usage.used>=value)
          hint.textContent="Current input exceeds this window. CLASP will need to compact history.";
        if(key==="context" && spec.locked)
          hint.textContent="Clasped Vision requires its full registered context window. This setting is fixed.";
      }
      const dirty=row.controls.some(c=>changed(c.key));
      const reload=["context","cpuMoe","expertCacheMiB"].some(changed);
      const active=data.selected===row.id&&!data.disconnected;
      restore.disabled=!Object.keys(values).length;
      save.disabled=!!launchBlocked() || (active&&!dirty);
      save.textContent=active?(reload?"APPLY & RELOAD":"APPLY SETTINGS"):"APPLY & LOAD";
      note.textContent=data.running?"Finish the current run to apply changes.":
        number(ctx())+" CTX · "+(active && reload?"Changes require a worker reload.":active && dirty?"Sampling changes take effect on the next request.":active?"Settings in use.":"Applies to Chat and IDE.");
    }
    for(const spec of row.controls) {
      const {key,min,max,step}=spec;
      const [label,impact]=labels[key];
      const attrs={min,max,step,"aria-label":label,"aria-describedby":"mm-hint-"+key};
      const slider=el("input",{...attrs,type:"range","data-tune":key});
      const input=el("input",{...attrs,type:"number",required:"","aria-label":label+" exact value","data-exact":key});
      if(spec.locked){slider.disabled=true;input.disabled=true;}
      const reset=el("button",{type:"button",class:"mm-tune-reset","data-reset":key,title:"Use default for "+label,"aria-label":"Reset "+label,
        onClick:()=>{delete values[key];refresh();slider.focus();}},"↺");
      const badge=el("span",{class:"mm-tune-state"});
      const hint=el("div",{id:"mm-hint-"+key,class:"mm-tune-hint"});
      const line=el("div",{class:"mm-tune-line"},
        el("div",{class:"mm-tune-title"},el("strong",{},label),badge),
        el("div",{class:"mm-tune-control"},slider,input,reset),
        el("div",{class:"mm-tune-impact"},el("span",{},impact+" · "),hint));
      const set=event=>{
        const target=event.currentTarget;
        if(!target.validity.valid||!Number.isFinite(target.valueAsNumber))return;
        values[key]=target.valueAsNumber;
        refresh(target);
      };
      slider.addEventListener("input",set);
      input.addEventListener("input",set);
      input.addEventListener("blur",()=>{if(!input.validity.valid)input.reportValidity();});
      input.addEventListener("keydown",event=>{if(event.key==="Enter"){event.preventDefault();if(input.reportValidity())input.blur();}});
      fields.set(key,{spec,line,slider,input,reset,badge,hint});
      grid.append(line);
    }
    let placement="";
    if(row.placementControls===false)placement="This controller supports sampling only. Update the Clasped kit to change placement.";
    else if(row.backend==="qwengine"){
      const fixedContext=row.controls.find(c=>c.key==="context")?.locked===true;
      placement=(row.vision?(fixedContext?"Clasped Vision requires its full window. ":"Clasped Vision accepts 65,536-204,800 context; lower windows free VRAM. "):"")+"This worker manages GPU placement automatically.";
    }
    else if(row.backend==="ninfer"){
      placement="Only the expert cache is capped. CLASP may use less. ";
      if(data.selected===row.id&&data.expertCacheMiB)placement+="Loaded cache "+number(data.expertCacheMiB)+" MiB. ";
      const w=row.speed?.warm;
      if(w?.compact && w?.compactCache)placement+="RTX 4090 warm JS at "+number(w.context)+" CTX measured "+number(w.output)+" tok/s with "+number(w.cache)+" MiB and "+number(w.compact)+" tok/s with "+number(w.compactCache)+" MiB.";
    }else if(row.backend==="llama")placement="Sets a minimum. Automatic placement can keep additional experts on CPU."+
      (data.selected===row.id&&data.cpuMoe?" Loaded on CPU · "+data.cpuMoe+" layers.":"");
    if(placement)form.append(el("p",{class:"mm-note mm-tune-placement"},placement));
    form.append(el("div",{class:"mm-tune-bottom"},note,save));
    refresh();
    return form;
  }

  function claspedCard() {
    const { el, rpc, notify } = UI();
    const data = state.clasped;
    if (!data || (!data.bundled && !data.available && !data.selected)) {
      return el("div",{class:"mm-card mm-note"},state.claspedError ?
        "Cannot read Clasped status. "+state.claspedError : "Clasped isn't available in this installation. Use a Windows build with Clasped included, or configure the standalone runtime and refresh.");
    }
    const linkedButton=laptopAvailable()?el("button",{type:"button",class:"mm-btn",onClick:()=>{
      activeSection="linked";render();
    }},"Linked PC →"):null;
    if(data.remote)return el("section",{class:"mm-card"},
      el("h2",{},"Linked PC · "+data.selected),
      el("p",{class:"mm-note"},"Disconnect in Linked PC to load a model locally."),linkedButton);
    const rows = [...(data.profiles || [])].filter(p=>p.installed || !data.bundled).sort((a,b)=>Number(b.installed)-Number(a.installed)||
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
    const heading=el("div",{class:"mm-clasped-head"},
      el("h2", {}, "Clasped"),
      data.bundled?statusPill("INCLUDED","ok"):statusPill("STANDALONE"));
    if (phoneLinkAvailable()) heading.append(phoneLinkButton(false));
    if (linkedButton)heading.append(linkedButton);
    const card = el("section", { class:"mm-clasped", "aria-label":"Clasped local runtime" },
      heading,el("p", { class:"mm-note" }, data.selected
        ? (data.disconnected ? "Disconnected · " : "In use · ") + (active?.label || data.selected) +
          (current?.context ? "  /  "+inputs(current)+" · "+number(current.context)+" CTX" : "")
        : "Qwen4 35B-A3B · RTX 4090 benchmarks. Warm JS measures short code. Mixed includes varied tasks."));
    if (data.external) {
      card.append(el("p", {class:"mm-note"}, "This session belongs to the Clasped launcher. Use that window to manage the model."));
      return card;
    }
    const catalog=claspedCatalog(data);
    if(!rows.length){
      card.append(catalog || el("div",{class:"mm-card mm-note"},"No models registered. Use Refresh after setup."));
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
    const config=el("button",{class:"mm-btn",type:"button","data-mm-action":"clasped-config",onClick:()=>{
      if(busy||!candidate?.controls?.length)return;
      tuningDraft={id:candidate.id,values:{...candidate.tuning}};
      showModelCard("[data-mm-action=tuning-back]");
    }},"CONFIG");
    const restore = el("button",{class:"mm-btn",type:"button","data-mm-action":"clasped-release"},"RESTORE SAVED PROVIDER");
    const clearGpu = el("button",{class:"mm-btn",type:"button","data-mm-action":"clasped-clear-gpu",
      title:"Stop the local Clasped worker and free its VRAM. Restores the saved provider.",
      onClick:()=>void releaseGpu()},"CLEAR GPU");
    const options=new Map();
    const measured=rows.filter(r=>r.installed&&r.speed);
    const comparable=measured.filter(r=>warmRate(r)>0);
    const fastest=comparable.length>1 ? Math.max(...comparable.map(warmRate)) : 0;
    const leader=comparable.filter(r=>fastest>0&&warmRate(r)>=fastest*0.98);
    const details=el("details",{class:"mm-details mm-benchmarks"},el("summary",{},"Speed and setup details"),
      el("p",{class:"mm-note"},"The warm JS test used a short JavaScript prompt, reasoning off and 256 output tokens on an RTX 4090. Mixed tests varied the prompts and settings and included first requests. First text excludes model load. Context remaining is an estimate before new input, tools, images and reply tokens."));
    let leaderNote="";
    if(leader.length>1)leaderNote="Fastest warm JS results are within 2% of each other.";
    else if(leader.length===1)leaderNote="Fastest on short code after warm-up · "+leader[0].label+" · ≈ "+number(fastest)+" tokens per second";
    const sync=()=>{
      const row=candidate;
      for(const [id,button] of options) button.setAttribute("aria-pressed",String(id===row?.id));
      config.hidden=!row?.controls?.length;
      config.disabled=!row?.installed||!!data.busy||setupRunning();
      config.textContent=Object.keys(row?.tuning||{}).length?"CONFIG · CUSTOM":"CONFIG";
      apply.disabled = !row?.installed || !!launchBlocked();
      restore.disabled = !!launchBlocked();
      clearGpu.hidden = !localWorker(data);
      clearGpu.disabled = !canRelease(data);
      apply.textContent = row && row.id===data.selected ? (data.disconnected ? "RECONNECT" : "RELOAD IF IDLE") : data.selected ? "SWITCH MODEL" : "LOAD & USE";
      info.textContent = row ? [row.label,inputs(row),number(row.tuning?.context??row.context)+" tokens",String(row.draft||"").toUpperCase(),"T"+row.depth].join(" · ") : "No model files available";
      if(row && row.id===data.selected && !data.disconnected && data.expertCacheMiB) {
        info.textContent+=" · Expert cache at load "+number(data.expertCacheMiB)+" MiB";
      }
      status.textContent = data.running ? "Finish or cancel the current run to switch models."
        : setupRunning() ? "Wait for model setup to finish before switching."
        : data.placement==="disk" ? "Disk experts active. Free system memory, then restore and reload for speed."
        : state.ninfer?.running ? "Stop standalone NInfer before loading Clasped to free GPU memory."
        : row && used>=(row.tuning?.context??row.context) ? "This context may require compaction. Choose a larger window to keep more history."
        : row && !row.vision ? "Text only. Choose an image profile for screenshot review."+(row.context<98304?" Best for shorter tasks.":"")
        : "Applies to Chat and IDE for this session. Your saved provider stays unchanged.";
    };
    for(const row of rows) {
      const windowSize=row.tuning?.context??row.context;
      const remaining=windowSize-used;
      const recommended=row===preferred;
      const tag=!row.installed?"FILES MISSING":row.id===data.selected&&!data.disconnected?"ACTIVE":recommended?"RECOMMENDED":"";
      const cap=el("span",{class:"mm-cap"+(row.vision?" images":"")},inputs(row).toUpperCase());
      const estimate=hasUsage ? (remaining<0 ? "≈ "+number(-remaining)+" over" : "≈ "+number(remaining)+" left") : "Usage unknown";
      const s=row.speed;
      const badge=leader.includes(row)?(leader.length===1?"FASTEST WARM JS":"TOP WARM JS"):"";
      const custom=Object.keys(row.tuning||{}).length>0;
      const rate=s?el("span",{class:"mm-profile-speed"},
        el("b",{},"≈ "+number(warmRate(row)||s.output)+" tok/s"),
        el("span",{class:badge?"mm-speed-win":""},custom?"Default benchmark":badge || (warmRate(row)?"Warm JS":"Mixed")),
        windowSize!==s.context?el("span",{},"tested at "+number(s.context)+" CTX"):"")
        :el("span",{class:"mm-profile-speed"},"Speed unmeasured");
      if(s)details.append(el("div",{class:"mm-note"},
        el("b",{},row.label),
        " · "+number(s.context)+" CTX · "+(warmRate(row)?s.warm.samples+" warm samples · ":"")+s.samples+" mixed samples, "+s.low+"–"+s.high+
        " tok/s · "+s.output+" tok/s mixed. First text at 7K input "+s.first.toFixed(2)+"s · "+(s.long ? s.long.toFixed(2)+"s at 37K input" : "37K input unmeasured")+
        (s.warm?.cache && warmRate(row)?" · Warm JS with "+number(s.warm.cache)+" MiB cache "+number(s.warm.output)+" tok/s · "+number(s.warm.compactCache)+" MiB "+number(s.warm.compact)+" tok/s":"")+
        (row.id==="qwen4-abliterated-vision"?" · CPU image encoding. Longer requests move 4 layers to RAM.":"")));
      const button=el("button",{type:"button",class:"mm-profile","data-mm-action":"clasped-pick","data-profile":row.id,
        disabled:!row.installed || !!launchBlocked()},
        el("span",{class:"mm-model"},el("b",{},row.label),el("span",{class:"mm-flags"},cap,
          tag?el("span",{class:"mm-badge "+(!row.installed?"warn":tag==="ACTIVE"?"ok":"hot")},tag):"")),
        el("span",{class:"mm-ctx"+(remaining<=0?" over":"")},
          el("span",{},number(windowSize)+" CTX"),el("span",{},estimate),
          hasUsage?el("span",{class:"mm-ctx-track","aria-hidden":"true"},
            el("span",{style:"width:"+Math.min(100,used*100/windowSize)+"%"})):""),
        rate);
      button.addEventListener("click",()=>{if(!busy){selectedClasped=row.id;candidate=row;sync();}});
      options.set(row.id,button);
      grid.append(button);
    }
    const change=async (id,tuning)=>runUiAction(id?"Loading Clasped…":"Releasing Clasped…","Clasped",async()=>{
      const payload=id?{id}:{};
      if(id&&tuning&&Object.keys(tuning).length)payload.tuning=tuning;
      let next;
      try{next=await rpc(id?"claspedSelect":"claspedRelease",payload);}
      catch(error){
        const latest=await rpc("claspedStatus").catch(()=>null);
        if(state&&latest)state.clasped=latest;
        throw error;
      }
      tuningDraft=null;
      if(state){
        state.clasped=next;
        if(!id)state.provider=(await rpc("getState").catch(()=>null))?.provider;
      }
      selectedClasped=panel?id:"";
      await window.ClaspApp?.refreshChrome?.();
      window.dispatchEvent(new CustomEvent("clasped-selection",{detail:{id,usage:next.usage}}));
      render();
      notify?.(id?"Clasped is ready · "+id:"Restored the saved provider",{title:"Clasped",tone:"ok"});
    });
    if(tuningDraft && candidate?.controls?.length && tuningDraft.id===candidate.id)
      return tuningCard(candidate,data,values=>change(candidate.id,values));
    apply.addEventListener("click",()=>{if(candidate)void change(candidate.id,candidate.tuning);});
    restore.addEventListener("click",()=>void change(""));
    sync();
    card.append(grid,el("div",{class:"mm-confirm"},el("div",{},info,status),
      el("div",{class:"mm-actions-row"},data.selected?restore:"",data.selected?clearGpu:"",config,apply)),
      leaderNote?el("div",{class:"mm-note"},leaderNote):"",measured.length?details:"",catalog);
    return card;
  }

  function ggufCard() {
    const {el}=UI();
    const folder=el("div",{class:"mm-card"},
      el("div",{class:"mm-row"},
        el("div",{},el("div",{class:"mm-name"},"Models folder"),
          el("div",{class:"mm-meta"},state.modelsDir || "Default folder",
            state.modelsDirIsLmStudio ? " · LM Studio" : "")),
        el("button",{class:"mm-btn",type:"button","data-mm-action":"folder",onClick:()=>void chooseFolder()},"Change folder…")),
      engineCard());
    const installed=state.installed||[];
    const available=(state.catalog||[]).filter(row=>!row.installed &&
      !installed.some(local=>local.filename.toLowerCase()===row.filename.toLowerCase()));
    const list=el("div",{class:"mm-library"});
    const update=()=>{
      const term=modelSearch.toLowerCase().trim();
      const matches=row=>[row.label,row.filename,row.hfRepo,row.quant].join(" ").toLowerCase().includes(term);
      const group=(title,kind,rows)=>{
        const visible=rows.filter(matches);
        return el("div", {class:"mm-card"},
          el("h3",{},title+" · "+visible.length),
          ...visible.map(row=>modelRow(row,kind)),
          visible.length?"":el("p",{class:"mm-note"},term?"No matches.":rows===installed?"No GGUF files found.":"No additional downloads."));
      };
      list.replaceChildren(group("Installed","installed",installed),group("Available","recommended",available));
      if(busy)lockActions(true);
    };
    update();
    return el("section",{},
      el("h2",{},"GGUF library"),
      el("p",{class:"mm-note"},"Use llama.cpp for local GGUF files. Downloading a model also selects it as your saved provider."),
      state.overviewError?el("div",{class:"mm-alert",role:"alert"},"GGUF overview unavailable · "+state.overviewError):"",
      folder,
      state.clasped?.selected?el("p",{class:"mm-note"},"Restore the saved provider under Clasped to change models."):
        state.clasped?.running?el("p",{class:"mm-note"},"Finish the current run before changing models."):"",
      el("input",{class:"mm-input",type:"search",value:modelSearch,"aria-label":"Search GGUF models",placeholder:"Search installed files and downloads…",onInput:e=>{modelSearch=e.target.value;update()}}),
      list);
  }

  function embeddingBackend() {
    const {el}=UI();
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
          el("div", { class: "mm-meta" }, `${choice.ref?.source === "managed" ? "managed" : "local file"}${choice.sizeBytes ? ` · ${fmtSize(choice.sizeBytes)}` : ""}`),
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
  }

  function ninferCard() {
      const {el}=UI();
      const { rpc, notify } = UI();
      const card = el("div", { class: "mm-card" },
        el("h3",{},"Standalone NInfer"),
        el("div",{class:"mm-name"},state.ninfer?.config?.modelPath || "Qwen4 35B-A3B"),
        el("p",{class:"mm-note"},"Uses your NInfer settings, stops llama.cpp and sets NInfer as the saved provider. For the Clasped version of Heretic V2, choose Clasped instead."));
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
        use.disabled = !!st.healthy || !!state.clasped?.selected || !!launchBlocked();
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
  }

  function render() {
    if (!panel) return;
    syncGpuButtons();
    const {el}=UI();
    const body=panel.querySelector(".mm-body");
    if (!state) {
      body.replaceChildren(el("p",{class:"mm-placeholder"},lastError?"Model overview unavailable. Refresh to try again.":"Reading local models…"));
      return;
    }
    const nav=el("nav",{class:"mm-nav","aria-label":"Model groups"});
    const available=state.clasped?.bundled||state.clasped?.available||state.clasped?.selected;
    if (!activeSection) activeSection=state.clasped?.remote?"linked":available?"clasped":"gguf";
    const content=el("div",{class:"mm-content","data-section":activeSection,role:"region"});
    const provider=state.provider || {};
    const current=state.clasped?.selected;
    const visible=current ? (state.clasped?.remote?"Linked PC / ":"Clasped / ")+current.replace(/^qwen4-/,"") : [provider.provider,provider.model].filter(Boolean).join(" / ");
    const now=panel.querySelector(".mm-sub");
    now.textContent=visible?(state.clasped?.disconnected?"Disconnected · ":"Current · ")+visible:"Choose a provider or a local model";
    now.title=now.textContent;
    const groups=[
      ["clasped","Clasped","Qwen4 35B-A3B",claspedCard],
      ...(laptopAvailable()?[["linked","Linked PC",state.clasped?.remote?"Connected":"Pair or share",laptopCard]]:[]),
      ["gguf","GGUF library","llama.cpp",ggufCard],
      ["ninfer","NInfer","Standalone",()=>[el("h2",{},"NInfer"),ninferCard(),ninferDownloads()]],
      ["embedding","Embeddings","Search and memory",()=>[el("h2",{},"Embeddings"),
        el("div",{class:"mm-card"},engineCard(),embeddingDownload()),embeddingBackend()]],
      ["profiles","Profiles","Import or export",()=>[el("h2",{},"Profiles"),profileCard()]],
      ["access","Hugging Face","Download access",()=>[el("h2",{},"Hugging Face"),hfAccessCard()]],
    ];
    const previous=panel.querySelector(".mm-content");
    const scroll=previous?.dataset.section===activeSection?previous.scrollTop:0;
    for(const [id,title,sub,draw] of groups) {
      const selected=activeSection===id;
      nav.append(el("button",{class:"mm-nav-btn",type:"button","data-group":id,
        "aria-current":selected?"page":null,onClick:()=>{
          if(activeSection===id)return;
          activeSection=id;
          render();
          panel.querySelector('[data-group="'+id+'"]')?.focus({preventScroll:true});
        }},el("strong",{},title),el("span",{},sub)));
      if(selected){
        content.setAttribute("aria-label",title);
        const section=draw();
        content.append(...(Array.isArray(section)?section:[section]));
      }
    }
    if(typeof window.ClaspApp?.go==="function"){
      const ide=window.ClaspIDE?.api;
      nav.append(el("button",{class:"mm-nav-btn mm-provider",type:"button",onClick:()=>{
        close();
        if(ide?.isEnabled?.())ide.disable();
        window.ClaspApp.go("setup");
      }}, el("strong",{},"Provider setup ↗"),el("span",{},ide?.isEnabled?.()?"Opens outside IDE":"Cloud and local")));
    }
    body.replaceChildren(nav,content);
    content.scrollTop=scroll;
    const job=state.clasped?.setup;
    const transfer=panel.querySelector(".mm-transfer");
    transfer.hidden=!job;
    transfer.classList.toggle("mm-alert",job?.phase==="failed");
    if(job){
      transfer.replaceChildren(el("span",{class:"mm-transfer-message",role:"status"}),
        ...(setupRunning()?[el("button",{class:"mm-btn",type:"button","data-mm-action":"clasped-cancel",
          onClick:()=>void setupClasped()},"Cancel setup")]:[]));
      paintSetup();
    }
    scheduleSetupPoll();
    if(busy)lockActions(true);
    paintProgress();
  }

  async function fetchOverview() {
    const { rpc } = UI();
    const [overview,integrations,ninfer,embeddingState,clasped,session]=await Promise.all([
      rpc("llamaModelOverview").catch(error=>({catalog:[],installed:[],overviewError:error.message})),
      rpc("integrationsList").catch(()=>[]),
      rpc("ninferStatus").catch(()=>null),
      rpc("embeddingModels").catch(()=>null),
      rpc("claspedStatus").catch(error=>({error:error.message})),
      rpc("getState").catch(()=>null)
    ]);
    return {
      ...(overview || {}),
      integrations:Array.isArray(integrations)?integrations:[],
      ninfer:ninfer || null, embeddingState:embeddingState || overview?.embeddingState,
      clasped:clasped?.error?null:clasped,claspedError:clasped?.error,provider:session?.provider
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
    const cost=row.sizeBytes ? fmtSize(totalBytes)+(projectorBytes?" including the vision projector":"") : "Unknown size";
    const extra=row.mmprojFilename&&!projectorBytes?" + "+row.mmprojFilename:"";
    if(!window.confirm("Download "+row.filename+"?\n\n"+cost+extra+"\n"+(state.modelsDir||"Default models folder")+
      "\n\nThis selects llama.cpp as your saved provider. Keep CLASP open during the download."))return;
    setBusy(true, `Downloading ${row.filename}…`);
    let failure = "";
    try {
      const result = await rpc("llamaDownloadModel", { repo: row.hfRepo, filename: row.filename, catalogId: row.id });
      if (!result?.ok) throw new Error(result?.message || "download failed");
      await window.ClaspApp?.refreshChrome?.();
      modelSearch="";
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
    const preview=profileSelection;
    if(!preview?.selected.size)return;
    const models=preview.rows.filter(r=>r.available&&preview.selected.has(r.model.id))
      .map(row=>({...row.model,selected:true,...(row.installed&&!row.projector?{localOnly:true}:{})}));
    if(!models.length)return;
    const ids=new Set(models.map(m=>m.id));
    const profile={...preview.profile,models,
      quickRuns:(Array.isArray(preview.profile.quickRuns)?preview.profile.quickRuns:[]).filter(r=>r&&ids.has(r.modelId)),
      currentModelId:ids.has(preview.profile.currentModelId)?preview.profile.currentModelId:undefined};
    setBusy(true, "Importing selected models…");
    let failure = "";
    try {
      const result = await rpc("importModelProfile", {
        profile,installRuntime:!!preview.runtime,installEmbedding:!!preview.embedding,downloadAll:false
      });
      if (result?.canceled) return;
      if (!result?.ok) throw new Error(result?.message || "import failed");
      profileSelection=null;
      await window.ClaspApp?.refreshChrome?.();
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
    previousFocus=document.activeElement;
    const { el } = UI();
    panel = el("div", { class:"mm-panel", role:"dialog", "aria-modal":"true", "aria-label":"CLASP model manager" });
    const closeButton=el("button",{class:"mm-close",type:"button",title:"Close model manager · Esc",onClick:close},"Close ×");
    const clearGpuButton=el("button",{class:"mm-btn",type:"button","data-mm-action":"clear-gpu",title:"Stop the local Clasped worker and free its VRAM. Restores the saved provider.",onClick:()=>void releaseGpu()},"CLEAR GPU");
    panel.append(
      el("div",{class:"mm-head"},
        el("div",{},el("div",{class:"mm-title"},"Models"),el("div",{class:"mm-sub"},"Reading provider…")),
        clearGpuButton,
        el("button",{class:"mm-btn",type:"button","data-mm-action":"refresh",onClick:()=>void load(true)},"Refresh"),
        closeButton),
      ...(setupLaunch?[el("div",{class:"mm-start"},"Choose a model or open Provider setup for cloud access. Nothing downloads automatically.")]:[]),
      el("div",{class:"mm-progress",role:"status",hidden:true}),
      el("div",{class:"mm-transfer",hidden:true}),
      el("div",{class:"mm-body"}));
    overlay = el("div", { class: "mm-overlay" });
    overlay.append(panel);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    document.addEventListener("keydown", onModelKey);
    document.body.append(overlay);
    closeButton.focus();
    if(busy){
      busyTimer=window.setInterval(paintProgress,1000);
      lockActions(true);
      paintProgress();
    }
    // Keep comparisons current while a turn is running. Update only the
    // disabled comparison panel and leave download forms and scroll intact.
    const updateComparison=()=>{
      const current=panel?.querySelector(".mm-clasped");
      if(!current || busy || !state?.clasped)return;
      const fresh=claspedCard();
      if(!fresh)return;
      const focused=document.activeElement;
      const markers=focused && current.contains(focused) ? [focused.dataset.profile,focused.dataset.mmAction,focused.dataset.key] : null;
      current.querySelectorAll("details").forEach((detail,i)=>{if(detail.open&&fresh.querySelectorAll("details")[i])fresh.querySelectorAll("details")[i].open=true});
      current.replaceWith(fresh);
      if(markers)Array.from(fresh.querySelectorAll("button")).find(b=>b.dataset.profile===markers[0]&&b.dataset.mmAction===markers[1]&&b.dataset.key===markers[2])?.focus({preventScroll:true});
    };
    releaseMeter=window.clasp?.onContextUsage?.(usage=>{
      const c=state?.clasped;
      if(!c || !Number.isFinite(usage?.used) || (c.usage?.used===usage.used && c.usage?.source===usage.source))return;
      c.usage=usage;
      if(!panel?.querySelector(".mm-tuner"))updateComparison();
    });
    releaseRunState=window.ClaspApp?.run?.onState?.(({running})=>{
      if(!state?.clasped || state.clasped.running===running || typeof running!=="boolean")return;
      state.clasped.running=running;
      syncGpuButtons();
      if(["gguf","ninfer","linked"].includes(activeSection)&&!busy)render();
      else updateComparison();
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
        topbarModels.title = "Choose a model, manage downloads or open provider setup";
        topbarModels.addEventListener("click", open);
        modelCell.append(topbarModels);
        if (phoneLinkAvailable()) modelCell.append(phoneLinkButton(true));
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
