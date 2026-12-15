/* CLASP renderer — shared primitives (window.UI).
   One rule above all: model/tool text is inserted as DOM text nodes, never
   innerHTML. Everything here builds DOM directly. */
"use strict";

window.UI = (() => {
  const $ = (sel, root = document) => root.querySelector(sel);

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null) continue;
      if (key === "class") node.className = value;
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (["disabled", "checked", "selected", "hidden", "open"].includes(key)) {
        if (value) node[key] = true;
      } else node.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  /** replaceChildren that accepts multiple kids and nested arrays.
   *  Call sites pass setChildren(host, a, b, ...spread) — a single `kids`
   *  arg used to drop everything after the first child (llama panel bug). */
  function setChildren(host, ...kids) {
    if (!host) return;
    const list = kids.flat(Infinity).filter((c) => c != null && c !== false);
    host.replaceChildren(...list);
  }

  const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n || 0)));
  const now = () => new Date().toLocaleTimeString("en-GB");
  const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");

  // --- rpc ------------------------------------------------------------------

  /** Typed-ish rpc wrapper: unwraps the {ok,result|error} envelope. */
  async function rpc(method, params = {}) {
    if (!window.clasp || typeof window.clasp.rpc !== "function") {
      throw new Error("CLASP bridge unavailable — quit and relaunch the app");
    }
    const res = await window.clasp.rpc(method, params);
    if (!res || res.ok !== true) throw new Error(res?.error || `rpc ${method} failed`);
    return res.result;
  }

  // --- toasts ---------------------------------------------------------------

  function notify(message, { title = "Clasp", tone = "", timeout = 4200 } = {}) {
    const region = $("#toasts");
    if (!region) return;
    const text = String(message ?? "");
    const persistent = tone === "error";
    if (persistent) {
      // The engine emits an error event followed by a terminal error result.
      // Keep one complete, copyable alert instead of stacking its shortened
      // duplicate in the same corner.
      const nowMs = Date.now();
      const duplicate = [...region.querySelectorAll(".toast.error")].some((item) => {
        const age = nowMs - Number(item.dataset.createdAt || 0);
        const prior = item.querySelector(".message")?.textContent || "";
        return age >= 0 && age < 2_000 && (prior === text || prior.startsWith(text) || text.startsWith(prior));
      });
      if (duplicate) return;
    }
    const messageEl = el(persistent ? "pre" : "span", { class: "message" }, text);
    const copy = persistent
      ? el("button", { class: "copy", type: "button", "aria-label": "Copy error details" }, "COPY")
      : null;
    const toast = el("div", {
      class: `toast ${tone}${persistent ? " persistent" : ""}`.trim(),
      role: tone === "error" ? "alert" : "status",
      dataset: { createdAt: String(Date.now()) },
    },
      el("strong", { class: "title" }, title),
      messageEl,
      copy ? el("div", { class: "actions" }, copy) : null,
      el("button", { class: "close", type: "button", "aria-label": "Dismiss notification" }, "×"),
      persistent ? null : el("span", { class: "timer", "aria-hidden": "true" }));
    toast.style.setProperty("--toast-time", `${timeout}ms`);
    let closed = false;
    const close = () => {
      if (closed || !toast.isConnected) return;
      closed = true;
      toast.classList.add("leaving");
      window.setTimeout(() => toast.remove(), motionPreference.matches ? 10 : 240);
    };
    toast.querySelector(".close").addEventListener("click", close);
    if (copy) {
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(text);
          copy.textContent = "COPIED";
        } catch {
          const field = el("textarea", { "aria-hidden": "true" }, text);
          field.style.cssText = "position:fixed;left:-9999px;top:0";
          document.body.append(field);
          field.select();
          const copied = document.execCommand("copy");
          field.remove();
          copy.textContent = copied ? "COPIED" : "SELECT TEXT";
          if (!copied) {
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(messageEl);
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
        }
      });
    }
    if (!persistent) window.setTimeout(close, timeout);
    region.append(toast);
  }

  // --- dialogs ---------------------------------------------------------------

  function confirmDialog({ title, message, confirmLabel = "Confirm", danger = false }) {
    return new Promise((resolve) => {
      const root = $("#dialogRoot");
      const cancel = el("button", { class: "btn", type: "button" }, "Cancel");
      const confirm = el("button", { class: `btn ${danger ? "danger" : "primary"}`, type: "button" }, confirmLabel);
      const dialog = el("div", { class: "dialog-backdrop" },
        el("section", {
          class: "dialog", role: "alertdialog", "aria-modal": "true",
          "aria-labelledby": "dialogTitle", "aria-describedby": "dialogMessage",
        },
          el("div", { class: "hd", id: "dialogTitle" }, ` ${title}`),
          el("div", { class: "dialog-body", id: "dialogMessage" }, message),
          el("div", { class: "dialog-actions" }, cancel, confirm)));
      const done = (value) => {
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        resolve(value);
      };
      const onKey = (event) => {
        if (event.key === "Escape") { event.stopPropagation(); done(false); }
      };
      cancel.addEventListener("click", () => done(false));
      confirm.addEventListener("click", () => done(true));
      dialog.addEventListener("click", (event) => { if (event.target === dialog) done(false); });
      document.addEventListener("keydown", onKey, true);
      root.replaceChildren(dialog);
      window.setTimeout(() => cancel.focus(), 0);
    });
  }

  /**
   * Accept / discard an enhanced task prompt.
   * Resolves enhanced text on ACCEPT, null on DISCARD / Escape / backdrop.
   */
  function enhancePromptDialog({ original, enhanced }) {
    return new Promise((resolve) => {
      const root = $("#dialogRoot");
      const discard = el("button", { class: "btn", type: "button" }, "DISCARD");
      const accept = el("button", { class: "btn primary", type: "button" }, "ACCEPT");
      const enhancedArea = el("textarea", {
        class: "enhance-prompt-text",
        rows: "12",
        "aria-label": "Enhanced prompt",
      });
      enhancedArea.value = String(enhanced || "");
      const origBlock = el("pre", { class: "enhance-prompt-original" },
        String(original || "").trim() || "(empty)");
      const dialog = el("div", { class: "dialog-backdrop" },
        el("section", {
          class: "dialog enhance-dialog", role: "alertdialog", "aria-modal": "true",
          "aria-labelledby": "enhanceDialogTitle",
        },
          el("div", { class: "hd", id: "enhanceDialogTitle" }, " ENHANCED PROMPT"),
          el("div", { class: "dialog-body enhance-dialog-body" },
            el("div", { class: "lbl" }, "ORIGINAL"),
            origBlock,
            el("div", { class: "lbl" }, "ENHANCED (edit before accept if needed)"),
            enhancedArea),
          el("div", { class: "dialog-actions" }, discard, accept)));
      const done = (value) => {
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        resolve(value);
      };
      const onKey = (event) => {
        if (event.key === "Escape") { event.stopPropagation(); done(null); }
      };
      discard.addEventListener("click", () => done(null));
      accept.addEventListener("click", () => {
        const next = String(enhancedArea.value || "").trim();
        done(next || null);
      });
      dialog.addEventListener("click", (event) => { if (event.target === dialog) done(null); });
      document.addEventListener("keydown", onKey, true);
      root.replaceChildren(dialog);
      window.setTimeout(() => {
        enhancedArea.focus();
        enhancedArea.setSelectionRange(0, 0);
      }, 0);
    });
  }

  /**
   * In-app rich markdown plan viewer (VIEW PLAN).
   * Uses formatLogValue (text nodes only — never innerHTML).
   */
  function planPreviewDialog({
    title = "Plan",
    pathLabel = "",
    markdown = "",
    onOpenExternal,
    onBuild,
  } = {}) {
    return new Promise((resolve) => {
      const root = $("#dialogRoot");
      const closeBtn = el("button", { class: "btn", type: "button" }, "CLOSE");
      const actions = el("div", { class: "dialog-actions" }, closeBtn);
      if (pathLabel && typeof onOpenExternal === "function") {
        const ext = el("button", {
          class: "btn mini",
          type: "button",
          title: pathLabel,
        }, "OPEN IN EDITOR");
        ext.addEventListener("click", async () => {
          ext.disabled = true;
          try {
            await onOpenExternal(pathLabel);
          } finally {
            ext.disabled = false;
          }
        });
        actions.prepend(ext);
      }
      if (pathLabel && typeof onBuild === "function") {
        const build = el("button", {
          class: "btn mini primary",
          type: "button",
        }, "BUILD");
        build.addEventListener("click", async () => {
          done(true);
          await onBuild(pathLabel, title);
        });
        actions.prepend(build);
      }
      const rich = formatLogValue(markdown || "(empty plan)");
      rich.classList.add("plan-preview-rich");
      const body = el("div", { class: "dialog-body plan-preview-body" },
        pathLabel
          ? el("div", { class: "plan-preview-path", title: pathLabel }, pathLabel)
          : null,
        rich);
      const dialog = el("div", { class: "dialog-backdrop" },
        el("section", {
          class: "dialog plan-preview-dialog",
          role: "dialog",
          "aria-modal": "true",
          "aria-labelledby": "planPreviewTitle",
        },
          el("div", { class: "hd", id: "planPreviewTitle" }, ` ${title || "Plan"}`),
          body,
          actions));
      const done = (value) => {
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        resolve(value);
      };
      const onKey = (event) => {
        if (event.key === "Escape") { event.stopPropagation(); done(false); }
      };
      closeBtn.addEventListener("click", () => done(false));
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) done(false);
      });
      document.addEventListener("keydown", onKey, true);
      root.replaceChildren(dialog);
      window.setTimeout(() => closeBtn.focus(), 0);
    });
  }

  /** Load plan markdown via RPC and open the rich viewer. */
  async function viewPlanPath(planPath, { onBuild } = {}) {
    const p = String(planPath || "").trim();
    if (!p) throw new Error("no plan path");
    const res = await rpc("readPlan", { path: p });
    if (!res?.ok) throw new Error(res?.error || "read plan failed");
    await planPreviewDialog({
      title: res.title || "Plan",
      pathLabel: res.path || p,
      markdown: res.markdown || "",
      onOpenExternal: async (pathLabel) => {
        const opened = await rpc("openArtifact", { path: pathLabel });
        if (!opened?.ok) throw new Error(opened?.error || "open failed");
        notify(`Opened ${pathLabel}`, { tone: "ok", title: "Plan" });
      },
      onBuild: typeof onBuild === "function"
        ? async (pathLabel, title) => { await onBuild(pathLabel, title); }
        : undefined,
    });
  }

  /**
   * Multi-choice dialog. options: [{ id, label, primary?, danger? }]
   * Resolves option id or null on cancel/Escape.
   */
  function choiceDialog({ title, message, options = [], cancelLabel = "Cancel" }) {
    return new Promise((resolve) => {
      const root = $("#dialogRoot");
      const cancel = el("button", { class: "btn", type: "button" }, cancelLabel);
      const btns = (options || []).map((opt) => {
        const b = el(
          "button",
          {
            class: `btn ${opt.danger ? "danger" : opt.primary ? "primary" : ""}`.trim(),
            type: "button",
          },
          opt.label || opt.id,
        );
        b.addEventListener("click", () => done(opt.id));
        return b;
      });
      const dialog = el("div", { class: "dialog-backdrop" },
        el("section", {
          class: "dialog", role: "alertdialog", "aria-modal": "true",
          "aria-labelledby": "dialogTitle", "aria-describedby": "dialogMessage",
        },
          el("div", { class: "hd", id: "dialogTitle" }, ` ${title}`),
          el("div", { class: "dialog-body", id: "dialogMessage" }, message),
          el("div", { class: "dialog-actions" }, cancel, ...btns)));
      const done = (value) => {
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        resolve(value);
      };
      const onKey = (event) => {
        if (event.key === "Escape") { event.stopPropagation(); done(null); }
      };
      cancel.addEventListener("click", () => done(null));
      dialog.addEventListener("click", (event) => { if (event.target === dialog) done(null); });
      document.addEventListener("keydown", onKey, true);
      root.replaceChildren(dialog);
      window.setTimeout(() => cancel.focus(), 0);
    });
  }

  /** Collect a short user-owned semantic statement for manual mappings. */
  function textInputDialog({
    title,
    message,
    initial = "",
    placeholder = "",
    confirmLabel = "Save",
    cancelLabel = "Cancel",
  }) {
    return new Promise((resolve) => {
      const root = $("#dialogRoot");
      const input = el("textarea", {
        rows: 5,
        placeholder,
        "aria-label": title,
        style: "width:100%;resize:vertical",
      });
      input.value = initial;
      const cancel = el("button", { class: "btn", type: "button" }, cancelLabel);
      const confirm = el("button", { class: "btn primary", type: "button" }, confirmLabel);
      const dialog = el("div", { class: "dialog-backdrop" },
        el("section", {
          class: "dialog", role: "dialog", "aria-modal": "true",
          "aria-labelledby": "textDialogTitle", "aria-describedby": "textDialogMessage",
        },
          el("div", { class: "hd", id: "textDialogTitle" }, ` ${title}`),
          el("div", { class: "dialog-body", id: "textDialogMessage" }, message),
          input,
          el("div", { class: "dialog-actions" }, cancel, confirm)));
      const done = (value) => {
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        resolve(value);
      };
      const submit = () => {
        const value = input.value.trim();
        if (!value) {
          input.focus();
          return;
        }
        done(value);
      };
      const onKey = (event) => {
        if (event.key === "Escape") { event.stopPropagation(); done(null); }
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault();
          submit();
        }
      };
      cancel.addEventListener("click", () => done(null));
      confirm.addEventListener("click", submit);
      dialog.addEventListener("click", (event) => { if (event.target === dialog) done(null); });
      document.addEventListener("keydown", onKey, true);
      root.replaceChildren(dialog);
      window.setTimeout(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }, 0);
    });
  }

  /** Permission gate modal. Resolves 'allow' | 'deny' | 'always', or a custom
   *  choice id when request.choices is set. Escape / forceClose → 'deny'.
   *  When request.explicit is set the gate shows the full explanation and only
   *  offers a one-shot approval: Full Access and remembered grants never apply. */
  function permissionDialog(request) {
    return new Promise((resolve) => {
      const root = $("#dialogRoot");
      const choices = Array.isArray(request.choices) ? request.choices.filter((c) => c && c.id) : [];
      const explicit = request.explicit === true;
      const deny = el("button", { class: "btn danger", type: "button" }, choices.length ? "Cancel" : "Deny");
      const actionBtns = choices.length
        ? choices.map((opt) => {
            const b = el(
              "button",
              {
                class: `btn ${opt.danger ? "danger" : opt.primary ? "primary" : ""}`.trim(),
                type: "button",
              },
              opt.label || opt.id,
            );
            b.addEventListener("click", () => done(String(opt.id)));
            return b;
          })
        : explicit
          ? [el("button", { class: "btn primary", type: "button" }, "Approve this exact change")]
          : [
              el("button", { class: "btn", type: "button" }, "Allow once"),
              el("button", { class: "btn primary", type: "button" }, "Always allow (this run)"),
            ];
      if (!choices.length) {
        actionBtns[0].addEventListener("click", () => done("allow"));
        if (!explicit) actionBtns[1].addEventListener("click", () => done("always"));
      }
      const riskClass =
        /outside the project|absolute path outside|sandbox/i.test(String(request.reason || ""))
          ? "outside-project paths"
          : /network browser|network-browse/i.test(String(request.reason || "") + String(request.tool || ""))
            ? "remote browse_page navigations"
          : /protected system location/i.test(String(request.reason || ""))
            ? "system paths"
            : /skill captured from result/i.test(String(request.reason || ""))
              ? "skill capture commits"
            : /delete_file|git_/i.test(String(request.tool || ""))
              ? "this mutating tool"
              : "this exact tool+arguments";
      const body =
        `TOOL\n${request.tool}\n\nACTION\n${request.summary}` +
        (request.reason ? `\n\nREASON\n${request.reason}` : "") +
        (request.detail ? `\n\nFULL EXPLANATION\n${request.detail}` : "") +
        (choices.length
          ? "\n\nPick how to handle the similar capsule. Cancel leaves it pending."
          : explicit
            ? "\n\nThis one approves only the change shown above. A per-run Full Access grant " +
              "and any earlier 'Always allow' never cover it; a new change asks again."
            : `\n\n'Always' remembers ${riskClass} for the rest of this run` +
              (riskClass === "outside-project paths"
                ? " (any later absolute/outside-sandbox command — not only this one)."
                : "."));
      const dialog = el("div", { class: "dialog-backdrop" },
        el("section", {
          class: "dialog permission-dialog", role: "alertdialog", "aria-modal": "true",
          "aria-labelledby": "permissionTitle", "aria-describedby": "permissionMessage",
        },
          el("div", { class: "hd", id: "permissionTitle" },
            request.title || (choices.length ? " CAPSULE CONFLICT" : " PERMISSION GATE")),
          el("pre", { class: "dialog-body", id: "permissionMessage" }, body),
          el("div", { class: "dialog-actions" }, deny, ...actionBtns)));
      let settled = false;
      const done = (decision) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        resolve(decision);
      };
      const onKey = (event) => {
        if (event.key === "Escape") { event.stopPropagation(); done("deny"); }
      };
      deny.addEventListener("click", () => done("deny"));
      dialog.addEventListener("click", (event) => { if (event.target === dialog) done("deny"); });
      document.addEventListener("keydown", onKey, true);
      root.replaceChildren(dialog);
      window.setTimeout(() => (choices.length ? actionBtns[0] : deny).focus(), 0);
      permissionDialog.forceClose = () => done(null);
    });
  }
  permissionDialog.forceClose = null;

  // --- headings / panels ------------------------------------------------------

  function asciiRouteMark(route) {
    const btn = $(`#nav button[data-screen="${route}"]`);
    const index = btn?.dataset.index ?? "00";
    const label = (btn?.textContent || route).toUpperCase();
    return (
      `+--[ ROUTE::${index}/${label} ]---+\n` +
      "| CONTEXT > PLAN > BUILD > PROVE  |\n" +
      "+--[ QUALITY::ACTIVE ]-----------+"
    );
  }

  function screenHeading(eyebrow, title, description, actions = null, route = "") {
    return el("header", { class: "screen-heading", dataset: { route } },
      el("div", { class: "screen-title" },
        el("div", { class: "eyebrow" }, eyebrow),
        el("h1", {}, title),
        el("p", {}, description)),
      el("pre", { class: "ascii-mark", "aria-hidden": "true" }, asciiRouteMark(route)),
      el("div", { class: "screen-actions" }, actions || ""));
  }

  function panel(title, ...body) {
    return el("section", { class: "panel" },
      el("div", { class: "hd" }, ` ${title}`),
      el("div", { class: "bd" }, ...body));
  }

  /**
   * Collapsible settings section (SETUP). Persists open state when opts.persist.
   * @param {string} title
   * @param {{ id?: string, open?: boolean, persist?: boolean }} opts
   */
  function foldPanel(title, opts = {}, ...body) {
    const id = String(opts.id || title).toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const persist = !!opts.persist;
    let open = opts.open !== false;
    if (persist) {
      try {
        const v = localStorage.getItem(`clasp.setup.fold.${id}`);
        if (v === "1") open = true;
        if (v === "0") open = false;
      } catch { /* private mode */ }
    }
    const root = el("details", {
      class: "panel panel-fold",
      open: !!open,
      dataset: { foldId: id },
    },
      el("summary", { class: "hd panel-fold-sum" },
        el("span", { class: "panel-fold-title" }, ` ${title}`),
        el("span", { class: "panel-fold-hint", "aria-hidden": "true" }, "")),
      el("div", { class: "bd" }, ...body));
    if (persist) {
      root.addEventListener("toggle", () => {
        try {
          localStorage.setItem(`clasp.setup.fold.${id}`, root.open ? "1" : "0");
        } catch { /* private mode */ }
      });
    }
    return root;
  }

  /** Apply UI scale: comfortable | default | compact → html[data-ui-scale]. */
  function applyUiScale(scale) {
    const s = ["comfortable", "default", "compact"].includes(scale) ? scale : "default";
    document.documentElement.dataset.uiScale = s;
    try { localStorage.setItem("clasp.ui.scale", s); } catch { /* private mode */ }
    return s;
  }

  function readUiScale() {
    try {
      const s = localStorage.getItem("clasp.ui.scale");
      if (["comfortable", "default", "compact"].includes(s)) return s;
    } catch { /* private mode */ }
    return "comfortable"; // default: slightly larger labels (SETUP was hard to read at 8px)
  }

  function skeleton() {
    return el("div", { class: "skeleton-stack" },
      el("div", { class: "skeleton" }), el("div", { class: "skeleton" }), el("div", { class: "skeleton" }));
  }

  // --- light markdown → DOM text (never innerHTML) ----------------------------

  /** Soft-normalize thrash markers models emit in reasoning / logs. */
  function normalizeInlineMdSource(text) {
    return String(text ?? "")
      .replace(/\u00b4\u00b4/g, "``")
      .replace(/\u00b4/g, "`")
      .replace(/\*\*\*\*/g, "")
      .replace(/____/g, "");
  }

  const INLINE_MD =
    /(\*\*([^*]+)\*\*|__([^_\n]+)__|\*((?:[^*\n]|\*(?!\*))*?)\*|`([^`\n]+)`)/g;

  function appendInlineMarkdown(host, text) {
    const src = normalizeInlineMdSource(text);
    let last = 0;
    for (const match of src.matchAll(INLINE_MD)) {
      if (match.index > last) host.append(document.createTextNode(src.slice(last, match.index)));
      if (match[2] !== undefined) host.append(el("strong", {}, match[2]));
      else if (match[3] !== undefined) host.append(el("strong", {}, match[3]));
      else if (match[4] !== undefined) host.append(el("em", {}, match[4]));
      else if (match[5] !== undefined) host.append(el("code", {}, match[5]));
      last = match.index + match[0].length;
    }
    if (last < src.length) host.append(document.createTextNode(src.slice(last)));
  }

  /** Light markdown to a span.v.rich: fences, # headings, --- rules, lists,
   *  **bold** / *italic* / `code`. All content lands as text nodes. */
  function formatLogValue(text) {
    const value = normalizeInlineMdSource(text);
    const out = el("span", { class: "v rich" });
    // Always run the line painter for multi-line / markdown; short plain stays text.
    // Apostrophes/quotation marks in ordinary prose (for example "don't")
    // are not markdown signals and must not route the line through the rich
    // highlighter.
    if (!/[\n#*`\-_]/.test(value) && value.length < 280) {
      out.textContent = value;
      return out;
    }
    const lines = value.split("\n");
    let fence = null;
    let paintedFirst = false;
    const br = () => { if (paintedFirst) out.append(el("br")); paintedFirst = true; };
    for (const line of lines) {
      if (/^```/.test(line.trim())) {
        if (fence === null) fence = [];
        else {
          br();
          out.append(el("code", { class: "md-fence" }, fence.join("\n") || " "));
          fence = null;
        }
        continue;
      }
      if (fence !== null) { fence.push(line); continue; }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      const rule = /^\s*(---+|\*\*\*+)\s*$/.test(line);
      const numbered = /^(\s*)(\d+)\.\s+(.*)$/.exec(line);
      const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
      br();
      if (heading) {
        const span = el("span", { class: `md-h${heading[1].length}` });
        appendInlineMarkdown(span, heading[2]);
        out.append(span);
      } else if (rule) {
        out.append(el("span", { class: "md-hr", "aria-hidden": "true" }, "────────"));
      } else if (numbered) {
        const span = el("span", { class: "md-li" }, `${numbered[2]}. `);
        appendInlineMarkdown(span, numbered[3]);
        out.append(span);
      } else if (bullet) {
        const span = el("span", { class: "md-li" }, "• ");
        appendInlineMarkdown(span, bullet[2]);
        out.append(span);
      } else {
        appendInlineMarkdown(out, line);
      }
    }
    if (fence !== null) { br(); out.append(el("code", { class: "md-fence" }, fence.join("\n") || " ")); }
    return out;
  }

  /** Parse a JSON object/array from a tool dump (tolerates trailing chatter). */
  function tryParseJsonish(text) {
    const raw = String(text ?? "").trim();
    if (!raw) return null;
    const start = raw[0];
    if (start !== "{" && start !== "[") return null;
    try {
      return JSON.parse(raw);
    } catch {
      /* fall through — try first balanced blob */
    }
    const close = start === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === "\"") inStr = false;
        continue;
      }
      if (ch === "\"") { inStr = true; continue; }
      if (ch === start) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(raw.slice(0, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  const LOG_PROSE_KEYS = new Set([
    "summary", "verified", "assessment", "output", "text", "message", "content",
    "error", "reason", "cue", "grasp", "enact", "title", "query", "notes",
    "procedure", "essence", "trigger", "experience", "preview", "body",
  ]);

  const LOG_FLAG_KEYS = new Set([
    "noWorkspaceChange", "blocked", "coveragePartialAck", "ok", "planMode",
    "planWritten", "workspaceMutated",
  ]);

  /**
   * Pretty log body: finish-shaped / prose JSON → labeled sections;
   * other JSON → readable fence; else markdown prose.
   */
  function formatLogPayload(text) {
    if (text && typeof text === "object" && text.nodeType) return text;
    const raw = String(text ?? "");
    const parsed = tryParseJsonish(raw);
    if (Array.isArray(parsed)) {
      return formatLogValue("```json\n" + JSON.stringify(parsed, null, 2) + "\n```");
    }
    if (parsed && typeof parsed === "object") {
      const keys = Object.keys(parsed);
      const proseKeys = keys.filter((k) => {
        const v = parsed[k];
        return typeof v === "string" && v.trim() && (
          LOG_PROSE_KEYS.has(k) || v.length > 60 || /\n/.test(v)
        );
      });
      if (proseKeys.length) {
        const out = el("span", { class: "v rich log-struct" });
        const flags = keys.filter((k) => LOG_FLAG_KEYS.has(k) && parsed[k] === true);
        if (flags.length) {
          out.append(el("div", { class: "log-struct-flags" }, flags.join(" · ")));
        }
        const preferred = ["summary", "verified", "assessment", "title", "cue", "grasp", "enact"];
        const ordered = [
          ...preferred.filter((k) => proseKeys.includes(k)),
          ...proseKeys.filter((k) => !preferred.includes(k)),
        ];
        for (const k of ordered) {
          const v = String(parsed[k] ?? "").trim();
          if (!v) continue;
          const block = el("div", { class: "log-struct-block" });
          block.append(el("div", { class: "log-struct-k" }, k));
          block.append(formatLogValue(v));
          out.append(block);
        }
        const leftover = keys.filter((k) =>
          !proseKeys.includes(k) && !LOG_FLAG_KEYS.has(k) && parsed[k] != null && parsed[k] !== "");
        if (leftover.length) {
          const slim = {};
          for (const k of leftover) slim[k] = parsed[k];
          const fold = el("details", { class: "log-details" },
            el("summary", {}, `meta · ${leftover.length}`),
            formatLogValue("```json\n" + JSON.stringify(slim, null, 2) + "\n```"));
          out.append(fold);
        }
        return out;
      }
      return formatLogValue("```json\n" + JSON.stringify(parsed, null, 2) + "\n```");
    }
    return formatLogValue(raw);
  }

  /** One-line preview for structured tool dumps (never shout raw JSON). */
  function summarizeLogPayload(text, max = 120) {
    const parsed = tryParseJsonish(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const k of ["summary", "title", "verified", "message", "output", "error", "query"]) {
        if (typeof parsed[k] === "string" && parsed[k].trim()) {
          return oneLine(parsed[k], max);
        }
      }
      const flags = Object.keys(parsed).filter((k) => parsed[k] === true).slice(0, 3);
      if (flags.length) return oneLine(flags.join(" · "), max);
    }
    return oneLine(text, max);
  }

  // --- log rows + scroll pin ---------------------------------------------------

  const pinnedLogs = new WeakSet();
  const pendingLogScroll = new WeakSet();
  function attachLogScrollPin(log, { edge = "bottom" } = {}) {
    log.dataset.pinEdge = edge;
    log.dataset.pinScroll = "1";
    if (pinnedLogs.has(log)) return;
    pinnedLogs.add(log);
    log.addEventListener("scroll", () => {
      const slack = 80;
      if (log.dataset.pinEdge === "top") {
        log.dataset.pinScroll = log.scrollTop <= slack ? "1" : "0";
      } else {
        const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight <= slack;
        log.dataset.pinScroll = nearBottom ? "1" : "0";
      }
    }, { passive: true });
  }

  function scrollLogIfPinned(log) {
    if (!log || log.dataset.pinScroll === "0" || pendingLogScroll.has(log)) return;
    pendingLogScroll.add(log);
    // Both chat panes append bursts of tool rows. Read layout once after the
    // burst, and yield to anyone who scrolled away in the meantime.
    const align = () => {
      pendingLogScroll.delete(log);
      if (log.isConnected === false || log.dataset.pinScroll === "0") return;
      log.scrollTop = log.dataset.pinEdge === "top" ? 0 : log.scrollHeight;
    };
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(align);
    else align();
  }

  /** Live-run category prefs (ACTION / RUN). Finished runs stay collapsed. */
  const LOG_CAT_DEFAULTS = { action: true, run: false };
  function readLogCatOpen(id) {
    try {
      const v = localStorage.getItem(`clasp.log.cat.${id}`);
      if (v === "1") return true;
      if (v === "0") return false;
    } catch { /* private mode */ }
    return !!LOG_CAT_DEFAULTS[id];
  }
  function writeLogCatOpen(id, open) {
    try { localStorage.setItem(`clasp.log.cat.${id}`, open ? "1" : "0"); } catch { /* private mode */ }
  }

  /** Model-console (RUN) bucket visibility. Hidden by default so ACTION + RESULT own the space. */
  const LOG_SHOW_MODEL_DEFAULT = false;
  function readLogShowModel() {
    try {
      const v = localStorage.getItem("clasp.log.showModel");
      if (v === "1") return true;
      if (v === "0") return false;
    } catch { /* private mode */ }
    return LOG_SHOW_MODEL_DEFAULT;
  }
  function writeLogShowModel(visible) {
    try { localStorage.setItem("clasp.log.showModel", visible ? "1" : "0"); } catch { /* private mode */ }
  }
  function applyModelLogVisibility(log, visible) {
    if (!log) return;
    const show = visible === true;
    for (const root of log.querySelectorAll(".log-cat-run")) root.hidden = !show;
    log.dataset.modelLog = show ? "1" : "0";
  }
  function setLogShowModel(log, visible) {
    writeLogShowModel(visible === true);
    applyModelLogVisibility(log, visible === true);
  }
  const modelBodies = new WeakMap();
  function logModelHiddenCount(log) {
    if (!log) return 0;
    let n = 0;
    const stack = log._logCats?.stack;
    if (stack) {
      for (const root of stack.children) n += modelBodies.get(root)?.childElementCount || 0;
      return n;
    }
    for (const count of log.querySelectorAll(".log-cat-run .log-cat-count")) {
      n += Number(count.textContent || 0) || 0;
    }
    return n;
  }

  /** Classify a transcript entry into visual impact buckets. */
  function logCategoryForEntry(entry) {
    const type = String(entry?.type ?? "");
    if (type === "result") return "answer";
    if (type === "tool_call" || type === "tool_result" || type === "permission" || type === "error") {
      return "action";
    }
    return "run"; // status, thought, run start, unknown chatter
  }

  // ---------------------------------------------------------------- images
  const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
  function basenameOfImage(p) {
    const text = String(p || "").replace(/\\/g, "/");
    const at = text.lastIndexOf("/");
    return at >= 0 ? text.slice(at + 1) : text;
  }
  /** Every local image path a tool result/entry carries, in display order. */
  function gatherEntryImageRefs(entry) {
    const refs = [];
    const seen = new Set();
    const push = (value, label) => {
      const imagePath = String(value || "").trim();
      if (!imagePath || !IMAGE_EXT_RE.test(imagePath) || seen.has(imagePath)) return;
      seen.add(imagePath);
      refs.push({ path: imagePath, label: String(label || "").trim() });
    };
    const data = entry && entry.data && typeof entry.data === "object" ? entry.data : null;
    // Export/import tools often return a single project-relative path without an
    // images array. Surface it explicitly so the transcript can preview it through
    // imageDataUrl instead of reporting "preview unavailable" for a real asset.
    for (const value of [data && data.path, entry && entry.path]) {
      if (typeof value === "string") push(value, data && data.label);
    }
    for (const rows of [entry && entry.images, data && data.images, data && data.shots]) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (typeof row === "string") push(row, "");
        else if (row && typeof row === "object") push(row.path || row.file || row.url, row.label || row.viewport || row.name);
      }
    }
    const text = String((entry && entry.output) || "") + "\n" + String((entry && entry.error) || "");
    const windowsPaths = text.match(/[A-Za-z]:\\[^\r\n\t"'<>|]+?\.(?:png|jpe?g|webp|gif)/gi) || [];
    for (const row of windowsPaths) push(row, "");
    const posixPaths = text.match(/\/(?:[^\r\n\t"'<>|\s]+\/)*[^\r\n\t"'<>|\s]+?\.(?:png|jpe?g|webp|gif)/gi) || [];
    for (const row of posixPaths) push(row, "");
    const relativePaths = text.match(/(?:[A-Za-z0-9._-]+\/)+[^\r\n\t"'<>|\s)]+?\.(?:png|jpe?g|webp|gif)/gi) || [];
    for (const row of relativePaths) push(row, "");
    return refs.slice(0, 6);
  }
  let imageLightbox = null;
  function openImageLightbox(src, caption) {
    if (!src) return;
    if (!imageLightbox) {
      const img = el("img", { class: "img-lightbox-img", alt: "" });
      const cap = el("div", { class: "img-lightbox-cap" });
      const close = el("button", { class: "img-lightbox-close", type: "button", "aria-label": "Close image preview" }, "×");
      const box = el("div", { class: "img-lightbox-box" }, close, img, cap);
      const overlay = el("div", { class: "img-lightbox", hidden: true, role: "dialog", "aria-modal": "true", "aria-label": "Image preview" }, box);
      const hide = () => { overlay.hidden = true; };
      overlay.addEventListener("click", (event) => { if (event.target === overlay || event.target === close) hide(); });
      document.addEventListener("keydown", (event) => { if (!overlay.hidden && event.key === "Escape") hide(); });
      document.body.append(overlay);
      imageLightbox = { overlay, img, cap };
    }
    imageLightbox.img.src = src;
    imageLightbox.cap.textContent = String(caption || "");
    imageLightbox.cap.title = String(caption || "");
    imageLightbox.overlay.hidden = false;
  }
  /**
   * Run-log image strip: thumbnails visible in the transcript, click to open full size.
   * Paths are loaded through the host `imageDataUrl` RPC so the sandboxed renderer
   * never needs file:// access.
   */
  function makeRunLogImageStrip(entry, opts) {
    const refs = gatherEntryImageRefs(entry);
    if (!refs.length) return null;
    const rpcFn = (opts && typeof opts.rpc === "function") ? opts.rpc : rpc;
    const wrap = el("div", { class: "ev-images", "aria-label": "Images the model looked at" });
    for (const ref of refs) {
      const img = el("img", { class: "ev-image-img", alt: ref.label || "tool image", loading: "lazy" });
      const btn = el("button", { class: "ev-image-btn", type: "button", title: ref.path }, img);
      const cap = el("span", { class: "ev-image-cap" }, ref.label || basenameOfImage(ref.path));
      const fig = el("figure", { class: "ev-image" }, btn, cap);
      wrap.append(fig);
      void (async () => {
        try {
          const res = await rpcFn("imageDataUrl", { path: ref.path });
          const dataUrl = res && res.dataUrl ? String(res.dataUrl) : "";
          if (!dataUrl) throw new Error("no image data");
          img.src = dataUrl;
          btn.addEventListener("click", () => openImageLightbox(dataUrl, ref.path));
        } catch (error) {
          fig.classList.add("is-error");
          cap.textContent = (ref.label || basenameOfImage(ref.path)) + " — preview unavailable";
          cap.title = String((error && error.message) || error || "");
        }
      })();
    }
    return wrap;
  }

  function updateLogCatCount(cat) {
    const n = cat?.body?.children?.length || 0;
    if (cat?.count) cat.count.textContent = String(n);
    if (cat?.root) {
      const modelHidden = cat.id === "run" && !readLogShowModel();
      cat.root.hidden = n === 0 || modelHidden;
    }
  }

  /** Force ACTION children expanded while the category is open. */
  function syncActionChildrenOpen(cat) {
    if (!cat?.body) return;
    const force = !!cat.root.open;
    for (const child of cat.body.querySelectorAll(":scope > details.ev-group")) {
      child.open = force;
      child.classList.toggle("cat-forced-open", force);
    }
  }

  function blockHasContent(block) {
    if (!block) return false;
    return !!(
      block.answers?.children?.length ||
      block.action?.body?.children?.length ||
      block.run?.body?.children?.length
    );
  }

  function blockHasResult(block) {
    return !!(block?.answers?.children?.length);
  }

  function sealRunBlock(block) {
    if (!block) return;
    block.live = false;
    block.root?.classList.remove("log-run-live");
    // ACTION stays open after finish (default); RUN collapses. Preference only applies while live.
    if (block.action?.root) block.action.root.open = true;
    if (block.run?.root) block.run.root.open = false;
    if (block.action) syncActionChildrenOpen(block.action);
  }

  function mkLogCat(id, label, rank, { open = false, persist = false } = {}) {
    const count = el("span", { class: "log-cat-count" }, "0");
    const body = el("div", { class: "log-cat-body", role: "group" });
    const root = el("details", {
      class: `log-cat log-cat-${id} log-cat-rank-${rank}`,
      open: !!open,
    },
      el("summary", { class: "log-cat-sum" },
        el("span", { class: "log-cat-label" }, label),
        el("span", { class: "log-cat-meta" },
          count, el("span", { class: "log-cat-hint" }, " items"))),
      body);
    root.addEventListener("toggle", () => {
      if (persist) writeLogCatOpen(id, root.open);
      if (id === "action") syncActionChildrenOpen({ root, body });
    });
    return { id, root, body, count };
  }

  function createRunBlock(log, { live = false, prepend = true } = {}) {
    const cats = log._logCats;
    const answers = el("div", { class: "log-answers", "aria-label": "Answers" });
    // ACTION default open (live + finished); RUN default closed.
    const action = mkLogCat("action", "ACTION", 2, {
      open: live ? readLogCatOpen("action") : LOG_CAT_DEFAULTS.action,
      persist: !!live,
    });
    const run = mkLogCat("run", "RUN", 3, {
      open: live ? readLogCatOpen("run") : false,
      persist: !!live,
    });
    const root = el("div", {
      class: `log-run-block${live ? " log-run-live" : ""}`,
      dataset: { live: live ? "1" : "0" },
    }, answers, action.root, run.root);

    if (prepend) cats.stack.prepend(root);
    else cats.stack.append(root);

    const block = { root, answers, action, run, live: !!live };
    modelBodies.set(root, run.body);
    run.root.hidden = !readLogShowModel();
    updateLogCatCount(action);
    updateLogCatCount(run);
    if (live) syncActionChildrenOpen(action);
    return block;
  }

  function beginRunBlock(log, { prepend = true } = {}) {
    const cats = ensureLogCategories(log);
    if (cats.active) sealRunBlock(cats.active);
    cats.active = createRunBlock(log, { live: true, prepend });
    // The rolling cap belongs to the newest-first live log. A chronological
    // session replay must keep its full history and its current block attached.
    while (prepend && cats.stack.children.length > 24) cats.stack.lastChild.remove();
    return cats.active;
  }

  /**
   * Ensure a live run block exists. Starts a new one after a finished result
   * so ACTION/RUN sit under that result, then the next run stacks above.
   */
  function ensureActiveLive(log, { prepend = true, forceNew = false } = {}) {
    const cats = ensureLogCategories(log);
    if (forceNew) {
      if (cats.active && blockHasContent(cats.active)) return beginRunBlock(log, { prepend });
      if (cats.active) {
        cats.active.live = true;
        cats.active.root.classList.add("log-run-live");
        cats.active.root.dataset.live = "1";
        return cats.active;
      }
      return beginRunBlock(log, { prepend });
    }
    if (!cats.active) return beginRunBlock(log, { prepend });
    if (blockHasResult(cats.active) || !cats.active.live) {
      return beginRunBlock(log, { prepend });
    }
    return cats.active;
  }

  /**
   * Log host → stack of per-run blocks:
   *   RESULT card
   *   ▾ ACTION (open by default — live and finished)
   *   ▸ RUN (collapsed by default)
   * Newest run at the top when live-prepending.
   */
  function ensureLogCategories(log) {
    if (!log) return null;
    if (log._logCats) return log._logCats;

    const stack = el("div", { class: "log-stack", "aria-label": "Run log" });
    log.replaceChildren(stack);

    const cats = {
      stack,
      active: null,
      get answers() { return this.active?.answers ?? null; },
      get action() { return this.active?.action ?? null; },
      get run() { return this.active?.run ?? null; },
    };
    log._logCats = cats;
    cats.active = createRunBlock(log, { live: true, prepend: true });
    return cats;
  }

  function clearLogCategories(log) {
    if (!log) return;
    delete log._logCats;
    log.replaceChildren();
    ensureLogCategories(log);
  }

  /**
   * Place a rendered node into the active run's bucket.
   * @returns {HTMLElement|null} the placed node
   */
  function placeLogNode(log, entry, node, { prepend = true } = {}) {
    if (!log || !node) return null;
    const type = String(entry?.type ?? "");
    const bucket = logCategoryForEntry(entry);

    if (type === "run") {
      ensureActiveLive(log, { prepend, forceNew: true });
    }

    let block;
    if (bucket === "answer") {
      const cats = ensureLogCategories(log);
      // Attach RESULT to the live block that collected this run's tools.
      block = cats.active && !blockHasResult(cats.active)
        ? cats.active
        : ensureActiveLive(log, { prepend });
    } else {
      block = ensureActiveLive(log, { prepend });
    }

    if (bucket === "answer") {
      if (prepend) block.answers.prepend(node);
      else block.answers.append(node);
      sealRunBlock(block);
      ensureLogCategories(log).active = block;
      return node;
    }

    const cat = bucket === "action" ? block.action : block.run;
    if (bucket === "action") {
      if (node.tagName === "DETAILS" && node.classList.contains("ev-group")) {
        const force = !!cat.root.open;
        node.open = force;
        if (force) fillToolDetail(node);
        node.classList.toggle("cat-forced-open", force);
        if (!node.dataset.catForceBound) {
          node.dataset.catForceBound = "1";
          node.addEventListener("toggle", () => {
            if (cat.root.open && !node.open) node.open = true;
          });
        }
      }
    }

    if (prepend) cat.body.prepend(node);
    else cat.body.append(node);
    updateLogCatCount(cat);
    return node;
  }

  function makeLogRow(kind, val, { cls = "", ok } = {}) {
    const valueNode = val && val.nodeType ? val : formatLogPayload(String(val ?? ""));
    return el("div", { class: `ev ${cls}`.trim() },
      el("span", { class: "t" }, now()),
      el("span", { class: "ev-body" },
        el("span", { class: "k" }, `${kind} `),
        valueNode,
        ok === true ? el("span", { class: "ok" }, " ok") : null,
        ok === false ? el("span", { class: "fail" }, " fail") : null));
  }

  const VIEWABLE_EXT = /\.(html?|xhtml|png|jpe?g|gif|webp|svg|pdf|md|txt|json|css|js|mjs|ts|tsx|jsx)$/i;

  function isViewableArtifact(art) {
    if (!art) return false;
    if (art.url && /^https?:\/\//i.test(String(art.url))) return true;
    const p = String(art.path || "");
    return VIEWABLE_EXT.test(p);
  }

  function artifactActionLabel(art) {
    const p = String(art?.path || art?.url || "");
    if (/\.html?$/i.test(p) || (art?.url && /^https?:\/\//i.test(String(art.url)))) {
      return "PREVIEW";
    }
    if (/\.(png|jpe?g|gif|webp|svg|pdf)$/i.test(p)) return "OPEN";
    return "OPEN";
  }

  /** Prefer user-facing answer body over thin meta summaries. */
  function looksMetaSummary(text) {
    const s = String(text ?? "").trim();
    if (!s) return true;
    if (s.length > 220) return false;
    return /analyzed the attached|answered the (user'?s? )?question|completed the run|as requested|using finish|properly terminated|provided a detailed|visual breakdown|inspected the user'?s attached|answered accurately|terminated the run/i.test(s)
      && !/\n/.test(s);
  }

  function resultDisplayParts(entry) {
    const summary = String(entry?.summary ?? "").trim();
    const verified = String(entry?.verified ?? "").trim();
    const assessment = String(entry?.assessment ?? "").trim();
    if (verified && (looksMetaSummary(summary) || verified.length > summary.length + 40)) {
      return {
        body: verified,
        note: looksMetaSummary(summary) ? "" : summary,
        assessment,
      };
    }
    if (assessment && looksMetaSummary(summary) && assessment.length > summary.length) {
      return { body: assessment, note: "", assessment: "" };
    }
    return { body: summary || verified || assessment || "(done)", note: "", assessment };
  }

  /** Contextual finished-run card: ANSWER / RESULT / PREVIEW / BLOCKED + actions. */
  function classifyResultLabel(entry) {
    const stop = String(entry?.stopReason ?? "");
    if (stop === "cancelled") return "CANCELLED";
    if (stop === "budget") return "BUDGET";
    if (stop === "error") return "ERROR";
    if (stop === "incomplete" || entry?.blocked) return "BLOCKED";
    if (stop !== "finished") return String(stop || "RESULT").toUpperCase();

    if (entry?.planMode && entry?.planWritten) return "PLAN RESULT";

    const arts = Array.isArray(entry?.artifacts) ? entry.artifacts : [];
    const wrote = arts.some((a) => a.source === "write" || a.source === "edit");
    const previewed = arts.some((a) => a.source === "preview");
    if (entry?.noWorkspaceChange && !wrote) {
      return previewed ? "PREVIEW" : "ANSWER";
    }
    if (wrote || entry?.workspaceMutated) return "RESULT";
    if (previewed) return "PREVIEW";
    return "ANSWER";
  }

  /**
   * PLAN MODE doc card: title + path + rich markdown preview + VIEW / BUILD.
   */
  function makePlanDocCard(entry, { onOpen, onBuild } = {}) {
    const title = String(entry.title || entry.data?.title || "Plan").trim();
    const pathLabel = String(entry.path || entry.data?.path || "").trim();
    const preview = String(entry.preview || entry.data?.preview || "").trim();
    const id = String(entry.planId || entry.id || entry.data?.id || "").trim();

    const actions = el("div", { class: "result-actions plan-doc-actions" });
    if (pathLabel && typeof onOpen === "function") {
      const openBtn = el("button", {
        class: "btn mini result-action",
        type: "button",
        title: pathLabel,
      }, "VIEW PLAN");
      openBtn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openBtn.disabled = true;
        try {
          await onOpen(pathLabel);
        } finally {
          openBtn.disabled = false;
        }
      });
      actions.append(openBtn);
    }
    if (pathLabel && typeof onBuild === "function") {
      const buildBtn = el("button", {
        class: "btn mini primary result-action",
        type: "button",
        title: "Start a normal BUILD run from this plan",
      }, "BUILD");
      buildBtn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        await onBuild(pathLabel, title);
      });
      actions.append(buildBtn);
    }

    let previewBlock;
    if (preview) {
      const clip = preview.length > 2400 ? `${preview.slice(0, 2400)}\n\n…` : preview;
      previewBlock = el("div", { class: "plan-doc-preview rich" });
      previewBlock.append(formatLogValue(clip));
    } else {
      previewBlock = el("div", { class: "plan-doc-preview empty" }, "(no preview)");
    }

    return el("details", {
      class: "ev-group plan-doc-card",
      open: true,
    },
      el("summary", { class: "ev-group-sum" },
        el("span", { class: "t" }, now()),
        el("span", { class: "ev-body" },
          el("span", { class: "k" }, "PLAN DOC "),
          el("span", { class: "v sum" }, shortPlanLine(title, 56)),
          el("span", { class: "ok" }, " ok"))),
      el("div", { class: "ev-group-body plan-doc-body" },
        pathLabel ? el("div", { class: "plan-doc-path", title: pathLabel }, pathLabel) : null,
        id ? el("div", { class: "plan-doc-id" }, id) : null,
        previewBlock,
        actions.children.length ? actions : null));
  }

  // Only host-verified native reports enter frames. Offscreen views release
  // their browsing contexts; at most two can be active in the feed at once.
  const inlineReportControllers = new WeakMap();
  const activeInlineReports = new Set();
  let inlineReportObserver;
  window.addEventListener("message", event => {
    for (const view of activeInlineReports) {
      if (view.frame?.contentWindow !== event.source || event.data?.type !== "clasp.report.state") continue;
      const height = Number(event.data.height);
      if (Number.isFinite(height)) view.height = Math.min(20000, Math.max(240, height));
      const values = event.data.values;
      if (values && typeof values === "object" && !Array.isArray(values)) {
        view.values = Object.fromEntries(Object.entries(values).slice(0,12).filter(([key,value]) => /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) && typeof value === "number" && Number.isFinite(value)));
      }
      view.resize();
    }
  });

  function makeInlineReport(art) {
    const path = String(art.path || "");
    const status = el("p", { class:"inline-report-status", role:"status" }, "Report will render here when visible.");
    const stage = el("div", { class:"inline-report-stage" });
    const show = el("button", {type:"button",class:"btn mini"}, "Show report");
    const expand = el("button", {type:"button",class:"btn mini",hidden:true,"aria-expanded":"false"}, "Expand report");
    const open = el("button", {type:"button",class:"btn mini"}, "Open in Live");
    const title = el("strong", {}, "Saved report");
    const host = el("section", {class:"inline-report","aria-label":"Interactive report"},
      el("div", {class:"inline-report-heading"},title,el("span", {class:"inline-report-path",title:path},path)),
      el("div", {class:"inline-report-actions"},show,expand,open),status,stage);
    let request=0,loading=false;
    const view = {
      frame:null,values:null,height:640,expanded:false,budgetPaused:false,
      resize() { if(this.frame)this.frame.style.height=Math.min(this.expanded?12000:720,this.height)+"px"; },
      pause() {
        if(!this.frame&&!loading)return;
        request++;loading=false;
        if(this.frame){this.frame.remove();this.frame=null;}
        activeInlineReports.delete(this);expand.hidden=true;show.hidden=false;
        status.hidden=false;status.textContent="Report paused to keep the feed responsive. Your scenario settings are retained.";
      },
      async load() {
        if(this.frame||loading||!host.isConnected)return;
        loading=true;const ticket=++request;status.hidden=false;status.textContent="Loading saved report…";show.hidden=true;
        try {
          const result=await rpc("inlineReport",{path});
          if(ticket!==request||!host.isConnected)return;
          if(!result?.ok)throw new Error(result?.error || "Report unavailable");
          const url=new URL(result.url);
          if(url.protocol!=="http:"||url.hostname!=="127.0.0.1")throw new Error("Inline report URL must come from Clasp's local report host.");
          while(activeInlineReports.size>=2){const previous=activeInlineReports.values().next().value;previous.budgetPaused=true;previous.pause();}
          title.textContent=result.title || "Saved report";
          const remembered=this.values;
          this.frame=el("iframe",{class:"inline-report-frame",title:result.title || "Interactive report",sandbox:"allow-scripts allow-downloads allow-modals",referrerpolicy:"no-referrer"});
          const frame=this.frame;
          frame.addEventListener("load",()=>{if(this.frame===frame&&remembered)frame.contentWindow.postMessage({type:"clasp.report.restore",values:remembered},"*");});
          activeInlineReports.add(this);stage.append(frame);this.resize();frame.src=url.href;
          status.hidden=true;expand.hidden=false;
        }catch(error){if(ticket===request){status.hidden=false;status.textContent="Inline report unavailable: "+(error.message || String(error));show.hidden=false;}}
        finally{if(ticket===request)loading=false;}
      },
    };
    inlineReportControllers.set(host,view);
    show.addEventListener("click",()=>{view.budgetPaused=false;void view.load();});
    expand.addEventListener("click",()=>{view.expanded=!view.expanded;expand.textContent=view.expanded?"Compact report":"Expand report";expand.setAttribute("aria-expanded",String(view.expanded));view.resize();});
    open.addEventListener("click",async()=>{try{const result=await rpc("openArtifact",{path});if(!result?.ok)throw new Error(result?.error || "Open failed");}catch(error){notify(error.message || String(error),{tone:"error",title:"Open report"});}});
    if(!inlineReportObserver)inlineReportObserver=new IntersectionObserver(entries=>{
      for(const entry of entries){const current=inlineReportControllers.get(entry.target);if(!current)continue;
        if(!entry.target.isConnected){current.pause();inlineReportObserver.unobserve(entry.target);}
        else if(entry.isIntersecting){if(!current.budgetPaused)void current.load();}else{current.budgetPaused=false;current.pause();}
      }
    },{rootMargin:"80px"});
    requestAnimationFrame(()=>{if(host.isConnected)inlineReportObserver.observe(host);});
    return host;
  }

  function makeResultCard(entry, { onOpenPlan, onBuildPlan } = {}) {
    const label = classifyResultLabel(entry);
    const { body, note, assessment } = resultDisplayParts(entry);
    const arts = (Array.isArray(entry?.artifacts) ? entry.artifacts : [])
      .filter(isViewableArtifact);
    const reportPaths = new Set();
    const reportArts=[...arts];
    // Older/restored result entries may retain the saved link but no artifact chip.
    for(const match of String(entry?.summary || "").matchAll(/\]\((?:<([^>\n]+\.report\.html)>|([^\n)]+\.report\.html))\)/gi)) {
      const path=match[1] || match[2];if(!/^https?:/i.test(path))reportArts.push({path,source:"preview"});
    }
    const inlineReports = reportArts.filter(art => {
      const path=String(art.path || "");const key=path.replace(/\\/g,"/").toLowerCase();
      if(!/\.report\.html$/i.test(path)||reportPaths.has(key))return false;
      reportPaths.add(key);return true;
    }).map(makeInlineReport);
    // Prefer writes/edits, then previews; de-dupe by path.
    const seen = new Set();
    const ordered = [...arts].sort((a, b) => {
      const rank = (s) => (s === "write" ? 0 : s === "edit" ? 1 : 2);
      return rank(a.source) - rank(b.source);
    }).filter((a) => {
      const key = `${a.path || ""}|${a.url || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 5);

    const actions = el("div", { class: "result-actions" });
    if (label === "PLAN RESULT") {
      const planPath = String(entry.planPath || entry.path || "").trim();
      if (planPath && typeof onOpenPlan === "function") {
        const openBtn = el("button", {
          class: "btn mini result-action",
          type: "button",
          title: planPath,
        }, "VIEW PLAN");
        openBtn.addEventListener("click", async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openBtn.disabled = true;
          try {
            await onOpenPlan(planPath);
          } finally {
            openBtn.disabled = false;
          }
        });
        actions.append(el("div", { class: "result-action-row" }, openBtn,
          el("span", { class: "result-artifact", title: planPath }, planPath.slice(0, 64))));
      }
      if (planPath && typeof onBuildPlan === "function") {
        const buildBtn = el("button", {
          class: "btn mini primary result-action",
          type: "button",
        }, "BUILD");
        buildBtn.addEventListener("click", async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          await onBuildPlan(planPath, String(entry.planTitle || ""));
        });
        actions.append(el("div", { class: "result-action-row" }, buildBtn,
          el("span", { class: "result-artifact" }, "execute plan (plan mode off)")));
      }
    }
    for (const art of ordered) {
      const btnLabel = artifactActionLabel(art);
      const pathLabel = String(art.path || art.url || "").slice(0, 64);
      const btn = el("button", {
        class: "btn mini result-action",
        type: "button",
        title: pathLabel,
      }, btnLabel);
      const chip = el("span", { class: "result-artifact", title: pathLabel }, pathLabel);
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        btn.disabled = true;
        try {
          const res = await rpc("openArtifact", {
            path: art.path || undefined,
            url: art.url || undefined,
          });
          if (!res?.ok) throw new Error(res?.error || "open failed");
          notify(`Opened ${pathLabel}`, { tone: "ok", title: btnLabel });
        } catch (err) {
          notify(err.message || String(err), { tone: "error", title: "Open failed" });
        } finally {
          btn.disabled = false;
        }
      });
      actions.append(el("div", { class: "result-action-row" }, btn, chip));
    }

    const node = el("div", {
      class: `ev final result-card result-${label.toLowerCase().replace(/\s+/g, "-")}`,
      dataset: { resultKind: label },
    },
      el("span", { class: "t" }, now()),
      el("span", { class: "ev-body" },
        el("span", { class: "k" }, `${label} `),
        note
          ? el("span", { class: "result-note" }, note)
          : null,
        formatLogValue(body),
        assessment
          ? el("details", { class: "log-details result-assessment" },
              el("summary", {}, "assessment"),
              formatLogValue(assessment))
          : null,
        actions.children.length ? actions : null,
        ...inlineReports));
    return node;
  }

  /** Collapse whitespace so summary rows stay one line tall. */
  function oneLine(text, max = 160) {
    const s = String(text ?? "").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  /** Recognize a locally registered MCP tool (`mcp_<server>_<remoteTool>`). */
  function parseMcpToolKind(kind) {
    const cleaned = String(kind || "").replace(/^→\s*/, "");
    const match = /^mcp_([a-z0-9][a-z0-9-]*)_(.+)$/i.exec(cleaned);
    if (!match) return null;
    return { server: match[1], tool: match[2], label: `${match[1]} / ${match[2]}` };
  }

  /** MCP results are usually JSON text; pretty-print them so a human can follow. */
  function formatMcpPayload(text) {
    const raw = String(text ?? "");
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }

  // Keep the text of closed IDE tools available and build the rich DOM
  // only when a row is first opened.
  const pendingToolDetails = new WeakMap();
  function fillToolDetail(node) {
    const fill = pendingToolDetails.get(node);
    if (!fill) return;
    fill();
    pendingToolDetails.delete(node);
    node.removeEventListener("toggle", onDetailToggle);
  }
  function onDetailToggle(event) {
    if (event.currentTarget.open) fillToolDetail(event.currentTarget);
  }

  /** Collapsible tool_call/tool_result row: summary line + structured detail. */
  function makeToolRow(kind, summaryText, detailText, { ok, open = false } = {}) {
    const mcp = parseMcpToolKind(kind);
    const detailRaw = detailText == null ? "" : String(detailText);
    const sum = summarizeLogPayload(mcp ? mcp.label : (summaryText || detailRaw), 140);
    const body = el("span", { class: "ev-body" });
    const detail = el("details", {
      class: mcp ? "ev-group tool-row mcp-row" : "ev-group tool-row",
      open: mcp ? (ok === false ? true : !!open) : !!open,
      ...(mcp ? { "data-mcp": "true", "data-mcp-server": mcp.server, "data-mcp-tool": mcp.tool } : {}),
    },
      el("summary", { class: "ev-group-sum" },
        el("span", { class: "t" }, now()),
        el("span", { class: "ev-body" },
          el("span", { class: "k" }, mcp ? el("span", { class: "ev-mcp-badge" }, "MCP") : `${kind} `),
          el("span", { class: "v sum" }, sum),
          ok === true ? el("span", { class: "ok" }, " ok") : null,
          ok === false ? el("span", { class: "fail" }, " fail") : null)),
      el("div", { class: "ev-group-body" }, el("div", { class: "ev" }, body)));
    const raw = detailRaw || summaryText || "(no detail)";
    pendingToolDetails.set(detail, () => body.replaceChildren(formatLogPayload(mcp ? formatMcpPayload(raw) : raw)));
    if (detail.open) fillToolDetail(detail);
    else {
      // Retain a searchable text node until the first expansion.
      body.textContent = raw;
      detail.addEventListener("toggle", onDetailToggle);
    }
    if (ok === false) detail.classList.add("err");
    return detail;
  }

  function extractUnifiedDiff(text) {
    const value = String(text ?? "");
    const idx = value.search(/^--- /m);
    return idx >= 0 ? value.slice(idx) : "";
  }

  function countDiffStats(diffText) {
    let add = 0;
    let del = 0;
    for (const line of String(diffText ?? "").split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) add += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) del += 1;
    }
    return { add, del };
  }

  const DIFF_RENDER_CAP = 420;

  function appendDiffLines(host, diffText) {
    const lines = String(diffText ?? "").split("\n");
    const total = lines.length;
    const slice = total > DIFF_RENDER_CAP
      ? lines.slice(0, DIFF_RENDER_CAP)
      : lines;
    for (const line of slice) {
      let cls = "d-ctx";
      if (line.startsWith("+++") || line.startsWith("---")) cls = "d-meta";
      else if (line.startsWith("@@")) cls = "d-hunk";
      else if (line.startsWith("+")) cls = "d-add";
      else if (line.startsWith("-")) cls = "d-del";
      else if (line.startsWith("\\")) cls = "d-meta";
      host.append(el("div", { class: `code-edit-line ${cls}` }, line.length ? line : " "));
    }
    if (total > DIFF_RENDER_CAP) {
      host.append(el("div", { class: "code-edit-line d-omit" },
        `… ${total - DIFF_RENDER_CAP} more lines omitted`));
    }
  }

  /** Parse plan items from structured event data or legacy todo output text. */
  function parsePlanFromEntry(entry) {
    const stripLead = (t) => String(t ?? "").trim().replace(/^\d+[\).:\-]\s+/, "").trim();
    const parseRaw = (rawIn) => {
      let raw = stripLead(rawIn);
      raw = stripLead(raw);
      let done = /^(?:\[x\]|☑|✅|✓|✔)\s+/i.test(raw);
      let text = raw
        .replace(/^(?:\[x\]|☑|✅|✓|✔)\s+/i, "")
        .replace(/^(?:\[\s?\]|☐|⬜)\s+/i, "")
        .trim();
      if (!done && /\s*(?:\((?:done|complete|completed|finished)\)|—\s*done|-\s*done)\s*$/i.test(text)) {
        done = true;
        text = text.replace(/\s*(?:\((?:done|complete|completed|finished)\)|—\s*done|-\s*done)\s*$/i, "").trim();
      }
      text = stripLead(text);
      return text ? { text, done } : null;
    };
    if (Array.isArray(entry?.items) && entry.items.length) {
      return entry.items.map((i) => {
        if (i && typeof i === "object" && typeof i.text === "string") {
          const parsed = parseRaw(i.text);
          if (!parsed) return null;
          return { text: parsed.text, done: !!i.done || parsed.done };
        }
        return parseRaw(i);
      }).filter(Boolean);
    }
    const out = String(entry?.output ?? "");
    const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
    const items = [];
    for (const line of lines) {
      const m = line.match(/^\d+\.\s+(.*)$/);
      const parsed = parseRaw(m ? m[1] : line);
      if (parsed) items.push(parsed);
    }
    return items;
  }

  function shortPlanLine(text, max = 72) {
    const s = String(text ?? "")
      .replace(/^\d+[\).:\-]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  /**
   * Compact live PLAN card: step count + checkoffs. Collapsed by default;
   * expand for the short checklist (not the full prose dump).
   */
  function makePlanBlock(entry, { peakTotal = 0, open = false, chrome = true } = {}) {
    const items = parsePlanFromEntry(entry);
    const markedDone = items.filter((i) => i.done).length;
    const total = Math.max(peakTotal, items.length, Number(entry?.total) || 0);
    const done = markedDone > 0
      ? markedDone
      : Math.min(total, Math.max(0, total - items.length) || Number(entry?.done) || 0);
    const next = items.find((i) => !i.done)?.text || "";
    const head = total
      ? (done >= total
        ? `PLAN ${done}/${total} DONE`
        : `PLAN ${done}/${total}${next ? ` · ${shortPlanLine(next, 48)}` : ""}`)
      : "PLAN EMPTY";

    const list = el("div", { class: "plan-list", role: "list" });
    items.forEach((item, i) => {
      list.append(el("div", {
        class: `plan-item${item.done ? " done" : ""}`,
        role: "listitem",
      },
        el("span", { class: "plan-mark", "aria-hidden": "true" }, item.done ? "☑" : "☐"),
        el("span", { class: "plan-n" }, `${i + 1}.`),
        el("span", { class: "plan-text", title: item.text }, shortPlanLine(item.text))));
    });
    if (!items.length) {
      list.append(el("div", { class: "plan-item" }, el("span", { class: "plan-text" }, "(empty)")));
    }

    const body = el("div", { class: "ev-group-body plan-body" }, list);
    if (!chrome) {
      const bare = el("div", { class: "plan-block plan-block-bare" }, body);
      bare.dataset.peak = String(total);
      bare.dataset.done = String(done);
      bare.dataset.total = String(total);
      bare.dataset.head = head;
      return bare;
    }

    const node = el("details", {
      class: "ev-group plan-block",
      open: !!open,
    },
      el("summary", { class: "ev-group-sum" },
        el("span", { class: "t" }, now()),
        el("span", { class: "ev-body" },
          el("span", { class: "k" }, "PLAN "),
          el("span", { class: "v sum" }, head),
          el("span", { class: "ok" }, " ok"))),
      body);
    node.dataset.peak = String(total);
    node.dataset.done = String(done);
    node.dataset.total = String(total);
    return node;
  }

  /**
   * Dedicated write_file / edit_file evidence block: open-by-default, full-width
   * scrollable unified diff (not markdown-parsed tool-row dump).
   */
  function makeCodeEditBlock(entry) {
    const tool = String(entry.tool ?? "edit");
    const ok = entry.ok !== false;
    const output = String(entry.output ?? entry.error ?? "");
    const diffText = String(entry.diff ?? "").trim() || extractUnifiedDiff(output);
    const { add, del } = countDiffStats(diffText);
    const stats = diffText ? `  (+${add} −${del})` : "";
    const summary = oneLine(`${output.split("\n")[0] || tool}${stats}`, 200);

    const diffHost = el("div", {
      class: "code-edit-diff",
      role: "region",
      "aria-label": "Unified diff",
    });
    if (diffText) appendDiffLines(diffHost, diffText);
    else {
      diffHost.append(el("div", { class: "code-edit-line d-meta" },
        "(no unified diff — file created or unchanged)"));
    }

    const node = el("details", {
      class: `ev-group code-edit${ok ? "" : " err"}`,
      open: true,
    },
      el("summary", { class: "ev-group-sum" },
        el("span", { class: "t" }, now()),
        el("span", { class: "ev-body" },
          el("span", { class: "k" }, "CODE EDIT "),
          el("span", { class: "v sum" }, summary),
          ok ? el("span", { class: "ok" }, " ok") : el("span", { class: "fail" }, " fail"))),
      el("div", { class: "ev-group-body code-edit-body" }, diffHost));
    return node;
  }

  /**
   * Play base64 audio. Prefer AudioContext.decodeAudioData (reliable for WAV).
   * Falls back to HTMLAudioElement. Never pretends success on empty bytes.
   */
  function playAudioBase64(audioBase64, mimeType = "audio/wav", opts = {}) {
    const b64 = String(audioBase64 || "").trim();
    if (!b64) return Promise.reject(new Error("no audio data"));
    let bytes;
    try {
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } catch {
      return Promise.reject(new Error("invalid audio base64"));
    }
    if (!bytes.length) return Promise.reject(new Error("empty audio bytes"));

    const mime = String(mimeType || "audio/wav").split(";")[0].trim() || "audio/wav";
    const AC = window.AudioContext || window.webkitAudioContext;

    const viaElement = () => new Promise((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const audio = new Audio();
      const rate = Number(opts.playbackRate);
      if (Number.isFinite(rate) && rate > 0) {
        audio.playbackRate = Math.min(2, Math.max(0.5, rate));
      }
      if (typeof opts.onAudio === "function") opts.onAudio(audio);
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        window.setTimeout(() => {
          try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        }, 800);
        if (err) reject(err);
        else resolve();
      };
      audio.onended = () => finish();
      audio.onerror = () => finish(new Error("audio playback failed — unsupported or empty source"));
      audio.src = url;
      audio.load();
      audio.play().catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
    });

    if (!AC) return viaElement();

    return (async () => {
      const ctx = new AC();
      try {
        if (ctx.state === "suspended") await ctx.resume();
        const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        const decoded = await ctx.decodeAudioData(copy);
        const src = ctx.createBufferSource();
        src.buffer = decoded;
        const rate = Number(opts.playbackRate);
        if (Number.isFinite(rate) && rate > 0) {
          src.playbackRate.value = Math.min(2, Math.max(0.5, rate));
        }
        src.connect(ctx.destination);
        // Synthetic Audio element handle so stop/cancel can still pause via disconnect.
        if (typeof opts.onAudio === "function") {
          const proxy = {
            pause() {
              try { src.stop(0); } catch { /* ignore */ }
            },
            set src(_v) { /* no-op */ },
          };
          opts.onAudio(proxy);
        }
        await new Promise((resolve, reject) => {
          src.onended = () => resolve();
          try {
            src.start(0);
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      } catch {
        return viaElement();
      } finally {
        try { await ctx.close(); } catch { /* ignore */ }
      }
    })();
  }

  /**
   * Quick NInfer loop control shared by RUN and IDE. The caller supplies the
   * current `ninfer` config and an onSave callback, so the same UI drives the
   * existing saveNinferConfig RPC without duplicating transport logic.
   */
  function ninferQuickDialog({ config = {}, onSave } = {}) {
    return new Promise((resolve) => {
      const root = $("#dialogRoot");
      const adapter = el("input", { type: "text", placeholder: "Looped Qwen adapter .ninfer", style: "width:100%" });
      adapter.value = String(config.loopAdapterPath || "");
      const enabled = el("input", { type: "checkbox" });
      enabled.checked = Number(config.loopPasses || 1) > 1;
      const passes = el("select", { "aria-label": "Recurrent passes" },
        el("option", { value: "1" }, "1 pass (base)"),
        el("option", { value: "2" }, "2 passes"),
        el("option", { value: "3" }, "3 passes"),
        el("option", { value: "4" }, "4 passes"));
      passes.value = String(Math.max(1, Math.min(4, Number(config.loopPasses || 1))));
      const omega = el("input", { type: "number", step: "0.05", min: "0", max: "2", placeholder: "adapter default", style: "width:100%" });
      omega.value = config.loopCdOmega != null ? String(config.loopCdOmega) : "";
      const cdRef = el("select", { "aria-label": "LoopCD reference" },
        el("option", { value: "" }, "adapter default"),
        el("option", { value: "prev" }, "previous pass"),
        el("option", { value: "first" }, "first pass"));
      cdRef.value = config.loopCdRef || "";
      const kv = el("select", { "aria-label": "Loop KV mode" },
        el("option", { value: "" }, "adapter default"),
        el("option", { value: "per-pass" }, "per-pass"),
        el("option", { value: "last-full" }, "last-full"),
        el("option", { value: "last-all" }, "last-all"));
      kv.value = config.loopKv || "";
      const status = el("p", { class: "sub", style: "margin:10px 0 0" }, "");
      const cancel = el("button", { class: "btn", type: "button" }, "Cancel");
      const save = el("button", { class: "btn primary", type: "button" }, "SAVE LOOP SETTINGS");
      const syncEnabled = () => {
        const on = enabled.checked;
        passes.disabled = !on;
        omega.disabled = !on;
        cdRef.disabled = !on;
        kv.disabled = !on;
        status.textContent = on
          ? "Recurrent passes run inside NInfer. Use a lower context on 24 GB cards; press STOP/START NINFER to apply."
          : "Loop off: the base adapter is loaded with one pass.";
      };
      enabled.addEventListener("change", syncEnabled);
      syncEnabled();
      const dialog = el("div", { class: "dialog-backdrop" },
        el("section", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "ninferQuickTitle" },
          el("div", { class: "hd", id: "ninferQuickTitle" }, " NINFER LOOP"),
          el("div", { class: "dialog-body" },
            el("p", { class: "sub", style: "margin:0 0 10px" },
              "Optional recurrent depth for the selected NInfer model. Adapter path is stored in the NInfer settings."),
            el("label", { class: "field wide" }, el("span", { class: "lbl" }, "LOOP ADAPTER (.ninfer)"), adapter),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "LOOP ENABLED"), enabled),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "RECURRENT PASSES"), passes),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "LOOPCD OMEGA"), omega),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "LOOPCD REFERENCE"), cdRef),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "LOOP KV MODE"), kv),
            status),
          el("div", { class: "dialog-actions" }, cancel, save)));
      const done = (value) => {
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        resolve(value);
      };
      const onKey = (event) => { if (event.key === "Escape") { event.stopPropagation(); done(false); } };
      document.addEventListener("keydown", onKey, true);
      cancel.addEventListener("click", () => done(false));
      dialog.addEventListener("click", (event) => { if (event.target === dialog) done(false); });
      save.addEventListener("click", async () => {
        const adapterPath = adapter.value.trim();
        if (enabled.checked && !adapterPath) {
          status.textContent = "Choose the loop adapter path first.";
          status.className = "sub fail";
          return;
        }
        save.disabled = true;
        status.className = "sub";
        status.textContent = "Saving...";
        try {
          await onSave({
            loopAdapterPath: adapterPath,
            loopPasses: enabled.checked ? Number(passes.value) || 3 : 1,
            loopCdOmega: omega.value.trim() === "" ? undefined : Number(omega.value),
            loopCdRef: cdRef.value || undefined,
            loopKv: kv.value || undefined,
          });
          done(true);
        } catch (error) {
          status.textContent = error && error.message ? error.message : String(error);
          status.className = "sub fail";
          save.disabled = false;
        }
      });
      root.appendChild(dialog);
    });
  }

  return {
    $, el, setChildren, fmt, now, motionPreference, rpc, notify,
    confirmDialog, choiceDialog, textInputDialog, permissionDialog, enhancePromptDialog, ninferQuickDialog,
    confirmDialog, choiceDialog, textInputDialog, permissionDialog, enhancePromptDialog,
    planPreviewDialog, viewPlanPath,
    asciiRouteMark, screenHeading, panel, foldPanel, applyUiScale, readUiScale, skeleton,
    formatLogValue, formatLogPayload, attachLogScrollPin, scrollLogIfPinned, makeLogRow, makeToolRow,
    oneLine, makeCodeEditBlock, makePlanBlock, makePlanDocCard, parsePlanFromEntry,
    logCategoryForEntry, ensureLogCategories, clearLogCategories, placeLogNode,
    syncActionChildrenOpen, updateLogCatCount, makeResultCard, classifyResultLabel,
    readLogShowModel, setLogShowModel, applyModelLogVisibility, logModelHiddenCount,
    gatherEntryImageRefs, makeRunLogImageStrip, openImageLightbox,
    playAudioBase64,
  };
})();
