/* Shared update review for the window header and Settings. */
"use strict";

window.ClaspUpdates = (() => {
  const { el, rpc } = window.UI;
  const size = bytes => (bytes / (1024 * 1024)).toFixed(1) + " MB";
  const request = info => ({ version: info.latestVersion, sha256: info.sha256 });
  const button = (text, primary = false) => el("button", {
    type: "button", class: "btn" + (primary ? " primary" : "")
  }, text);

  function show(info) {
    if (!info?.available || document.querySelector(".clasp-update")) return;
    const title = el("h2", { id: "updateTitle" });
    const versions = el("div", { class: "cu-versions" });
    const notes = el("div", { class: "cu-notes", tabindex: "0" });
    const more = button("Release notes");
    const location = el("span", { class: "cu-location" });
    const status = el("div", { id: "updateStatus", role: "status" });
    const progress = el("progress", { "aria-label": "Installer download", max: "1" });
    const amount = el("span");
    const meter = el("div", { class: "cu-meter" }, progress, amount);
    const cancel = button("Later");
    const action = button("Download", true);
    const dialog = el("dialog", { class: "clasp-update", "aria-labelledby": "updateTitle", "aria-describedby": "updateStatus" },
      el("header", {}, el("strong", {}, "CLASP"), el("span", {}, "WINDOWS UPDATE")),
      el("section", {}, title, versions, notes, meter, status, location),
      el("footer", {}, more, cancel, action));
    let state, poll, cancelling = false;
    const current = async () => {
      const result = await rpc("updateProgress");
      location.textContent = result.location || "";
      return result;
    };
    function review() {
      versions.textContent = "Installed " + info.currentVersion + "   →   " + info.latestVersion +
        "   ·   " + size(info.assetSize);
      // Release text is untrusted. Keep the preview plain and the link separate.
      notes.textContent = String(info.notes || "").trim().replace(/^#{1,6}\s+/gm, "")
        .replace(/\*\*/g, "").replace(/^[-*] /gm, "• ");
      more.hidden = !info.releaseUrl;
      notes.hidden = !notes.textContent;
    }
    function render(next, message = "") {
      state = next;
      const checking = next === "checking";
      const fetching = next === "fetching";
      const ready = next === "ready";
      const opening = next === "opening";
      const error = next === "error";
      const done = next === "current";
      const busy = checking || fetching || opening;
      dialog.dataset.state = next;
      title.textContent = checking ? "Checking for updates…" : fetching ? "Downloading CLASP" :
        ready ? "Ready to install" : opening ? "Starting the update…" : error ? "Update paused" :
        done ? "You’re up to date" : "What’s new";
      status.textContent = message || (fetching ? "CLASP will check the file against the published SHA-256 digest." :
        ready ? "Download verified. Save your work and close CLASP Link. CLASP will update in the folder below and reopen automatically." :
        opening ? "Keep the update window open while CLASP restarts." :
        checking ? "Checking the available release…" :
        done ? "You have CLASP " + info.currentVersion + "." :
        "Review the changes before downloading. Setup keeps your projects, settings and local models.");
      meter.hidden = !fetching;
      location.hidden = !ready && !opening;
      versions.hidden = done;
      notes.hidden = busy || ready || done || error || !notes.textContent;
      action.hidden = done;
      action.disabled = busy;
      action.textContent = ready ? "Install & restart" : error ? "Check again" :
        checking ? "Checking…" : fetching ? "Downloading…" : opening ? "Opening…" : "Download";
      cancel.textContent = fetching ? "Cancel download" : done ? "Close" : "Later";
      cancel.disabled = opening;
      more.disabled = opening;
    }
    function fail(error) {
      if (dialog.open) render("error", error?.message || String(error));
    }
    async function check(force) {
      render("checking");
      if (force) {
        const latest = await rpc("updateCheck", { force: true });
        if (!latest.ok) throw Error(latest.error || "Could not check for updates.");
        info = latest;
        review();
        if (!info.available) { render("current"); return; }
      }
      const result = await current();
      if (!dialog.open) return;
      render(result.ready && result.version === info.latestVersion && result.sha256 === info.sha256 ? "ready" : "offer");
    }
    async function download() {
      cancelling = false;
      progress.value = 0;
      amount.textContent = "0%";
      render("fetching");
      async function tick() {
        try {
          const result = await current();
          if (state !== "fetching" || !dialog.open) return;
          const fraction = Math.min(1, result.bytes / info.assetSize);
          progress.value = fraction;
          amount.textContent = Math.floor(fraction * 100) + "%";
        } catch { /* The download promise reports failures. */ }
        if (state === "fetching" && dialog.open) poll = setTimeout(tick, 250);
      }
      const pending = rpc("updateDownload", request(info));
      poll = setTimeout(tick, 150);
      try {
        const result = await pending;
        if (cancelling || !result.ready) render("offer", "Download canceled. You can try again at any time.");
        else render("ready");
      } finally { clearTimeout(poll); }
    }

    cancel.addEventListener("click", async () => {
      if (state === "fetching") {
        cancelling = true;
        cancel.disabled = true;
        status.textContent = "Canceling download…";
        try { await rpc("updateCancel", request(info)); }
        catch (error) { cancelling = false; fail(error); }
      } else if (state !== "opening") dialog.close();
    });
    action.addEventListener("click", async () => {
      try {
        if (state === "error") await check(true);
        else if (state === "offer") await download();
        else if (state === "ready") {
          if (window.ClaspIDE?.modules?.editor?.api?.hasUnsavedChanges?.()) {
            render("ready", "You have unsaved edits. Choose Later and save your files before installing.");
            return;
          }
          render("opening");
          try {
            await rpc("updateInstall", request(info));
          } catch (error) {
            const saved = await current().catch(()=>null);
            if (saved?.ready && saved.version===info.latestVersion && saved.sha256===info.sha256) {
              render("ready",(error?.message || String(error))+" Your download is ready. Resolve the issue, then retry here.");
              action.textContent="Retry install";
              return;
            }
            throw error;
          }
        }
      } catch (error) { fail(error); }
    });
    more.addEventListener("click", () => {
      if (info.releaseUrl) rpc("openExternal", { url: info.releaseUrl })
        .catch(error => { status.textContent = error.message || String(error); });
    });
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      cancel.click();
    });
    const finished = new Promise(resolve => dialog.addEventListener("close", () => {
      clearTimeout(poll);
      dialog.remove();
      resolve();
    }, { once: true }));
    review();
    document.body.append(dialog);
    dialog.showModal();
    void check(false).catch(fail);
    return finished;
  }
  return { show };
})();
