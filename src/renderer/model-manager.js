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
  let overlay = null;
  let panel = null;
  let busy = false;
  let state = null;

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
@media(max-width:640px){.mm-overlay{padding:0}.mm-panel{border:0;box-shadow:none}.mm-body{padding:12px}}
`;
    document.head.appendChild(style);
  }

  function close() {
    if (overlay) overlay.remove();
    overlay = null;
    panel = null;
  }

  function setBusy(next, label) {
    busy = next;
    if (!panel) return;
    panel.querySelectorAll("button[data-mm-action]").forEach((button) => {
      button.disabled = next;
    });
    const progress = panel.querySelector(".mm-progress");
    if (progress) progress.textContent = label || "";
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

  function render() {
    if (!panel) return;
    const { el } = UI();
    const body = panel.querySelector(".mm-body");
    body.textContent = "";
    if (!state) {
      body.append(el("p", { class: "mm-note" }, "Loading model overview…"));
      return;
    }
    const top = state.topPick;
    const runtimeState = state.runtime || {};
    const llamaDetected = runtimeState.llamaServerInstalled === true || runtimeState.managedLlamaCppInstalled === true;
    const embeddingDetected = runtimeState.embeddingInstalled === true;
    const topInstalled = top && state.catalog.find((row) => row.id === top.id)?.installed;
    const topCard = el("div", { class: "mm-card mm-top" },
      el("h3", {}, "TOP PICK"),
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
          : el("span", { class: "mm-badge ok" }, "TOP PICK INSTALLED"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "export", onClick: () => void exportProfile() }, "EXPORT PROFILE"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "import", onClick: () => void importProfile() }, "IMPORT PROFILE")));

    const current = el("div", { class: "mm-card" },
      el("h3", {}, "CURRENT"),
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
      el("div", { class: "mm-note" }, `HF token: ${state.hfTokenConfigured ? "configured" : "not configured — import asks for one"}`),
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

    const ninferCard = el("div", { class: "mm-card mm-top" },
      el("h3", {}, "NINFER BOOST — QUICK START"),
      el("div", { class: "mm-name" }, "Qwen4-35B-A3B Heretic V2 · uncensored · 200K"),
      el("div", { class: "mm-meta" }, "DFlash2 K6 · host experts · Engram IQ4_NL · port 8090"),
      el("p", { class: "mm-note", style: "margin:8px 0 0" },
        "Local NInfer engine for this machine. Quick start stops llama.cpp, loads the .ninfer pack, waits for the server, then makes NInfer the active provider. Switch back any time in SETUP."),
      (() => {
        const status = el("div", { class: "mm-note", style: "margin-top:8px" }, "Checking NInfer…");
        const use = el("button", { class: "mm-btn primary", type: "button", "data-mm-action": "ninfer-use" }, "START & USE NINFER");
        const stop = el("button", { class: "mm-btn", type: "button", "data-mm-action": "ninfer-stop" }, "STOP NINFER");
        const paint = (st) => {
          if (!st) { status.textContent = "NInfer status unavailable"; return; }
          status.textContent = st.message || (st.healthy ? `running at ${st.url}` : "not running");
          use.disabled = !!st.healthy;
          stop.disabled = !st.managed;
        };
        const refresh = async () => {
          try { paint(await rpc("ninferStatus")); }
          catch (err) { status.textContent = `NInfer status failed: ${err.message || err}`; }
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
            notify("NInfer is active — model qwen4-35b-a3b", { tone: "ok", title: "NInfer boost" });
            window.ClaspApp?.refreshChrome?.();
          } catch (err) { notify(err.message || String(err), { tone: "error", title: "NInfer boost" }); }
          finally { use.disabled = false; }
        });
        stop.addEventListener("click", async () => {
          stop.disabled = true;
          try { await rpc("ninferStop"); await refresh(); notify("NInfer stopped", { tone: "ok", title: "NInfer boost" }); }
          catch (err) { notify(err.message || String(err), { tone: "error", title: "NInfer boost" }); }
          finally { stop.disabled = false; }
        });
        ninferCard.append(el("div", { class: "mm-toolbar" }, use, stop), status);
        void refresh();
      })());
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
      el("div", { class: "mm-toolbar" },
        el("input", {
          class: "mm-input",
          type: "password",
          placeholder: "Hugging Face token for gated downloads (optional)",
          "data-mm-token": "1",
          autocomplete: "off",
          spellcheck: "false",
        }),
        el("label", { class: "mm-note", style: "display:flex;gap:6px;align-items:center" },
          el("input", { type: "checkbox", "data-mm-runtime": "1", checked: llamaDetected, disabled: llamaDetected }),
          llamaDetected ? "llama.cpp detected" : "install llama.cpp"),
        el("label", { class: "mm-note", style: "display:flex;gap:6px;align-items:center" },
          el("input", { type: "checkbox", "data-mm-embedding": "1", checked: embeddingDetected, disabled: embeddingDetected }),
          embeddingDetected ? "embedding detected" : "install embedding"),
        el("label", { class: "mm-note", style: "display:flex;gap:6px;align-items:center" },
          el("input", { type: "checkbox", "data-mm-all": "1" }), "download every library model")),
      el("div", { class: "mm-toolbar" },
        el("button", { class: "mm-btn primary", type: "button", "data-mm-action": "export", onClick: () => void exportProfile() }, "EXPORT PORTABLE PROFILE"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "import", onClick: () => void importProfile() }, "IMPORT PROFILE"),
        el("button", { class: "mm-btn", type: "button", "data-mm-action": "refresh", onClick: () => void load(true) }, "REFRESH")),
      el("p", { class: "mm-note" },
        "Portable profile = installed model list + Hugging Face sources + mmproj + quick picks + model settings. It contains NO HF token or provider API keys. On another computer, import it, enter the token there, and CLASP downloads missing files into LM Studio publisher/model folders. Hardware tuning is re-evaluated locally."),
      el("div", { class: "mm-progress" }),
      el("div", { class: "mm-grid" }, topCard, current, runtime, ninferCard),
      el("div", { class: "mm-section-title" }, "INSTALLED + QUICK PICKS"),
      installed,
      el("div", { class: "mm-section-title" }, "CATALOG"),
      recommendations);
  }

  async function load(showNotice) {
    const { rpc, notify } = UI();
    if (busy) return;
    setBusy(true, "Reading model library…");
    try {
      state = await rpc("llamaModelOverview");
      render();
      if (showNotice) notify("Model overview refreshed", { tone: "ok", title: "MODELS" });
    } catch (error) {
      state = null;
      render();
      if (panel) {
        const progress = panel.querySelector(".mm-progress");
        if (progress) progress.textContent = String(error?.message || error || "model overview unavailable");
      }
      notify(error?.message || String(error), { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "");
    }
  }

  async function downloadCatalog(row) {
    const { rpc, notify } = UI();
    if (busy) return;
    const progress = panel && panel.querySelector(".mm-progress");
    setBusy(true, `Downloading ${row.filename}… large files can take a long time.`);
    try {
      const result = await rpc("llamaDownloadModel", { repo: row.hfRepo, filename: row.filename, catalogId: row.id });
      if (!result?.ok) throw new Error(result?.message || "download failed");
      notify(result.message || "Model downloaded", { tone: "ok", title: "MODELS" });
      await load(false);
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "MODELS" });
      if (progress) progress.textContent = String(error?.message || error || "download failed");
    } finally {
      setBusy(false, "");
    }
  }

  async function exportProfile() {
    const { rpc, notify } = UI();
    if (busy) return;
    setBusy(true, "Building portable profile…");
    try {
      const result = await rpc("exportModelProfile");
      if (result?.canceled) return;
      if (!result?.ok) throw new Error(result?.message || "export failed");
      notify(`Exported ${result.path}`, { tone: "ok", title: "MODEL PROFILE" });
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "MODEL PROFILE" });
    } finally {
      setBusy(false, "");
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
    try {
      const result = await rpc("importModelProfile", {
        ...(token.trim() ? { hfToken: token.trim() } : {}),
        installRuntime,
        installEmbedding,
        downloadAll,
      });
      if (result?.canceled) return;
      if (!result?.ok) throw new Error(result?.message || "import failed");
      notify(result.message || "Model profile imported", { tone: "ok", title: "MODEL PROFILE" });
      await load(false);
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "MODEL PROFILE" });
    } finally {
      setBusy(false, "");
    }
  }

  async function chooseFolder() {
    const { rpc, notify } = UI();
    if (busy) return;
    try {
      const picked = await rpc("pickLlamaPath", { kind: "modelsDir" });
      if (!picked?.path) return;
      await rpc("saveLlamaConfig", { modelsDir: picked.path });
      await load(true);
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "MODELS" });
    }
  }

  async function installRuntime() {
    const { rpc, notify } = UI();
    if (busy) return;
    setBusy(true, "Installing managed llama.cpp…");
    try {
      const result = await rpc("llamaInstall");
      if (!result?.ok) throw new Error(result?.message || "install failed");
      notify(result.message || "llama.cpp installed", { tone: "ok", title: "MODELS" });
      await load(false);
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "");
    }
  }

  async function installEmbedding() {
    const { rpc, notify } = UI();
    if (busy) return;
    setBusy(true, "Installing managed embedding model…");
    try {
      await rpc("integrationInstall", { id: "qwen3-embedding-0.6b-q8" });
      notify("Embedding model installed", { tone: "ok", title: "MODELS" });
      await load(false);
    } catch (error) {
      notify(error?.message || String(error), { tone: "error", title: "MODELS" });
    } finally {
      setBusy(false, "");
    }
  }

  function open() {
    if (overlay) {
      void load(false);
      return;
    }
    ensureCss();
    const { el } = UI();
    panel = el("div", { class: "mm-panel", role: "dialog", "aria-modal": "true", "aria-label": "CLASP model manager" });
    const closeButton = el("button", { class: "mm-close", type: "button", title: "Close model manager", onClick: close }, "CLOSE ×");
    panel.append(
      el("div", { class: "mm-head" },
        el("div", {},
          el("div", { class: "mm-title" }, "MODEL MANAGER"),
          el("div", { class: "mm-sub" }, "installed · recommended Qwen4 top pick · portable profile")),
        closeButton),
      el("div", { class: "mm-body" }));
    overlay = el("div", { class: "mm-overlay" });
    overlay.append(panel);
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    const onKey = (event) => {
      if (!overlay) return;
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    document.body.append(overlay);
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
        topbarModels.title = "Model manager — installed models, Qwen4 top pick, portable profiles";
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
