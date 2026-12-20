/* CLASP renderer — the seven workspace screens (window.Screens).
   Each render(host, ctx) rebuilds its DOM from engine state fetched via
   ctx.rpc; the RUN screen additionally subscribes to the live event feed
   maintained by app.js. */
"use strict";

window.Screens = (() => {
  const { $, el, setChildren, fmt, rpc, notify, confirmDialog, choiceDialog, textInputDialog, enhancePromptDialog, screenHeading, panel, foldPanel,
    applyUiScale, readUiScale, skeleton,
    formatLogValue, attachLogScrollPin, scrollLogIfPinned, makeLogRow, makeToolRow,
    oneLine, makeCodeEditBlock, makePlanBlock, clearLogCategories, placeLogNode,
    ensureLogCategories, updateLogCatCount, makeResultCard, classifyResultLabel,
    makePlanDocCard, viewPlanPath,
    makeRunLogImageStrip, readLogShowModel, setLogShowModel, logModelHiddenCount } = window.UI;

  /**
   * Electron can deny navigator.clipboard when the window is unfocused or the
   * permission handler is absent ("Write permission denied"). Keep the modern
   * API as the first path and fall back to a temporary textarea + execCommand,
   * which works inside the renderer without an extra IPC surface.
   */
  const copyTextToClipboard = async (text) => {
    const value = String(text ?? "");
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch { /* fall through */ }
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.left = "-9999px";
      area.style.top = "0";
      document.body.appendChild(area);
      area.focus();
      area.select();
      area.setSelectionRange(0, area.value.length);
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  };

  const surface = (...children) => el("div", { class: "screen-surface" }, ...children);

  const EDIT_TOOLS = new Set(["write_file", "edit_file"]);

  const argsSummary = (tool, args) => {
    if (tool === "write_file") {
      const path = args?.path ?? "?";
      const n = String(args?.content ?? "").length;
      return `${path} (${n} bytes)`;
    }
    if (tool === "edit_file") {
      const path = args?.path ?? "?";
      return `${path} (patch)`;
    }
    if (tool === "todo") {
      const n = Array.isArray(args?.items) ? args.items.length : 0;
      const action = String(args?.action ?? "read");
      return n ? `${action} · ${n} steps` : action;
    }
    if (tool === "finish") {
      const s = String(args?.summary ?? "").trim();
      return s ? oneLine(s, 100) : (args?.blocked ? "blocked" : "deliver");
    }
    if (tool === "memory_propose" || tool === "memory_write") {
      return oneLine(args?.title || args?.trigger || args?.cue || JSON.stringify(args ?? {}), 100);
    }
    if (tool === "research_capsule_write") {
      return oneLine(args?.title || args?.cue || "", 100);
    }
    if (tool === "web_search" || tool === "research_query") {
      return oneLine(args?.query || args?.q || "", 100);
    }
    if (tool === "browse_page" || tool === "fetch_url") {
      return oneLine(args?.url || args?.path || "", 100);
    }
    if (tool === "read_file" || tool === "list_files" || tool === "search_files") {
      return oneLine(args?.path || args?.pattern || args?.query || "", 100);
    }
    if (tool === "ingest") {
      return oneLine(args?.source || args?.path || args?.url || "", 100);
    }
    const text = JSON.stringify(args ?? {});
    return text.length > 90 ? text.slice(0, 90) + "…" : text;
  };

  const toolCallDetail = (tool, args) => {
    if (tool === "write_file") {
      const path = args?.path ?? "?";
      const n = String(args?.content ?? "").length;
      return `write_file ${path}\n${n} bytes of content (hidden in call preview — see CODE EDIT result)`;
    }
    if (tool === "edit_file") {
      return JSON.stringify({
        path: args?.path,
        old_string: oneLine(
          args?.oldText ?? args?.old_string ?? args?.oldString,
          200,
        ),
        new_string: oneLine(
          args?.newText ?? args?.new_string ?? args?.newString,
          200,
        ),
      }, null, 2);
    }
    if (tool === "finish") {
      // Structured pretty renderer picks summary/verified/assessment.
      return JSON.stringify(args ?? {}, null, 2);
    }
    return JSON.stringify(args ?? {}, null, 2);
  };

  /** Shared transcript renderer (RUN log + session replay). */
  function renderEntry(entry) {
    switch (entry.type) {
      case "run": {
        const meta = Array.isArray(entry.attachmentMeta) ? entry.attachmentMeta : [];
        const attachNote = meta.length
          ? `\nATTACHED ${meta.length} image(s): ${meta.map((m) => m.name || m.mime).join(", ")}`
          : "";
        return makeLogRow("task", `${entry.task || ""}${attachNote}`);
      }
      case "thought":
        return makeLogRow("clasp", entry.text, { cls: "thought" });
      case "tool_call": {
        const tool = String(entry.tool);
        // Plan lands as one live PLAN card on tool_result — skip the verbose call dump.
        if (tool === "todo") return null;
        // Successful finish is the ANSWER/RESULT card — don't also dump raw args.
        if (tool === "finish") return null;
        return makeToolRow(tool, argsSummary(tool, entry.args), toolCallDetail(tool, entry.args));
      }
      case "tool_result": {
        const tool = String(entry.tool);
        if (tool === "todo") {
          return makePlanBlock(entry);
        }
        if (tool === "finish") {
          const finishText = String(entry.error || entry.output || "");
          const finishRefused = /finish not accepted|resumable checkpoint|refus/i.test(finishText);
          // Success → ANSWER card owns the body. Refusals and failures stay visible.
          if (entry.ok !== false && !finishRefused) return null;
          return makeToolRow(
            "→ finish",
            oneLine(finishRefused ? "FINISH REFUSED — " + finishText : (entry.error || entry.output || "finish rejected")),
            finishText,
            { ok: false, open: true },
          );
        }
        if (tool === "plan_write" && entry.ok !== false && (entry.path || entry.data?.path)) {
          return makePlanDocCard(entry, {
            onOpen: async (planPath) => {
              await viewPlanPath(planPath, {
                onBuild: async (p) => {
                  window.dispatchEvent(
                    new CustomEvent("clasp:build-plan", { detail: { path: p } }),
                  );
                },
              });
            },
            onBuild: async (planPath) => {
              // Handled by RUN screen appendEntry hook via custom event / lastPlanPath.
              const ev = new CustomEvent("clasp:build-plan", { detail: { path: planPath } });
              window.dispatchEvent(ev);
            },
          });
        }
        if (EDIT_TOOLS.has(tool) || entry.diff || /^--- /m.test(String(entry.output ?? ""))) {
          return makeCodeEditBlock(entry);
        }
        // Prefer structured data when output is a thin ack but data has the goods.
        const data = entry.data && typeof entry.data === "object" ? entry.data : null;
        const out = String(entry.output ?? "");
        const detail = (() => {
          if (data && (data.summary || data.verified || data.assessment || data.title)) {
            return JSON.stringify({ ...data, ...(out && out.length < 80 ? {} : { output: out }) }, null, 2);
          }
          if (out.trim().startsWith("{") || out.trim().startsWith("[")) return out;
          if (data && Object.keys(data).length && out.length < 120) {
            return JSON.stringify({ output: out || undefined, ...data }, null, 2);
          }
          return out || (entry.ok ? "(ok)" : String(entry.error || "(failed)"));
        })();
        const toolRow = makeToolRow(
          `→ ${tool}`,
          oneLine(entry.output ?? (entry.ok ? "(ok)" : "(failed)")),
          detail,
          { ok: entry.ok },
        );
        const imageStrip = entry.ok === false
          ? null
          : typeof makeRunLogImageStrip === "function"
            ? makeRunLogImageStrip(entry)
            : null;
        return imageStrip
          ? el("div", { class: "ev-with-images" }, toolRow, imageStrip)
          : toolRow;
      }
      case "status":
        if (entry.scout) {
          const phase = String(entry.phase || "").toLowerCase();
          const label =
            phase === "handoff"
              ? "SCOUT → MAIN"
              : phase === "swap"
                ? "SCOUT SWAP"
                : phase === "done"
                  ? "SCOUT DONE"
                  : "SCOUT";
          return makeLogRow(label, entry.message, {
            cls: `scout scout-${phase || "work"}`,
          });
        }
        return entry.message ? makeLogRow("status", entry.message) : null;
      case "permission":
        return makeLogRow("permission",
          entry.state === "requested"
            ? `gate opened — ${entry.tool}: ${String(entry.summary ?? "").slice(0, 120)}`
            : `${entry.tool} → ${entry.decision}`,
          { cls: entry.decision === "deny" ? "err" : "" });
      case "error":
        return makeLogRow("error", entry.error, { cls: "err" });
      case "result":
        if (entry.stopReason === "finished" || entry.stopReason === "incomplete") {
          return makeResultCard(entry, {
            onOpenPlan: async (planPath) => {
              await viewPlanPath(planPath, {
                onBuild: async (p) => {
                  window.dispatchEvent(
                    new CustomEvent("clasp:build-plan", { detail: { path: p } }),
                  );
                },
              });
            },
            onBuildPlan: async (planPath) => {
              window.dispatchEvent(
                new CustomEvent("clasp:build-plan", { detail: { path: planPath } }),
              );
            },
          });
        }
        return makeLogRow(String(entry.stopReason || "result").toUpperCase(),
          String(entry.summary ?? "").slice(0, 400) || "(done)",
          { cls: "final err" });
      default:
        return null;
    }
  }

  // =========================================================================
  // RUN
  // =========================================================================

  function renderRun(host, ctx) {
    const run = ctx.run;

    const taskInput = el("textarea", {
      id: "taskInput", rows: "3",
      placeholder: "Describe the task · type @ to tag workspace files/folders · @pinterest opens the inspiration picker · @inspect opens per-site element inspect during research · Enter to run · Shift+Enter for a new line.",
      "aria-label": "Task for the agent",
      "aria-autocomplete": "list",
      "aria-controls": "workspaceMentionMenu",
      "aria-expanded": "false",
    });
    // Restore unsent compose — screen remount on tab switch used to wipe this.
    const savedDraft = typeof run.getComposeDraft === "function" ? run.getComposeDraft() : "";
    if (savedDraft) taskInput.value = savedDraft;
    /** @type {{ name: string, mime: string, data: string, previewUrl: string, spent?: boolean, downsized?: boolean }[]} */
    const pendingAttachments = [];
    if (typeof run.getComposeAttachments === "function") {
      for (const a of run.getComposeAttachments()) {
        if (a && a.data) pendingAttachments.push({ ...a });
      }
    }
    const persistCompose = () => {
      if (typeof run.setComposeDraft === "function") run.setComposeDraft(taskInput.value);
      if (typeof run.setComposeAttachments === "function") {
        run.setComposeAttachments(pendingAttachments);
      }
    };
    const MAX_UI_ATTACH = window.ClaspAttachments?.maxCount ?? 12;
    const thumbStrip = el("div", {
      class: "attach-thumbs",
      "aria-label": "Attached images",
      hidden: true,
    });
    const fileInput = el("input", {
      type: "file", accept: "image/png,image/jpeg,image/webp,image/gif",
      multiple: true, class: "hidden", "aria-hidden": "true",
    });
    const attachBtn = el("button", { class: "btn mini", type: "button" }, "ATTACH");
    const pinterestBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Insert @pinterest. RUN opens the visible Pinterest picker before the agent starts.",
    }, "@PINTEREST");
    const inspectBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Insert @inspect. Rendered research opens a visible element-inspect surface for each site.",
    }, "@INSPECT");
    const enhanceBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Enhance task prompt via a one-shot background call (accept or discard)",
    }, "ENHANCE");
    const attachHint = el("span", { class: "attach-hint" },
      "Paste / drop images · spent after RUN (click to reuse)");
    const runBtn = el("button", { class: "btn primary run-go", type: "button", title: "Start run (Enter)" }, "RUN");
    const cancelBtn = el("button", { class: "btn danger run-cancel", type: "button", disabled: true }, "CANCEL");
    const newSessionBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Clear agent session (log, todos, steers). Project files on disk stay.",
    }, "NEW SESSION");
    const mentionMenu = el("div", {
      id: "workspaceMentionMenu",
      class: "workspace-mention-menu",
      role: "listbox",
      "aria-label": "Workspace paths and explicitly gated tools",
      hidden: true,
    });
    const taskInputWrap = el("label", { class: "field wide task-compose-input" },
      taskInput,
      mentionMenu);
    const taskDrop = el("div", { class: "task-attach-zone" },
      el("div", { class: "task-compose" },
        taskInputWrap,
        el("div", { class: "task-compose-go" }, runBtn, cancelBtn, newSessionBtn)),
      thumbStrip);

    let mentionTimer = 0;
    let mentionRequest = 0;
    let mentionItems = [];
    let mentionIndex = 0;
    let mentionRange = null;
    const GATED_TOOL_MENTIONS = [
      { path: "nano-banana", kind: "tool", detail: "Gemini image generation · uses stored Gemini key" },
      { path: "fal-media", kind: "tool", detail: "fal.ai image/video generation · uses stored fal key" },
    ];

    const closeMentionMenu = () => {
      mentionMenu.hidden = true;
      mentionMenu.replaceChildren();
      taskInput.setAttribute("aria-expanded", "false");
      taskInput.removeAttribute("aria-activedescendant");
      mentionItems = [];
      mentionIndex = 0;
      mentionRange = null;
    };

    const activeWorkspaceMention = () => {
      const caret = Number(taskInput.selectionStart);
      if (!Number.isFinite(caret) || caret < 1) return null;
      const before = taskInput.value.slice(0, caret);
      const match = /(^|[\s([{])@([^@"\r\n]{0,240})$/.exec(before);
      if (!match) return null;
      const start = before.lastIndexOf("@");
      if (start < 0) return null;
      return { start, end: caret, query: String(match[2] || "").trim() };
    };

    const paintMentionSelection = () => {
      const options = [...mentionMenu.querySelectorAll("[role=option]")];
      options.forEach((node, index) => {
        const selected = index === mentionIndex;
        node.classList.toggle("selected", selected);
        node.setAttribute("aria-selected", selected ? "true" : "false");
        if (selected) {
          taskInput.setAttribute("aria-activedescendant", node.id);
          node.scrollIntoView({ block: "nearest" });
        }
      });
    };

    const chooseWorkspaceMention = (item) => {
      const active = mentionRange || activeWorkspaceMention();
      if (!active || !item?.path) return;
      // MCP servers are tagged bare (@name) so the mention parser can tell them apart from the
      // quoted @"path" form; quoted tags are a different namespace entirely.
      const token = item.kind === "tool" || item.kind === "mcp"
        ? `@${String(item.path).replace(/\\/g, "/")}`
        : `@"${String(item.path).replace(/\\/g, "/") + (item.kind === "folder" && item.path !== "." ? "/" : "")}"`;
      taskInput.setRangeText(`${token} `, active.start, active.end, "end");
      taskInput.dispatchEvent(new Event("input", { bubbles: true }));
      closeMentionMenu();
      taskInput.focus();
    };

    const renderWorkspaceMentions = (items, truncated) => {
      mentionItems = Array.isArray(items) ? items : [];
      mentionIndex = 0;
      mentionMenu.replaceChildren();
      if (!mentionItems.length) {
        mentionMenu.append(el("div", { class: "workspace-mention-empty" }, "No matching workspace paths"));
      } else {
        mentionItems.forEach((item, index) => {
          const option = el("button", {
            id: `workspaceMentionOption${index}`,
            class: "workspace-mention-option",
            type: "button",
            role: "option",
            "aria-selected": index === 0 ? "true" : "false",
            title: item.path,
          },
            el("span", { class: `workspace-mention-kind ${item.kind}` }, item.kind === "folder" ? "DIR" : item.kind === "tool" ? "TOOL" : item.kind === "mcp" ? "MCP" : "FILE"),
            el("span", { class: "workspace-mention-path" }, item.path),
            item.detail ? el("span", { class: "workspace-mention-detail" }, item.detail) : "");
          option.addEventListener("mousedown", (event) => {
            event.preventDefault();
            chooseWorkspaceMention(item);
          });
          mentionMenu.append(option);
        });
      }
      if (truncated) {
        mentionMenu.append(el("div", { class: "workspace-mention-note" }, "Large workspace · type more to narrow"));
      }
      mentionMenu.hidden = false;
      taskInput.setAttribute("aria-expanded", "true");
      paintMentionSelection();
    };

    const refreshWorkspaceMentions = () => {
      const active = activeWorkspaceMention();
      if (!active) {
        closeMentionMenu();
        return;
      }
      mentionRange = active;
      const request = ++mentionRequest;
      mentionMenu.hidden = false;
      mentionMenu.replaceChildren(el("div", { class: "workspace-mention-empty" }, "Finding workspace paths…"));
      taskInput.setAttribute("aria-expanded", "true");
      void rpc("listWorkspaceMentions", { query: active.query, limit: 24 })
        .then((result) => {
          if (request !== mentionRequest) return;
          const current = activeWorkspaceMention();
          if (!current || current.start !== active.start || current.query !== active.query) return;
          mentionRange = current;
          const needle = String(active.query || "").toLowerCase();
          const tools = GATED_TOOL_MENTIONS.filter((item) => !needle || item.path.includes(needle) || item.detail.toLowerCase().includes(needle));
          renderWorkspaceMentions([...tools, ...(Array.isArray(result?.items) ? result.items : [])], result?.truncated === true);
        })
        .catch((error) => {
          if (request !== mentionRequest) return;
          mentionItems = [];
          mentionMenu.hidden = false;
          mentionMenu.replaceChildren(el("div", { class: "workspace-mention-empty error" }, error?.message || "Workspace paths unavailable"));
        });
    };

    taskInput.addEventListener("keydown", (event) => {
      if (mentionMenu.hidden) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!mentionItems.length) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        mentionIndex = (mentionIndex + delta + mentionItems.length) % mentionItems.length;
        paintMentionSelection();
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && mentionItems[mentionIndex]) {
        event.preventDefault();
        event.stopImmediatePropagation();
        chooseWorkspaceMention(mentionItems[mentionIndex]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeMentionMenu();
      }
    });
    taskInput.addEventListener("blur", () => window.setTimeout(closeMentionMenu, 120));


    const renderThumbs = () => {
      thumbStrip.replaceChildren();
      thumbStrip.hidden = pendingAttachments.length === 0;
      pendingAttachments.forEach((att, index) => {
        const remove = el("button", {
          class: "attach-remove", type: "button", "aria-label": `Remove ${att.name}`,
        }, "×");
        remove.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          pendingAttachments.splice(index, 1);
          renderThumbs();
        });
        const spent = !!att.spent;
        const thumb = el("div", {
          class: `attach-thumb${spent ? " spent" : ""}`,
          title: spent
            ? "Spent on last run — click to reuse, × to remove"
            : "Attached for next run — × to remove",
          role: "button",
          tabindex: "0",
        },
          el("img", { src: att.previewUrl, alt: att.name, title: att.note, style: "object-fit:contain" }),
          el("span", { class: "attach-name", title: att.name }, att.name),
          spent ? el("span", { class: "attach-spent-label" }, "spent") : null,
          remove);
        const toggleSpend = (ev) => {
          if (ev.target.closest(".attach-remove")) return;
          if (att.spent) {
            const error = window.ClaspAttachments.limitError(pendingAttachments.filter(a => !a.spent || a === att));
            if (error) return notify(error, { tone: "warn", title: "Attach" });
          }
          att.spent = !att.spent;
          renderThumbs();
        };
        thumb.addEventListener("click", toggleSpend);
        thumb.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            toggleSpend(ev);
          }
        });
        thumbStrip.append(thumb);
      });
      persistCompose();
    };

    if (pendingAttachments.length) renderThumbs();

    const addFiles = (files) => window.ClaspAttachments.add(
      files, pendingAttachments, renderThumbs,
      message => notify(message, { tone: "error", title: "Attach" }),
      message => notify(message, { tone: "info", title: "Upload copy" }),
    );

    attachBtn.addEventListener("click", () => fileInput.click());
    pinterestBtn.addEventListener("click", () => {
      const current = String(taskInput.value || "");
      if (/@pinterest\b/i.test(current)) {
        notify("This task already references @pinterest.", { tone: "info", title: "Pinterest" });
        taskInput.focus();
        return;
      }
      const insert = `${current}${current && !/\s$/.test(current) ? " " : ""}@pinterest `;
      taskInput.value = insert;
      taskInput.focus();
      taskInput.setSelectionRange(insert.length, insert.length);
      notify("RUN will open the Pinterest picker before the agent starts.", {
        tone: "ok",
        title: "Pinterest",
        timeout: 5000,
      });
    });
    inspectBtn.addEventListener("click", () => {
      const current = String(taskInput.value || "");
      if (/@inspect\b/i.test(current)) {
        notify("This task already references @inspect.", { tone: "info", title: "Assisted inspect" });
        taskInput.focus();
        return;
      }
      const insert = `${current}${current && !/\s$/.test(current) ? " " : ""}@inspect `;
      taskInput.value = insert;
      taskInput.focus();
      taskInput.setSelectionRange(insert.length, insert.length);
      notify("Rendered research will open the per-site INSPECT surface.", {
        tone: "ok",
        title: "Assisted inspect",
        timeout: 5000,
      });
    });
    enhanceBtn.addEventListener("click", async () => {
      const original = String(taskInput.value || "").trim();
      if (!original) {
        notify("Type a task before ENHANCE", { tone: "warn", title: "Enhance" });
        return;
      }
      enhanceBtn.disabled = true;
      const prevLabel = enhanceBtn.textContent;
      enhanceBtn.textContent = "…";
      notify("Sending prompt to model…", { title: "Enhance", timeout: 8000 });
      try {
        const res = await rpc("enhanceTask", { task: original });
        if (!res || !res.ok || !String(res.text || "").trim()) {
          notify(String(res?.error || "enhance failed"), { tone: "error", title: "Enhance" });
          return;
        }
        const accepted = await enhancePromptDialog({
          original,
          enhanced: String(res.text || ""),
        });
        if (accepted == null) {
          notify("Enhanced prompt discarded", { title: "Enhance" });
          return;
        }
        taskInput.value = accepted;
        taskInput.dispatchEvent(new Event("input", { bubbles: true }));
        notify("Task prompt updated", { tone: "ok", title: "Enhance" });
        taskInput.focus();
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), { tone: "error", title: "Enhance" });
      } finally {
        enhanceBtn.disabled = false;
        enhanceBtn.textContent = prevLabel || "ENHANCE";
      }
    });
    fileInput.addEventListener("change", () => {
      addFiles(fileInput.files).finally(() => { fileInput.value = ""; });
    });
    taskDrop.addEventListener("dragover", (event) => {
      event.preventDefault();
      taskDrop.classList.add("drag-over");
    });
    taskDrop.addEventListener("dragleave", () => taskDrop.classList.remove("drag-over"));
    taskDrop.addEventListener("drop", (event) => {
      event.preventDefault();
      taskDrop.classList.remove("drag-over");
      addFiles(event.dataTransfer?.files);
    });

    taskDrop.addEventListener("paste", (event) => {
      const files = window.ClaspAttachments.pastedImages(event);
      if (files.length) void addFiles(files);
    });

    const autosizeTaskInput = () => {
      taskInput.style.height = "auto";
      const min = 96;
      const max = Math.min(Math.round(window.innerHeight * 0.42), 420);
      const next = Math.min(Math.max(taskInput.scrollHeight, min), max);
      taskInput.style.height = `${next}px`;
      taskInput.style.overflowY = taskInput.scrollHeight > max ? "auto" : "hidden";
    };
    taskInput.addEventListener("input", () => {
      persistCompose();
      autosizeTaskInput();
      if (mentionTimer) window.clearTimeout(mentionTimer);
      mentionTimer = window.setTimeout(refreshWorkspaceMentions, 70);
    });
    // Initial size after draft restore
    requestAnimationFrame(autosizeTaskInput);

    // The step ceiling protects long runs from accidental loops. Cost limits are enforced
    // separately.
    const RUN_STEP_MAX_UI = 2000;
    const budgetInput = el("input", {
      type: "number", min: "5", max: String(RUN_STEP_MAX_UI), step: "1",
      class: "run-budget-input",
      "aria-label": "Iteration budget",
      title:
        `Max agent steps this run (5–${RUN_STEP_MAX_UI}). Long PDF ingest may need 200–500; ` +
        "long multi-subagent tasks more. Not the same as token spend.",
    });
    // Cumulative run tokens (prompt+completion). 0 / NO CAP = unlimited.
    // Distinct from per-turn output max_tokens (~8–16k) and from STEPS.
    const runTokNoCap = el("input", {
      type: "checkbox",
      id: "runTokNoCap",
      "aria-label": "No cumulative token cap for this run",
      checked: true,
    });
    const runTokNoCapLabel = el("label", {
      class: "run-plan-toggle",
      title: "ON = no cumulative token cap (project asks can run until STEPS / finish / cancel). OFF = use the slider (10k–5M).",
    }, runTokNoCap, el("span", {}, "NO CAP"));
    const runTokSlider = el("input", {
      type: "range",
      min: "0",
      max: "100",
      step: "1",
      value: "70",
      class: "run-tok-slider",
      "aria-label": "Run token budget",
      title: "Cumulative tokens for the whole run (not per reply). Log scale 10k→5M.",
      disabled: true,
    });
    const runTokValue = el("span", { class: "run-tok-value sub" }, "no cap");
    /** Map slider 0..100 → token budget (log 10k..5M). */
    const sliderToRunTokens = (pos) => {
      const p = Math.max(0, Math.min(100, Number(pos) || 0)) / 100;
      const lo = Math.log(10_000);
      const hi = Math.log(5_000_000);
      return Math.round(Math.exp(lo + p * (hi - lo)) / 1000) * 1000;
    };
    const runTokensToSlider = (tok) => {
      const n = Math.max(10_000, Math.min(5_000_000, Number(tok) || 10_000));
      const lo = Math.log(10_000);
      const hi = Math.log(5_000_000);
      return Math.round(((Math.log(n) - lo) / (hi - lo)) * 100);
    };
    const formatRunTok = (n) => {
      if (!n || n <= 0) return "no cap";
      if (n >= 1_000_000) {
        const m = n / 1_000_000;
        return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
      }
      return `${Math.round(n / 1000)}k`;
    };
    const syncRunTokUi = () => {
      if (runTokNoCap.checked) {
        runTokSlider.disabled = true;
        runTokValue.textContent = "no cap";
      } else {
        runTokSlider.disabled = false;
        runTokValue.textContent = formatRunTok(sliderToRunTokens(runTokSlider.value));
      }
    };
    runTokNoCap.addEventListener("change", () => {
      syncRunTokUi();
    });
    runTokSlider.addEventListener("input", () => {
      if (!runTokNoCap.checked) {
        runTokValue.textContent = formatRunTok(sliderToRunTokens(runTokSlider.value));
      }
    });
    const effortSel = el("select", {
      "aria-label": "Reasoning level",
      title: "One canonical level. CLASP shows the provider-native resolution before execution.",
    },
      el("option", { value: "off" }, "off"),
      el("option", { value: "low" }, "low"),
      el("option", { value: "mid" }, "mid"),
      el("option", { value: "xhigh" }, "xhigh"));
    effortSel.value = "mid";
    const reasoningGuidanceInput = el("input", {
      type: "text",
      maxlength: "500",
      placeholder: "optional — e.g. be concise; avoid speculative branches",
      "aria-label": "Reasoning guidance",
      title: "Short user-owned deliberation guidance. It cannot override the task.",
    });
    const reasoningResolutionEl = el("div", {
      class: "sub run-reasoning-resolution",
      role: "status",
      "aria-live": "polite",
    }, "requested mid → resolving provider transport…");
    const refreshReasoningResolution = async () => {
      const requested = effortSel.value || "mid";
      try {
        const result = await rpc("resolveReasoning", {
          reasoning: {
            level: requested,
            guidance: reasoningGuidanceInput.value || "",
          },
        });
        const native = result?.resolution || {};
        const resolved = native.resolved || "guidance-only";
        const provider = native.provider || "provider";
        const model = native.model ? ` / ${native.model}` : "";
        const fieldName = native.field || native.transport || "guidance-only";
        const nativeSchema = JSON.stringify(native.native || {});
        reasoningResolutionEl.textContent = `requested ${requested} → ${resolved} · ${provider}${model} · ${fieldName}`;
        reasoningResolutionEl.title = `${reasoningResolutionEl.textContent}\nNative schema: ${nativeSchema}${native.note ? `\n${native.note}` : ""}`;
        const caps = result?.capabilities;
        if (caps?.facts) {
          const windowFact = caps.facts.contextWindow;
          reasoningResolutionEl.textContent += ` · context ${windowFact?.value ?? "unknown"} (${windowFact?.knowledge || "unknown"})`;
          reasoningResolutionEl.title += `\nRuntime: ${caps.runtimeFingerprint || "unknown"}\nCapability facts: ${JSON.stringify(caps.facts)}\nDeclared support is not a live verification.`;
        }
      } catch (err) {
        reasoningResolutionEl.textContent = `requested ${requested} → unavailable`;
        reasoningResolutionEl.title = err?.message || "The active provider could not resolve this reasoning level.";
      }
    };
    const researchSel = el("select", {
      "aria-label": "How curious should the agent be",
      title: "Should the agent look things up when unsure?",
    },
      el("option", { value: "auto" }, "auto — look up when unsure"),
      el("option", { value: "eager" }, "eager — prefer looking things up"),
      el("option", { value: "deep" }, "deep — claim/evidence research loop"),
      el("option", { value: "off" }, "off — stay in the project"));
    const intentSel = el("select", {
      "aria-label": "Intent clarify before tools",
      title: "Quick LLM pass to understand typos, other languages, and vague asks before acting",
    },
      el("option", { value: "auto" }, "auto — clarify when messy / attachments"),
      el("option", { value: "on" }, "on — always clarify the ask first"),
      el("option", { value: "off" }, "off — regex triage only"));
    const brainSel = el("select", {
      "aria-label": "Brain judgment for craft quality and memory",
      title: "Model owns craft taste, quality gates, and memory re-rank when the judge succeeds",
    },
      el("option", { value: "auto" }, "auto — model judges craft/quality/recall"),
      el("option", { value: "on" }, "on — review + compare open design ideas"),
      el("option", { value: "off" }, "off — keyword / bag-of-words only"));
    const planModeInput = el("input", {
      type: "checkbox",
      id: "runPlanMode",
      "aria-label": "Plan mode — read-only explore and write a plan",
    });
    const planModeLabel = el("label", {
      class: "run-plan-toggle",
      title: "Read-only: explore + plan_write. Optional stronger model in SETUP → AI & RUN BEHAVIOR → SPECIALIST MODELS.",
    }, planModeInput, el("span", {}, "PLAN"));
    const goalModeInput = el("input", {
      type: "checkbox",
      id: "runGoalMode",
      "aria-label": "Goal mode — persist progress and resume later",
    });
    const goalModeLabel = el("label", {
      class: "run-plan-toggle",
      title: "Persist contract, evidence, remaining criteria, and next actions. Independent of Plan Mode and reasoning.",
    }, goalModeInput, el("span", {}, "GOAL"));
    const evolveModeInput = el("input", {
      type: "checkbox",
      id: "runEvolveMode",
      "aria-label": "Evolve mode — inspect CLASP, propose approval-bound repairs, author restrictive gates",
    });
    const evolveModeLabel = el("label", {
      class: "run-plan-toggle",
      title: "Inspect the live CLASP install and this workdir. Propose hash-bound source patches with a full explanation; nothing is implemented until you approve that exact proposal. Ordinary workspace tasks still use workspace tools.",
    }, evolveModeInput, el("span", {}, "EVOLVE"));
    let resumableGoalId = "";
    let workspaceRoot = "";
    const goalIdStorageKey = (root) =>
      root ? `clasp.run.goalId::${String(root).toLowerCase()}` : "";
    const readStoredGoalId = (root) => {
      const key = goalIdStorageKey(root);
      if (!key) return "";
      try { return localStorage.getItem(key) || ""; } catch { return ""; }
    };
    const writeStoredGoalId = (root, id) => {
      const key = goalIdStorageKey(root);
      try {
        localStorage.removeItem("clasp.run.goalId");
        if (!key) return;
        if (id) localStorage.setItem(key, id);
        else localStorage.removeItem(key);
      } catch { /* private mode */ }
    };
    const applyWorkspaceRoot = (root) => {
      const next = String(root || "");
      if (next === workspaceRoot && resumableGoalId) return;
      workspaceRoot = next;
      resumableGoalId = readStoredGoalId(workspaceRoot);
      syncGoalResumeUi();
    };
    const goalNewBtn = el("button", {
      class: "btn mini",
      type: "button",
      hidden: !resumableGoalId,
      title: "Keep Goal Mode on, but do not resume this paused record. Use when the files are still here and you want a different goal. An empty folder already starts a new record on the next run.",
    }, "NEW GOAL");
    const syncGoalResumeUi = () => {
      goalNewBtn.hidden = !resumableGoalId;
      goalModeLabel.title = resumableGoalId
        ? `Resume goal ${resumableGoalId} while its files are still in this folder. If those files are gone, the next run keeps Goal Mode on and starts a new record.`
        : "Persist contract, evidence, remaining criteria, and next actions. Independent of Plan Mode and reasoning.";
    };
    goalNewBtn.addEventListener("click", () => {
      const abandonedId = resumableGoalId;
      resumableGoalId = "";
      writeStoredGoalId(workspaceRoot, "");
      syncGoalResumeUi();
      if (abandonedId) {
        void rpc("abandonGoal", { id: abandonedId })
          .catch((err) => notify(err.message, { tone: "error", title: "Goal" }));
      }
    });
    syncGoalResumeUi();
    const scoutFrontInput = el("input", {
      type: "checkbox",
      id: "runScoutFront",
      "aria-label": "Instruct front-door — finish simple asks or enrich and hand to main",
    });
    const scoutFrontLabel = el("label", {
      class: "run-plan-toggle",
      title:
        "Instruct front-door (needs SETUP SCOUT GGUF). Finishes light asks alone; otherwise enriches context and hands to main. Off when PLAN is on.",
    }, scoutFrontInput, el("span", {}, "FRONT"));
    const capsulesInput = el("input", {
      type: "checkbox",
      id: "runCapsules",
      "aria-label": "Serve approved memory capsules this run",
      checked: true,
    });
    const capsulesLabel = el("label", {
      class: "run-plan-toggle",
      title: "ON = peel approved capsules into context. OFF = invent without MEMORY (sleek create).",
    }, capsulesInput, el("span", {}, "CAPSULES"));
    /**
     * RECALL — carry the previous run's receipt into this run (allowHistoryImport).
     *
     * Loading an archived session replays its transcript for the USER only, and even a
     * same-session follow-up used to be served a bare "this is a NEW session" note. With
     * RECALL on, the compiler serves the prior run's receipt, the resolved continuation
     * subject, and — only when a prior run carries a verified audit seal — its trusted
     * outcome and retained evidence. Defaulted from the host's own session mode so a
     * continuation starts ON, and forced ON when the user just loaded a session into RUN.
     */
    const recallInput = el("input", {
      type: "checkbox",
      id: "runRecallPrior",
      "aria-label": "Carry the previous run's receipt and trusted prior state into this run",
    });
    const recallLabel = el("label", {
      class: "run-plan-toggle",
      title:
        "RECALL — hand this run the previous run's receipt so a follow-up builds on the work " +
        "instead of re-inspecting everything. Defaults ON when this session already has a finished run.",
    }, recallInput, el("span", {}, "RECALL"));
    const nanoBananaInput = el("input", {
      type: "checkbox", id: "runNanoBanana",
      "aria-label": "Expose Gemini Nano Banana image generation for this run",
    });
    const nanoBananaLabel = el("label", {
      class: "run-plan-toggle",
      title: "Expose Nano Banana only for this run. Uses the encrypted Gemini key and writes generated image assets into the workspace.",
    }, nanoBananaInput, el("span", {}, "NANO"));
    const falMediaInput = el("input", {
      type: "checkbox", id: "runFalMedia",
      "aria-label": "Expose fal.ai image and video generation for this run",
    });
    const falMediaLabel = el("label", {
      class: "run-plan-toggle",
      title: "Expose fal.ai only for this run. Requires the encrypted fal key in SETUP and writes returned assets into the workspace.",
    }, falMediaInput, el("span", {}, "FAL"));
    const mcpInput = el("input", {
      type: "checkbox",
      id: "runMcpMode",
      "aria-label": "CLASP MCP mode — localhost bridge for other agents",
    });
    const mcpLabel = el("label", {
      class: "run-plan-toggle run-mcp-toggle",
      title: "ON = expose memory, capsules, research, ingest, skills & curated tools on localhost MCP for Cursor and other frameworks.",
    }, mcpInput, el("span", {}, "MCP"));
    const assistantInput = el("input", {
      type: "checkbox",
      id: "runAssistantMode",
      "aria-label": "Assistant compact mode — quick voice/text HUD",
    });
    // Real clasp mascot (same SVG template as the header), sized like a toggle glyph.
    const assistantFace = el("span", {
      class: "run-assistant-face",
      "aria-hidden": "true",
    });
    try {
      if (window.Mascot?.createSvg) {
        const stage = window.Mascot.createSvg(undefined, {
          compact: true,
          className: "run-assistant-mascot",
        });
        // Idle glyph only — no bob in the control row.
        if (stage?.dataset) stage.dataset.motion = "off";
        assistantFace.append(stage);
      }
    } catch {
      /* fall through — text-only ASSIST still works */
    }
    const assistantLabel = el("label", {
      class: "run-plan-toggle run-assistant-toggle",
      title: "ON = shrink to assistant HUD (voice/text → full agent). Does not start MCP.",
    }, assistantInput, assistantFace, el("span", {}, "ASSIST"));
    const viewBtn = el("button", {
      class: "btn mini run-view-btn",
      type: "button",
      title: "Open / reopen live sandbox (restores last preview if closed)",
    }, "VIEW");
    viewBtn.addEventListener("click", () => {
      window.ClaspViewer?.toggle?.();
    });
    const modeMenuState = el("span", { class: "run-option-menu-state" }, "standard");
    const toolMenuState = el("span", { class: "run-option-menu-state" }, "capsules");
    const windowsDesktopInput = el("input", { type: "checkbox" });
    const fullAccessInput = el("input", { type: "checkbox" });
    const elevatedControlInput = el("input", { type: "checkbox" });
    const windowsDesktopLabel = el("label", { class: "run-plan-toggle", title: "Enable native Windows application control for this task. Application approval is required unless full access is enabled." }, windowsDesktopInput, el("span", {}, "WINDOWS CONTROL"));
    const elevatedControlLabel = el("label", { class: "run-plan-toggle", hidden: true, title: "HIDDEN DEVELOPER TIER — curated elevated Windows system operations. Requires per-action approval AND the Windows UAC prompt. Only visible after the hidden developer setting is enabled." }, elevatedControlInput, el("span", {}, "ELEVATED CONTROL"));
    elevatedControlInput.addEventListener("change", () => {
      if (elevatedControlInput.checked && !window.confirm("Enable ELEVATED CONTROL for this run? Tools can request administrator operations. Every such call still requires CLASP approval and the Windows UAC prompt; UAC cannot be bypassed.")) elevatedControlInput.checked = false;
      syncRunOptionMenus();
    });
    const fullAccessLabel = el("label", { class: "run-plan-toggle run-option-wide", title: "Automatically approves CLASP actions for this task only. Does not bypass Windows elevation or core restrictions. Resets after starting the run." }, fullAccessInput, el("span", {}, "FULL ACCESS FOR THIS RUN"));
    fullAccessInput.addEventListener("change", () => {
      if (fullAccessInput.checked && !window.confirm("Automatically approve CLASP actions within this task for this run? This can change files and applications. Windows elevation and core restrictions remain. Use Stop or Ctrl+Alt+Shift+S to interrupt.")) fullAccessInput.checked = false;
    });
    const desktopControlStatus = el("div", { class: "sub", role: "status", "aria-live": "polite" });
    const desktopStop = el("button", { type: "button", class: "btn mini danger" }, "STOP CONTROL · Ctrl+Alt+Shift+S");
    desktopStop.addEventListener("click", () => run.cancel());
    desktopControlStatus.append(desktopStop);
    desktopControlStatus.hidden = true;
    const desktopSecretInput = el("input", { type: "password", autocomplete: "new-password", placeholder: "Optional desktop credential — never put it in the task" });
    const desktopSecretRef = el("input", { type: "text", readonly: true, placeholder: "Saved opaque reference" });
    const saveDesktopSecretBtn = el("button", { type: "button", class: "btn mini" }, "SAVE ENCRYPTED SECRET");
    const deleteDesktopSecretBtn = el("button", { type: "button", class: "btn mini danger" }, "REMOVE SECRET");
    saveDesktopSecretBtn.addEventListener("click", async () => {
      try { const saved = await rpc("saveDesktopSecret", { value: desktopSecretInput.value }); desktopSecretInput.value = ""; desktopSecretRef.value = saved.ref; }
      catch (error) { notify(error.message, { tone: "error", title: "Desktop credential" }); }
    });
    deleteDesktopSecretBtn.addEventListener("click", async () => {
      if (!desktopSecretRef.value) return;
      try { await rpc("deleteDesktopSecret", { ref: desktopSecretRef.value }); desktopSecretRef.value = ""; }
      catch (error) { notify(error.message, { tone: "error", title: "Desktop credential" }); }
    });
    const desktopSecrets = el("details", {}, el("summary", {}, "Desktop credential (optional)"),
      el("p", { class: "sub" }, "Save a credential in OS-encrypted storage, then give the task only its opaque reference. Approval is required before use unless full access is enabled."),
      desktopSecretInput, saveDesktopSecretBtn, desktopSecretRef, deleteDesktopSecretBtn);
    const modeMenu = el("details", { class: "run-option-menu" },
      el("summary", { title: "Choose optional workflow behavior for this run" },
        el("span", {}, "MODE"), modeMenuState),
      el("div", { class: "run-option-popover" },
        el("p", { class: "sub" }, "Workflow changes how the same agent loop is entered or persisted."),
        el("div", { class: "run-option-list" },
          planModeLabel,
          goalModeLabel,
          evolveModeLabel,
          scoutFrontLabel,
          assistantLabel),
        goalNewBtn));
    const toolMenu = el("details", { class: "run-option-menu" },
      el("summary", { title: "Choose optional context and media capabilities for this run" },
        el("span", {}, "TOOLS"), toolMenuState),
      el("div", { class: "run-option-popover" },
        el("p", { class: "sub" }, "Only enabled capabilities are exposed to the model."),
        el("div", { class: "run-option-list" },
          capsulesLabel,
          recallLabel,
          nanoBananaLabel,
          falMediaLabel,
          windowsDesktopLabel,
          elevatedControlLabel,
          fullAccessLabel), desktopSecrets));
    const syncRunOptionMenus = () => {
      const modes = [
        [planModeInput, "plan"],
        [goalModeInput, "goal"],
        [evolveModeInput, "evolve"],
        [scoutFrontInput, "front"],
        [assistantInput, "assist"],
      ].filter(([input]) => input.checked).map(([, label]) => label);
      const capabilities = [
        [capsulesInput, "capsules"],
        [recallInput, "recall"],
        [nanoBananaInput, "nano"],
        [falMediaInput, "fal"],
        [windowsDesktopInput, "windows"],
        [elevatedControlInput, "elevated"],
      ].filter(([input]) => input.checked).map(([, label]) => label);
      modeMenuState.textContent = modes.length ? modes.join(" + ") : "standard";
      toolMenuState.textContent = capabilities.length ? capabilities.join(" + ") : "base";
      modeMenu.classList.toggle("has-active", modes.length > 0);
      toolMenu.classList.toggle("has-active", capabilities.length > 0);
    };
    windowsDesktopInput.addEventListener("change", syncRunOptionMenus);
    void rpc("getDeveloperSettings").then((st) => {
      const enabled = st?.ok === true && st?.elevatedControl === true;
      elevatedControlLabel.hidden = !enabled;
      if (!enabled) elevatedControlInput.checked = false;
    }).catch(() => { elevatedControlLabel.hidden = true; });
    window.addEventListener("clasp:developer-settings", (event) => {
      const enabled = event?.detail?.elevatedControl === true;
      elevatedControlLabel.hidden = !enabled;
      if (!enabled) elevatedControlInput.checked = false;
      syncRunOptionMenus();
    });
    /**
     * The RECALL default comes from the HOST's session mode, not from localStorage: a
     * continuation starts ON, a cleared/fresh session starts OFF, and loading an archived
     * session into RUN starts ON because the user just said the prior work is the subject.
     * A choice the user made in this screen is never overwritten.
     */
    let recallTouched = false;
    const applyRecallState = (state) => {
      const continues = state?.sessionMode === "continue";
      if (!recallTouched) recallInput.checked = continues;
      recallLabel.title = continues
        ? "RECALL ON — this run carries the receipt of " +
          `${state?.sessionPriorRunId || "the previous run"}: its task, its outcome, and its ` +
          "audit-sealed state when the audit verified it."
        : "RECALL — no finished run in this session yet. ON would still serve this project's " +
          "own run history (a repeated task's outcome, never a prior transcript).";
    };
    const syncRecallDefault = async () => {
      try {
        applyRecallState(await rpc("getState"));
      } catch {
        /* the toggle keeps its current value if the engine cannot answer */
      }
      syncRunOptionMenus();
    };
    const planSuggestBanner = el("div", {
      class: "plan-suggest-banner",
      hidden: true,
    });
    const buildPlanBtn = el("button", {
      class: "btn mini",
      type: "button",
      hidden: true,
      title: "Start a normal run that builds the last saved plan",
    }, "BUILD PLAN");
    /** @type {string | null} */
    let lastPlanPath = null;
    /** @type {number} */
    let planPeak = 0;
    /** @type {object | null} */
    let lastTodoEntry = null;
    /** @type {object | null} */
    let lastPlanDocEntry = null;
    // Seed from durable SETUP defaults, then apply per-session localStorage overrides.
    void rpc("getConfig").then((config) => {
      try {
        if (!localStorage.getItem("clasp.run.brain") && config?.brainJudgment) {
          if (["auto", "on", "off"].includes(config.brainJudgment)) {
            brainSel.value = config.brainJudgment;
          }
        }
        if (!localStorage.getItem("clasp.run.intent") && config?.intentClarify) {
          if (["auto", "on", "off"].includes(config.intentClarify)) {
            intentSel.value = config.intentClarify;
          }
        }
        if (!localStorage.getItem("clasp.run.research") && config?.researchStance) {
          if (["auto", "eager", "deep", "off"].includes(config.researchStance)) {
            researchSel.value = config.researchStance;
          }
        }
        if (["off", "low", "mid", "xhigh"].includes(config?.reasoning?.level)) {
          effortSel.value = config.reasoning.level;
        }
        reasoningGuidanceInput.value = String(config?.reasoning?.guidance || "");
        void refreshReasoningResolution();
      } catch { /* private mode */ }
    }).catch(() => { /* ignore */ });
    try {
      const savedBudget = localStorage.getItem("clasp.run.budget");
      budgetInput.value = savedBudget && Number(savedBudget) > 0 ? savedBudget : "60";
      const savedResearch = localStorage.getItem("clasp.run.research");
      if (["auto", "eager", "deep", "off"].includes(savedResearch)) {
        researchSel.value = savedResearch;
      }
      const savedIntent = localStorage.getItem("clasp.run.intent");
      if (["auto", "on", "off"].includes(savedIntent)) {
        intentSel.value = savedIntent;
      }
      const savedBrain = localStorage.getItem("clasp.run.brain");
      if (["auto", "on", "off"].includes(savedBrain)) {
        brainSel.value = savedBrain;
      }
      planModeInput.checked = localStorage.getItem("clasp.run.planMode") === "1";
      goalModeInput.checked = localStorage.getItem("clasp.run.goalMode") === "1";
      evolveModeInput.checked = localStorage.getItem("clasp.run.evolveMode") === "1";
      scoutFrontInput.checked = localStorage.getItem("clasp.run.scoutFront") === "1";
      capsulesInput.checked = localStorage.getItem("clasp.run.capsules") !== "0";
      nanoBananaInput.checked = localStorage.getItem("clasp.run.nanoBanana") === "1";
      falMediaInput.checked = localStorage.getItem("clasp.run.falMedia") === "1";
      const savedNoCap = localStorage.getItem("clasp.run.tokNoCap");
      runTokNoCap.checked = savedNoCap !== "0";
      const savedTok = Number(localStorage.getItem("clasp.run.maxRunTokens") || "1000000");
      if (Number.isFinite(savedTok) && savedTok > 0) {
        runTokSlider.value = String(runTokensToSlider(savedTok));
      }
      syncRunTokUi();
      syncRunOptionMenus();
    } catch {
      budgetInput.value = "60";
      runTokNoCap.checked = true;
      syncRunTokUi();
      syncRunOptionMenus();
    }
    const persistRunOpts = () => {
      try {
        localStorage.setItem("clasp.run.budget", String(budgetInput.value || "60"));
        localStorage.setItem("clasp.run.research", researchSel.value || "auto");
        localStorage.setItem("clasp.run.intent", intentSel.value || "auto");
        localStorage.setItem("clasp.run.brain", brainSel.value || "auto");
        localStorage.setItem("clasp.run.planMode", planModeInput.checked ? "1" : "0");
        localStorage.setItem("clasp.run.goalMode", goalModeInput.checked ? "1" : "0");
        localStorage.setItem("clasp.run.evolveMode", evolveModeInput.checked ? "1" : "0");
        localStorage.setItem("clasp.run.scoutFront", scoutFrontInput.checked ? "1" : "0");
        localStorage.setItem("clasp.run.capsules", capsulesInput.checked ? "1" : "0");
        localStorage.setItem("clasp.run.nanoBanana", nanoBananaInput.checked ? "1" : "0");
        localStorage.setItem("clasp.run.falMedia", falMediaInput.checked ? "1" : "0");
        localStorage.setItem("clasp.run.tokNoCap", runTokNoCap.checked ? "1" : "0");
        localStorage.setItem(
          "clasp.run.maxRunTokens",
          String(runTokNoCap.checked ? 0 : sliderToRunTokens(runTokSlider.value)),
        );
      } catch { /* private mode */ }
      syncRunOptionMenus();
    };
    const syncScoutFrontEnabled = () => {
      void (async () => {
        let ready = false;
        try {
          const cfg = await rpc("getConfig");
          const llama = cfg?.llama || {};
          ready =
            cfg?.provider?.provider === "llamacpp" &&
            !!llama.scoutEnabled &&
            !!String(llama.scoutModelPath || "").trim();
        } catch {
          ready = false;
        }
        scoutFrontInput.dataset.scoutReady = ready ? "1" : "0";
        scoutFrontLabel.classList.toggle("is-disabled", !ready);
        scoutFrontLabel.title = ready
          ? "Instruct front-door — finish light asks or enrich + hand to main. Off when PLAN is on."
          : "Enable SCOUT + pick an instruct GGUF in SETUP → local models to use FRONT.";
        const runningNow =
          typeof run?.isRunning === "function" ? !!run.isRunning() : false;
        scoutFrontInput.disabled = runningNow || !ready;
        if (!ready && scoutFrontInput.checked) {
          scoutFrontInput.checked = false;
          persistRunOpts();
        }
      })();
    };
    syncScoutFrontEnabled();
    budgetInput.addEventListener("change", persistRunOpts);
    runTokNoCap.addEventListener("change", persistRunOpts);
    runTokSlider.addEventListener("change", persistRunOpts);
    const persistReasoning = () => {
      persistRunOpts();
      void rpc("saveReasoningConfig", {
        reasoning: {
          level: effortSel.value || "mid",
          guidance: reasoningGuidanceInput.value || "",
        },
      }).then(() => refreshReasoningResolution())
        .catch((err) => notify(err.message, { tone: "error", title: "Reasoning" }));
    };
    effortSel.addEventListener("change", persistReasoning);
    reasoningGuidanceInput.addEventListener("change", persistReasoning);
    researchSel.addEventListener("change", persistRunOpts);
    intentSel.addEventListener("change", persistRunOpts);
    brainSel.addEventListener("change", persistRunOpts);
    goalModeInput.addEventListener("change", persistRunOpts);
    evolveModeInput.addEventListener("change", persistRunOpts);
    planModeInput.addEventListener("change", () => {
      if (planModeInput.checked) scoutFrontInput.checked = false;
      persistRunOpts();
      renderPlanRail();
      syncScoutFrontEnabled();
    });
    scoutFrontInput.addEventListener("change", () => {
      if (scoutFrontInput.checked && planModeInput.checked) {
        planModeInput.checked = false;
        renderPlanRail();
      }
      persistRunOpts();
    });
    capsulesInput.addEventListener("change", persistRunOpts);
    recallInput.addEventListener("change", () => {
      recallTouched = true;
      syncRunOptionMenus();
    });
    nanoBananaInput.addEventListener("change", persistRunOpts);
    falMediaInput.addEventListener("change", persistRunOpts);
    mcpInput.addEventListener("change", async () => {
      mcpInput.disabled = true;
      try {
        const res = await rpc("setMcpServer", { enabled: !!mcpInput.checked });
        mcpInput.checked = !!res?.enabled;
        if (res?.error) {
          notify(res.error, { tone: "error", title: "MCP" });
        } else {
          notify(
            res?.running
              ? `MCP on — ${res.url}`
              : (res?.enabled ? "MCP enabled" : "MCP off"),
            { tone: res?.running || !res?.enabled ? "ok" : "warn", title: "MCP" },
          );
        }
        if (typeof ctx.setMcpHud === "function") {
          await ctx.setMcpHud(!!mcpInput.checked);
        }
        if (typeof renderMcpRail === "function") await renderMcpRail();
      } catch (err) {
        mcpInput.checked = !mcpInput.checked;
        notify(err.message || String(err), { tone: "error", title: "MCP" });
      } finally {
        mcpInput.disabled = false;
      }
    });
    assistantInput.addEventListener("change", async () => {
      assistantInput.disabled = true;
      try {
        if (typeof ctx.setAssistantHud === "function") {
          await ctx.setAssistantHud(!!assistantInput.checked);
        } else {
          await rpc("saveAssistantPrefs", { assistantModeEnabled: !!assistantInput.checked });
        }
        notify(
          assistantInput.checked ? "Assistant mode on" : "Assistant mode off",
          { tone: "ok", title: "Assistant" },
        );
      } catch (err) {
        assistantInput.checked = !assistantInput.checked;
        notify(err.message || String(err), { tone: "error", title: "Assistant" });
      } finally {
        assistantInput.disabled = false;
        syncRunOptionMenus();
      }
    });
    /** Filled after side rail mounts — MCP toggle may fire before then. */
    let renderMcpRail = async () => {};
    window.addEventListener("clasp:mcp-changed", (ev) => {
      const on = !!ev.detail?.enabled;
      mcpInput.checked = on;
      void renderMcpRail();
    });
    window.addEventListener("clasp:assistant-changed", (ev) => {
      assistantInput.checked = !!ev.detail?.enabled;
      syncRunOptionMenus();
    });
    void rpc("getAssistantPrefs").then((prefs) => {
      assistantInput.checked =
        !!prefs?.assistantModeEnabled || !!(ctx.isAssistantHud && ctx.isAssistantHud());
      syncRunOptionMenus();
    }).catch(() => { /* ignore */ });
    const steerInput = el("input", {
      id: "runSteerInput",
      type: "text", placeholder: "steer the active run…", "aria-label": "Steering note",
      title:
        "Steer the active run. Click this note (it highlights) and Live inspect tags land HERE instead of the ask box.",
      disabled: true,
    });
    const steerToolSelect = el("select", {
      class: "steer-tool-select",
      "aria-label": "Enable a tool capability for the next steer",
      title: "Insert an [ENABLE TOOL] directive into the steer. The running agent opens that capability on its next turn.",
      disabled: true,
    },
      el("option", { value: "" }, "TOOL +"),
      el("option", { value: "nano-banana" }, "NANO BANANA"),
      el("option", { value: "fal-media" }, "FAL MEDIA"),
      el("option", { value: "research" }, "RESEARCH"),
      el("option", { value: "verify-states" }, "VERIFY STATES"));
    steerToolSelect.addEventListener("change", () => {
      const id = String(steerToolSelect.value || "").trim();
      steerToolSelect.value = "";
      if (!id || steerInput.disabled) return;
      const token = `[ENABLE TOOL: ${id}] `;
      if (!String(steerInput.value || "").includes(token.trim())) {
        steerInput.value = token + String(steerInput.value || "");
        steerInput.focus();
        notify(`${id} will be enabled on the next turn of the running task.`, { tone: "ok", title: "Tool steer" });
      }
    });
    const steerBtn = el("button", {
      class: "btn run-steer",
      type: "button",
      disabled: true,
      title: "Send a mid-run course correction",
    }, "STEER");
    /**
     * Live-sandbox inspect tags follow the field the user is working in. Focusing the steer note arms
     * it — the highlight stays on while the user is over in the Live window (`live-tag.js` reads the
     * class, not only the focus, because the window blurs when they click the sandbox).
     */
    const steerArmHint = el("div", { class: "steer-arm-hint", hidden: true },
      "ARMED — Live inspect tags land in this note");
    const steerRow = el("div", { class: "run-steer-row" },
      el("span", { class: "lbl" }, "STEER"),
      steerInput,
      steerToolSelect,
      steerBtn,
      steerArmHint);
    const setSteerArmed = (on) => {
      steerRow.classList.toggle("steer-armed", !!on);
      steerArmHint.hidden = !on;
    };
    steerInput.addEventListener("focus", () => setSteerArmed(true));
    steerInput.addEventListener("blur", () => {
      // Leaving the field inside this window disarms. Losing the OS window (clicking in the Live
      // sandbox) does NOT: that is exactly when a tag is about to arrive.
      if (document.hasFocus()) setSteerArmed(false);
    });

    const log = el("div", { id: "log", role: "log", "aria-live": "polite", "aria-label": "Run transcript" });
    attachLogScrollPin(log, { edge: "top" });
    const jumpLastBtn = el("button", {
      class: "log-jump-last",
      type: "button",
      hidden: true,
      title: "Jump to the previous run in this session",
      "aria-label": "Jump to last finished run",
    },
      el("span", { class: "log-jump-arrow", "aria-hidden": "true" }, "↓"),
      el("span", { class: "log-jump-txt" }, "LAST RUN"));
    const updateJumpLastBtn = () => {
      const n = log._logCats?.stack?.children?.length || 0;
      jumpLastBtn.hidden = n < 2;
    };
    jumpLastBtn.addEventListener("click", () => {
      const stack = log._logCats?.stack;
      if (!stack || stack.children.length < 2) return;
      const target = stack.children[1];
      if (!target) return;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      target.classList.remove("log-run-flash");
      void target.offsetWidth;
      target.classList.add("log-run-flash");
      window.setTimeout(() => target.classList.remove("log-run-flash"), 700);
    });
    /** MODEL LOG toggle: hide the per-run model console (status/thought chatter). */
    const logModelBtn = el("button", {
      class: "btn mini btn-ghost log-model-btn",
      type: "button",
      title: "Show/hide the model console (status, reasoning and run chatter) in this log",
      "aria-pressed": "false",
    }, "MODEL LOG: HIDDEN");
    const logModelMeta = el("span", { class: "log-model-meta" }, "");
    const logTools = el("div", { class: "log-tools" },
      el("span", { class: "lbl" }, "LOG"),
      logModelBtn,
      logModelMeta);
    const paintLogTools = () => {
      if (!logModelBtn) return;
      const visible = typeof readLogShowModel === "function" ? readLogShowModel() : true;
      logModelBtn.textContent = visible ? "MODEL LOG: ON" : "MODEL LOG: HIDDEN";
      logModelBtn.setAttribute("aria-pressed", visible ? "true" : "false");
      logModelBtn.classList.toggle("is-on", visible);
      const hidden = typeof logModelHiddenCount === "function" ? logModelHiddenCount(log) : 0;
      logModelMeta.textContent = visible
        ? "model console shown in the RUN bucket"
        : (hidden ? `${hidden} model-console item(s) hidden — actions, changes and messages keep the space` : "model console hidden");
    };
    logModelBtn.addEventListener("click", () => {
      const next = !(typeof readLogShowModel === "function" ? readLogShowModel() : true);
      if (typeof setLogShowModel === "function") setLogShowModel(log, next);
      paintLogTools();
      scrollLogIfPinned(log);
    });
    const logWrap = el("div", { class: "run-log-wrap" }, logTools, log, jumpLastBtn);

    const progressFill = el("span", { class: "progress-fill" });
    const progressLabel = el("span", { class: "progress-label" }, "idle");
    const progress = el("div", { class: "run-progress" },
      el("div", { class: "progress-track" }, progressFill), progressLabel);

    // Live mascot side panel.
    const artHost = el("div", { class: "mascot-live-art", "aria-hidden": "true" });
    const liveTitle = el("strong", {}, "Ready");
    const liveSentence = el("p", {}, "Clasp is ready.");
    const liveCode = el("div", { class: "activity-code" }, "IDLE // CLASP IS READY.");
    const livePanel = el("div", { class: "mascot-live-panel", role: "status", "aria-live": "polite" },
      artHost,
      el("div", { class: "mascot-live-copy" },
        el("div", { class: "eyebrow" }, "LIVE // CLASP ACTIVITY"),
        liveTitle, liveSentence, liveCode));
    ctx.mascot.mount(artHost);
    const copy = ctx.mascot.getCopy();
    const applyCopy = (c) => {
      liveTitle.textContent = c.title;
      liveSentence.textContent = c.sentence;
      liveCode.textContent = `${c.activity.toUpperCase()} // ${c.sentence.toUpperCase()}`;
    };
    applyCopy(copy);
    const offCopy = ctx.mascot.onCopy(applyCopy);

    // Delivery + live plan + MCP rail (side column collapses when idle).
    const deliveryHost = el("div", { class: "delivery-host", hidden: true });
    const planRail = el("div", { class: "plan-rail", hidden: true });
    const mcpRail = el("div", { class: "mcp-rail", hidden: true });
    const runSide = el("div", { class: "run-side", hidden: true }, mcpRail, planRail, deliveryHost);
    const runCols = el("div", { id: "run-cols", class: "run-cols-solo" });

    const triggerBuildPlan = () => {
      if (buildPlanBtn.hidden || buildPlanBtn.disabled) return;
      buildPlanBtn.click();
    };

    const syncRunSide = () => {
      const hasPlan = !planRail.hidden;
      const hasDelivery = !deliveryHost.hidden && deliveryHost.childNodes.length > 0;
      const hasMcp = !mcpRail.hidden;
      runSide.hidden = !(hasPlan || hasDelivery || hasMcp);
      runCols.classList.toggle("run-cols-solo", runSide.hidden);
    };

    renderMcpRail = async () => {
      if (!mcpInput.checked) {
        mcpRail.hidden = true;
        mcpRail.replaceChildren();
        syncRunSide();
        return;
      }
      let status = null;
      try {
        status = await rpc("getMcpStatus");
      } catch {
        status = null;
      }
      const url = status?.url || "http://127.0.0.1:7878/mcp";
      const running = !!status?.running;
      const err = status?.error ? String(status.error) : "";
      const snippet = status?.cursorSnippet || JSON.stringify({ mcpServers: { clasp: { url } } }, null, 2);
      const copyBtn = el("button", { class: "btn mini", type: "button" }, "COPY CONFIG");
      copyBtn.addEventListener("click", async () => {
        try {
          if (!(await copyTextToClipboard(snippet))) throw new Error("clipboard write denied");
          notify("Cursor mcp.json snippet copied", { tone: "ok", title: "MCP" });
        } catch (e) {
          notify(e.message || String(e), { tone: "error", title: "Copy failed" });
        }
      });
      mcpRail.hidden = false;
      mcpRail.replaceChildren(
        panel("CLASP MCP",
          el("p", { class: "plan-rail-idle" },
            running
              ? "Bridge listening — other frameworks can use this project's memory, research, ingest, skills, and curated tools."
              : (err
                ? `Not listening: ${err}`
                : "Enabled in config — waiting for localhost bind…")),
          el("p", { class: "sub", style: "margin:8px 0 0; word-break:break-all" }, url),
          el("div", { class: "action-row", style: "margin-top:10px" }, copyBtn)));
      syncRunSide();
    };

    void rpc("getConfig").then((config) => {
      mcpInput.checked = !!config?.mcpServerEnabled;
      void renderMcpRail();
    }).catch(() => { /* ignore */ });
    void rpc("getMcpStatus").then((status) => {
      if (status?.enabled) {
        mcpInput.checked = true;
        void renderMcpRail();
      }
    }).catch(() => { /* ignore */ });

    const renderPlanRail = () => {
      if (!lastTodoEntry && !lastPlanDocEntry && !planModeInput.checked) {
        planRail.hidden = true;
        planRail.replaceChildren();
        syncRunSide();
        return;
      }
      const blocks = [];
      if (lastTodoEntry) {
        const peak = Math.max(planPeak, Number(lastTodoEntry.total) || 0);
        planPeak = peak;
        const block = makePlanBlock(lastTodoEntry, { peakTotal: peak, chrome: false });
        const head = block.dataset.head || "PLAN";
        const actions = el("div", { class: "action-row", style: "margin-top:10px" });
        if (lastPlanPath) {
          const openBtn = el("button", { class: "btn mini", type: "button" }, "VIEW PLAN");
          openBtn.addEventListener("click", async () => {
            try {
              await viewPlanPath(lastPlanPath, {
                onBuild: async () => triggerBuildPlan(),
              });
            } catch (err) {
              notify(err.message, { tone: "error", title: "Plan" });
            }
          });
          actions.append(openBtn);
          if (!buildPlanBtn.hidden) {
            const buildBtn = el("button", { class: "btn mini primary", type: "button" }, "BUILD");
            buildBtn.addEventListener("click", () => triggerBuildPlan());
            actions.append(buildBtn);
          }
        }
        blocks.push(panel(head, block, actions.children.length ? actions : null));
      } else if (planModeInput.checked && !lastPlanDocEntry) {
        blocks.push(
          panel("PLAN",
            el("p", { class: "plan-rail-idle" },
              "PLAN MODE on — checklist appears here as todo steps land. " +
              "plan_write also pins the saved plan for BUILD.")),
        );
      }
      if (lastPlanDocEntry && !lastTodoEntry) {
        const actions = el("div", { class: "action-row", style: "margin-top:8px" });
        const openBtn = el("button", { class: "btn mini", type: "button" }, "VIEW PLAN");
        openBtn.addEventListener("click", async () => {
          const p = String(lastPlanDocEntry.path || lastPlanDocEntry.data?.path || "");
          try {
            await viewPlanPath(p, {
              onBuild: async () => triggerBuildPlan(),
            });
          } catch (err) {
            notify(err.message, { tone: "error", title: "Plan" });
          }
        });
        actions.append(openBtn);
        if (!buildPlanBtn.hidden) {
          const buildBtn = el("button", { class: "btn mini primary", type: "button" }, "BUILD");
          buildBtn.addEventListener("click", () => triggerBuildPlan());
          actions.append(buildBtn);
        }
        blocks.push(
          panel(String(lastPlanDocEntry.title || lastPlanDocEntry.data?.title || "PLAN DOC"),
            el("p", { class: "plan-rail-idle" },
              String(lastPlanDocEntry.path || lastPlanDocEntry.data?.path || "")),
            actions));
      }
      planRail.replaceChildren(...blocks);
      planRail.hidden = blocks.length === 0;
      syncRunSide();
    };

    const renderDelivery = (d) => {
      if (!d) {
        deliveryHost.replaceChildren();
        deliveryHost.hidden = true;
        syncRunSide();
        return;
      }
      deliveryHost.hidden = false;
      const usage = d.usage || { prompt: 0, completion: 0 };
      const runId = String(d.runId ?? "");
      const runIdShort = runId
        ? (runId.length > 12 ? `…${runId.slice(-10)}` : runId)
        : "—";
      const metric = (value, label, cls = "", title = "") =>
        el("div", { class: `metric ${cls}`.trim(), title: title || undefined },
          el("span", { class: "value" }, value), el("span", { class: "label" }, label));
      const proseBlock = (label, text) => {
        const body = String(text || "—");
        const long = body.length > 220 || body.includes("\n");
        if (!long) {
          return el("div", { class: "delivery-block" },
            el("div", { class: "delivery-k" }, label),
            el("div", { class: "delivery-v" }, formatLogValue(body)));
        }
        return el("details", { class: "delivery-block delivery-fold" },
          el("summary", {}, `${label} · ${body.length} chars`),
          el("div", { class: "delivery-v" }, formatLogValue(body)));
      };
      const kind = classifyResultLabel(d);
      const arts = (Array.isArray(d.artifacts) ? d.artifacts : [])
        .filter((a) => a && (a.url || /\.(html?|png|jpe?g|gif|webp|svg|pdf|md|txt|json|css|js)$/i.test(String(a.path || ""))));
      const actionHost = el("div", { class: "delivery-actions" });
      const seen = new Set();
      for (const art of arts.slice(0, 5)) {
        const key = `${art.path || ""}|${art.url || ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const pathLabel = String(art.path || art.url || "").slice(0, 48);
        const isPreview = /\.html?$/i.test(pathLabel) || /^https?:/i.test(String(art.url || ""));
        const btn = el("button", {
          class: "btn mini",
          type: "button",
          title: pathLabel,
        }, isPreview ? "PREVIEW" : "OPEN");
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            const res = await rpc("openArtifact", {
              path: art.path || undefined,
              url: art.url || undefined,
            });
            if (!res?.ok) throw new Error(res?.error || "open failed");
            notify(`Opened ${pathLabel}`, { tone: "ok", title: isPreview ? "Preview" : "Open" });
          } catch (err) {
            notify(err.message, { tone: "error", title: "Open failed" });
          } finally {
            btn.disabled = false;
          }
        });
        actionHost.append(
          el("div", { class: "delivery-action-row" },
            btn,
            el("span", { class: "sub" }, pathLabel)));
      }
      deliveryHost.replaceChildren(
        panel(kind,
          el("div", { class: "metric-grid delivery-metrics" },
            metric(String(d.stopReason ?? "?").toUpperCase(), "stop reason",
              d.stopReason === "finished" ? "ok" : "bad"),
            metric(String(d.iterations ?? 0), "iterations"),
            metric(fmt((usage.prompt || 0) + (usage.completion || 0)), "tokens", "",
              `Provider-reported: ${fmt(usage.prompt || 0)} prompt + ${fmt(usage.completion || 0)} completion` +
              ` (Gemini includes thinking when the API reports it). Context fill uses last prompt size or ~chars/4 estimate.`),
            metric(runIdShort, "run id", "id", runId || undefined)),
          el("div", { class: "delivery-prose" },
            // Prefer verified body when summary is thin meta (matches ANSWER card).
            (() => {
              const s = String(d.summary || "").trim();
              const v = String(d.verified || "").trim();
              const meta = s.length <= 220 && /analyzed|answered the|completed the run|as requested|accurately/i.test(s) && !/\n/.test(s);
              if (v && (meta || v.length > s.length + 40)) {
                return el("div", {},
                  proseBlock("answer", v),
                  s && !meta ? proseBlock("note", s) : null);
              }
              return el("div", {},
                proseBlock("summary", d.summary),
                d.verified ? proseBlock("verified", d.verified) : null);
            })(),
            d.assessment ? proseBlock("assessment", d.assessment) : null),
          actionHost.children.length ? actionHost : null));
      syncRunSide();
      const speakable =
        d.stopReason === "finished" ||
        d.stopReason === "budget" ||
        d.stopReason === "incomplete";
      if (speakable && window.ClaspViewer) {
        window.ClaspViewer.present(d, { auto: true });
      }
    };
    renderDelivery(run.getDelivery());

    // Log population + live subscription (newest at top, bucketed by impact).
    const appendEntry = (entry) => {
      const node = renderEntry(entry);
      if (!node) return;
      const cats = ensureLogCategories(log);
      const runBody = cats.run?.body;
      const actionBody = cats.action?.body;

      // One live progress row for local llama prefill/decode: replace the prior
      // row with the same key instead of appending every console tick. Fall back
      // to the llamaConsole shape so runs recorded before progressKey still merge.
      const progressKey = String(
        entry.progressKey ||
          (entry.llamaConsole
            ? "llama-server-progress"
            : entry.toolProgress?.id
              ? `tool-progress-${entry.toolProgress.id}`
              : ""),
      ).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
      if (entry.type === "status" && progressKey) {
        node.dataset.progressKey = progressKey;
        node.classList.add("progress-row");
        const host = progressKey === "clasped-progress" ? runBody : log;
        const prev = host?.querySelector(`[data-progress-key="${progressKey}"]`);
        if (prev) {
          prev.replaceWith(node);
          if (progressKey === "clasped-progress" && node !== runBody.firstElementChild) runBody.prepend(node);
          scrollLogIfPinned(log);
          return;
        }
      }

      if (entry.type === "thought" && entry.replace) {
        const prev = runBody?.querySelector(":scope > .ev.thought");
        if (prev) {
          prev.replaceWith(node);
          scrollLogIfPinned(log);
          return;
        }
      }

      // One live PLAN card — replace in place as steps check off + mirror to side rail.
      if (entry.type === "tool_result" && entry.tool === "todo" && node.classList?.contains("plan-block")) {
        lastTodoEntry = entry;
        const prev = actionBody?.querySelector(":scope > .plan-block");
        const peak = Math.max(
          planPeak,
          Number(prev?.dataset?.peak || 0),
          Number(node.dataset.peak || 0),
        );
        planPeak = peak;
        const refreshed = makePlanBlock(entry, { peakTotal: peak });
        if (prev) prev.replaceWith(refreshed);
        else placeLogNode(log, entry, refreshed, { prepend: true });
        if (cats.action) updateLogCatCount(cats.action);
        renderPlanRail();
        scrollLogIfPinned(log);
        return;
      }
      if (entry.type === "tool_result" && entry.tool === "suggest_plan_mode") {
        const reason = String(entry.reason || entry.data?.reason || entry.output || "Complex ask — use PLAN MODE first");
        planSuggestBanner.hidden = false;
        planSuggestBanner.replaceChildren(
          el("strong", {}, "Agent suggests PLAN MODE — "),
          reason,
          " ",
          (() => {
            const b = el("button", { class: "btn mini", type: "button" }, "ENABLE");
            b.addEventListener("click", () => {
              planModeInput.checked = true;
              persistRunOpts();
              planSuggestBanner.hidden = true;
              renderPlanRail();
              notify("PLAN MODE on — run again to explore + plan_write", { tone: "ok", title: "Plan" });
            });
            return b;
          })(),
        );
      }
      if (entry.type === "tool_result" && entry.tool === "plan_write" && (entry.path || entry.data?.path)) {
        lastPlanPath = String(entry.path || entry.data.path);
        lastPlanDocEntry = entry;
        buildPlanBtn.hidden = false;
        buildPlanBtn.disabled = false;
        renderPlanRail();
        notify(`Plan saved — ${entry.title || entry.data?.title || "ready"}`, { tone: "ok", title: "Plan" });
      }

      placeLogNode(log, entry, node, { prepend: true });
      updateJumpLastBtn();
      paintLogTools();

      // Soft cap per live bucket; drop oldest sealed runs.
      if (cats.active) {
        for (const cat of [cats.active.action, cats.active.run]) {
          while (cat.body.children.length > 400) cat.body.lastChild.remove();
          updateLogCatCount(cat);
        }
      }
      while (cats.stack?.children?.length > 24) cats.stack.lastChild.remove();

      scrollLogIfPinned(log);
      if (node.classList?.contains("final")) {
        node.classList.remove("result-ping");
        void node.offsetWidth;
        node.classList.add("result-ping");
      }
    };
    clearLogCategories(log);
    for (const entry of run.getEntries()) appendEntry(entry);
    updateJumpLastBtn();
    paintLogTools();
    const offEntry = run.onEntry(appendEntry);

    const hydrateBanner = el("div", {
      class: "session-hydrate-banner",
      hidden: !run.isHydrated?.(),
    },
      el("strong", {}, "Archived session loaded"),
      el("span", {}, " — transcript is for review only. Next RUN starts a fresh agent turn (prior RESULT text is not sent to the model)."));

    const llamaDownBanner = el("div", {
      class: "llama-down-banner",
      hidden: true,
    });
    let llamaDownPoll = null;
    const clearLlamaDownPoll = () => {
      if (llamaDownPoll) {
        clearInterval(llamaDownPoll);
        llamaDownPoll = null;
      }
    };
    const hideLlamaDownBanner = () => {
      clearLlamaDownPoll();
      llamaDownBanner.hidden = true;
      llamaDownBanner.replaceChildren();
    };
    const showLlamaDownBanner = (detail) => {
      const startBtn = el("button", { class: "btn primary mini", type: "button" }, "START SERVER");
      const dismissBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "DISMISS");
      startBtn.addEventListener("click", async () => {
        startBtn.disabled = true;
        startBtn.textContent = "STARTING…";
        try {
          const res = await rpc("llamaEnsure");
          if (!res?.ok) {
            notify(res?.message || "start failed", { tone: "error", title: "llama.cpp" });
            startBtn.disabled = false;
            startBtn.textContent = "START SERVER";
            return;
          }
          notify(res.message || "local server up", { tone: "ok", title: "llama.cpp" });
          hideLlamaDownBanner();
        } catch (err) {
          notify(err.message || String(err), { tone: "error", title: "llama.cpp" });
          startBtn.disabled = false;
          startBtn.textContent = "START SERVER";
        }
      });
      dismissBtn.addEventListener("click", hideLlamaDownBanner);
      llamaDownBanner.hidden = false;
      llamaDownBanner.replaceChildren(
        el("strong", {}, "Oops — local model server is not running"),
        el("span", {}, detail
          ? ` — ${detail}`
          : " — start it, then hit RUN again."),
        el("div", { class: "action-row", style: "margin-top:8px" }, startBtn, dismissBtn),
      );
      clearLlamaDownPoll();
      llamaDownPoll = setInterval(async () => {
        try {
          const st = await rpc("getLlamaStatus");
          if (st?.healthy) {
            hideLlamaDownBanner();
            notify("Local server is up — hit RUN", { tone: "ok", title: "llama.cpp" });
          }
        } catch {
          /* ignore */
        }
      }, 2500);
    };
    const looksLikeLlamaDown = (msg) => {
      const m = String(msg || "");
      return (
        /^LLAMA_DOWN:/i.test(m) ||
        /local llama server is not running/i.test(m) ||
        /ECONNREFUSED/i.test(m) ||
        /fetch failed/i.test(m) ||
        /llama-server not found/i.test(m) ||
        /llama\.cpp not found/i.test(m) ||
        (/llamacpp|llama-server|127\.0\.0\.1:\d+/i.test(m) &&
          /refused|not running|unreachable|ECONN|failed to connect/i.test(m))
      );
    };
    const stripLlamaDownPrefix = (msg) =>
      String(msg || "").replace(/^LLAMA_DOWN:\s*/i, "").trim();

    // Prefill ask when opened from SESSIONS (only if compose draft is empty).
    if (run.isHydrated?.()) {
      const prefill = run.getPrefillTask?.() || "";
      if (prefill && !taskInput.value.trim()) {
        taskInput.value = prefill;
        persistCompose();
        autosizeTaskInput();
      }
    }

    const progressTrack = progressFill.parentElement;
    let progressResetTimer = 0;
    const paintProgress = ({ running, phase, scout, progress }) => {
      const ph = phase || "idle";
      const prog = progress || { mode: "idle", pct: 0, label: "idle" };
      const mode = String(prog.mode || "idle");
      const scoutOn = !!(running && scout);
      const scoutPhase = String(scout?.phase || "");
      const warmingOn = !!(running && (ph === "warming" || mode === "warming") && !scoutOn);
      const indeterminate =
        warmingOn ||
        (scoutOn && (scoutPhase === "start" || scoutPhase === "swap"));
      const complete = !running && mode === "complete";

      progressTrack.classList.toggle("active", !!(running || complete));
      progressTrack.classList.toggle("warming", warmingOn);
      progressTrack.classList.toggle("scout", scoutOn || mode === "scout");
      progressTrack.classList.toggle("indeterminate", !!indeterminate && !complete);
      progressTrack.classList.toggle("complete", !!complete);

      if (!running && !complete) {
        progressFill.style.width = "0%";
        progressFill.style.transform = "";
        progressLabel.textContent = "idle";
        progressLabel.classList.remove("busy", "scout");
        return;
      }
      if (indeterminate) {
        progressFill.style.width = "";
      } else {
        progressFill.style.transform = "";
        const pct = complete ? 100 : Math.max(4, Math.min(100, Number(prog.pct) || 0));
        progressFill.style.width = `${pct}%`;
      }
      const label = complete
        ? "done"
        : scoutOn && scout?.message
          ? String(scout.message).slice(0, 48)
          : warmingOn
            ? "warming up"
            : String(prog.label || (running ? "running" : "idle")).slice(0, 48);
      progressLabel.textContent = label;
      progressLabel.classList.toggle("busy", !!(running || complete));
      progressLabel.classList.toggle("scout", scoutOn || mode === "scout");
    };

    const applyState = ({ running, resetLog, hydratedFromSession, phase, scout, progress }) => {
      const ph = phase || (typeof run.getPhase === "function" ? run.getPhase() : "idle");
      const scoutState = scout !== undefined ? scout : null;
      runBtn.disabled = running;
      runBtn.textContent = running && ph === "warming" ? "WARMING…" : "RUN";
      cancelBtn.disabled = !running;
      budgetInput.disabled = running;
      runTokNoCap.disabled = running;
      runTokSlider.disabled = running || runTokNoCap.checked;
      effortSel.disabled = running;
      reasoningGuidanceInput.disabled = running;
      researchSel.disabled = running;
      intentSel.disabled = running;
      brainSel.disabled = running;
      planModeInput.disabled = running;
      goalModeInput.disabled = running;
      evolveModeInput.disabled = running;
      windowsDesktopInput.disabled = running;
      fullAccessInput.disabled = running;
      if (!running) desktopControlStatus.hidden = true;
      scoutFrontInput.disabled = running || scoutFrontInput.dataset.scoutReady !== "1";
      capsulesInput.disabled = running;
      nanoBananaInput.disabled = running;
      falMediaInput.disabled = running;
      buildPlanBtn.disabled = running || !lastPlanPath;
      steerInput.disabled = !running;
      steerBtn.disabled = !running;
      // A field that cannot accept a steer must not keep taking inspect tags.
      if (!running) setSteerArmed(false);
      paintProgress({ running, phase: ph, scout: scoutState, progress });
      if (typeof hydratedFromSession === "boolean") {
        hydrateBanner.hidden = !hydratedFromSession;
      } else if (run.isHydrated) {
        hydrateBanner.hidden = !run.isHydrated();
      }
      if (resetLog) {
        clearLogCategories(log);
        for (const entry of run.getEntries()) appendEntry(entry);
        updateJumpLastBtn();
      }
      if (running) {
        if (progressResetTimer) {
          window.clearTimeout(progressResetTimer);
          progressResetTimer = 0;
        }
        renderDelivery(null);
      } else {
        renderDelivery(null);
        if (progress && progress.mode === "complete") {
          if (progressResetTimer) window.clearTimeout(progressResetTimer);
          progressResetTimer = window.setTimeout(() => {
            progressResetTimer = 0;
            paintProgress({
              running: false,
              phase: "idle",
              scout: null,
              progress: { mode: "idle", pct: 0, label: "idle" },
            });
          }, 900);
        }
      }
    };
    applyState({ running: run.isRunning() });
    /** Tracks the running→idle edge so RECALL re-defaults exactly once per finished run. */
    let lastRunningState = run.isRunning() === true;
    const offState = run.onState((state) => {
      applyState(state);
      if (state?.projectRoot) applyWorkspaceRoot(state.projectRoot);
      // A session loaded into RUN is the user saying the prior work is the subject: default
      // RECALL on for the next run instead of a fresh-session default.
      if (state?.hydratedFromSession === true) {
        recallTouched = false;
        recallInput.checked = true;
        syncRunOptionMenus();
      } else if (state && state.running === false && lastRunningState === true) {
        // A run just finished — the next one is a continuation of this session.
        recallTouched = false;
        void syncRecallDefault();
      }
      lastRunningState = state?.running === true;
      if (state?.delivery?.goalMode && state.delivery.goalId) {
        const terminal = state.delivery.goalStatus === "complete" || state.delivery.goalStatus === "abandoned";
        resumableGoalId = terminal ? "" : String(state.delivery.goalId);
        writeStoredGoalId(state.projectRoot || workspaceRoot, resumableGoalId);
        syncGoalResumeUi();
      }
      if (Object.prototype.hasOwnProperty.call(state, "delivery")) {
        renderDelivery(state.delivery);
      } else if (state.delivery) {
        renderDelivery(state.delivery);
      }
    });

    // Controls.
    const startRun = async () => {
      if (window.ClaspAttachments?.busy(pendingAttachments)) {
        notify("Preparing images. Wait for the thumbnails before starting.", { tone: "info", title: "Attach" });
        return;
      }
      let task = taskInput.value.trim();
      const activeAttachments = pendingAttachments.filter((a) => !a.spent);
      const extraAttachments = [];
      if (/@pinterest\b/i.test(task)) {
        notify(
          "Opening the Pinterest picker — sign in, select the images CLASP should use, then press DONE.",
          { tone: "info", title: "Pinterest inspiration", timeout: 7000 },
        );
        try {
          const picked = await rpc("openPinterestInspiration");
          if (!picked?.ok) {
            notify(
              picked?.error || (picked?.cancelled
                ? "@pinterest run cancelled — no reference images were chosen."
                : "Pinterest picker did not complete."),
              { tone: "warn", title: "Pinterest inspiration" },
            );
            return;
          }
          const items = Array.isArray(picked.selection?.items) ? picked.selection.items : [];
          for (const item of items.slice(0, 12)) {
            const cropPath = String(item?.cropPath || "");
            if (!cropPath) continue;
            try {
              const image = await rpc("imageDataUrl", { path: cropPath });
              if (!image?.ok || !image.dataUrl) continue;
              const data = String(image.dataUrl).slice(String(image.dataUrl).indexOf(",") + 1);
              if (!data) continue;
              extraAttachments.push({
                name: String(cropPath).split("/").pop() || "pinterest.png",
                mime: String(image.mime || "image/png"),
                data,
              });
              if (pendingAttachments.length < MAX_UI_ATTACH) {
                pendingAttachments.push({
                  name: String(cropPath).split("/").pop() || "pinterest.png",
                  mime: String(image.mime || "image/png"),
                  data,
                  previewUrl: String(image.dataUrl),
                  path: cropPath,
                  source: "pinterest",
                  spent: false,
                });
              }
            } catch {
              /* the local crop + prompt block remain available to the agent */
            }
          }
          const cleanTask = task.replace(/@pinterest\b/gi, "").replace(/[ \t]{2,}/g, " ").trim();
          task = [
            cleanTask || "Use the selected Pinterest references to inform the visual work.",
            "",
            "## USER-SELECTED PINTEREST REFERENCES",
            `The user selected ${items.length} reference image(s) through CLASP's visible Pinterest picker. Use the attached crops together with the full prompt context; they are visual language, composition and material references, not copy targets.`,
            ...items.slice(0, 12).map((item, index) =>
              `${index + 1}. ${String(item.cropPath || "")}${item.alt ? ` — ${String(item.alt).slice(0, 120)}` : ""}${item.pageUrl ? ` (source: ${String(item.pageUrl)})` : ""}`,
            ),
          ].join("\n");
          notify(
            `${items.length} Pinterest reference image(s) loaded into this run.`,
            { tone: "ok", title: "Pinterest inspiration" },
          );
          renderThumbs();
          persistCompose();
        } catch (error) {
          notify(
            error instanceof Error ? error.message : String(error),
            { tone: "error", title: "Pinterest inspiration" },
          );
          return;
        }
      }
      if (/@inspect\b/i.test(task)) {
        task = [
          task.replace(/@inspect\b/gi, "").replace(/[ \t]{2,}/g, " ").trim(),
          "",
          "## ASSISTED RENDERED RESEARCH",
          "For rendered-site research in this run, call browse_page with assisted=true (or research_walk with assisted=true). " +
            "A visible INSPECT surface will let me click focused elements on each exact URL. Wait for DONE, then use those measured elements, crops and the page analysis together. " +
            "Do not treat a new page as a replacement for the previous site's selections; keep every selection tagged to its own URL.",
        ].join("\n");
      }
      if (!task && !activeAttachments.length && !extraAttachments.length) {
        notify(
          pendingAttachments.length
            ? "All attachments are spent — click one to reuse, or type a task."
            : "Describe the task or attach an image.",
          { tone: "warn", title: "Run" },
        );
        return;
      }
      const attachmentError = window.ClaspAttachments?.limitError([...activeAttachments, ...extraAttachments]);
      if (attachmentError) {
        notify(attachmentError, { tone: "error", title: "Attach" });
        return;
      }
      // Resolve through the active adapter before any provider or tool work so
      // the user can see an explicit fallback instead of discovering it later.
      await refreshReasoningResolution();
      // Immediate feedback — don't wait on health checks / server spin-up.
      if (typeof run.beginWarming === "function") {
        run.beginWarming(task || "attachments");
      }
      // Local model: surface a quick START SERVER path when llama isn't up.
      try {
        const cfg = await rpc("getConfig");
        if (String(cfg?.provider?.provider || "") === "llamacpp") {
          const st = await rpc("getLlamaStatus").catch(() => null);
          if (st && st.healthy !== true) {
            if (typeof run.endWarmingAbort === "function") run.endWarmingAbort();
            showLlamaDownBanner(st.message || "server not healthy");
            notify("Oops — start the local server, then RUN", {
              tone: "warn",
              title: "llama.cpp",
              timeout: 6000,
            });
            return;
          }
        }
      } catch {
        /* fall through to run — engine ensureLlama is the backstop */
      }
      const attachments = [
        ...activeAttachments.map(({ name, mime, data }) => ({ name, mime, data })),
        ...extraAttachments,
      ];
      const maxIterations = Math.max(5, Math.min(RUN_STEP_MAX_UI, Number(budgetInput.value) || 60));
      budgetInput.value = String(maxIterations);
      const maxRunTokens = runTokNoCap.checked
        ? 0
        : sliderToRunTokens(runTokSlider.value);
      persistRunOpts();
      const grantFullAccess = fullAccessInput.checked;
      fullAccessInput.checked = false;
      elevatedControlInput.checked = false;
      desktopControlStatus.hidden = !windowsDesktopInput.checked && !grantFullAccess;
      desktopControlStatus.replaceChildren(el("span", {}, grantFullAccess ? "FULL ACCESS ACTIVE · " : "WINDOWS CONTROL · "), desktopStop);
      run.start(task, attachments, {
        windowsDesktop: !!windowsDesktopInput.checked,
        elevatedControl: !elevatedControlLabel.hidden && !!elevatedControlInput.checked,
        fullAccessForRun: grantFullAccess,
        maxIterations,
        maxRunTokens,
        reasoning: {
          level: effortSel.value || "mid",
          guidance: reasoningGuidanceInput.value || "",
        },
        researchStance: researchSel.value || "auto",
        intentClarify: intentSel.value || "auto",
        brainJudgment: brainSel.value || "auto",
        adaptiveTaskLoop: true,
        goalMode: !!goalModeInput.checked,
        goalId: goalModeInput.checked && resumableGoalId ? resumableGoalId : undefined,
        evolveMode: !!evolveModeInput.checked,
        planMode: !!planModeInput.checked,
        scoutFront: !!scoutFrontInput.checked && !planModeInput.checked,
        serveMemory: !!capsulesInput.checked,
        allowHistoryImport: !!recallInput.checked,
        nanoBanana: !!nanoBananaInput.checked,
        falMedia: !!falMediaInput.checked,
      }).then(() => {
        hideLlamaDownBanner();
        planSuggestBanner.hidden = true;
        lastTodoEntry = null;
        planPeak = 0;
        renderPlanRail();
        // The run has taken the ask: the box starts empty, so a later session cannot open on it.
        run.clearComposeDraft?.();
        // Keep thumbs: mark ones that went with this run as spent (click to reuse).
        for (const att of pendingAttachments) {
          if (!att.spent && attachments.some((a) => a.data === att.data)) {
            att.spent = true;
          }
        }
        renderThumbs();
      }).catch((err) => {
        const msg = err?.message || String(err);
        if (looksLikeLlamaDown(msg)) {
          showLlamaDownBanner(stripLlamaDownPrefix(msg));
          notify("Oops — local server down. Start it from the banner.", {
            tone: "error",
            title: "llama.cpp",
            timeout: 7000,
          });
          return;
        }
        notify(msg, { tone: "error", title: "Run failed to start" });
      });
    };
    runBtn.addEventListener("click", startRun);
    buildPlanBtn.addEventListener("click", async () => {
      if (!lastPlanPath) {
        try {
          const plans = await rpc("listPlans");
          if (plans?.length) lastPlanPath = plans[0].path;
        } catch { /* ignore */ }
      }
      if (!lastPlanPath) {
        notify("No saved plan yet — run with PLAN MODE first.", { tone: "warn", title: "Build" });
        return;
      }
      planModeInput.checked = false;
      persistRunOpts();
      taskInput.value =
        `Build the approved plan at ${lastPlanPath}. Follow the work breakdown step-by-step: ` +
        `work against the next unsatisfied criterion, record the evidence appropriate to that criterion, and mark progress honestly. ` +
        `Inspect visible artifacts when relevant, but do not use a fixed verification ritual. ` +
        `Honor the plan's file structure (do not collapse to a single-file HTML unless the plan says so). ` +
        `Do not re-plan from scratch unless the plan is wrong — execute it.`;
      startRun();
    });
    const onBuildPlanEvent = (ev) => {
      const p = String(ev?.detail?.path || "").trim();
      if (p) lastPlanPath = p;
      buildPlanBtn.click();
    };
    window.addEventListener("clasp:build-plan", onBuildPlanEvent);
    taskInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      if (event.shiftKey) return; // Shift+Enter inserts a newline
      event.preventDefault();
      startRun();
    });
    cancelBtn.addEventListener("click", () => run.cancel());
    newSessionBtn.addEventListener("click", async () => {
      fullAccessInput.checked = false;
      elevatedControlInput.checked = false;
      const ok = await confirmDialog({
        title: "New session",
        message:
          "Clear the current agent session (activity log, todos, steers)? " +
          "Project files in the workdir stay untouched.",
        confirmLabel: "CLEAR SESSION",
      });
      if (!ok) return;
      newSessionBtn.disabled = true;
      try {
        await run.clearSession();
        renderDelivery(null);
        hydrateBanner.hidden = true;
        hideLlamaDownBanner();
        // A cleared session is fresh again: RECALL goes back to the host's own default.
        recallTouched = false;
        void syncRecallDefault();
      } finally {
        newSessionBtn.disabled = false;
        applyState({ running: run.isRunning() });
      }
    });
    const sendSteer = () => {
      const text = steerInput.value.trim();
      if (!text) return;
      run.steer(text);
      steerInput.value = "";
    };
    steerBtn.addEventListener("click", sendSteer);
    steerInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      sendSteer();
    });

    const rootPath = el("span", { class: "root-list run-workspace-path", title: "" }, "…");
    const rootChangeBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Choose a different working folder for this run",
    }, "CHANGE…");
    const rootOpenBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Open this folder in File Explorer",
    }, "OPEN IN EXPLORER");
    const gitOnOpenInput = el("input", {
      type: "checkbox",
      "aria-label": "Init git when opening a project folder",
    });
    const gitOnOpenLabel = el("label", {
      class: "chk",
      title:
        "ON = CHANGE… / open folder without .git → git init + soft initial commit so git_diff works. OFF = leave as-is.",
    }, gitOnOpenInput, el("span", {}, "GIT ON OPEN"));
    void rpc("getProjectOpenPrefs")
      .then((p) => { gitOnOpenInput.checked = !!p?.initGitOnOpen; })
      .catch(() => {});
    gitOnOpenInput.addEventListener("change", () => {
      void rpc("setProjectOpenPrefs", { initGitOnOpen: !!gitOnOpenInput.checked })
        .then(() => {
          notify(
            gitOnOpenInput.checked
              ? "GIT ON OPEN — next folder open inits git if missing"
              : "GIT ON OPEN off",
            { tone: "ok", title: "Project" },
          );
        })
        .catch((err) => notify(err.message, { tone: "error", title: "Project prefs" }));
    });
    const initGitNowBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "git init + soft initial commit in the current project folder (if missing)",
    }, "INIT GIT NOW");
    initGitNowBtn.addEventListener("click", async () => {
      initGitNowBtn.disabled = true;
      try {
        const res = await rpc("ensureProjectGit", {});
        if (res.already) notify("Already a git repository", { tone: "ok", title: "Git" });
        else if (res.created) notify(res.output || "git initialized", { tone: "ok", title: "Git" });
        else notify(res.error || "git init failed", { tone: "error", title: "Git" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Git" });
      } finally {
        initGitNowBtn.disabled = false;
      }
    });
    rootChangeBtn.addEventListener("click", () => {
      if (typeof ctx.changeProjectFolder === "function") void ctx.changeProjectFolder();
    });
    rootOpenBtn.addEventListener("click", () => {
      if (typeof ctx.openProjectInExplorer === "function") void ctx.openProjectInExplorer();
      else {
        void rpc("openProjectInExplorer")
          .then((res) => {
            if (!res.ok) notify(res.error || "could not open", { tone: "error", title: "Explorer" });
          })
          .catch((err) => notify(err.message, { tone: "error", title: "Explorer" }));
      }
    });
    void rpc("getState").then((state) => {
      rootPath.textContent = state.projectRoot || "—";
      rootPath.title = state.projectRoot || "";
      rootOpenBtn.disabled = !state.projectRoot;
      applyWorkspaceRoot(state.projectRoot || "");
      // Default RECALL from the host's session mode before the first run of this screen.
      applyRecallState(state);
      syncRunOptionMenus();
      if (goalModeInput.checked && !resumableGoalId) {
        void rpc("listGoals").then((goals) => {
          const latest = Array.isArray(goals) ? goals[0] : null;
          if (!latest?.id) return;
          resumableGoalId = String(latest.id);
          writeStoredGoalId(workspaceRoot, resumableGoalId);
          syncGoalResumeUi();
        }).catch(() => { /* Goal Mode remains available for a new goal. */ });
      }
    }).catch(() => {
      rootPath.textContent = "—";
      rootOpenBtn.disabled = true;
    });

    ctx.onLeave(() => {
      persistCompose();
      if (mentionTimer) window.clearTimeout(mentionTimer);
      mentionRequest += 1;
      closeMentionMenu();
      offEntry();
      offState();
      offCopy();
      if (ninferPoll) window.clearInterval(ninferPoll);
      // The llama-down poll is a 2.5s RPC loop. It used to survive leaving RUN, so every remount
      // added one more live poller talking to the engine (and each poll probes the local model
      // server) — one of the ways the app got slower the longer it stayed open.
      clearLlamaDownPoll();
      window.removeEventListener("clasp:build-plan", onBuildPlanEvent);
    });

    const field = (label, control) =>
      el("label", { class: "run-field" },
        el("span", { class: "lbl" }, label),
        control);

    const runMore = el("details", { class: "run-more" },
      el("summary", {},
        el("span", { class: "run-more-title" }, "Advanced options"),
        el("span", { class: "run-more-hint" }, "steps · tokens · intent · quality judges · mcp")),
      el("div", { class: "run-more-body" },
        field("STEPS", budgetInput),
        el("div", { class: "run-field run-tok-field" },
          el("span", { class: "lbl" }, "TOKENS"),
          el("div", { class: "run-tok-controls" },
            runTokNoCapLabel,
            runTokSlider,
            runTokValue),
          el("span", { class: "sub" },
            "Whole-run spend (sum of turns). NO CAP = unlimited. Slider 10k–5M. " +
            "Not per-reply output (~8–16k) and not context window.")),
        field("INTENT", intentSel),
        field("BRAIN", brainSel),
        el("div", { class: "run-more-advanced-row" },
          mcpLabel,
          el("span", { class: "sub" },
            "Localhost MCP bridge for Cursor / other agents (also in SETUP)."))));

    // NInfer loop quick control: visible only when the active provider is NInfer.
    // The full parameters live in the shared dialog; this is the one-click entry.
    const ninferQuickBtn = el("button", {
      class: "btn mini run-ninfer-quick",
      type: "button",
      hidden: true,
      title: "NInfer recurrent-depth quick control",
    }, "NINFER LOOP");
    const ninferLiveBadge = el("span", { class: "run-ninfer-live", hidden: true }, "");
    let ninferQuickCfg = null;
    let ninferLoopEvidence = null;
    let ninferPoll = 0;
    const refreshNinferQuick = async () => {
      try {
        const cfg = await rpc("getConfig");
        const active = String(cfg?.provider?.provider || "") === "ninfer";
        ninferQuickCfg = cfg?.ninfer || {};
        let status = null;
        try { status = await rpc("ninferStatus"); } catch { /* status is optional */ }
        if (!String(ninferQuickCfg.loopAdapterPath || "").trim() && status?.config) {
          ninferQuickCfg = status.config;
        }
        ninferQuickBtn.hidden = !active;
        if (!active) return;
        const passes = Number(ninferQuickCfg.loopPasses || 1);
        const hasAdapter = !!String(ninferQuickCfg.loopAdapterPath || "").trim();
        const live = status?.loopActive === true && status?.loopEvidence?.passes > 1;
        ninferLoopEvidence = live ? status.loopEvidence : null;
        ninferQuickBtn.textContent = live
          ? `NINFER LOOP ×${status.loopEvidence.passes} ACTIVE`
          : hasAdapter
            ? (passes > 1 ? `NINFER LOOP ×${passes} CONFIGURED` : "NINFER LOOP OFF")
            : "NINFER LOOP SETUP";
        ninferQuickBtn.classList.toggle("is-on", live || (hasAdapter && passes > 1));
        ninferLiveBadge.hidden = !live;
        ninferLiveBadge.textContent = live
          ? `NInfer loop active · ${status.loopEvidence.layerVisits} layer visits/token · ${status.loopEvidence.coreLayers}`
          : "";
        ninferLiveBadge.title = live
          ? `Server log confirms ${status.loopEvidence.passes} recurrent passes over core layers ${status.loopEvidence.coreLayers}`
          : "";
      } catch { ninferQuickBtn.hidden = true; ninferLiveBadge.hidden = true; }
    };
    ninferPoll = window.setInterval(() => { void refreshNinferQuick(); }, 5_000);
    ninferQuickBtn.addEventListener("click", async () => {
      ninferQuickBtn.disabled = true;
      try {
        const cfg = await rpc("getConfig");
        let loopConfig = cfg?.ninfer || {};
        if (!String(loopConfig.loopAdapterPath || "").trim()) {
          try {
            const status = await rpc("ninferStatus");
            loopConfig = status?.config || loopConfig;
          } catch { /* keep getConfig result */ }
        }
        const saved = await window.UI.ninferQuickDialog({
          config: loopConfig,
          onSave: async (patch) => {
            await rpc("saveNinferConfig", patch);
            notify("NInfer loop settings saved. Press STOP/START NINFER to apply.", {
              tone: "ok", title: "NInfer loop",
            });
          },
        });
        if (saved) await refreshNinferQuick();
      } catch (error) {
        notify(error.message || String(error), { tone: "error", title: "NInfer loop" });
      } finally {
        ninferQuickBtn.disabled = false;
      }
    });
    void refreshNinferQuick();

    runCols.replaceChildren(
      el("div", { class: "run-main" },
        panel("WORKSPACE",
          el("div", { class: "run-workspace" },
            el("div", { class: "run-workspace-bar" },
              el("span", { class: "lbl" }, "DIR"),
              rootPath,
              el("div", { class: "run-workspace-actions" },
                rootChangeBtn,
                rootOpenBtn,
                gitOnOpenLabel,
                initGitNowBtn)))),
        panel("TASK",
          taskDrop,
          el("div", { class: "run-controls" },
            el("div", { class: "run-primary-bar" },
              el("div", { class: "run-primary-left" },
                attachBtn,
                pinterestBtn,
                inspectBtn,
                enhanceBtn,
                modeMenu,
                ninferQuickBtn,
                ninferLiveBadge,
                toolMenu,
                desktopControlStatus,
                viewBtn,
                buildPlanBtn,
                fileInput),
              field("REASONING", effortSel),
              field("LOOK UP", researchSel)),
            el("div", { class: "run-reasoning-guidance" },
              field("REASONING GUIDANCE", reasoningGuidanceInput),
              reasoningResolutionEl),
            el("div", { class: "attach-row run-attach-hint" }, attachHint),
            runMore,
            planSuggestBanner),
          steerRow,          progress),
        hydrateBanner,
        llamaDownBanner,
        panel("RUN LOG", logWrap)),
      runSide);

    host.replaceChildren(surface(
      screenHeading("RUN // FREE AGENT LOOP", "One task. One loop. Proof.",
        "ENHANCE clarifies. PLAN scopes read-only. GOAL persists progress for resume. REASONING is one provider-resolved control. CAPSULES serve approved memory. LOOK UP controls research bias.",
        null, "run"),
      livePanel,
      runCols));
    renderPlanRail();
  }

  // =========================================================================
  // MEMORY
  // =========================================================================

  const FACETS = [
    { key: "trigger", label: "cue" },
    { key: "essence", label: "grasp" },
    { key: "procedure", label: "enact" },
    { key: "experience", label: "calibration" },
    { key: "exact", label: "exact" },
    { key: "anchor", label: "links" },
  ];

  function formatExactFacet(c) {
    const atoms = Array.isArray(c.exactAtoms) ? c.exactAtoms : [];
    if (!atoms.length) return "";
    return atoms
      .slice(0, 32)
      .map((a) => {
        const head = a.label ? `${a.kind} · ${a.label}` : a.kind;
        const raw = String(a.value ?? "");
        const val = raw.length > 420 ? raw.slice(0, 420) + "…" : raw;
        return `· ${head}\n  ${val}`;
      })
      .join("\n\n") + (atoms.length > 32 ? `\n\n… +${atoms.length - 32} more` : "");
  }

  function formatAnchorFacet(c) {
    const lines = [];
    const peers = Array.isArray(c.relatedIds) ? c.relatedIds.filter(Boolean) : [];
    if (peers.length) {
      lines.push(
        "peers: " +
          peers.slice(0, 12).join(", ") +
          (peers.length > 12 ? "…" : ""),
      );
    }
    const parent = c.graph && c.graph.macroParent ? String(c.graph.macroParent) : "";
    if (parent) lines.push("spine: " + parent);
    const ev = String(c.evidence ?? "").trim();
    if (ev) {
      // Show durable research provenance; never surface local disk paths.
      const kept = ev.split(/\n/).map((l) => l.trim()).filter((line) => {
        if (!line) return false;
        if (/^[A-Za-z]:[\\/]/.test(line) || /^file:/i.test(line)) return false;
        if (/[\\/]/.test(line) && /\.(pdf|md|txt|html?|docx?|epub)(\b|$)/i.test(line) && !/^https?:/i.test(line)) {
          return false;
        }
        if (/^[^\n\\/]+\.(pdf|md|txt|html?|docx?|epub)$/i.test(line) && !/^(title|site|book)\s*:/i.test(line)) {
          return false;
        }
        return true;
      });
      if (kept.length) {
        lines.push("provenance:");
        for (const line of kept.slice(0, 12)) lines.push("  " + line);
      }
    }
    return lines.join("\n");
  }

  function facetText(c, key) {
    if (key === "exact") return formatExactFacet(c);
    if (key === "anchor") return formatAnchorFacet(c);
    return String(c[key] ?? "").trim();
  }

  function capsuleSelectKey(c) {
    return `${c.scope || "project"}:${c.id}`;
  }

  function reconstructionDisclosure(receipt) {
    if (!receipt) return null;
    const probes = receipt.demonstrations || [];
    return el("details", { class: "capsule-detail" },
      el("summary", {}, `RECONSTRUCTION · ${probes.length ? `${probes.length} recorded probe(s)` : "legacy assessment"}`),
      el("div", { class: "capsule-proof" }, receipt.sourceBasis === "retained-source"
        ? "Compared with retained source evidence. Tool-free probes do not demonstrate external execution."
        : "Original-source fidelity is not demonstrated by this receipt."),
      el("div", { class: "sub" }, receipt.detail || ""),
      ...probes.map(item => el("details", { class: "capsule-detail" },
        el("summary", {}, `${item.status.toUpperCase()} · ${item.probe.claimedCapability}`),
        el("div", { class: "capsule-layer" }, el("span", { class: "k" }, "probe"), el("span", {}, item.probe.instruction)),
        el("pre", { class: "sub", style: "white-space:pre-wrap;overflow:auto;max-height:320px" }, item.observedResult),
        el("div", { class: "capsule-proof" }, `${item.sharedRuntime ? "Receiver and judge share a runtime" : "Independent judge runtime"} · receiver ${item.receiverFingerprint} · judge ${item.judgeFingerprint}`),
        el("div", { class: "sub" }, item.rationale),
        el("div", { class: "sub" }, (item.demonstratedLimitations || []).join(" · ")),
        el("pre", { class: "sub", style: "white-space:pre-wrap" }, (item.sourceSlices || []).map(source => `${source.id} · ${source.hash}${source.sourceRef ? ` · ${source.sourceRef}` : ""}`).join("\n")))));
  }

  function capsuleCard(c, onChange, selectedIds) {
    const status = c.status || "approved";
    const select = el("input", {
      type: "checkbox",
      class: "capsule-select",
      title: "Select for capsule actions, including project↔global linking",
      "aria-label": `Select ${c.title}`,
    });
    const selectKey = capsuleSelectKey(c);
    select.checked = !!(selectedIds && selectedIds.has(selectKey));
    select.addEventListener("change", () => {
      if (!selectedIds) return;
      if (select.checked) {
        selectedIds.set(selectKey, { id: c.id, scope: c.scope || "project" });
      } else {
        selectedIds.delete(selectKey);
      }
    });
    const rail = el("div", { class: "layer-rail" },
      FACETS.map((f) =>
        el("span", { class: facetText(c, f.key) ? "filled" : "" }, f.label.slice(0, 1).toUpperCase())));
    const layers = FACETS.map((f) => {
      const text = facetText(c, f.key);
      return text
        ? el("div", { class: "capsule-layer" },
            el("span", { class: "k" }, f.label), el("span", {}, text))
        : null;
    });
    const wires = [
      ...(c.baseDependencies || []).map((id) => `dep → ${id}`),
      ...(c.relatedIds || []).map((id) => `rel ~ ${id}`),
      ...(c.bandEdges || []).map((edge) =>
        `${edge.from} ${edge.relation} ${edge.to}: ${edge.statement}` +
        (edge.embeddingReceipt
          ? ` [embed ${edge.embeddingReceipt.providerId} ${Number(edge.embeddingReceipt.similarity).toFixed(4)}]`
          : ""),
      ),
      ...(c.sourceRelations || [])
        .filter((relation) => relation.status === "accepted" || relation.status === "stale")
        .map((relation) =>
          `${relation.from.scope}:${relation.from.id}${relation.from.band ? `#${relation.from.band}` : ""} ` +
          `${relation.relation} ${relation.to.scope}:${relation.to.id}${relation.to.band ? `#${relation.to.band}` : ""}: ${relation.statement}${relation.status === "stale" ? ` [STALE: ${relation.staleReason || "reconfirm endpoint content"}]` : ""}`,
        ),
    ];
    const scope = c.scope || "project";
    const approveBtn = el("button", { class: "btn primary", type: "button", disabled: status === "approved" }, "APPROVE");
    const rejectBtn = el("button", { class: "btn danger", type: "button", disabled: status === "rejected" }, "REJECT");
    const approvalInfo=el("div",{class:"sub",role:"status","aria-live":"polite",hidden:true,
      style:"white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55;padding:8px 10px;border-left:3px solid currentColor"});
    approveBtn.addEventListener("click", async () => {
      if(approveBtn.disabled)return;
      approveBtn.disabled=rejectBtn.disabled=editBtn.disabled=deleteBtn.disabled=true;
      approveBtn.textContent="CHECKING…";
      approvalInfo.hidden=false;
      approvalInfo.textContent="Checking the capsule and its evidence. A model review may take a few minutes.";
      let accepted=false;
      try {
        const res = await rpc("memorySetStatus", { id: c.id, scope, status: "approved" });
        if (!res?.ok) {
          throw new Error([res?.error,res?.probeDetail,...(res?.qualityIssues||[])].filter(Boolean).join("\n")||"Approval could not be saved.");
        }
        accepted=true;
        approvalInfo.textContent=res.skillNotice||res.probeDetail||"Approval recorded.";
        notify(
          res.skillNotice|| (res.skillPath
            ? `approved ${c.title} — also written to SKILLS${res.holographyQueued ? " · holographic delta queued" : ""}`
            : `approved ${c.title}${res.holographyQueued ? " — holographic delta queued" : ""}`),
          { tone: res.skillNotice?"warn":"ok", title: "Memory" },
        );
        onChange();
      } catch (err) {
        approvalInfo.textContent=String(err.message||err);
        notify("See the review on this capsule.", { tone:"error",title:"Approval incomplete" });
      } finally {
        approveBtn.disabled=accepted;
        approveBtn.textContent=accepted?"APPROVED":"RETRY APPROVAL";
        rejectBtn.disabled=status==="rejected";
        editBtn.disabled=deleteBtn.disabled=false;
      }
    });
    rejectBtn.addEventListener("click", async () => {
      try {
        const result=await rpc("memorySetStatus", { id: c.id, scope, status: "rejected" });
        if(!result?.ok)throw Error(result?.error||"Rejection was not saved.");
        notify(`rejected ${c.title}`, { tone: "warn", title: "Memory" });
        onChange();
      } catch (err) { notify(err.message, { tone: "error", title: "Reject failed" }); }
    });
    const toGlobalBtn =
      scope === "project" && status === "approved"
        ? el(
            "button",
            {
              class: "btn",
              type: "button",
              disabled: !!c.hasGlobalTwin,
              title: c.hasGlobalTwin
                ? "Already shared in ~/.clasp global memory — same title+kind"
                : "Share with every project via ~/.clasp global memory. Repeats merge, never duplicate.",
            },
            c.hasGlobalTwin ? "IN GLOBAL" : "SHARE GLOBALLY",
          )
        : null;
    if (toGlobalBtn && !c.hasGlobalTwin) {
      toGlobalBtn.addEventListener("click", async () => {
        try {
          const res = await rpc("memoryToGlobal", { id: c.id });
          if (!res.ok) throw new Error(res.error || "failed");
          notify(
            res.alreadyGlobal || res.merged
              ? `Merged into existing global memory (${res.id}) — no duplicate created`
              : `Shared globally as ${res.id} (available in every project)${res.holographyQueued ? " — holographic delta queued" : ""}`,
            { tone: "ok", title: "Global memory" },
          );
          onChange();
        } catch (err) { notify(err.message, { tone: "error", title: "Global share failed" }); }
      });
    }
    const editHost = el("div", { class: "capsule-edit", hidden: true });
    const editBtn = el("button", { class: "btn", type: "button" }, "EDIT");
    const deleteBtn = el("button", { class: "btn danger", type: "button" }, "DELETE");
    const fieldKeys = [
      ["title", "title"],
      ["trigger", "cue / trigger"],
      ["essence", "grasp / essence"],
      ["procedure", "enact / procedure"],
      ["experience", "calibration / lived outcomes"],
      ["evidence", "provenance (title/site/page/https/sha — local paths forbidden)"],
    ];
    const inputs = {};
    for (const [key, label] of fieldKeys) {
      const ta = el("textarea", {
        class: "capsule-edit-field",
        rows: key === "title" || key === "trigger" ? 2 : 3,
        "aria-label": label,
      });
      ta.value = String(c[key] ?? "");
      inputs[key] = ta;
      editHost.appendChild(el("label", { class: "capsule-edit-label" },
        el("span", { class: "k" }, label), ta));
    }
    // exactAtoms shown read-only in the exact facet; edit keeps locator as evidence
    const saveEditBtn = el("button", { class: "btn primary", type: "button" }, "SAVE EDITS");
    const cancelEditBtn = el("button", { class: "btn", type: "button" }, "CANCEL");
    editHost.appendChild(el("div", { class: "action-row", style: "margin-top:8px" }, saveEditBtn, cancelEditBtn));
    editBtn.addEventListener("click", () => {
      editHost.hidden = !editHost.hidden;
      if (!editHost.hidden) {
        for (const [key] of fieldKeys) inputs[key].value = String(c[key] ?? "");
      }
    });
    cancelEditBtn.addEventListener("click", () => { editHost.hidden = true; });
    saveEditBtn.addEventListener("click", async () => {
      try {
        const patch = {};
        for (const [key] of fieldKeys) patch[key] = inputs[key].value;
        const res = await rpc("memoryUpdate", { id: c.id, patch });
        if (!res.ok) throw new Error(res.error || "update failed");
        notify(`updated ${c.title}`, { tone: "ok", title: "Memory" });
        onChange();
      } catch (err) { notify(err.message, { tone: "error", title: "Edit failed" }); }
    });
    deleteBtn.addEventListener("click", async () => {
      const yes = await confirmDialog({
        title: "Delete capsule", danger: true, confirmLabel: "Delete",
        message: `Delete capsule "${c.title}" (${c.id})? This cannot be undone.`,
      });
      if (!yes) return;
      try {
        const res = await rpc("memoryDelete", { id: c.id, scope: c.scope || "project" });
        if (!res.ok) throw new Error(res.error || "delete failed");
        notify(`deleted ${c.title} (${c.scope || "project"})`, { tone: "ok", title: "Memory" });
        onChange();
      } catch (err) { notify(err.message, { tone: "error", title: "Delete failed" }); }
    });
    return el("div", { class: `memory-capsule status-${status}` },
      el("div", { class: "capsule-head" },
        select,
        el("span", { class: "badge" }, c.kind),
        el("span", { class: `badge status-${status}` }, status),
        el("span", { class: "badge" }, scope),
        el("strong", {}, c.title),
        el("span", { class: "tag", title: "Prior trust from source grounding / quality (rises with uses & wins)" }, `prior ${Math.round((c.confidence ?? 0) * 100)}%`),
        el("span", { class: "sub" }, `${c.uses ?? 0} uses · ${c.wins ?? 0} wins`)),
      el("div", { class: "sub" }, c.essence || "(no grasp)"),
      rail,
      el("div", { class: "action-row", style: "margin-top:8px" },
        approveBtn, rejectBtn, editBtn, deleteBtn, toGlobalBtn),
      approvalInfo,
      editHost,
      reconstructionDisclosure(c.reconstructionReceipt),
      el("details", { class: "capsule-detail" },
        el("summary", {}, `${c.id} · facets, wires, serve-trace`),
        ...layers,
        wires.length ? el("div", { class: "capsule-layer" }, el("span", { class: "k" }, "wires"),
          el("span", {}, wires.join(" · "))) : null,
        el("div", { class: "capsule-proof" },
          `updated ${new Date(c.updatedAt || 0).toLocaleString("en-GB")} · only approved capsules steer runs`)));
  }

  function incidentDisclosure(ctx) {
    const rows = el("div", { class: "memory-capsules" });
    const evidence = el("pre", { class: "sub", style: "white-space:pre-wrap;overflow:auto;max-height:420px", "aria-live": "polite" });
    let offset = 0;
    const prev = el("button", { class: "btn mini", type: "button" }, "PREVIOUS");
    const next = el("button", { class: "btn mini", type: "button" }, "NEXT");
    const refresh = el("button", { class: "btn mini", type: "button" }, "REFRESH");
    const panel = el("details", { class: "capsule-detail" }, el("summary", {}, "INCIDENTS / LEARNING"),
      el("div", { class: "sub" }, "Failures are captured even when a run fails. Observations and hypotheses are not instructions. Review may use the configured model; remedies remain pending until reconstruction and approval."),
      el("div", { class: "action-row" }, refresh, prev, next), rows, evidence);
    const load = async () => {
      try {
        const result = await rpc("incidentAction", { action: "list", offset });
        prev.disabled = offset === 0; next.disabled = offset + 25 >= result.total;
        rows.replaceChildren(...result.records.map(record => {
          const actions = el("div", { class: "action-row" });
          const diagnose = el("button", { class: "btn mini", type: "button" }, "DIAGNOSE IN EVOLVE");
          diagnose.addEventListener("click", async () => {
            if (ctx.run.isRunning()) { notify("Finish or pause the current task before starting a diagnosis.", { tone: "error", title: "Evolve" }); return; }
            if (!await confirmDialog({ title: "Diagnose this incident", message: "Start an Evolve task using this incident's evidence? This may use the selected model. It will diagnose and propose a repair, not apply it automatically.", confirmLabel: "START DIAGNOSIS" })) return;
            try { ctx.go("run"); await ctx.run.start(`Diagnose incident ${record.id} using its recorded evidence and actual implementation owners. Distinguish observed facts, hypotheses and unknowns. Propose an actionable improvement if supported; do not apply repairs or change core source in this diagnosis task.`, [], { evolveMode: true, goalMode: false, fullAccessForRun: false, researchStance: "off" }); }
            catch (error) { notify(error.message, { tone: "error", title: "Evolve" }); }
          });
          actions.appendChild(diagnose);
          for (const [label, action] of [["INSPECT EVIDENCE", "inspect"], [record.reviewState === "pending" ? "RETRY REVIEW" : "REVIEW / PROPOSE REMEDY", record.reviewState === "pending" ? "retry-review" : "review"], ["MARK RESOLVED", "resolve"], ["DISMISS", "dismiss"]]) {
            const button = el("button", { class: "btn mini", type: "button" }, label);
            button.addEventListener("click", async () => {
              button.disabled = true;
              try { const output = await rpc("incidentAction", { action, id: record.id }); evidence.textContent = JSON.stringify(output, null, 2); if (action !== "inspect") await load(); }
              catch (error) { notify(error.message, { tone: "error", title: "Incident learning" }); }
              finally { button.disabled = false; }
            });
            actions.appendChild(button);
          }
          return el("div", { class: "memory-capsule" }, el("div", { class: "capsule-head" }, el("span", { class: "badge" }, record.status), el("strong", {}, record.operation)),
            el("div", { class: "sub" }, `${record.errorClass} · ${record.occurrences} occurrence(s) · ${record.attempts.length} recovery observations`),
            el("div", { class: "sub" }, record.hypothesis ? `Hypothesis (not established fact): ${record.hypothesis.statement}` : "No hypothesis reviewed."),
            record.proposalId ? el("div", { class: "capsule-proof" }, `Pending remedy: ${record.proposalId} · see CAPSULES after refresh`) : null, actions);
        }));
        if (!result.records.length) rows.appendChild(el("div", { class: "sub" }, "No incident records on this page."));
      } catch (error) { evidence.textContent = error.message; notify(error.message, { tone: "error", title: "Incident index repair" }); }
    };
    prev.addEventListener("click", () => { offset = Math.max(0, offset - 25); load(); });
    next.addEventListener("click", () => { offset += 25; load(); });
    refresh.addEventListener("click", load);
    panel.addEventListener("toggle", () => { if (panel.open) load(); });
    return panel;
  }

  function improvementDisclosure() {
    const rows = el("div", { class: "memory-capsules" });
    const receipt = el("pre", { class: "sub", style: "white-space:pre-wrap;overflow:auto;max-height:480px", "aria-live": "polite" });
    const refresh = el("button", { class: "btn mini", type: "button" }, "REFRESH");
    const prev = el("button", { class: "btn mini", type: "button" }, "PREVIOUS"), next = el("button", { class: "btn mini", type: "button" }, "NEXT");
    let offset = 0;
    const panel = el("details", { class: "capsule-detail" }, el("summary", {}, "EVOLVE / IMPROVEMENT PROPOSALS"),
      el("div", { class: "sub" }, "Evolve proposals name the failing owner, evidence, intended improvement, validation and rollback. Applying one requires exact approval. A completed repair is unverified until you record its actual outcome. Core source changes require a separately authorized checkout task and restart."),
      el("div", { class: "action-row" }, refresh, prev, next), rows, receipt);
    const load = async () => {
      try {
        const result = await rpc("improvementAction", { action: "list", offset });
        prev.disabled = offset === 0; next.disabled = offset + 25 >= result.total;
        rows.replaceChildren(...result.records.map(record => {
          const proposal = record.proposal, actions = el("div", { class: "action-row" });
          const button = (label, callback) => { const node = el("button", { class: "btn mini", type: "button" }, label); node.addEventListener("click", async () => { node.disabled = true; try { await callback(); } catch (error) { notify(error.message, { tone: "error", title: "Evolve repair" }); } finally { node.disabled = false; } }); actions.appendChild(node); };
          button("INSPECT PLAN / RECEIPTS", async () => { receipt.textContent = JSON.stringify(await rpc("improvementAction", { action: "inspect", id: proposal.id }), null, 2); });
          if (proposal.action.kind === "source-development") button("COPY DEVELOPMENT BRIEF", async () => {
            const copied = await copyTextToClipboard(`Separate development task requiring your explicit authorization against a CLASP source checkout. Do not hot-patch the running application.\n${proposal.action.brief}\nAffected modules: ${proposal.affectedModules.join(", ")}\nExpected improvement: ${proposal.expectedCapabilityDelta}\nEvidence: ${proposal.evidenceRefs.join(", ")}\nValidation: ${proposal.validationStrategy}\nCompatibility: ${proposal.compatibility}\nRollback: ${proposal.rollback}\nCompile changes and use a controlled restart; record the resulting outcome against ${proposal.id}.`);
            if (!copied) throw new Error("clipboard write denied");
            notify("Development brief copied. Select the intended checkout before authorizing source changes.", { tone: "ok", title: "Evolve" });
          });
          if (record.state === "proposed") button(proposal.action.kind === "source-development" ? "MARK DEVELOPMENT REQUIRED" : "REVIEW & APPLY", async () => {
            const cancel = el("button", { class: "btn danger mini", type: "button" }, "CANCEL REPAIR");
            cancel.addEventListener("click", async () => { await rpc("improvementAction", { action: "cancel", id: proposal.id }); cancel.disabled = true; }); actions.appendChild(cancel);
            try { receipt.textContent = JSON.stringify(await rpc("improvementAction", { action: "apply", id: proposal.id, contentHash: proposal.contentHash }), null, 2); }
            finally { cancel.remove(); await load(); }
          });
          if (record.state === "running") button("CANCEL REPAIR", async () => { await rpc("improvementAction", { action: "cancel", id: proposal.id }); });
          if (["applied-unverified", "failed", "uncertain", "development-required"].includes(record.state)) {
            const note = el("textarea", { rows: "2", placeholder: "What happened when you tried the original task again?", "aria-label": "Observed improvement outcome" });
            const outcome = el("select", { "aria-label": "Observed outcome" }, el("option", { value: "unknown" }, "Not established"), el("option", { value: "helped" }, "Helped"), el("option", { value: "failed" }, "Did not help"));
            actions.append(note, outcome);
            button("RECORD OBSERVED OUTCOME", async () => { await rpc("improvementAction", { action: "outcome", id: proposal.id, outcome: outcome.value, note: note.value }); await load(); });
          }
          if (record.state !== "running" && record.state !== "dismissed") button("DISMISS", async () => { await rpc("improvementAction", { action: "dismiss", id: proposal.id }); await load(); });
          return el("div", { class: "memory-capsule" }, el("div", { class: "capsule-head" }, el("span", { class: "badge" }, record.state), el("strong", {}, proposal.title)),
            el("div", { class: "sub" }, proposal.expectedCapabilityDelta), el("div", { class: "capsule-proof" }, `${proposal.action.kind} · ${proposal.affectedModules.join(", ")} · ${record.outcomes.length} observed outcome(s)`), actions);
        }));
        if (!result.records.length) rows.appendChild(el("div", { class: "sub" }, "No improvement proposals. Use DIAGNOSE IN EVOLVE on an incident, or enable EVOLVE for a task."));
      } catch (error) { receipt.textContent = error.message; notify(error.message, { tone: "error", title: "Improvement store repair" }); }
    };
    refresh.addEventListener("click", load); prev.addEventListener("click", () => { offset = Math.max(0, offset - 25); load(); }); next.addEventListener("click", () => { offset += 25; load(); });
    panel.addEventListener("toggle", () => { if (panel.open) load(); });
    return panel;
  }

  async function renderMemory(host, ctx) {
    const listHost = el("div", { class: "memory-capsules" }, skeleton());
    const selectedIds = new Map();
    const sanitizeRecBanner = el("div", {
      class: "sub",
      style: "margin:0 0 10px;display:none",
    });
    const sanitizeSource = el("input", {
      type: "text",
      placeholder: "optional source path/URL for provenance integrity (PDF…)",
      "aria-label": "Integrity source path",
    });
    const sanitizeSelectedBtn = el("button", {
      class: "btn primary mini",
      type: "button",
      title: "Normalize safe provenance and report conflicts without changing semantic roles or links",
    }, "CHECK INTEGRITY");
    const reconcileLinksBtn = el("button", {
      class: "btn mini",
      type: "button",
      title:
        "Repair already-explicit project↔global links, remove stale graph wires, and audit B0–B3/E continuity. " +
        "Use holographic mapping or MAP ENDPOINTS to confirm new semantic relations.",
    }, "RECONCILE LINKS");
    const linkSelectedBtn = el("button", {
      class: "btn mini",
      type: "button",
      title:
        "Select one capsule to map any two of its bands, or two capsules to map any whole/layer endpoints across them.",
    }, "MAP ENDPOINTS");
    const relationPlaneOptions = [
      ["", "WHOLE CAPSULE"],
      ["B0", "B0 · CUE"],
      ["B1", "B1 · GRASP"],
      ["B2", "B2 · ENACT"],
      ["B3", "B3 · CALIBRATION"],
      ["E", "E · EXACT / EVIDENCE"],
    ];
    const fromBandSelect = el("select", {
      "aria-label": "Mapping source endpoint",
      title: "Choose the whole FROM capsule or any exact FROM layer",
    });
    const toBandSelect = el("select", {
      "aria-label": "Mapping target endpoint",
      title: "Choose the whole TO capsule or any exact TO layer",
    });
    for (const [value, label] of relationPlaneOptions) {
      fromBandSelect.appendChild(el("option", { value }, `FROM · ${label}`));
      toBandSelect.appendChild(el("option", { value }, `TO · ${label}`));
    }
    fromBandSelect.value = "";
    toBandSelect.value = "";
    const reindexMemoryBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Rebuild stale per-band B0–B3/E/metadata vectors with the selected embedding model; lexical retrieval stays available on failure",
    }, "REINDEX VECTORS");
    const autoMapMemoryBtn = el("button", {
      class: "btn mini",
      type: "button",
      title:
        "Index whole capsules and B0/B1/B2/B3/E separately, use embeddings only to nominate candidates, then let a fresh semantic judge accept or reject internal, same-scope, and project↔global relations",
    }, "FULL MAP / REPAIR");
    const mappingBackendState = el("div", { class: "sub", style: "margin:0 0 10px" },
      "Checking the application-wide embedding backend…");
    const refreshMappingBackendState = async () => {
      try {
        const [state, holography] = await Promise.all([
          rpc("embeddingModels"),
          rpc("memoryHolographyStatus", {}).catch(() => null),
        ]);
        const resolved = state?.resolved;
        const backend = resolved?.healthy
          ? `Embedding candidate backend: ${resolved.label} · ${resolved.ref?.source || "configured"}. A fresh semantic judge or your explicit statement still decides every edge.`
          : `Embedding candidates unavailable: ${state?.fallback || resolved?.reason || "no healthy backend"}. Manual mapping remains available; configure an embedding under SETUP → EMBEDDINGS.`;
        const mapState = holography?.state && holography.state !== "idle"
          ? ` Holography: ${holography.state}${holography.ref ? ` ${holography.ref.scope}:${holography.ref.id}` : ""}` +
            `${holography.queued ? ` · ${holography.queued} queued` : ""}` +
            `${holography.error ? ` · ${holography.error}` : ""}.`
          : "";
        mappingBackendState.textContent = backend + mapState;
      } catch (err) {
        mappingBackendState.textContent = `Embedding status unavailable: ${err.message || String(err)}. Manual mapping remains available.`;
      }
    };
    const coalitionBanner = el("div", {
      class: "sub",
      style: "margin:0 0 10px;display:none",
    });
    const selectSourceRelatedBtn = el("button", {
      class: "btn mini",
      type: "button",
      title:
        "Select every capsule tied to INTEGRITY SOURCE (same file hash / basename + explicit related graph)",
    }, "SELECT SOURCE");
    const selectAllPendingBtn = el("button", {
      class: "btn mini",
      type: "button",
    }, "SELECT PENDING");
    const clearSelectBtn = el("button", {
      class: "btn mini",
      type: "button",
    }, "CLEAR");
    const bulkApproveBtn = el("button", {
      class: "btn primary mini",
      type: "button",
      title: "APPROVE every selected capsule (quality gate still applies per card)",
    }, "APPROVE SELECTED");
    const bulkRejectBtn = el("button", {
      class: "btn danger mini",
      type: "button",
      title: "REJECT every selected capsule",
    }, "REJECT SELECTED");
    const bulkDeleteBtn = el("button", {
      class: "btn danger mini",
      type: "button",
      title: "Permanently DELETE every selected capsule",
    }, "DELETE SELECTED");
    const sanitizeOut = el("pre", { class: "out", style: "margin-top:8px;display:none" });
    const proposalsHost = el("div", { class: "memory-proposals" });
    const sanitizeProposalsBtn = el("button", {
      class: "btn mini",
      type: "button",
      title:
        "CLEAN UP only: remove promoted/rejected/duplicate review drafts AND collapse duplicate GLOBAL capsules. " +
        "Listing the queue never deletes — ALREADY ADDED drafts stay until you clean up.",
    }, "CLEAN UP");
    sanitizeProposalsBtn.addEventListener("click", async () => {
      try {
        const res = await rpc("memorySanitizeProposals");
        const n = (res.deletedIds || []).length;
        const g = (res.globalRemovedIds || []).length;
        const bits = [];
        if (n) bits.push(`${n} finished/duplicate draft(s)`);
        if (g) bits.push(`${g} duplicate global capsule(s)`);
        notify(
          bits.length
            ? `Cleaned ${bits.join(" · ")}; ${(res.keptIds || []).length} drafts still need review`
            : "Queue and global memory look clean",
          { tone: "ok", title: "Cleanup" },
        );
        await refresh();
      } catch (err) {
        notify(err.message, { tone: "error", title: "Cleanup failed" });
      }
    });
    const fieldOut = el("div", { class: "memory-field-output", hidden: true });
    const fieldText = el("pre", { class: "out", hidden: true, style: "margin-top:10px" });
    const queryInput = el("input", {
      type: "text", placeholder: "query the field — e.g. how do we run migrations",
      "aria-label": "Field query",
    });
    const serveBtn = el("button", { class: "btn primary", type: "button" }, "SERVE FIELD");

    const ingestPath = el("textarea", {
      rows: "6",
      placeholder: "Paste URLs, file/folder paths, attachment refs, or a topic — one or many lines",
      "aria-label": "Capsule ingest sources or topic",
    });
    const ingestGoal = el("input", {
      type: "text",
      placeholder: "goal (optional) — e.g. deployment runbook, design rules",
      "aria-label": "Ingest goal",
    });
    const ingestScope = el("select", { "aria-label": "Capsule memory scope" },
      el("option", { value: "project" }, "Project memory"),
      el("option", { value: "global" }, "Global memory"));
    const ingestBrowseFile = el("button", { class: "btn mini", type: "button" }, "FILE…");
    const ingestBrowseFolder = el("button", { class: "btn mini", type: "button" }, "FOLDER…");
    const ingestRunBtn = el("button", { class: "btn primary", type: "button" }, "START CAPSULE JOB");
    const ingestCancelBtn = el("button", {
      class: "btn danger",
      type: "button",
      disabled: true,
      title: "Pause the durable ingest job after its current safe boundary",
    }, "PAUSE");
    const ingestResumeBtn = el("button", { class: "btn", type: "button", disabled: true }, "RESUME");
    const ingestRetryBtn = el("button", { class: "btn", type: "button", disabled: true }, "RETRY GAP");
    const ingestAbortBtn = el("button", { class: "btn danger", type: "button", disabled: true, title: "Cancel this durable job; completed source records remain inspectable" }, "CANCEL JOB");
    const ingestEstimateBtn = el("button", { class: "btn", type: "button" }, "OPTIONAL ESTIMATE");
    const ingestEstimateOut = el("pre", {
      class: "sub",
      style: "margin:8px 0 0;white-space:pre-wrap;max-height:180px;overflow:auto",
    }, "Paste sources and start directly. Estimation is optional and runs without becoming a gate.");
    const ingestHint = el("p", { class: "sub", style: "margin:8px 0 0" },
      "One durable job owns discovery, extraction, coverage, semantic notebooks, grouping, reconstruction, repair, and pending proposals. Pending capsules never steer runs until approved.");
    const ingestSourceStatus = el("details", { class: "sub", style: "margin-top:8px" },
      el("summary", {}, "SOURCES, GROUPS & COVERAGE"));
    const ingestSourceRows = el("div", { class: "ingest-source-rows" }, "No active job.");
    const ingestSourcePrev = el("button", { class: "btn mini", type: "button", disabled: true }, "PREVIOUS");
    const ingestSourceNext = el("button", { class: "btn mini", type: "button", disabled: true }, "NEXT");
    const ingestPageLabel = el("span", { class: "sub", "aria-live": "polite" });
    const ingestGroupRows = el("div", { class: "ingest-source-rows" });
    const ingestGroupPrev = el("button", { class: "btn mini", type: "button", disabled: true }, "PREVIOUS GROUPS");
    const ingestGroupNext = el("button", { class: "btn mini", type: "button", disabled: true }, "NEXT GROUPS");
    const ingestInspection = el("details", { class: "ingest-source-inspection" }, el("summary", {}, "RETAINED SOURCE EVIDENCE"));
    const ingestInspectionText = el("pre", { class: "out", style: "max-height:420px;overflow:auto;white-space:pre-wrap" });
    const ingestSectionNext = el("button", { class: "btn mini", type: "button", disabled: true }, "NEXT SECTIONS");
    ingestInspection.append(ingestInspectionText, ingestSectionNext);
    ingestSourceStatus.append(ingestSourceRows, el("div", { class: "action-row" }, ingestSourcePrev, ingestSourceNext, ingestPageLabel),
      ingestGroupRows, el("div", { class: "action-row" }, ingestGroupPrev, ingestGroupNext), ingestInspection);
    const mediaDepsBanner = el("div", { class: "pillar-deps" },
      el("strong", {}, "Media deps"),
      el("span", { class: "sub" }, " Checking ffmpeg / whisper / yt-dlp…"));
    const goSetupFocus = (focus, label) => {
      const btn = el("button", {
        class: "btn mini",
        type: "button",
        title: label,
      }, label);
      btn.addEventListener("click", () => {
        try { sessionStorage.setItem("clasp.setup.focus", focus); } catch { /* ignore */ }
        if (typeof ctx.go === "function") ctx.go("setup");
      });
      return btn;
    };
    const refreshMediaDeps = async () => {
      try {
        const st = await rpc("getMediaToolchain");
        const missing = (st.tools || []).filter((t) => !t.found);
        const toolsOk = missing.length === 0;
        const visionOk = !!st.visionConfigured;
        const actions = [];
        if (!toolsOk) actions.push(goSetupFocus("media", "INSTALL TOOLS…"));
        if (!visionOk) actions.push(goSetupFocus("vision", "TURN ON IMAGE UNDERSTANDING…"));
        if (toolsOk && visionOk) {
          mediaDepsBanner.replaceChildren(
            el("strong", {}, "Ready for video & images"),
            el("span", { class: "sub" },
              " Helpers found. This model is set to understand images."));
          mediaDepsBanner.classList.add("ok");
          mediaDepsBanner.classList.remove("warn");
        } else {
          const bits = [];
          if (!toolsOk) bits.push(`missing tools: ${missing.map((t) => t.id).join(", ")}`);
        if (!visionOk) {
            const lv = st.llamaVision;
            if (lv && lv.status === "missing_mmproj") {
              bits.push(`local VL needs mmproj — ${lv.summary}`);
            } else if (lv && lv.status === "text_only") {
              bits.push(`local model is text-only (no mmproj) — ${lv.summary}`);
            } else if (lv && lv.status === "disabled") {
              bits.push(`vision projector disabled — ${lv.summary}`);
            } else {
              bits.push("images off — open Setup and turn on “This model can see images”, then Save");
            }
          }
          mediaDepsBanner.replaceChildren(
            el("strong", {}, toolsOk ? "Image understanding needed" : "Extra tools needed"),
            el("span", { class: "sub" }, ` ${bits.join(". ")}.`),
            el("div", { class: "pillar-deps-actions" }, ...actions));
          mediaDepsBanner.classList.add("warn");
          mediaDepsBanner.classList.remove("ok");
        }
      } catch (err) {
        mediaDepsBanner.replaceChildren(
          el("strong", {}, "Media tools"),
          el("span", { class: "sub" }, ` ${err.message}`),
          goSetupFocus("media", "OPEN SETUP…"));
        mediaDepsBanner.classList.add("warn");
      }
    };
    /** @type {{ source: string, estimatedTokens: number } | null} */
    let lastIngestEstimate = null;
    /** Cached from ~/.clasp/desktop.json — survives workdir changes. */
    let lastIngestDirMem = "";

    const baselinePillarStatus = el("p", { class: "sub" }, "Loading baseline…");
    const baselinePillarActions = el("div", { class: "action-row" });
    const refreshBaselinePillar = async () => {
      try {
        const state = await rpc("getState");
        const dir = state.baselineDir || "";
        const exists = !!state.baselineExists;
        baselinePillarStatus.replaceChildren(
          exists
            ? el("span", { class: "ok" }, "baseline set — ")
            : el("span", { class: "fail" }, "baseline not set — "),
          dir || "pick a quality/complexity corpus in SETUP",
          exists ? " · DISTILL STANDARD lives in SETUP (not ingest)" : "");
        const openSetup = el("button", { class: "btn mini", type: "button" }, "OPEN SETUP → BASELINE");
        openSetup.addEventListener("click", () => {
          try { sessionStorage.setItem("clasp.setup.focus", "baseline"); } catch { /* ignore */ }
          if (typeof ctx.go === "function") ctx.go("setup");
        });
        baselinePillarActions.replaceChildren(openSetup);
      } catch (err) {
        baselinePillarStatus.textContent = err.message;
      }
    };

    ingestBrowseFile.addEventListener("click", async () => {
      try {
        const res = await rpc("pickIngestSource", {
          mode: "file",
          // Empty field → global lastIngestDir (not the new workdir).
          hintPath: ingestPath.value.trim() || lastIngestDirMem || undefined,
        });
        if (res.cancelled || !res.path) return;
        ingestPath.value = res.path;
        lastIngestEstimate = null;
        ingestRunBtn.disabled = false;
        ingestEstimateOut.textContent = "Source selected. Start directly, or run an optional estimate.";
        void rpc("getIngestBrowseMemory", {}).then((mem) => {
          if (mem?.lastIngestDir) lastIngestDirMem = mem.lastIngestDir;
        }).catch(() => {});
      } catch (err) { notify(err.message, { tone: "error", title: "Pick file" }); }
    });
    ingestBrowseFolder.addEventListener("click", async () => {
      try {
        const res = await rpc("pickIngestSource", {
          mode: "folder",
          hintPath: ingestPath.value.trim() || lastIngestDirMem || undefined,
        });
        if (res.cancelled || !res.path) return;
        ingestPath.value = res.path;
        lastIngestEstimate = null;
        ingestRunBtn.disabled = false;
        ingestEstimateOut.textContent = "Source selected. Start directly, or run an optional estimate.";
        void rpc("getIngestBrowseMemory", {}).then((mem) => {
          if (mem?.lastIngestDir) lastIngestDirMem = mem.lastIngestDir;
        }).catch(() => {});
      } catch (err) { notify(err.message, { tone: "error", title: "Pick folder" }); }
    });
    ingestEstimateBtn.addEventListener("click", async () => {
      const source = ingestPath.value.trim();
      if (!source) {
        notify("Pick a file/folder or paste a path/URL first.", { tone: "warn", title: "Estimate" });
        return;
      }
      ingestEstimateBtn.disabled = true;
      ingestEstimateOut.textContent = "probing inventory / duration…";
      try {
        const est = await rpc("estimateIngestCost", { source });
        lastIngestEstimate = { source, estimatedTokens: est.estimatedTokens || 0 };
        const lines = (est.lines || [])
          .map((l) => `• ${l.label}: ~${Number(l.tokens).toLocaleString()} — ${l.detail}`)
          .join("\n");
        const warns = (est.warnings || []).length
          ? `\nWarnings:\n${est.warnings.map((w) => `• ${w}`).join("\n")}`
          : "";
        ingestEstimateOut.textContent =
          `${est.summary || ""}\n\n${lines || "(no lines)"}${warns}\n\n` +
          (est.suggestedIterations
            ? `Suggested STEPS for this source: ${est.suggestedIterations}` +
              (est.suggestedIterationsReason
                ? ` (${est.suggestedIterationsReason})`
                : "") +
              `\nSet RUN → More options → STEPS before DIGEST.\n\n`
            : "") +
          `Assumptions:\n${(est.assumptions || []).map((a) => `• ${a}`).join("\n")}`;
        if (est.suggestedIterations) {
          try {
            const cur = Number(localStorage.getItem("clasp.run.budget") || "60");
            if (!Number.isFinite(cur) || cur < est.suggestedIterations) {
              localStorage.setItem("clasp.run.budget", String(est.suggestedIterations));
            }
          } catch { /* ignore */ }
        }
        if (Array.isArray(est.orphans) && est.orphans.length) {
          ingestEstimateOut.textContent +=
            `\n\nORPHANS (processed, missing on disk): ${est.orphans.length} — see ORPHANS panel below.`;
        }
        ingestRunBtn.disabled = false;
        notify(est.summary || "estimate ready", { tone: "ok", title: "Token estimate" });
        if (typeof refreshOrphans === "function") refreshOrphans();
        if (!/^https?:\/\//i.test(source)) {
          void rpc("rememberIngestBrowse", { path: source }).catch(() => {});
        }
      } catch (err) {
        lastIngestEstimate = null;
        ingestRunBtn.disabled = false;
        ingestEstimateOut.textContent = `estimate failed: ${err.message}`;
        notify(err.message, { tone: "error", title: "Estimate failed" });
      } finally {
        ingestEstimateBtn.disabled = false;
      }
    });
    let activeIngestJobId = "";
    let ingestPoll = 0;
    let ingestSourceOffset = 0, ingestGroupOffset = 0, ingestRowsFingerprint = "", inspectedSourceId = "", nextSectionOffset = 0;
    const inspectSource = async (sourceId, offset = 0) => {
      ingestSectionNext.disabled = true;
      try {
        const result = await rpc("capsuleIngestInspect", { jobId: activeIngestJobId, sourceId, sectionOffset: offset, limit: 5 });
        inspectedSourceId = sourceId;
        nextSectionOffset = result.nextOffset;
        ingestInspectionText.textContent = JSON.stringify(result, null, 2);
        ingestInspection.open = true;
        ingestSectionNext.disabled = nextSectionOffset >= (result.canonical?.sectionCount || 0);
      } catch (error) { notify(error.message, { tone: "error", title: "Inspect source" }); }
    };
    ingestSectionNext.addEventListener("click", () => inspectSource(inspectedSourceId, nextSectionOffset));
    const renderIngestReceipt = (receipt) => {
      if (!receipt) return;
      if (receipt.jobId !== activeIngestJobId) { ingestSourceOffset = 0; ingestGroupOffset = 0; ingestRowsFingerprint = ""; }
      activeIngestJobId = receipt.jobId || activeIngestJobId;
      const totals = receipt.totals || {};
      ingestEstimateOut.textContent = [
        `Job ${receipt.jobId} · ${String(receipt.status || "").toUpperCase()} · phase ${receipt.phase || "?"}`,
        `${totals.finalized || 0}/${totals.all || 0} sources finalized · ${totals.queued || 0} queued · ${totals.unresolved || 0} unresolved · ${totals.failed || 0} failed`,
        `${totals.inventoried || 0} folders inventoried · ${totals.excluded || 0} explicitly excluded · ${totals.deferred || 0} awaiting a source adapter`,
        receipt.currentSource ? `Current: ${receipt.currentSource.source} (${receipt.currentSource.state})` : "",
        receipt.unresolvedGap ? `Gap: ${receipt.unresolvedGap}` : "",
        `Next: ${receipt.nextAction || "waiting"}`,
        receipt.proposalIds?.length ? `Pending proposals: ${receipt.proposalIds.join(", ")}` : "Pending proposals: none yet",
      ].filter(Boolean).join("\n");
      const rowsFingerprint = JSON.stringify([receipt.sources, receipt.groups]);
      if (rowsFingerprint !== ingestRowsFingerprint) {
        ingestRowsFingerprint = rowsFingerprint;
        ingestSourceRows.replaceChildren();
        for (const item of (receipt.sources || [])) {
          const inspect = el("button", { class: "btn mini", type: "button", title: `Inspect retained evidence for ${item.source}` }, "INSPECT");
          inspect.addEventListener("click", () => inspectSource(item.id));
          ingestSourceRows.appendChild(el("div", { class: "ingest-source-row" },
            el("div", {}, el("strong", {}, `${item.ordinal + 1} · ${String(item.state).toUpperCase()}`),
              el("div", { class: "sub" }, item.source), ...(item.gap ? [el("div", { class: "sub" }, `Gap: ${item.gap}`)] : [])), inspect));
        }
        ingestGroupRows.replaceChildren(...(receipt.groups || []).map(group => el("div", { class: "ingest-source-row" },
          el("div", {}, el("strong", {}, `${group.title} · ${String(group.status).toUpperCase()}`),
            el("div", { class: "sub" }, group.gaps?.join("\n") || (group.proposalIds?.length ? `Pending: ${group.proposalIds.join(", ")}` : "No pending proposal yet"))))));
      }
      const page = receipt.page || { sourceOffset: 0, groupOffset: 0, limit: 25, sourceTotal: totals.all || 0, groupTotal: receipt.groups?.length || 0 };
      ingestPageLabel.textContent = `Sources ${page.sourceTotal ? page.sourceOffset + 1 : 0}–${Math.min(page.sourceTotal, page.sourceOffset + page.limit)} / ${page.sourceTotal}`;
      ingestSourcePrev.disabled = page.sourceOffset === 0;
      ingestSourceNext.disabled = page.sourceOffset + page.limit >= page.sourceTotal;
      ingestGroupPrev.disabled = page.groupOffset === 0;
      ingestGroupNext.disabled = page.groupOffset + page.limit >= page.groupTotal;
      const running = receipt.status === "queued" || receipt.status === "running";
      ingestRunBtn.disabled = running;
      ingestCancelBtn.disabled = !running;
      ingestAbortBtn.disabled = !running;
      ingestResumeBtn.disabled = !["paused", "blocked", "failed"].includes(receipt.status);
      ingestRetryBtn.disabled = !["blocked", "failed"].includes(receipt.status);
    };
    let ingestPollError = "";
    const refreshIngestJob = async () => {
      try {
        const receipt = await rpc("capsuleIngestStatus", { ...(activeIngestJobId ? { jobId: activeIngestJobId } : {}),
          page: { sourceOffset: ingestSourceOffset, groupOffset: ingestGroupOffset, limit: 25 } });
        if (receipt) renderIngestReceipt(receipt);
        ingestPollError = "";
      } catch (error) {
        if (error.message !== ingestPollError) notify(error.message, { tone: "error", title: "Ingest status needs attention" });
        ingestPollError = error.message;
      }
    };
    ingestSourcePrev.addEventListener("click", () => { ingestSourceOffset = Math.max(0, ingestSourceOffset - 25); void refreshIngestJob(); });
    ingestSourceNext.addEventListener("click", () => { ingestSourceOffset += 25; void refreshIngestJob(); });
    ingestGroupPrev.addEventListener("click", () => { ingestGroupOffset = Math.max(0, ingestGroupOffset - 25); void refreshIngestJob(); });
    ingestGroupNext.addEventListener("click", () => { ingestGroupOffset += 25; void refreshIngestJob(); });
    ingestRunBtn.addEventListener("click", async () => {
      const source = ingestPath.value.trim();
      if (!source) {
        notify("Paste one or more sources, or enter a topic first.", { tone: "warn", title: "Capsule ingest" });
        return;
      }
      ingestRunBtn.disabled = true;
      try {
        const receipt = await rpc("capsuleIngestStart", { input: source, goal: ingestGoal.value.trim(), scope: ingestScope.value });
        renderIngestReceipt(receipt);
        notify(`Durable ingest job ${receipt.jobId} started`, { tone: "ok", title: "Capsule ingest" });
      } catch (err) {
        ingestRunBtn.disabled = false;
        notify(err.message, { tone: "error", title: "Ingest failed" });
      }
    });
    ingestCancelBtn.addEventListener("click", async () => {
      if (!activeIngestJobId) return;
      try { renderIngestReceipt(await rpc("capsuleIngestControl", { jobId: activeIngestJobId, action: "pause" })); }
      catch (err) { notify(err.message, { tone: "error", title: "Pause failed" }); }
    });
    ingestResumeBtn.addEventListener("click", async () => {
      if (!activeIngestJobId) return;
      try { renderIngestReceipt(await rpc("capsuleIngestControl", { jobId: activeIngestJobId, action: "resume" })); }
      catch (err) { notify(err.message, { tone: "error", title: "Resume failed" }); }
    });
    ingestRetryBtn.addEventListener("click", async () => {
      if (!activeIngestJobId) return;
      try { renderIngestReceipt(await rpc("capsuleIngestControl", { jobId: activeIngestJobId, action: "retry" })); }
      catch (err) { notify(err.message, { tone: "error", title: "Retry failed" }); }
    });
    ingestAbortBtn.addEventListener("click", async () => {
      if (!activeIngestJobId) return;
      try { renderIngestReceipt(await rpc("capsuleIngestControl", { jobId: activeIngestJobId, action: "cancel" })); }
      catch (err) { notify(err.message, { tone: "error", title: "Cancel failed" }); }
    });
    void refreshIngestJob();
    ingestPoll = window.setInterval(refreshIngestJob, 2000);
    ctx.onLeave(() => { if (ingestPoll) window.clearInterval(ingestPoll); });

    selectAllPendingBtn.addEventListener("click", async () => {
      try {
        const capsules = await rpc("memoryList");
        for (const c of capsules) {
          if ((c.status || "approved") === "pending") {
            selectedIds.set(capsuleSelectKey(c), {
              id: c.id,
              scope: c.scope || "project",
            });
          }
        }
        await refresh();
      } catch (err) {
        notify(err.message, { tone: "error", title: "Select failed" });
      }
    });
    selectSourceRelatedBtn.addEventListener("click", async () => {
      const sourcePath = sanitizeSource.value.trim();
      if (!sourcePath) {
        notify("Paste or set INTEGRITY SOURCE first (PDF path / URL).", {
          tone: "warn",
          title: "Select source",
        });
        return;
      }
      selectSourceRelatedBtn.disabled = true;
      try {
        const res = await rpc("memoryMatchSource", { sourcePath });
        if (!res.ok) throw new Error(res.error || "match failed");
        selectedIds.clear();
        const allCaps = await rpc("memoryList");
        const idSet = new Set(res.ids || []);
        for (const c of allCaps || []) {
          if (idSet.has(c.id)) {
            selectedIds.set(capsuleSelectKey(c), {
              id: c.id,
              scope: c.scope || "project",
            });
          }
        }
        await refresh();
        notify(
          res.count
            ? `Selected ${res.count} capsule(s) for this source`
            : "No capsules matched that source — check path or ingest hash",
          { tone: res.count ? "ok" : "warn", title: "Select source" },
        );
      } catch (err) {
        notify(err.message, { tone: "error", title: "Select source failed" });
      } finally {
        selectSourceRelatedBtn.disabled = false;
      }
    });
    clearSelectBtn.addEventListener("click", async () => {
      selectedIds.clear();
      await refresh();
    });

    const requireSelection = (title) => {
      const items = [...selectedIds.values()];
      if (!items.length) {
        notify("Select one or more capsules first.", { tone: "warn", title });
        return null;
      }
      return items;
    };

    bulkApproveBtn.addEventListener("click", async () => {
      const items = requireSelection("Approve selected");
      if (!items) return;
      bulkApproveBtn.disabled = true;
      let ok = 0;
      const fails = [];
      try {
        for (const { id, scope } of items) {
          try {
            const res = await rpc("memorySetStatus", { id, scope, status: "approved" });
            if (res?.ok) {ok += 1;selectedIds.delete(capsuleSelectKey({id,scope}));}
            else {
              fails.push(
                `${id}: ${(res.qualityIssues || []).slice(0, 2).join(" · ") || res.probeDetail || res.error || "quality gate"}`,
              );
            }
          } catch (err) {
            fails.push(`${id}: ${err.message || err}`);
          }
        }
        await refresh();
        notify(
          fails.length
            ? `Approved ${ok}/${items.length} — ${fails.length} still selected for review`
            : `Approved ${ok} capsule(s)`,
          { tone: fails.length ? "warn" : "ok", title: "Bulk approve" },
        );
        if (fails.length) {
          sanitizeOut.style.display = "";
          sanitizeOut.textContent = ["Bulk approve failures:", ...fails.slice(0, 12)].join("\n");
        }
      } finally {
        bulkApproveBtn.disabled = false;
      }
    });

    bulkRejectBtn.addEventListener("click", async () => {
      const items = requireSelection("Reject selected");
      if (!items) return;
      if (!window.confirm(`Reject ${items.length} selected capsule(s)?`)) return;
      bulkRejectBtn.disabled = true;
      let ok = 0;
      try {
        for (const { id, scope } of items) {
          try {
            const res = await rpc("memorySetStatus", { id, scope, status: "rejected" });
            if (res?.ok !== false) ok += 1;
          } catch {
            /* continue */
          }
        }
        selectedIds.clear();
        await refresh();
        notify(`Rejected ${ok} capsule(s)`, { tone: "warn", title: "Bulk reject" });
      } finally {
        bulkRejectBtn.disabled = false;
      }
    });

    bulkDeleteBtn.addEventListener("click", async () => {
      const items = requireSelection("Delete selected");
      if (!items) return;
      if (
        !window.confirm(
          `Permanently DELETE ${items.length} selected capsule(s)? This cannot be undone.`,
        )
      ) {
        return;
      }
      bulkDeleteBtn.disabled = true;
      let ok = 0;
      try {
        for (const { id, scope } of items) {
          try {
            const res = await rpc("memoryDelete", { id, scope });
            if (res?.ok) {
              ok += 1;
              selectedIds.delete(`${scope}:${id}`);
            }
          } catch {
            /* continue */
          }
        }
        selectedIds.clear();
        await refresh();
        notify(`Deleted ${ok} capsule(s)`, { tone: "warn", title: "Bulk delete" });
      } finally {
        bulkDeleteBtn.disabled = false;
      }
    });

    sanitizeSelectedBtn.addEventListener("click", async () => {
      const items = [...selectedIds.values()];
      const ids = items.map((x) => x.id);
      if (!ids.length) {
        notify("Select one or more capsules first (or SELECT PENDING).", {
          tone: "warn",
          title: "Integrity check",
        });
        return;
      }
      sanitizeSelectedBtn.disabled = true;
      try {
        const res = await rpc("memorySanitizeCapsules", {
          ids,
          sourcePath: sanitizeSource.value.trim() || undefined,
          apply: true,
        });
        if (!res.ok && res.error) throw new Error(res.error);
        const unresolved = (res.needsRedistillIds || []).length;
        sanitizeOut.style.display = "";
        sanitizeOut.textContent = [
          res.summary,
          unresolved ? `needs reconstruction review: ${unresolved}` : null,
          ...(res.nextActions || []).map((a) => `NEXT: ${a}`),
          ...(res.issues || []).slice(0, 20).map(
            (i) => `${i.severity}: ${i.title || i.id} — ${i.code}: ${i.message}`,
          ),
        ]
          .filter(Boolean)
          .join("\n");
        notify(res.summary || "Integrity checked", {
          tone: unresolved ? "warn" : "ok",
          title: "Integrity check",
        });
        await refresh();
      } catch (err) {
        notify(err.message, { tone: "error", title: "Integrity check failed" });
      } finally {
        sanitizeSelectedBtn.disabled = false;
      }
    });

    reconcileLinksBtn.addEventListener("click", async () => {
      reconcileLinksBtn.disabled = true;
      try {
        const res = await rpc("memoryReconcileCoalitions", { apply: true });
        const semantic = (res.issues || []).filter((issue) => issue.code === "missing-band-edge");
        const conflicts = (res.issues || []).filter((issue) => issue.code !== "missing-band-edge");
        sanitizeOut.style.display = "";
        sanitizeOut.textContent = [
          `scanned project=${res.projectScanned || 0} · global=${res.globalScanned || 0}`,
          `cross-scope coalitions=${res.linksResolved || 0} · links added=${res.linksAdded || 0}`,
          `stale wires removed=${res.staleLinksRemoved || 0} · invalid band edges removed=${res.invalidBandEdgesRemoved || 0}`,
          semantic.length
            ? `${semantic.length} semantic band relation(s) require capsule reconstruction; none were invented mechanically`
            : "band-edge continuity is structurally sound",
          ...conflicts.slice(0, 10).map((issue) => `${issue.code}: ${issue.capsuleId} — ${issue.message}`),
          ...semantic.slice(0, 10).map((issue) => `band: ${issue.capsuleId} — ${issue.message}`),
        ].join("\n");
        notify(
          conflicts.length
            ? `Reconciled links with ${conflicts.length} unresolved conflict(s)`
            : `Reconciled ${res.linksResolved || 0} project/global coalition(s)`,
          { tone: conflicts.length ? "warn" : "ok", title: "Capsule links" },
        );
        await refresh();
      } catch (err) {
        notify(err.message, { tone: "error", title: "Link reconcile failed" });
      } finally {
        reconcileLinksBtn.disabled = false;
      }
    });

    reindexMemoryBtn.addEventListener("click", async () => {
      reindexMemoryBtn.disabled = true;
      try {
        const res = await rpc("memoryReindex");
        sanitizeOut.style.display = "";
        sanitizeOut.textContent = res?.ok
          ? `reindexed ${res.indexed || 0} approved capsule(s) · ${res.vectors || 0} vector plane(s)\nplanes=${(res.planes || []).join(", ")}\nprovider=${res.provider}\nfingerprint=${res.fingerprint}`
          : `${res?.fallback || "semantic reindex unavailable"}${res?.error ? `\n${res.error}` : ""}`;
        notify(res?.ok ? `Reindexed ${res.indexed || 0} capsule(s)` : "Embedding reindex degraded to lexical retrieval", {
          tone: res?.ok ? "ok" : "warn",
          title: "Memory vectors",
        });
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Memory reindex" });
      } finally {
        reindexMemoryBtn.disabled = false;
      }
    });

    autoMapMemoryBtn.addEventListener("click", async () => {
      autoMapMemoryBtn.disabled = true;
      sanitizeOut.style.display = "";
      sanitizeOut.textContent = "Indexing whole capsules and bands, then semantically judging candidate wires…";
      try {
        const res = await rpc("memoryAutoMapHolography");
        if (!res?.ok) throw new Error(res?.error || "holographic mapping unavailable");
        sanitizeOut.textContent = [
          `indexed capsules=${res.indexedCapsules || 0} · vectors=${res.indexedVectors || 0}`,
          `semantic candidates judged=${res.judgedCandidates || 0}`,
          `internal band edges accepted=${res.internalAccepted || 0}`,
          `same-scope capsule/layer relations accepted=${res.sameScopeAccepted || 0}`,
          `project↔global whole/layer relations accepted=${res.crossScopeAccepted || 0}`,
          `internal candidate breadth=${res.internalCandidateLimitPerCapsule || 0} strongest band pairs per capsule`,
          `candidate breadth=${res.candidateLimitPerSourcePlane || 0} strongest endpoints per source plane (ordering only; no cosine acceptance threshold)`,
          ...(res.errors || []).slice(0, 20).map((error) => `degraded: ${error}`),
        ].join("\n");
        notify(
          `Mapped ${(res.internalAccepted || 0) + (res.crossCapsuleAccepted || 0)} semantic wire(s)`,
          { tone: (res.errors || []).length ? "warn" : "ok", title: "Holographic memory" },
        );
        await refresh();
      } catch (err) {
        sanitizeOut.textContent = `Holographic mapping degraded: ${err.message || String(err)}`;
        notify(err.message || String(err), { tone: "error", title: "Holographic mapping" });
      } finally {
        autoMapMemoryBtn.disabled = false;
      }
    });

    linkSelectedBtn.addEventListener("click", async () => {
      const items = [...selectedIds.values()];
      if (items.length < 1 || items.length > 2) {
        notify("Select one approved capsule for an internal layer edge, or two for a cross-capsule endpoint relation.", {
          tone: "warn",
          title: "Map endpoints",
        });
        return;
      }
      const fromBand = fromBandSelect.value || undefined;
      const toBand = toBandSelect.value || undefined;
      if (items.length === 1) {
        if (!fromBand || !toBand) {
          notify("Choose two exact layers for an internal map; whole→whole would only point back to the same capsule.", {
            tone: "warn",
            title: "Map endpoints",
          });
          return;
        }
        if (fromBand === toBand) {
          notify("Choose two different layers.", { tone: "warn", title: "Map endpoints" });
          return;
        }
        const selected = items[0];
        linkSelectedBtn.disabled = true;
        try {
          const proposal = await rpc("memoryProposeBandEdge", {
            id: selected.id,
            scope: selected.scope,
            fromBand,
            toBand,
          }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
          const recommended = proposal?.ok ? String(proposal.relation || "explains") : "explains";
          const relation = await choiceDialog({
            title: "MAP CAPSULE LAYERS",
            message: proposal?.ok
              ? `${fromBand} ${recommended} ${toBand}` +
                `${Number.isFinite(proposal.similarity) ? `\nEmbedding candidate similarity: ${Number(proposal.similarity).toFixed(4)} (${proposal.embeddingProvider || "configured backend"})` : ""}` +
                `\n\n${proposal.statement}\n\nConfirm or choose the correct semantic edge.`
              : `${proposal?.error || "Semantic proposal unavailable."}\n\nChoose the edge manually; embedding similarity alone never creates meaning.`,
            options: [
              { id: recommended, label: `${recommended.toUpperCase()} (PROPOSED)`, primary: true },
              ...["activates", "explains", "executes", "recovers", "grounds", "constrains"]
                .filter((id) => id !== recommended)
                .map((id) => ({ id, label: id.toUpperCase() })),
            ],
          });
          if (!relation) return;
          const statement = relation === recommended && proposal?.statement
            ? proposal.statement
            : await textInputDialog({
                title: "Describe the layer relation",
                message:
                  "State how the first layer activates, explains, executes, recovers, grounds, or constrains the second. " +
                  "The statement is semantic evidence; embedding similarity is candidate ordering only.",
                initial: proposal?.statement || "",
                placeholder: `${fromBand} ${relation} ${toBand} because…`,
                confirmLabel: "SAVE LAYER EDGE",
              });
          if (!statement) return;
          const result = await rpc("memoryLinkBandEdge", {
            id: selected.id,
            scope: selected.scope,
            fromBand,
            toBand,
            relation,
            statement,
            evidenceRefs: [
              `${selected.scope}:${selected.id}#${fromBand}`,
              `${selected.scope}:${selected.id}#${toBand}`,
              ...(proposal?.embeddingFingerprint && Number.isFinite(proposal?.similarity)
                ? [`embedding:${proposal.embeddingFingerprint}:${Number(proposal.similarity).toFixed(6)}`]
                : []),
            ],
            ...(proposal?.embeddingFingerprint && proposal?.embeddingProvider && Number.isFinite(proposal?.similarity)
              ? { embeddingReceipt: { providerId: proposal.embeddingProvider, fingerprint: proposal.embeddingFingerprint, similarity: Number(proposal.similarity) } }
              : {}),
            reconstructionRationale: statement,
          });
          if (!result?.ok) throw new Error(result?.error || "layer edge could not be saved");
          sanitizeOut.style.display = "";
          sanitizeOut.textContent = `accepted ${selected.scope}:${selected.id} · ${fromBand} ${relation} ${toBand}\n${statement}`;
          notify(`Mapped ${fromBand} ${relation} ${toBand}`, { tone: "ok", title: "Capsule layers" });
          await refresh();
        } catch (err) {
          notify(err.message || String(err), { tone: "error", title: "Layer mapping failed" });
        } finally {
          linkSelectedBtn.disabled = false;
        }
        return;
      }
      linkSelectedBtn.disabled = true;
      try {
        // Cross-scope receipts must be project-owned. Same-scope mapping keeps
        // checkbox selection order as the directed FROM→TO order.
        const ordered = items[0].scope === "global" && items[1].scope === "project"
          ? [items[1], items[0]]
          : items;
        const from = { scope: ordered[0].scope, id: ordered[0].id, ...(fromBand ? { band: fromBand } : {}) };
        const to = { scope: ordered[1].scope, id: ordered[1].id, ...(toBand ? { band: toBand } : {}) };
        const proposal = await rpc("memoryProposeCapsuleRelation", { from, to }).catch(
          (err) => ({ ok: false, error: err?.message || String(err) }),
        );
        const recommended = proposal?.ok ? String(proposal.relation || "complementary") : "complementary";
        const relation = await choiceDialog({
          title: "MAP CAPSULE MEANING",
          message: proposal?.ok
            ? `Fresh semantic-judge proposal: ${from.scope}:${from.id}${from.band ? `#${from.band}` : ""} ${recommended} ${to.scope}:${to.id}${to.band ? `#${to.band}` : ""}` +
              `${Number.isFinite(proposal.similarity) ? `\nEmbedding candidate similarity: ${Number(proposal.similarity).toFixed(4)} (${proposal.embeddingProvider || "configured backend"})` : ""}` +
              `\n\n${proposal.statement}\n\nConfirm or choose the correct directed relationship.`
            : `${proposal?.error || "Semantic proposal unavailable."}\n\nChoose the relationship manually. No semantic edge is accepted until you confirm here.`,
          options: [
            { id: recommended, label: `${recommended.toUpperCase()} (PROPOSED)`, primary: true },
            ...["same", "complementary", "conflicting", "specializes", "implements", "constrains"]
              .filter((id) => id !== recommended)
              .map((id) => ({ id, label: id.toUpperCase() })),
          ],
        });
        if (!relation) return;
        const statement = relation === recommended && proposal?.statement
          ? proposal.statement
          : await textInputDialog({
              title: "Describe the capsule relation",
              message:
                "State the exact shared, complementary, conflicting, specializing, implementing, or constraining meaning. " +
                "This user-owned statement is stored with the evidence receipt; similarity alone is never accepted as meaning.",
              initial: proposal?.statement || "",
              placeholder: `${from.scope}:${from.id} ${relation} ${to.scope}:${to.id} because…`,
              confirmLabel: "SAVE RELATION",
            });
        if (!statement) return;
        const res = await rpc("memoryLinkCapsuleRelation", {
          from,
          to,
          relation,
          statement,
          evidenceRefs: [
            `${from.scope}:${from.id}${from.band ? `#${from.band}` : ""}`,
            `${to.scope}:${to.id}${to.band ? `#${to.band}` : ""}`,
            ...(proposal?.embeddingFingerprint && Number.isFinite(proposal?.similarity)
              ? [`embedding:${proposal.embeddingFingerprint}:${Number(proposal.similarity).toFixed(6)}`]
              : []),
          ],
          reconstructionRationale: statement,
        });
        if (!res?.ok) {
          throw new Error(res?.error || "capsule relation could not be accepted");
        }
        sanitizeOut.style.display = "";
        sanitizeOut.textContent =
          `accepted ${res.relation || relation} relation\n` +
          `from=${from.scope}:${from.id}${from.band ? `#${from.band}` : ""}\nto=${to.scope}:${to.id}${to.band ? `#${to.band}` : ""}\n` +
          "The owning side stores the typed receipt, hashes, evidence IDs, provenance, and confirmation; reciprocal display is projected without contaminating global memory.";
        notify(`Mapped selected capsules as ${res.relation || relation}`, {
          tone: "ok",
          title: "Capsule links",
        });
        await refresh();
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Link capsules failed" });
      } finally {
        linkSelectedBtn.disabled = false;
      }
    });

    const refresh = async () => {
      try {
        await refreshMappingBackendState();
        const capsules = await rpc("memoryList");
        capsules.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        // Drop selections that no longer exist.
        for (const [key, sel] of [...selectedIds.entries()]) {
          if (
            !capsules.some(
              (c) => c.id === sel.id && (c.scope || "project") === sel.scope,
            )
          ) {
            selectedIds.delete(key);
          }
        }
        setChildren(listHost,
          capsules.length
            ? capsules.map((c) => capsuleCard(c, refresh, selectedIds))
            : el("div", { class: "empty" },
              "no capsules yet — use ② GRASP INGEST below (any folder/file/URL), or ask a RUN to ingest. Then APPROVE. Baseline is separate (SETUP)."));
        try {
          const rec = await rpc("ingestSanitizeRecommendation", {});
          if (rec?.recommend) {
            sanitizeRecBanner.style.display = "";
            sanitizeRecBanner.textContent =
              `Recommended: CHECK INTEGRITY — ${rec.reason}` +
              (rec.totalChunks
                ? ` · coverage ${rec.nextIndex ?? 0}/${rec.totalChunks}${rec.done ? " COMPLETE" : " incomplete"}`
                : "") +
              `. Mode=${rec.mode} (SETUP → ingest integrity).`;
          } else {
            sanitizeRecBanner.style.display = "none";
            sanitizeRecBanner.textContent = "";
          }
        } catch {
          sanitizeRecBanner.style.display = "none";
        }
        try {
          const graph = await rpc("memoryCoalitionStatus", {});
          const semantic = (graph.issues || []).filter((issue) => issue.code === "missing-band-edge").length;
          const conflicts = (graph.issues || []).length - semantic;
          coalitionBanner.style.display = "";
          coalitionBanner.textContent =
            `Holographic graph: ${graph.linksResolved || 0} project↔global coalition(s)` +
            ` · ${graph.staleLinksRemoved || 0} stale wire(s) repaired` +
            (conflicts ? ` · ${conflicts} unresolved parent conflict(s)` : "") +
            (semantic ? ` · ${semantic} capsule band relation(s) need reconstruction` : " · band edges structurally sound");
        } catch {
          coalitionBanner.style.display = "none";
        }
        if (!sanitizeSource.value.trim()) {
          try {
            const mem = await rpc("getIngestBrowseMemory", {});
            if (mem?.lastIngestSource) sanitizeSource.value = mem.lastIngestSource;
          } catch { /* optional */ }
        }
        const proposals = await rpc("memoryListProposals");
        const proposalKind = (p) => {
          const label = String(p.sourceLabel || "");
          if (/^run-compaction:/i.test(label)) return "run-summary";
          if (/\.pdf($|\?)/i.test(label) || /pdf/i.test(label)) return "pdf-ingest";
          if (/^https?:\/\//i.test(label)) return "url-ingest";
          return "ingest";
        };
        const proposalRank = (p) => {
          const kind = proposalKind(p);
          if (p.status === "open" && kind === "pdf-ingest") return 0;
          if (p.status === "open" && kind === "url-ingest") return 1;
          if (p.status === "open" && kind === "ingest") return 2;
          if (p.status === "open" && kind === "run-summary") return 4;
          return 3;
        };
        const sortedProposals = [...proposals].sort((a, b) => {
          const rd = proposalRank(a) - proposalRank(b);
          if (rd !== 0) return rd;
          return (b.createdAt || 0) - (a.createdAt || 0);
        });
        const proposalTitle = (p) => {
          const kind = proposalKind(p);
          const label = String(p.sourceLabel || p.id || "");
          if (kind === "run-summary") {
            const run = label.replace(/^run-compaction:/i, "").slice(0, 18);
            return `Run auto-summary (${run}…)`;
          }
          const base = label.replace(/^.*[/\\]/, "").slice(0, 72);
          if (kind === "pdf-ingest") return `PDF digest: ${base || "document"}`;
          if (kind === "url-ingest") return `Web digest: ${base || label.slice(0, 48)}`;
          return `Ingest draft: ${base || label.slice(0, 48)}`;
        };
        const proposalBlurb = (p) => {
          const kind = proposalKind(p);
          if (kind === "run-summary") {
            return "Legacy run-compaction draft from an older CLASP build. Current runs keep compaction continuity session-scoped; discard this unless you deliberately want to review and import it.";
          }
          return p.goal || "Draft memory cards from a source you ingested. Not active until you add them, then APPROVE each capsule.";
        };
        setChildren(proposalsHost,
          sortedProposals.length
            ? sortedProposals.map((p) => {
                const kept = p.kept || [];
                const discarded = p.discarded || [];
                const isOpen = p.status === "open";
                const isLegacyRunSummary = /^run-compaction:/i.test(String(p.sourceLabel || ""));
                const missingItemReceipts = kept.filter((item) => !item.reconstructionReceipt).length;
                const coalitionValidated = p.coalitionReceipt?.status === "validated";
                const promotable = isOpen && !isLegacyRunSummary && coalitionValidated && missingItemReceipts === 0;
                const validationDetail = isLegacyRunSummary
                  ? "Legacy run summaries stay history-only. Re-ingest the actual source to create reconstructive memory."
                  : !coalitionValidated
                    ? `Coalition reconstruction needs repair${p.coalitionReceipt?.rationale ? `: ${p.coalitionReceipt.rationale}` : ". Re-run the ingest proposal from its retained source handle."}`
                    : missingItemReceipts
                      ? `${missingItemReceipts} capsule-only reconstruction receipt(s) missing; repair those exact drafts first.`
                      : "Fresh capsule-only and coalition reconstruction passed.";
                const promote = el("button", {
                  class: "btn primary", type: "button",
                  disabled: !promotable,
                  title: promotable
                    ? "Create pending capsules from the kept drafts — then APPROVE each in CAPSULES above"
                    : isOpen ? validationDetail : "Already added to memory (or discarded)",
                }, isOpen ? (promotable ? "ADD TO MEMORY" : "NEEDS REPAIR") : p.status === "promoted" ? "ALREADY ADDED" : "DISCARDED");
                promote.addEventListener("click", async () => {
                  try {
                    const res = await rpc("memoryPromoteProposal", { id: p.id });
                    if (!res.ok) throw new Error((res.errors || []).join("; ") || "promote failed");
                    notify(
                      `Added ${res.ids.length} pending capsule(s) — open CAPSULES above and APPROVE to steer runs`,
                      { tone: "ok", title: "Added to memory" },
                    );
                    refresh();
                  } catch (err) {
                    notify(err.message, { tone: "error", title: "Add failed" });
                  }
                });
                const del = el("button", {
                  class: "btn danger mini",
                  type: "button",
                  title: "Throw away this draft (does not delete capsules already in CAPSULES)",
                }, "DISCARD");
                del.addEventListener("click", async () => {
                  try {
                    const res = await rpc("memoryDeleteProposal", { id: p.id });
                    if (!res.ok) throw new Error(res.error || "delete failed");
                    notify("Draft discarded", { tone: "ok", title: "Review queue" });
                    refresh();
                  } catch (err) {
                    notify(err.message, { tone: "error", title: "Discard failed" });
                  }
                });
                const keptListHost = el("div", { style: "margin-top:8px" });
                const renderKeptList = (expanded) => {
                  const showAll = expanded || kept.length <= 4;
                  const visible = showAll ? kept : kept.slice(0, 4);
                  const rows = visible.map((k) =>
                    el("div", { class: "sub", style: "margin-top:2px" },
                      `• [${k.kind || "memory"}] ${k.title || "(untitled)"}`, reconstructionDisclosure(k.reconstructionReceipt)));
                  if (!showAll && kept.length > 4) {
                    const moreBtn = el("button", {
                      class: "btn mini",
                      type: "button",
                      style: "margin-top:4px;padding:2px 8px;font-size:11px",
                      title: "Show every kept draft title (nothing hidden)",
                    }, `• …and ${kept.length - 4} more — SHOW ALL`);
                    moreBtn.addEventListener("click", () => renderKeptList(true));
                    rows.push(moreBtn);
                  } else if (showAll && kept.length > 4) {
                    const lessBtn = el("button", {
                      class: "btn mini",
                      type: "button",
                      style: "margin-top:4px;padding:2px 8px;font-size:11px",
                      title: "Collapse kept list",
                    }, "SHOW LESS");
                    lessBtn.addEventListener("click", () => renderKeptList(false));
                    rows.push(lessBtn);
                  }
                  keptListHost.replaceChildren(
                    el("div", { class: "k", style: "font-size:11px" }, "Would become"),
                    ...rows,
                  );
                };
                if (kept.length) renderKeptList(false);
                return el("div", { class: "memory-capsule" },
                  el("div", { class: "capsule-head" },
                    el("span", { class: `badge status-${p.status}` },
                      isOpen ? "needs review" : p.status),
                    el("span", { class: "badge" }, proposalKind(p)),
                    el("strong", {}, proposalTitle(p)),
                    el("span", { class: "sub" },
                      `${kept.length} card${kept.length === 1 ? "" : "s"} ready` +
                      (discarded.length ? ` · ${discarded.length} skipped` : ""))),
                  el("div", { class: "sub", style: "margin-top:6px" }, proposalBlurb(p)),
                  isOpen ? el("div", {
                    class: "sub",
                    style: `margin-top:6px;color:${promotable ? "var(--lime, #9cff00)" : "var(--amber, #d28b00)"}`,
                  }, validationDetail) : null,
                  kept.length ? keptListHost : null,
                  el("div", { class: "action-row", style: "margin-top:8px" }, promote, del));
              })
            : el("div", { class: "empty" },
              "No drafts waiting. After you digest a PDF/folder (or a long run fills context), review cards show up here."));
        sanitizeProposalsBtn.disabled = !proposals.length;
      } catch (err) {
        setChildren(listHost, el("div", { class: "empty" }, `failed to load: ${err.message}`));
      }
    };

    const serve = async () => {
      const query = queryInput.value.trim();
      if (!query) return;
      serveBtn.disabled = true;
      try {
        const field = await rpc("memoryField", { query });
        fieldOut.hidden = false;
        const pendingHits = field.pendingHits || [];
        const servedNodes = field.served || [];
        const parts = [
          el("div", { class: "sub", style: "margin-bottom:8px" },
            `serve intent: ${field.serveIntent || "?"} · approved-only peel` +
            ` · store ${field.approvedTotal ?? 0} approved / ${field.pendingTotal ?? 0} pending`),
        ];
        if (servedNodes.length) {
          parts.push(
            ...servedNodes.map((n) => el("div", { class: "field-node" },
              el("span", { class: "badge" }, n.serveIntent || `L${n.depth}`),
              el("strong", {}, n.title || n.id),
              el("span", { class: "row" },
                el("span", { class: "sub" },
                  `${(n.facets || []).join("+") || `depth ${n.depth}`} · sal ${n.salience}`),
                n.pulled ? el("span", { class: "tag" }, "pulled") : null))));
        } else if (pendingHits.length) {
          parts.push(
            el("div", { class: "empty", style: "margin-bottom:8px" },
              `No APPROVED matches — but ${pendingHits.length} PENDING card(s) would hit. ` +
              `APPROVE them under CAPSULES above (serve never peels drafts).`),
            ...pendingHits.map((h) =>
              el("div", { class: "field-node" },
                el("span", { class: "badge status-pending" }, "pending"),
                el("strong", {}, h.title || h.id),
                el("span", { class: "sub" }, `sal ${h.sal}`))));
        } else if ((field.pendingTotal || 0) > 0) {
          parts.push(
            el("div", { class: "empty" },
              `Nothing matched “${query}”. You have ${field.pendingTotal} pending capsule(s) ` +
              `and ${field.approvedTotal || 0} approved — try another query, fix typos, or APPROVE cards first.`));
        } else if ((field.approvedTotal || 0) === 0) {
          parts.push(
            el("div", { class: "empty" },
              "No capsules in memory yet — ingest, ADD TO MEMORY, then APPROVE."));
        } else {
          parts.push(
            el("div", { class: "empty" },
              `Nothing relevant among ${field.approvedTotal} approved capsule(s) for “${query}”.`));
        }
        fieldOut.replaceChildren(...parts);
        fieldText.hidden = !field.text;
        fieldText.textContent = field.text || "";
      } catch (err) {
        notify(err.message, { tone: "error", title: "Field serve failed" });
      } finally {
        serveBtn.disabled = false;
      }
    };
    const orphansHost = el("div", {}, el("div", { class: "empty" }, "no orphans"));
    const refreshOrphans = async () => {
      try {
        const orphans = await rpc("listProcessedOrphans", {
          kind: "all",
          corpusRoot: ingestPath.value.trim() || undefined,
        });
        if (!orphans.length) {
          setChildren(orphansHost, el("div", { class: "empty" },
            "no orphans — missing digested/benchmarked files would appear here"));
          return;
        }
        setChildren(orphansHost, orphans.map((o) => {
          const key = o.key;
          const removeBtn = el("button", { class: "btn mini", type: "button" }, "REMOVE");
          const keepOnceBtn = el("button", { class: "btn mini", type: "button" }, "KEEP ONCE");
          const rememberBtn = el("button", { class: "btn mini primary", type: "button" }, "REMEMBER KEEP");
          const run = async (action) => {
            try {
              const res = await rpc("resolveProcessedOrphans", {
                decisions: [{ key, action }],
              });
              notify(
                action === "remember_keep"
                  ? "remembered — will not ask again for this item"
                  : action === "remove"
                    ? `removed (${(res.deletedCapsules || []).length} capsules)`
                    : "kept for now",
                { tone: "ok", title: "Orphan" },
              );
              await refreshOrphans();
              await refresh();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Orphan resolve failed" });
            }
          };
          removeBtn.addEventListener("click", () => run("remove"));
          keepOnceBtn.addEventListener("click", () => run("keep_once"));
          rememberBtn.addEventListener("click", () => run("remember_keep"));
          return el("div", { class: "memory-capsule" },
            el("div", { class: "capsule-head" },
              el("span", { class: "badge" }, o.entry?.kind || "?"),
              el("strong", {}, o.entry?.relPath || o.entry?.sourcePath || key)),
            el("div", { class: "sub" },
              `missing on disk` +
              (o.linkedCapsuleIds?.length ? ` · capsules ${o.linkedCapsuleIds.length}` : "") +
              (o.linkedSkillNames?.length ? ` · skills ${o.linkedSkillNames.join(", ")}` : "")),
            el("div", { class: "action-row", style: "margin-top:8px" },
              removeBtn, keepOnceBtn, rememberBtn));
        }));
      } catch (err) {
        setChildren(orphansHost, el("div", { class: "empty" }, `orphan scan failed: ${err.message}`));
      }
    };

    serveBtn.addEventListener("click", serve);
    queryInput.addEventListener("keydown", (e) => { if (e.key === "Enter") serve(); });

    host.replaceChildren(surface(
      screenHeading("MEMORY // TWO CORE PATHS", "Benchmark bar ≠ capsule field.",
        "CLASP has two vital, separate systems: (1) BASELINE BENCHMARK — quality/complexity corpus → DISTILL STANDARD. (2) GRASP INGEST — any notes/apps/URLs/media → pending capsules you approve. Do not mix them.",
        null, "memory"),
      incidentDisclosure(ctx),
      improvementDisclosure(),
      el("div", { id: "run-grid" },
        el("div", { class: "framework-pillars" },
          el("div", { class: "pillar-card pillar-baseline" },
            el("div", { class: "pillar-kicker" }, "① CORE — QUALITY BAR"),
            el("h3", { class: "pillar-title" }, "Baseline benchmarking"),
            el("p", { class: "pillar-body" },
              "A messy reference corpus. DISTILL STANDARD runs a multi-pass mega-analysis and writes a portable ## STANDARD. After distill, working agents use STANDARD only — never reopen baseline files (same rule as capsules: no local-path laziness)."),
            baselinePillarStatus,
            baselinePillarActions),
          el("div", { class: "pillar-card pillar-ingest" },
            el("div", { class: "pillar-kicker" }, "② CORE — RECONSTRUCTABLE MEMORY"),
            el("h3", { class: "pillar-title" }, "GRASP ingest"),
            el("p", { class: "pillar-body" },
              "Digest folders, files, PDFs, URLs, images, video into capsules. Cue/Grasp/Enact + Exact must stand alone after you delete the source. Links (peers/spine) add graph context — local file paths are not the retrieval key. Pending until you APPROVE.")),
        ),
        panel("② GRASP INGEST",
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Paste any number of folders, files, URLs, PDFs, images, videos, or a discovery topic. Start once: the durable job advances every source, persists full canonical content and semantic notebooks, and checkpoints exact gaps. Estimation is optional. FILE… / FOLDER… reopen in your last ingest folder."),
          mediaDepsBanner,
          el("label", { class: "field wide", style: "margin-top:10px" }, el("span", { class: "lbl" }, "SOURCE"), ingestPath),
          el("label", { class: "field wide", style: "margin-top:8px" }, el("span", { class: "lbl" }, "GOAL"), ingestGoal),
          el("label", { class: "field", style: "margin-top:8px" }, el("span", { class: "lbl" }, "MEMORY SCOPE"), ingestScope),
          el("div", { class: "action-row", style: "margin-top:12px" },
            ingestBrowseFile, ingestBrowseFolder, ingestEstimateBtn, ingestRunBtn, ingestCancelBtn, ingestResumeBtn, ingestRetryBtn, ingestAbortBtn),
          ingestEstimateOut,
          ingestSourceStatus,
          ingestHint),
        panel("ORPHANS (PROCESSED → MISSING)",
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Sources that were digested or benchmarked but are gone from disk. REMOVE deletes matched capsules/skills. REMEMBER KEEP never asks again for that item. KEEP ONCE skips this time only."),
          orphansHost),
        panel("HOLOGRAPHIC MAP",
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Select one approved capsule to map any two of its B0/B1/B2/B3/E layers, or select two capsules to map any whole/layer endpoints across them. " +
            "Each approval incrementally embeds only the new or changed capsule and compares it with cached existing endpoints; confirmed links grow the network without rebuilding old vectors. " +
            "FULL MAP / REPAIR scans the complete approved network. REINDEX rebuilds stale vectors. Embeddings nominate candidates only; a semantic judge or your explicit statement confirms meaning."),
          mappingBackendState,
          el("div", { class: "action-row", style: "margin-bottom:8px;flex-wrap:wrap;gap:8px" },
            fromBandSelect, toBandSelect, linkSelectedBtn),
          el("div", { class: "action-row", style: "flex-wrap:wrap;gap:8px" },
            reconcileLinksBtn, reindexMemoryBtn, autoMapMemoryBtn,
            goSetupFocus("embeddings", "CHOOSE EMBEDDING…")),
          sanitizeOut),
        panel("CAPSULES",
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Living memory cards. PENDING = draft. APPROVE = may steer future runs. " +
            "Select one card to map two internal layers, or two cards to map any whole/layer endpoints; select multiple for the other actions. " +
            "CHECK INTEGRITY normalizes safe provenance and reports conflicts; it never selects a spine, rewrites roles, or invents links. " +
            "Meaning-level gaps go through capsule-only reconstruction and semantic mapping. " +
            "Approving a kind=skill capsule also writes it under SKILLS (.clasp/skills/). " +
            "SHARE GLOBALLY copies an approved project card into global capsule memory for every project " +
            "(SQLite under ~/.clasp; export/import JSON from SETUP → MEMORY). " +
            "Repeats merge into the same global card — no duplicates."),
          sanitizeRecBanner,
          coalitionBanner,
          el("label", { class: "field wide", style: "margin-bottom:8px" },
            el("span", { class: "lbl" }, "INTEGRITY SOURCE (optional)"), sanitizeSource),
          el("div", { class: "action-row", style: "margin-bottom:10px;flex-wrap:wrap;gap:8px" },
            selectAllPendingBtn, selectSourceRelatedBtn, clearSelectBtn,
            sanitizeSelectedBtn,
            bulkApproveBtn, bulkRejectBtn, bulkDeleteBtn),
          listHost),
        panel("REVIEW QUEUE",
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Source-grounded ingest drafts waiting for your say. Older builds may also leave legacy run-summary drafts here for cleanup. " +
            "They do nothing until you ADD TO MEMORY (creates pending capsules), then APPROVE each under CAPSULES. " +
            "DISCARD throws the draft away. Promoted drafts stay visible as ALREADY ADDED across reloads until CLEAN UP."),
          el("div", { class: "action-row", style: "margin-bottom:10px" }, sanitizeProposalsBtn),
          proposalsHost),
        panel("FIELD MAP / SERVE TRACE",
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Shows which APPROVED capsules would peel for a query (same gate as RUN). " +
            "Pending drafts never serve until you APPROVE them under CAPSULES — " +
            "if nothing peels, this panel lists pending hits so you know what to approve."),
          el("div", { class: "action-row" }, queryInput, serveBtn),
          fieldOut, fieldText))));

    await refreshMediaDeps();
    await refreshMappingBackendState();
    await refreshBaselinePillar();
    try {
      const mem = await rpc("getIngestBrowseMemory", {});
      if (mem?.lastIngestDir) lastIngestDirMem = String(mem.lastIngestDir);
      if (!ingestPath.value.trim() && mem?.lastIngestSource) {
        ingestPath.value = mem.lastIngestSource;
        ingestEstimateOut.textContent =
          "Last ingest source restored (global). Start directly or run an optional estimate. FILE…/FOLDER… open in this folder even after changing workdir.";
      } else if (mem?.lastIngestDir) {
        ingestPath.placeholder =
          `folder, file path, or https://… — last browse (global): ${mem.lastIngestDir}`;
      }
    } catch { /* optional memory */ }
    await refresh();
    await refreshOrphans();
  }

  // =========================================================================
  // SKILLS
  // =========================================================================

  async function renderSkills(host, ctx) {
    const listHost = el("div", {}, skeleton());
    const contentHost = el("div", {}, el("div", { class: "empty" }, "select a skill"));

    const capturePath = el("input", {
      type: "text",
      placeholder: "photo, video, PDF, doc, folder/project, or https://… — the RESULT to reproduce",
      "aria-label": "Skill capture source",
    });
    const captureGoal = el("input", {
      type: "text",
      placeholder: "goal — e.g. reproduce this layout / motion / build pipeline",
      "aria-label": "Skill capture goal",
    });
    const captureBrowseFile = el("button", { class: "btn mini", type: "button" }, "FILE…");
    const captureBrowseFolder = el("button", { class: "btn mini", type: "button" }, "FOLDER…");
    const captureEstimateBtn = el("button", { class: "btn", type: "button" }, "ESTIMATE TOKENS");
    const captureRunBtn = el("button", { class: "btn primary", type: "button" }, "CAPTURE → SKILL");
    captureRunBtn.disabled = true;
    const captureStopBtn = el("button", {
      class: "btn danger", type: "button", disabled: true, title: "Stop the active run",
    }, "STOP");
    const captureEstimateOut = el("pre", {
      class: "sub",
      style: "margin:8px 0 0;white-space:pre-wrap;max-height:160px;overflow:auto",
    }, "Estimate first. Then CAPTURE reverse-engineers the result into SKILL.md + a pending skill capsule (you approve skill_save).");

    const importSource = el("input", {
      type: "text",
      placeholder: "path · git URL · owner/repo · or npx skills add heygen-com/hyperframes --full-depth",
      "aria-label": "Skill import source",
    });
    const importName = el("input", {
      type: "text",
      placeholder: "optional skill name filter",
      "aria-label": "Import skill name filter",
    });
    const importAsCapsule = el("input", {
      type: "checkbox",
      id: "skillImportAsCapsule",
      "aria-label": "Also create pending memory capsule",
    });
    const importBrowseFolder = el("button", { class: "btn mini", type: "button" }, "FOLDER…");
    const importBtn = el("button", { class: "btn primary", type: "button" }, "IMPORT");
    const importGitTokenBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Open SETUP → Git token (create on GitHub + store here)",
    }, "GIT TOKEN…");
    const importOut = el("pre", {
      class: "sub",
      style: "margin:8px 0 0;white-space:pre-wrap;max-height:140px;overflow:auto",
    }, "Imports into .clasp/skills. Remote git clones need SETUP → Git token for private repos. Clicking IMPORT approves the pull.");
    /** @type {{ source: string, estimatedTokens: number } | null} */
    let lastCaptureEstimate = null;

    const showSkill = async (name) => {
      contentHost.replaceChildren(skeleton());
      try {
        const skill = await rpc("skillLoad", { name });
        if (!skill) { contentHost.replaceChildren(el("div", { class: "empty" }, "skill not found")); return; }
        contentHost.replaceChildren(
          el("pre", { class: "out" }, skill.raw),
          skill.references.length
            ? el("p", { class: "sub", style: "margin-top:10px" },
                `references: ${skill.references.join(" · ")}`)
            : null);
      } catch (err) {
        contentHost.replaceChildren(el("div", { class: "empty" }, `failed: ${err.message}`));
      }
    };

    const refreshSkillsList = async () => {
      try {
        const skills = await rpc("skillsList");
        setChildren(listHost,
          skills.length
            ? skills.map((s) => el("div", {
                class: "list-item row", role: "button", tabindex: "0",
                onclick: () => showSkill(s.name),
                onkeydown: (e) => { if (e.key === "Enter") showSkill(s.name); },
              },
                el("div", {},
                  el("div", { class: "ttl" }, s.name),
                  el("div", { class: "sub" }, s.description || "(no description)")),
                el("span", { class: "spacer" }),
                el("span", { class: "tag" }, s.location)))
            : el("div", { class: "empty" },
                "no skill files yet — approve kind=skill capsules in MEMORY (they sync here), CAPTURE FROM RESULT, or skill_save from a RUN"));
      } catch (err) {
        setChildren(listHost, el("div", { class: "empty" }, `failed to load: ${err.message}`));
      }
    };

    captureBrowseFile.addEventListener("click", async () => {
      try {
        const res = await rpc("pickIngestSource", {
          mode: "file",
          hintPath: capturePath.value.trim() || undefined,
        });
        if (res.cancelled || !res.path) return;
        capturePath.value = res.path;
        lastCaptureEstimate = null;
        captureRunBtn.disabled = true;
        captureEstimateOut.textContent = "Path changed — estimate again before capture.";
      } catch (err) { notify(err.message, { tone: "error", title: "Pick file" }); }
    });
    captureBrowseFolder.addEventListener("click", async () => {
      try {
        const res = await rpc("pickIngestSource", {
          mode: "folder",
          hintPath: capturePath.value.trim() || undefined,
        });
        if (res.cancelled || !res.path) return;
        capturePath.value = res.path;
        lastCaptureEstimate = null;
        captureRunBtn.disabled = true;
        captureEstimateOut.textContent = "Path changed — estimate again before capture.";
      } catch (err) { notify(err.message, { tone: "error", title: "Pick folder" }); }
    });
    importBrowseFolder.addEventListener("click", async () => {
      try {
        const res = await rpc("pickIngestSource", {
          mode: "folder",
          hintPath: importSource.value.trim() || undefined,
        });
        if (res.cancelled || !res.path) return;
        importSource.value = res.path;
      } catch (err) { notify(err.message, { tone: "error", title: "Pick folder" }); }
    });
    importGitTokenBtn.addEventListener("click", () => {
      try { sessionStorage.setItem("clasp.setup.focus", "git-token"); } catch { /* ignore */ }
      if (typeof ctx.go === "function") ctx.go("setup");
    });
    importBtn.addEventListener("click", async () => {
      const source = importSource.value.trim();
      if (!source) {
        notify("Paste a path, git URL, owner/repo, or npx skills add …", { tone: "warn", title: "Import" });
        return;
      }
      const remote = /^(npx\s+skills\s+add\b|https?:\/\/|git@)/i.test(source)
        || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source);
      if (remote) {
        const yes = await confirmDialog({
          title: "Import remote skills",
          confirmLabel: "Clone & import",
          message:
            `Clone and import skills from:\n${source}\n\n` +
            "Writes under this project's .clasp/skills. Private repos need a Git token in SETUP.",
        });
        if (!yes) return;
      }
      importBtn.disabled = true;
      importOut.textContent = "importing…";
      try {
        const res = await rpc("skillImport", {
          source,
          name: importName.value.trim() || undefined,
          asCapsule: !!importAsCapsule.checked,
        });
        if (!res.ok) {
          importOut.textContent = res.error || "import failed";
          notify(res.error || "import failed", { tone: "error", title: "Import failed" });
          return;
        }
        const names = (res.imported || []).map((s) => s.name).join(", ");
        importOut.textContent = [
          res.note ? `(${res.note})` : "",
          `imported ${res.imported?.length || 0}: ${names || "(none)"}`,
          res.capsuleIds?.length ? `pending capsules: ${res.capsuleIds.join(", ")}` : "",
          res.skipped?.length ? `skipped: ${res.skipped.join("; ")}` : "",
          res.output || "",
        ].filter(Boolean).join("\n");
        notify(`Imported ${res.imported?.length || 0} skill(s)`, { tone: "ok", title: "Import" });
        await refreshSkillsList();
      } catch (err) {
        importOut.textContent = err.message;
        notify(err.message, { tone: "error", title: "Import failed" });
      } finally {
        importBtn.disabled = false;
      }
    });
    captureEstimateBtn.addEventListener("click", async () => {
      const source = capturePath.value.trim();
      if (!source) {
        notify("Pick a file/folder or paste a path/URL first.", { tone: "warn", title: "Estimate" });
        return;
      }
      captureEstimateBtn.disabled = true;
      captureEstimateOut.textContent = "probing inventory / duration…";
      try {
        const est = await rpc("estimateIngestCost", { source });
        lastCaptureEstimate = { source, estimatedTokens: est.estimatedTokens || 0 };
        const lines = (est.lines || [])
          .map((l) => `• ${l.label}: ~${Number(l.tokens).toLocaleString()} — ${l.detail}`)
          .join("\n");
        const warns = (est.warnings || []).length
          ? `\nWarnings:\n${est.warnings.map((w) => `• ${w}`).join("\n")}`
          : "";
        captureEstimateOut.textContent =
          `${est.summary || ""}\n\n${lines || "(no lines)"}${warns}`;
        captureRunBtn.disabled = false;
        notify(est.summary || "estimate ready", { tone: "ok", title: "Token estimate" });
      } catch (err) {
        lastCaptureEstimate = null;
        captureRunBtn.disabled = true;
        captureEstimateOut.textContent = `estimate failed: ${err.message}`;
        notify(err.message, { tone: "error", title: "Estimate failed" });
      } finally {
        captureEstimateBtn.disabled = false;
      }
    });
    captureRunBtn.addEventListener("click", async () => {
      const source = capturePath.value.trim();
      if (!source) {
        notify("Pick a source first.", { tone: "warn", title: "Capture" });
        return;
      }
      if (!lastCaptureEstimate || lastCaptureEstimate.source !== source) {
        notify("Run ESTIMATE TOKENS first.", { tone: "warn", title: "Capture" });
        return;
      }
      if (ctx.run.isRunning()) {
        notify("A run is already active — use STOP.", { tone: "warn", title: "Capture" });
        return;
      }
      const goal = captureGoal.value.trim();
      const isUrl = /^https?:\/\//i.test(source);
      const task = [
        "CAPTURE FROM RESULT — reverse-engineer into a reusable skill (not textbook Memory ingest).",
        `Source: ${source}`,
        `Pre-approved token estimate: ~${lastCaptureEstimate.estimatedTokens.toLocaleString()} tokens (est.).`,
        `sourceType: use ingest / browse_page as appropriate (${isUrl ? "url" : "file or folder"}). Absolute paths allowed.`,
        goal
          ? `Goal: ${goal}`
          : "Goal: produce an executable procedure that can reproduce what was shown.",
        "Research: use research_brief / web_search / browse_page for unknown APIs (eager research).",
        "If UI/visual: reproduce it in the workspace and use inspect_artifact with render plus browser action/state evidence as applicable.",
        "Then skill_save (human will approve) + memory_write/memory_propose pending kind=skill capsule.",
        "Finish only after skill_save succeeded. Capsule stays pending until Memory approve.",
      ].join("\n");
      try {
        if (typeof ctx.go === "function") ctx.go("run");
        await ctx.run.start(task, [], { effort: "detailed", researchStance: "eager" });
        notify("Skill capture started — STOP is in the top bar. Approve skill_save when prompted.", {
          tone: "ok", title: "Capture",
        });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Capture failed" });
      }
    });
    captureStopBtn.addEventListener("click", () => {
      if (!ctx.run.isRunning()) return;
      ctx.run.cancel();
      notify("Stopping run…", { tone: "warn", title: "Cancel" });
    });
    const syncCaptureControls = () => {
      const running = ctx.run.isRunning();
      captureStopBtn.disabled = !running;
      if (running) captureRunBtn.disabled = true;
      else if (lastCaptureEstimate && lastCaptureEstimate.source === capturePath.value.trim()) {
        captureRunBtn.disabled = false;
      }
    };
    syncCaptureControls();
    const offCapture = ctx.run.onState(() => {
      syncCaptureControls();
      if (!ctx.run.isRunning()) void refreshSkillsList();
    });
    ctx.onLeave(() => { try { offCapture(); } catch { /* ignore */ } });

    host.replaceChildren(surface(
      screenHeading("SKILLS // PROCEDURAL MEMORY", "Procedures that survived.",
        "Import a skill pack (git / npx skills add / path), capture from a RESULT, or browse skills saved by past runs.",
        null, "skills"),
      panel("IMPORT",
        el("p", { class: "sub", style: "margin:0 0 10px" },
          "Local folder, git URL, GitHub owner/repo, or paste `npx skills add heygen-com/hyperframes --full-depth`. " +
          "CLASP clones (shallow, LFS skipped) and copies SKILL.md trees into .clasp/skills — not the interactive npx picker."),
        el("label", { class: "field wide" }, el("span", { class: "lbl" }, "SOURCE"), importSource),
        el("label", { class: "field wide", style: "margin-top:8px" }, el("span", { class: "lbl" }, "NAME FILTER"), importName),
        el("label", { class: "field setup-toggle-row", style: "margin-top:8px" },
          importAsCapsule,
          el("span", { class: "setup-toggle-copy" },
            el("strong", {}, "Also create pending memory capsule"),
            el("span", { class: "sub" }, "Approve later in MEMORY."))),
        el("div", { class: "action-row", style: "margin-top:12px" },
          importBrowseFolder, importGitTokenBtn, importBtn),
        importOut),
      panel("CAPTURE FROM RESULT",
        el("p", { class: "sub", style: "margin:0 0 10px" },
          "Show the finished thing — not a textbook. CLASP researches (web_search / research_brief / browse_page), reproduces if needed, then you approve skill_save."),
        el("label", { class: "field wide" }, el("span", { class: "lbl" }, "SOURCE"), capturePath),
        el("label", { class: "field wide", style: "margin-top:8px" }, el("span", { class: "lbl" }, "GOAL"), captureGoal),
        el("div", { class: "action-row", style: "margin-top:12px" },
          captureBrowseFile, captureBrowseFolder, captureEstimateBtn, captureRunBtn, captureStopBtn),
        captureEstimateOut),
      el("div", { id: "run-cols" },
        panel("INDEX", listHost),
        panel("CONTENT", contentHost))));

    await refreshSkillsList();
  }

  // =========================================================================
  // STANDARDS
  // =========================================================================

  async function renderStandards(host, ctx) {
    const nameInput = el("input", { type: "text", placeholder: "standard name (e.g. review-bar)", "aria-label": "Standard name" });
    const editor = el("textarea", {
      rows: "14", "aria-label": "Standard content",
      placeholder: "Optional override. Or set a baseline folder in SETUP and ask the agent to distill the bar — e.g. \"study the baseline and standard_save what good looks like\".\n\n- Tests pass before finish\n- No dead code\n- Every claim verified by a tool result",
    });
    const saveBtn = el("button", { class: "btn primary", type: "button" }, "SAVE");
    const deleteBtn = el("button", { class: "btn danger", type: "button" }, "DELETE");
    const promoteBtn = el("button", { class: "btn", type: "button" }, "PROMOTE TO GLOBAL");
    const newBtn = el("button", { class: "btn mini", type: "button" }, "NEW");
    const listHost = el("div", {}, skeleton());
    /**
     * The delete/save scope follows the selected list item: the list shows project AND global
     * (~/.clasp) bars, and DELETE used to always target the project copy — so selecting the
     * GLOBAL bar and pressing DELETE silently did nothing (owner, 2026-12-14: "im also unable
     * to delete it"). SAVE on a GLOBAL selection now writes ~/.clasp; NEW defaults to project.
     */
    let selectedScope = "project";

    const refresh = async () => {
      const standards = await rpc("standardsList");
      const selectedName = nameInput.value.trim();
      const current = standards.find((s) => s.name === selectedName);
      if (current) selectedScope = current.scope === "global" ? "global" : "project";
      setChildren(listHost,
        standards.length
          ? standards.map((s) => el("div", {
              class: "list-item", role: "button", tabindex: "0",
              onclick: () => { nameInput.value = s.name; editor.value = s.content; selectedScope = s.scope === "global" ? "global" : "project"; },
              onkeydown: (e) => { if (e.key === "Enter") { nameInput.value = s.name; editor.value = s.content; selectedScope = s.scope === "global" ? "global" : "project"; } },
            },
              el("div", { class: "ttl" },
                s.name,
                s.scope === "global"
                  ? el("span", { class: "badge", style: "margin-left:8px" }, "GLOBAL")
                  : el("span", { class: "badge", style: "margin-left:8px" }, "PROJECT")),
              el("div", { class: "sub" }, `${s.content.length} chars`)))
          : el("div", { class: "empty" },
              "no standards yet — SETUP → DISTILL / RE-DISTILL (opt-in, repeatable), or ask a RUN; editor optional"));
    };

    newBtn.addEventListener("click", () => { nameInput.value = ""; editor.value = ""; selectedScope = "project"; nameInput.focus(); });
    saveBtn.addEventListener("click", async () => {
      if (!nameInput.value.trim()) { notify("Name the standard first.", { tone: "warn", title: "Standards" }); return; }
      try {
        const res = await rpc("standardSave", { name: nameInput.value, content: editor.value, scope: selectedScope });
        nameInput.value = res.name;
        if (res.scope) selectedScope = res.scope === "global" ? "global" : "project";
        notify(
          `standard "${res.name}" saved (${selectedScope === "global" ? "global ~/.clasp" : "project .clasp"}) — the next run is measured against it`,
          { tone: "ok", title: "Standards" },
        );
        await refresh();
      } catch (err) { notify(err.message, { tone: "error", title: "Save failed" }); }
    });
    promoteBtn.addEventListener("click", async () => {
      const name = nameInput.value.trim() || "standard";
      try {
        // Ensure project file matches editor before promote.
        if (editor.value.trim()) {
          await rpc("standardSave", { name, content: editor.value, scope: "project" });
        }
        const res = await rpc("promoteStandardGlobal", { name });
        if (!res.ok) throw new Error(res.error || "promote failed");
        notify(
          `promoted "${name}" to ~/.clasp — other project folders will use it until they distill their own`,
          { tone: "ok", title: "Global standard" },
        );
        await refresh();
      } catch (err) {
        notify(err.message, { tone: "error", title: "Promote failed" });
      }
    });
    deleteBtn.addEventListener("click", async () => {
      const name = nameInput.value.trim();
      if (!name) return;
      const isGlobal = selectedScope === "global";
      const yes = await confirmDialog({
        title: "Delete standard", danger: true, confirmLabel: "Delete",
        message: isGlobal
          ? `Delete the GLOBAL standard "${name}" from ~/.clasp? Every project folder that does not define its own "${name}" will lose this bar.`
          : `Delete the PROJECT standard "${name}" from .clasp? A global ~/.clasp copy (if any) is kept.`,
      });
      if (!yes) return;
      try {
        const res = await rpc("standardDelete", { name, scope: selectedScope });
        if (!res || res.ok === false) throw new Error((res && res.error) || `standard "${name}" was not deleted`);
        nameInput.value = ""; editor.value = ""; selectedScope = "project";
        notify(
          `standard "${name}" deleted (${isGlobal ? "global ~/.clasp" : "project .clasp"})`,
          { tone: "ok", title: "Standards" },
        );
        await refresh();
      } catch (err) { notify(err.message, { tone: "error", title: "Delete failed" }); }
    });

    host.replaceChildren(surface(
      screenHeading("STANDARDS // THE SHOWN BAR", "What 'good' means here.",
        "Portable QUALITY bar — outcome-based, not a style, stack or template. DISTILL writes a project standard; PROMOTE TO GLOBAL saves it under ~/.clasp (served in every project unless a project standard overrides it). Re-distill asks replace vs merge when one already exists.",
        newBtn, "standards"),
      el("div", { id: "run-cols" },
        panel("CONFIGURED", listHost),
        panel("EDITOR (OPTIONAL)",
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Baseline folders are abstract — you do not have to invent bullets. Ask a run to extract the bar; edit here only to override."),
          el("div", { class: "form-grid" },
            el("label", { class: "field wide" }, el("span", { class: "lbl" }, "NAME"), nameInput),
            el("label", { class: "field wide" }, el("span", { class: "lbl" }, "CONTENT"), editor)),
          el("div", { class: "action-row", style: "margin-top:12px" },
            saveBtn, promoteBtn, deleteBtn)))));

    try { await refresh(); } catch (err) {
      setChildren(listHost, el("div", { class: "empty" }, `failed to load: ${err.message}`));
    }
  }

  // =========================================================================
  // SESSIONS
  // =========================================================================

  async function renderSessions(host, ctx) {
    const listHost = el("div", {}, skeleton());
    const metaHost = el("div", { class: "session-meta" });
    const replayLog = el("div", { id: "log", role: "log", "aria-label": "Session transcript" },
      el("div", { class: "empty" }, "select a session to recover its transcript"));
    attachLogScrollPin(replayLog);

    const selected = { runId: "" };

    const openInRun = async (runId) => {
      if (ctx.run.isRunning?.()) {
        notify("Cancel the active run before opening a session.", { tone: "warn", title: "Sessions" });
        return;
      }
      try {
        const bundle = await rpc("loadSessionBundle", { runId });
        if (!bundle?.events?.length && !bundle?.meta) {
          notify("Session has no recoverable data.", { tone: "error", title: "Sessions" });
          return;
        }
        const res = ctx.run.hydrateSession(bundle);
        ctx.go("run");
        notify(
          `Loaded ${res.entryCount || 0} events into RUN. Next RUN is a fresh turn.`,
          { tone: "ok", title: "Session → RUN" },
        );
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Open failed" });
      }
    };

    const replay = async (runId) => {
      selected.runId = runId;
      replayLog.replaceChildren(skeleton());
      metaHost.replaceChildren(skeleton());
      try {
        const bundle = await rpc("loadSessionBundle", { runId });
        const meta = bundle.meta;
        const events = bundle.events || [];
        const openBtn = el("button", {
          class: "btn primary",
          type: "button",
          title: "Load this transcript into the RUN screen",
        }, "OPEN IN RUN");
        openBtn.addEventListener("click", () => openInRun(runId));
        metaHost.replaceChildren(
          meta
            ? el("div", {},
                el("div", { class: "session-open-row" }, openBtn),
                el("div", { class: "kv" },
                  el("div", { class: "k" }, "ask"),
                  el("div", {}, formatLogValue(meta.task || "(untitled)")),
                  el("div", { class: "k" }, "run id"),
                  el("div", { class: "sub" }, meta.runId || runId),
                  el("div", { class: "k" }, "stop"),
                  el("div", {}, String(meta.stopReason || "—").toUpperCase()),
                  el("div", { class: "k" }, "summary"),
                  el("div", {}, formatLogValue(meta.summary || "—")),
                  el("div", { class: "k" }, "events"),
                  el("div", {}, String(meta.eventCount ?? events.length))))
            : el("div", { class: "empty" }, "no session meta"));

        replayLog.replaceChildren();
        clearLogCategories(replayLog);
        const cats = ensureLogCategories(replayLog);
        let count = 0;
        // Prefer a leading RUN row from meta.task if the jsonl is missing it.
        const hasRun = events.some((e) => e.type === "run");
        if (!hasRun && meta?.task) {
          const node = renderEntry({ type: "run", task: meta.task });
          if (node) {
            placeLogNode(replayLog, { type: "run" }, node, { prepend: false });
            count += 1;
          }
        }
        for (const event of events) {
          const entry = { type: event.type, ...event.data };
          if (entry.type === "tool_call" && entry.tool === "todo") continue;
          if (entry.type === "tool_result" && entry.tool === "todo") {
            const prev = cats.action?.body?.querySelector(":scope > .plan-block");
            const peak = Math.max(Number(prev?.dataset?.peak || 0), Number(entry.total) || 0);
            const node = makePlanBlock(entry, { peakTotal: peak });
            if (prev) prev.replaceWith(node);
            else placeLogNode(replayLog, entry, node, { prepend: false });
            if (cats.action) updateLogCatCount(cats.action);
            count += 1;
            continue;
          }
          const node = renderEntry(entry);
          if (node) {
            placeLogNode(replayLog, entry, node, { prepend: false });
            count += 1;
          }
        }
        if (!count) {
          replayLog.replaceChildren(el("div", { class: "empty" },
            "session has no renderable events — file may be empty or corrupt"));
        }
        scrollLogIfPinned(replayLog);
      } catch (err) {
        metaHost.replaceChildren();
        replayLog.replaceChildren(el("div", { class: "empty" }, `failed: ${err.message}`));
      }
    };

    host.replaceChildren(surface(
      screenHeading("SESSIONS // RECOVERABLE RUNS", "Listed by what you asked.",
        "Open a row to preview the transcript, then OPEN IN RUN to load it into the RUN screen. Next RUN always starts a fresh agent turn — prior RESULT text is not sent to the model.",
        null, "sessions"),
      el("div", { id: "run-cols" },
        panel("ASKS", listHost),
        el("div", { id: "run-grid" },
          panel("SESSION", metaHost),
          panel("TRANSCRIPT", replayLog)))));

    try {
      const sessions = await rpc("listSessions");
      setChildren(listHost,
        sessions.length
          ? sessions.map((s) => {
              const title = String(s.task || "(untitled run)").trim();
              const short = title.length > 120 ? `${title.slice(0, 120)}…` : title;
              const when = new Date(s.startedAt || s.modifiedAt).toLocaleString("en-GB");
              const stop = s.stopReason ? String(s.stopReason).toUpperCase() : "OPEN";
              const openBtn = el("button", {
                class: "btn mini",
                type: "button",
                title: "Load into RUN",
              }, "→ RUN");
              openBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                openInRun(s.runId);
              });
              return el("div", {
                class: "list-item session-card", role: "button", tabindex: "0",
                onclick: () => replay(s.runId),
                onkeydown: (e) => { if (e.key === "Enter") replay(s.runId); },
              },
                el("div", { class: "ttl" }, short),
                el("div", { class: "sub" }, `${when} · ${stop} · ${s.eventCount} events`),
                el("div", { class: "session-card-actions" },
                  el("div", { class: "sub" }, s.runId),
                  openBtn));
            })
          : el("div", { class: "empty" }, "no sessions recorded yet — run a task first"));
    } catch (err) {
      setChildren(listHost, el("div", { class: "empty" }, `failed to load: ${err.message}`));
    }
  }

  // =========================================================================
  // SETUP
  // =========================================================================

  const BASE_URL_HINTS = {
    anthropic: "https://api.anthropic.com",
    openai: "https://api.openai.com/v1 — or LM Studio http://localhost:1234/v1",
    gemini: "https://generativelanguage.googleapis.com/v1beta",
    deepseek: "https://api.deepseek.com",
    llamacpp: "managed — http://127.0.0.1:<port>/v1 (read-only unless advanced)",
    ninfer: "NInfer boost server — http://127.0.0.1:8090/v1",
  };
  const PROVIDERS = ["anthropic", "openai", "gemini", "deepseek", "llamacpp", "ninfer"];
  const PROVIDER_MODEL_SEEDS = {
    deepseek: ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v4-flash-vision-exp"],
    ninfer: ["qwen4-35b-a3b"],
  };
  const PROVIDER_CONTEXT_DEFAULTS = {
    anthropic: 200000,
    openai: 128000,
    gemini: 1048576,
    deepseek: 1000000,
    ninfer: 204800,
  };

  async function renderSetup(host, ctx) {
    const providerSel = el("select", { "aria-label": "Provider" },
      ...PROVIDERS.map((p) => el("option", { value: p }, p)));
    const claspedEntry = el("option", { value: "clasped" }, "Clasped · choose local model…");
    const sessionStatus = el("span", { class: "sub", role:"status", hidden:true });
    const paintRuntime = id => {
      runtimeProfile = String(id || "");
      sessionStatus.hidden = !runtimeProfile;
      sessionStatus.textContent = runtimeProfile
        ? "Active session · Clasped / " + runtimeProfile + ". The form below edits your saved provider. Switch or restore it in Models." : "";
    };
    providerSel.addEventListener("change", event => {
      if (providerSel.value !== "clasped") return;
      event.stopImmediatePropagation();
      providerSel.value = providerSel.dataset.prevProvider || "openai";
      window.ClaspModelManager?.open?.();
    },true);
    const modelInput = el("input", {
      type: "text",
      placeholder: "model id",
      "aria-label": "Model",
      list: "setupRecentModels",
      autocomplete: "off",
    });
    const recentModelsList = el("datalist", { id: "setupRecentModels" });
    const modelQuickSelect = el("select", {
      "aria-label": "Previously used models for the selected provider",
    }, el("option", { value: "" }, "— no saved models for this provider yet —"));
    const modelRefreshBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Refresh the model catalogue from the selected provider",
    }, "REFRESH MODELS");
    const baseUrlInput = el("input", { type: "text", "aria-label": "Base URL" });
    // Keep custom destinations visible before entering a key, even when the
    // connection details are collapsed. Never mirror a path, query or userinfo.
    const endpointHint = el("p", { class: "sub setup-endpoint", hidden: true });
    const syncEndpointHint = () => {
      const configured = providerSel.value !== "llamacpp" && baseUrlInput.value.trim();
      endpointHint.hidden = !configured;
      endpointHint.textContent = "";
      if (!configured) return;
      let destination = "check the base URL under Connection";
      try {
        const url = new URL(configured);
        if (url.protocol === "https:" || url.protocol === "http:") destination = url.origin;
      } catch { /* Leave validation to the existing test and save actions. */ }
      endpointHint.textContent = "Custom endpoint · " + destination;
    };
    baseUrlInput.addEventListener("input", syncEndpointHint);
    const apiKeyInput = el("input", { type: "password", autocomplete: "off", "aria-label": "API key" });
    const apiKeyStatus = el("span", { class: "sub", style: "margin-top:4px" },
      "Stored per provider in an OS-encrypted vault (not in project files).");
    const falApiKeyInput = el("input", {
      type: "password", autocomplete: "off", "aria-label": "fal.ai API key",
      placeholder: "paste fal key (optional)",
    });
    const falApiKeySaveBtn = el("button", { class: "btn mini", type: "button" }, "SAVE FAL KEY");
    const falApiKeyClearBtn = el("button", { class: "btn mini", type: "button" }, "CLEAR");
    const generatedMediaKeyStatus = el("span", { class: "sub", style: "margin-top:4px" }, "Checking media credentials…");
    const refreshGeneratedMediaKeyStatus = async () => {
      const state = await rpc("getGeneratedMediaCredentials");
      generatedMediaKeyStatus.textContent =
        `Nano Banana: ${state?.gemini ? "ready (uses Gemini key above)" : "Gemini key missing"} · ` +
        `fal.ai: ${state?.fal ? "key stored" : "key missing"}. Keys remain in the OS-encrypted vault.`;
      generatedMediaKeyStatus.className = `sub ${state?.gemini || state?.fal ? "ok" : "warn"}`;
      falApiKeyInput.placeholder = state?.fal ? "fal key stored — blank keeps it" : "paste fal key (optional)";
    };
    falApiKeySaveBtn.addEventListener("click", async () => {
      falApiKeySaveBtn.disabled = true;
      try {
        await rpc("saveFalApiKey", { apiKey: falApiKeyInput.value || "" });
        falApiKeyInput.value = "";
        await refreshGeneratedMediaKeyStatus();
        notify("fal.ai key saved", { tone: "ok", title: "Generative media" });
      } catch (err) { notify(err.message, { tone: "error", title: "fal.ai key" }); }
      finally { falApiKeySaveBtn.disabled = false; }
    });
    falApiKeyClearBtn.addEventListener("click", async () => {
      await rpc("saveFalApiKey", { clear: true });
      falApiKeyInput.value = "";
      await refreshGeneratedMediaKeyStatus();
    });
    void refreshGeneratedMediaKeyStatus().catch(() => {
      generatedMediaKeyStatus.textContent = "Media credential status unavailable.";
    });
    /** Cached per-provider prefs from getConfig (no secrets). */
    let providerProfiles = {};
    let runtimeProfile = "";
    const reflectRuntime = event => paintRuntime(event.detail?.id);
    window.addEventListener("clasped-selection", reflectRuntime);
    ctx.onLeave?.(()=>window.removeEventListener("clasped-selection", reflectRuntime));
    /** Filled once the NInfer panel exists; provider switches can call it safely. */
    let refreshNinferPanel = async () => {};
    let modelHistoryWrite = Promise.resolve();
    let apiKeyByProvider = {};
    let apiKeyStateByProvider = {};
    /** Fallback when vault flags are missing but active provider still has a key. */
    let activeProviderHasKey = false;
    const providerHasStoredKey = (provider) => {
      if (provider === "llamacpp" || provider === "ninfer") return true;
      if (apiKeyByProvider && apiKeyByProvider[provider]) return true;
      if (provider === providerSel.value && activeProviderHasKey) return true;
      return false;
    };
    const syncApiKeyStatus = (provider = providerSel.value) => {
      if (provider === "ninfer") {
        apiKeyInput.placeholder = "no key — local NInfer server";
        apiKeyStatus.replaceChildren(el("span", { class: "ok" }, "local server — no API key"));
        return;
      }
      const hasKey = providerHasStoredKey(provider);
      const unavailable = apiKeyStateByProvider[provider] === "unavailable";
      apiKeyInput.placeholder = unavailable ? "stored key unreadable — enter it again and Save" : hasKey
        ? "stored for this provider — leave blank to keep"
        : "paste key, then Save";
      apiKeyStatus.replaceChildren(
        unavailable ? el("span", {}, `stored key for ${provider} could not be read — enter it again and Save`) : hasKey
          ? el("span", { class: "ok" }, `key stored for ${provider}`)
          : el("span", {}, `no key stored for ${provider}`),
        el("span", {}, " — OS-encrypted vault (not in project files)."),
      );
    };
    const syncRecentModelsList = (provider) => {
      const prof = (providerProfiles && providerProfiles[provider]) || {};
      const recent = Array.isArray(prof.recentModels) ? prof.recentModels : [];
      const available = Array.isArray(prof.availableModels) ? prof.availableModels : [];
      const seeds = PROVIDER_MODEL_SEEDS[provider] || [];
      const choices = [...new Set([...recent, ...seeds, ...available])];
      setChildren(recentModelsList, ...choices.map((m) => el("option", { value: m })));
      setChildren(modelQuickSelect,
        el("option", { value: "" }, choices.length
          ? `QUICK SELECT · ${String(provider).toUpperCase()} · ${choices.length} AVAILABLE`
          : `NO SAVED ${String(provider).toUpperCase()} MODELS YET`),
        ...choices.map((m) => el("option", { value: m }, m)));
      modelQuickSelect.disabled = choices.length === 0;
      modelRefreshBtn.hidden = provider !== "deepseek";
      if (prof.lastModel && choices.includes(prof.lastModel)) {
        modelQuickSelect.value = prof.lastModel;
      }
    };
    const rememberModelForProvider = (provider, model, { refresh = true } = {}) => {
      const name = String(provider || "").trim().toLowerCase();
      const value = String(model || "").trim();
      if (!PROVIDERS.includes(name) || !value || (name === "openai" && runtimeProfile === value)) return Promise.resolve(null);
      const previous = (providerProfiles && providerProfiles[name]) || {};
      const recent = [
        value,
        ...(Array.isArray(previous.recentModels) ? previous.recentModels : []).filter((item) => item !== value),
      ].slice(0, 5);
      providerProfiles = {
        ...providerProfiles,
        [name]: { ...previous, lastModel: value, recentModels: recent },
      };
      if (refresh && providerSel.value === name) syncRecentModelsList(name);
      modelHistoryWrite = modelHistoryWrite
        .catch(() => null)
        .then(async () => {
          const result = await rpc("rememberProviderModel", { provider: name, model: value });
          if (result?.profile) {
            providerProfiles = { ...providerProfiles, [name]: result.profile };
            if (providerSel.value === name) syncRecentModelsList(name);
          }
          return result;
        })
        .catch((err) => {
          notify(err.message, { tone: "error", title: "Model history" });
          return null;
        });
      return modelHistoryWrite;
    };
    const setProviderModelDraft = (provider, model) => {
      const name = String(provider || "").trim().toLowerCase();
      const value = String(model || "").trim();
      if (!PROVIDERS.includes(name)) return;
      providerSel.value = name;
      providerSel.dataset.prevProvider = name;
      modelInput.value = value;
      if (value) void rememberModelForProvider(name, value);
    };
    const applyProviderProfile = (provider, { keepTypedModel = false } = {}) => {
      const prof = (providerProfiles && providerProfiles[provider]) || {};
      syncPlaceholder();
      syncLlamaVisibility();
      syncRecentModelsList(provider);
      if (!keepTypedModel) {
        if (prof.lastModel) modelInput.value = prof.lastModel;
        else if (Array.isArray(prof.recentModels) && prof.recentModels[0]) {
          modelInput.value = prof.recentModels[0];
        } else {
          modelInput.value = "";
        }
      }
      if (provider === "llamacpp") {
        baseUrlInput.value = "";
      } else if (prof.baseUrl) {
        baseUrlInput.value = prof.baseUrl;
      } else {
        baseUrlInput.value = "";
      }
      ctxWindowInput.value = prof.contextWindow
        ? String(prof.contextWindow)
        : PROVIDER_CONTEXT_DEFAULTS[provider]
          ? String(PROVIDER_CONTEXT_DEFAULTS[provider])
          : ctxWindowInput.value;
      apiKeyInput.value = "";
      syncApiKeyStatus(provider);
      syncEndpointHint();
    };
    const ctxWindowInput = el("input", { type: "text", inputmode: "numeric", "aria-label": "Context window" });
    const planProviderSel = el("select", { "aria-label": "Plan provider" },
      el("option", { value: "" }, "USE MAIN MODEL (recommended)"),
      ...PROVIDERS.map((p) => el("option", { value: p }, p)));
    const planModelInput = el("input", {
      type: "text",
      placeholder: "optional — stronger model for PLAN MODE only",
      "aria-label": "Plan model",
    });
    const planSaveBtn = el("button", { class: "btn primary", type: "button" }, "SAVE SPECIALIST");
    const planClearBtn = el("button", { class: "btn mini", type: "button" }, "USE MAIN");
    const planProviderStatus = el("p", { class: "sub", style: "margin:8px 0 0" },
      "PLAN MODE uses the main model unless a specialist is saved here.");
    const taskAuditProviderSel = el("select", { "aria-label": "Task audit provider" },
      el("option", { value: "" }, "USE MAIN MODEL (recommended)"),
      ...PROVIDERS.map((p) => el("option", { value: p }, p)));
    const taskAuditModelInput = el("input", {
      type: "text",
      placeholder: "optional independent completion model",
      "aria-label": "Task audit model",
    });
    const taskAuditSaveBtn = el("button", { class: "btn primary", type: "button" }, "SAVE SPECIALIST");
    const taskAuditClearBtn = el("button", { class: "btn mini", type: "button" }, "USE MAIN");
    const taskAuditProviderStatus = el("p", { class: "sub", style: "margin:8px 0 0" },
      "Main provider judges completion in a separate no-tools context.");
    const planProviderFields = el("div", { class: "form-grid setup-dependent-fields" },
      el("label", { class: "field wide" },
        el("span", { class: "lbl" }, "MODEL"),
        planModelInput,
        el("span", { class: "sub", style: "margin-top:4px" }, "Uses this provider's saved Base URL and encrypted API key from Provider above.")));
    const taskAuditProviderFields = el("div", { class: "form-grid setup-dependent-fields" },
      el("label", { class: "field wide" },
        el("span", { class: "lbl" }, "MODEL"),
        taskAuditModelInput,
        el("span", { class: "sub", style: "margin-top:4px" }, "Uses this provider's saved Base URL and encrypted API key from Provider above.")));
    const syncSpecialistProviderFields = (kind) => {
      const isPlan = kind === "plan";
      const sel = isPlan ? planProviderSel : taskAuditProviderSel;
      const fields = isPlan ? planProviderFields : taskAuditProviderFields;
      const save = isPlan ? planSaveBtn : taskAuditSaveBtn;
      const selected = sel.value;
      const enabled = !!selected;
      fields.hidden = !enabled;
      save.hidden = !enabled;
      const local = selected === "llamacpp" || selected === "ninfer";
      const baseField = fields.querySelector("[data-specialist-base]") || fields;
      baseField.hidden = local;
    };
    planProviderSel.addEventListener("change", () => syncSpecialistProviderFields("plan"));
    taskAuditProviderSel.addEventListener("change", () => syncSpecialistProviderFields("audit"));
    syncSpecialistProviderFields("plan");
    syncSpecialistProviderFields("audit");
    const toolModeSel = el("select", { "aria-label": "How tools are called" },
      el("option", { value: "auto" }, "auto — recommended"),
      el("option", { value: "native" }, "native — API tool calls only"),
      el("option", { value: "text" }, "text — tools described in the prompt"));
    const serverDefaultsInput = el("input", {
      type: "checkbox",
      "aria-label": "Use the provider default settings",
    });
    const visionInput = el("input", {
      type: "checkbox",
      id: "providerVision",
      "aria-label": "Enable image input for this model",
    });
    const visionDetailEl = el("span", { class: "sub", id: "setup-vision-detail" }, "");
    const visionRow = el("label", {
      class: "field setup-toggle-row",
      id: "setup-vision-toggle",
      style: "grid-column:1/-1",
    },
      visionInput,
      el("span", { class: "setup-toggle-copy" },
        el("strong", {}, "Enable image input for this model"),
        visionDetailEl));
    const visionStatusEl = el("p", {
      class: "sub",
      id: "setup-llama-vision-status",
      style: "grid-column:1/-1;margin:0 0 4px",
    }, "");
    const locateMmprojBtn = el("button", { class: "btn mini", type: "button" }, "LOCATE MMPROJ");
    const browseMmprojBtn = el("button", { class: "btn mini", type: "button" }, "BROWSE MMPROJ…");
    const visionMmprojActions = el("div", {
      class: "action-row",
      id: "setup-llama-mmproj-actions",
      style: "grid-column:1/-1;gap:8px;margin:0 0 8px;display:none",
    }, locateMmprojBtn, browseMmprojBtn);
    let latestLocalVisionStatus = null;
    const syncVisionUi = (localStatus = latestLocalVisionStatus) => {
      const selectedProvider = String(providerSel.value || "").toLowerCase();
      const cloudTransports = {
        gemini: "native Gemini inlineData parts",
        anthropic: "native Claude base64 image blocks",
        openai: "native OpenAI image_url data parts",
        deepseek: "native DeepSeek image_url data parts",
      };
      const cloudTransport = cloudTransports[selectedProvider];
      if (cloudTransport) {
        visionMmprojActions.style.display = "none";
        visionDetailEl.textContent =
          `Cloud images use ${cloudTransport}. No local GGUF or mmproj is selected or used.`;
        visionStatusEl.className = `sub ${visionInput.checked ? "ok" : "warn"}`;
        visionStatusEl.textContent = visionInput.checked
          ? `Cloud vision enabled — user images and tool screenshots will be queued as ${cloudTransport}.`
          : "Cloud image input disabled for this model. Enable it only when the selected model supports images.";
        return;
      }
      visionDetailEl.textContent =
        "Local llama.cpp vision requires an external mmproj-*.gguf matched to the selected weight. " +
        "The checkbox alone does not create vision support.";
      if (!localStatus) {
        visionStatusEl.className = "sub";
        visionStatusEl.textContent = "Local vision status is loading…";
        visionMmprojActions.style.display = "none";
        return;
      }
      const tone = localStatus.status === "ready"
        ? "ok"
        : localStatus.status === "missing_mmproj" || localStatus.status === "disabled"
          ? "warn"
          : "";
      visionStatusEl.className = `sub${tone ? " " + tone : ""}`;
      visionStatusEl.textContent =
        `Local vision: ${localStatus.summary}` +
        (localStatus.mmprojPath
          ? ` · ${String(localStatus.mmprojPath).split(/[/\\]/).pop()}`
          : "") +
        (localStatus.usable ? " · attachments enabled" : " · attachments blocked") +
        (localStatus.detail ? ` — ${localStatus.detail}` : "");
      visionInput.checked = !!localStatus.usable;
      visionMmprojActions.style.display = localStatus.usable ? "none" : "flex";
    };
    const serverDefaultsRow = el("label", {
      class: "field setup-toggle-row",
      style: "grid-column:1/-1",
    },
      serverDefaultsInput,
      el("span", { class: "setup-toggle-copy" },
        el("strong", {}, "Omit max-token knobs (local servers)"),
        el("span", { class: "sub" },
          "For local OpenAI-compatible servers that dislike our max_tokens. " +
          "Frontier cloud (OpenAI / Claude / Gemini / DeepSeek) uses the provider-default temperature (1.0) — adjust thinking & effort instead.")));
    const guessVision = (provider, model) => {
      const p = String(provider || "").toLowerCase();
      const m = String(model || "").toLowerCase();
      if (/gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4-vision|o4-mini|gemini|claude-3|claude-4|claude-sonnet|claude-opus|vision|pixtral|llava|qwen.?vl|grok-2-vision/i.test(m)) {
        return true;
      }
      if (p === "gemini" || p === "anthropic") return true;
      if (p === "deepseek") return /deepseek-flash|deepseek-v4-flash|vision/i.test(m);
      if (p === "ninfer") return true; // Qwen4 NInfer packs carry the Vision tower
      if (p === "openai") return false;
      return null;
    };
    const applyVisionGuess = ({ force } = {}) => {
      const g = guessVision(providerSel.value, modelInput.value);
      if (g !== null && (force || !visionRow.dataset.userTouched)) visionInput.checked = g;
      syncVisionUi();
    };
    visionInput.addEventListener("change", () => {
      visionRow.dataset.userTouched = "1";
      syncVisionUi();
    });
    providerSel.addEventListener("change", () => applyVisionGuess({ force: true }));
    modelInput.addEventListener("change", () => applyVisionGuess({}));
    modelInput.addEventListener("blur", () => applyVisionGuess({}));
    const testBtn = el("button", { class: "btn", type: "button" }, "TEST CONNECTION");
    const saveBtn = el("button", { class: "btn primary", type: "button" }, "SAVE");
    const testResult = el("p", { class: "sub", style: "margin:10px 0 0" }, "");
    const rootPathEl = el("span", { class: "root-list" }, "…");
    const rootRow = el("div", { class: "run-workspace setup-workspace" },
      el("div", { class: "run-workspace-bar" },
        el("span", { class: "lbl" }, "DIR"),
        rootPathEl,
        el("div", { class: "run-workspace-actions" })));
    const changeBtn = el("button", { class: "btn mini", type: "button" }, "CHANGE…");
    const openRootBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Open this folder in File Explorer",
    }, "OPEN IN EXPLORER");
    const setRootPath = (p) => {
      rootPathEl.textContent = p || "—";
      rootPathEl.title = p || "";
      openRootBtn.disabled = !p;
    };
    const baselineInput = el("input", {
      type: "text",
      placeholder: "Browse… then Save — grey hint text is not a saved path",
      "aria-label": "Expectations / baseline directory",
    });
    /** Baseline can be a local folder OR a git repo (the user's own or someone else's). */
    const baselineSourceSel = el("select", { "aria-label": "Baseline source" },
      el("option", { value: "local" }, "LOCAL FOLDER"),
      el("option", { value: "git" }, "GIT REPOSITORY"));
    const baselineGitUrlInput = el("input", {
      type: "text",
      placeholder: "https://github.com/owner/repo — or owner/repo, git@host:owner/repo.git",
      "aria-label": "Git repository URL",
    });
    const baselineGitRefInput = el("input", {
      type: "text",
      placeholder: "optional — branch, tag or commit (blank = default branch)",
      "aria-label": "Git ref",
    });
    const baselineGitSubdirInput = el("input", {
      type: "text",
      placeholder: "optional — subfolder inside the repo to use as the corpus root",
      "aria-label": "Git subfolder",
    });
    const baselineStatus = el("p", { class: "sub", style: "margin:8px 0 0" }, "");
    const baselineHint = el("p", { class: "sub", style: "margin:10px 0 0" },
      "Pick any messy folder of examples, or point at a git repo — yours or someone else's. A git baseline is shallow-cloned/fetched " +
      "into ~/.clasp/baseline-cache and then used exactly like a folder (DISTILL reads the repo's current ref; private repos use the git " +
      "credentials configured on this machine). The corpus is filtered before anything is read: only relevant " +
      "text/code/doc/config extensions and images are considered; env/key/credential/token files are blocked and " +
      "secret-looking values are redacted before any text leaves this machine. The survey then works in two steps: " +
      "(1) it shows the model ONE compact link tree of the relevant paths (no contents), and the model says where to " +
      "focus; (2) it opens only the focused files (and up to 4 images for visual craft) and builds the bar from that " +
      "evidence. The report below counts what was in the tree, what the model chose and why, what was opened, what " +
      "was visual — with images treated as evidence of criteria, never a template to copy. Set DISTILL " +
      "SAMPLES/BATCHES (or leave 0=auto), Estimate, then Write checklist; the estimate shows the token cost before " +
      "anything is sent. Memories are separate — use Memory → GRASP ingest.");
    const baselineBrowseBtn = el("button", { class: "btn mini", type: "button" }, "BROWSE…");
    const baselineSaveBtn = el("button", { class: "btn", type: "button" }, "SAVE FOLDER");
    const baselineGitSaveBtn = el("button", { class: "btn", type: "button" }, "SYNC REPO");
    const baselineClearBtn = el("button", { class: "btn mini", type: "button" }, "CLEAR");
    const baselineLocalPanel = el("div", {},
      el("label", { class: "field wide" }, el("span", { class: "lbl" }, "EXAMPLES FOLDER"), baselineInput),
      el("div", { class: "action-row", style: "margin-top:12px" }, baselineBrowseBtn, baselineSaveBtn));
    const baselineGitPanel = el("div", { hidden: true },
      el("label", { class: "field wide" }, el("span", { class: "lbl" }, "REPOSITORY URL"), baselineGitUrlInput),
      el("div", { class: "form-grid", style: "margin-top:10px" },
        el("label", { class: "field" }, el("span", { class: "lbl" }, "BRANCH / TAG / COMMIT (OPTIONAL)"), baselineGitRefInput),
        el("label", { class: "field" }, el("span", { class: "lbl" }, "SUBFOLDER (OPTIONAL)"), baselineGitSubdirInput)),
      el("div", { class: "action-row", style: "margin-top:12px" }, baselineGitSaveBtn));
    const distillBtn = el("button", { class: "btn primary", type: "button" }, "WRITE QUALITY CHECKLIST");
    const distillEstimateBtn = el("button", { class: "btn mini", type: "button" }, "ESTIMATE SIZE");
    const distillStatus = el("p", { class: "sub", style: "margin:8px 0 0" }, "");
    const distillReportHost = el("div", {
      class: "distill-report",
      style: "margin-top:12px;white-space:pre-wrap",
    });
    const distillBudgetSaveBtn = el("button", { class: "btn mini", type: "button" }, "SAVE BUDGET");
    distillBudgetSaveBtn.addEventListener("click", async () => {
      distillBudgetSaveBtn.disabled = true;
      try {
        const res = await rpc("saveAgentDefaults", { tokenBudgets: gatherTokenBudgets() });
        applyTokenBudgetsToInputs(res.tokenBudgets);
        notify("Distill budget saved", { tone: "ok", title: "Baseline budget" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Budget save failed" });
      } finally {
        distillBudgetSaveBtn.disabled = false;
      }
    });

    const renderDistillReport = (report) => {
      if (!report) {
        distillReportHost.replaceChildren(
          el("p", { class: "sub", style: "margin:0" },
            "No LAST RUN report yet. If .clasp/standard.md already exists (check STANDARDS), you still have a bar — Estimate → Write checklist to refresh coverage."),
        );
        return;
      }
      const bud = report.budget || {};
      const projects = report.projects || report.map?.projects || [];
      const prios = report.pathPriorities || [];
      const reads = report.pathsRead || [];
      const when = report.at ? new Date(report.at).toLocaleString() : "—";
      const projLines = projects.slice(0, 16).map((p) =>
        `· ${p.root} — ${p.ambition || "?"} · ${p.files || "?"} files` +
        (p.signals?.length ? ` · ${p.signals.slice(0, 4).join(",")}` : ""),
      );
      const readByProject = new Map();
      for (const rel of reads) {
        const key = String(rel).split("/")[0] || "(root)";
        const nested = String(rel).match(/^(apps|packages|projects|examples|sites|websites|demos)\/[^/]+/i);
        const bucket = nested ? nested[0] : key;
        readByProject.set(bucket, (readByProject.get(bucket) || 0) + 1);
      }
      const coverageLines = [...readByProject.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([k, n]) => `· ${k}: ${n} file(s) opened`);
      const sampleLines = reads.slice(0, 24).map((p) => `· ${p}`);
      const imgRead = report.imagesRead || [];
      const imgPass = report.imagePass || "none";
      const blockedSecrets = report.secretFilesBlocked ?? report.map?.secretFiles ?? 0;
      const tree = report.tree || null;
      const kinds = tree?.kinds || {};
      const imgTotal = tree?.images ?? report.map?.imageFiles ?? imgRead.length;
      const focus = report.focus || null;
      const focusItems = focus?.items || [];
      const focusLines = focusItems.slice(0, 24).map((it) =>
        `· ${it.kind || "path"} ${it.path || "?"}` +
        (it.why ? ` — ${it.why}` : "") +
        ((it.files?.length ?? 0) ? ` → ${it.files.length} file(s) read` : "") +
        ((it.images?.length ?? 0) ? `, ${it.images.length} image(s)` : ""),
      );
      const advice =
        focus?.source === "fallback"
          ? "The focus call returned no usable paths this run, so the evidence-first fallback was used — re-run to get an AI focus selection."
          : bud.pathsRead != null && bud.sampleBudget != null && bud.pathsRead < Math.min(6, bud.sampleBudget)
            ? "The focus call picked very few readable files — raise DISTILL SAMPLES or re-run so the survey can look deeper."
            : "This run opened only what the focus call picked from the tree. If a key area (tests, accessibility/interaction, error handling, docs, images) looks missing above, raise DISTILL SAMPLES or adjust the corpus.";
      distillReportHost.replaceChildren(
        el("strong", {}, "LAST CHECKLIST RUN"),
        el("div", { class: "sub", style: "margin-top:4px" },
          `${when} · focus ${focusItems.length || "?"} entr${focusItems.length === 1 ? "y" : "ies"} (${focus?.source || "?"}) · ` +
          `read ${bud.pathsRead ?? reads.length}/${bud.sampleBudget ?? "?"} file(s) · ` +
          `mode ${bud.mode || "auto"}` +
          (bud.sampledChars != null
            ? ` · sampled ${(bud.sampledChars / 1000).toFixed(1)}k/${((bud.sampleCharCap ?? 90000) / 1000).toFixed(0)}k chars`
            : "") +
          (imgRead.length ? ` · images ${imgRead.length}` : "") +
          (blockedSecrets ? ` · ${blockedSecrets} secret-like blocked` : "")),
        focus?.notes ? el("div", { class: "sub", style: "margin-top:8px" }, `Focus notes: ${focus.notes}`) : "",
        tree
          ? el("div", { class: "sub", style: "margin-top:8px" },
              el("strong", {}, "Link tree (the one selection document)"),
              el("div", {},
                `Paths only, no contents: ${tree.textFiles} relevant text file(s) + ${tree.images} image(s) · ` +
                  `${((tree.chars || 0) / 1000).toFixed(1)}k chars${tree.truncated ? " · truncated (folders picked)" : ""}\n` +
                  `By kind: docs ${kinds.docs ?? "?"} (reasoning/decision docs ${tree.reasoningDocs ?? "?"}) · tests ${kinds.tests ?? "?"} · source ${kinds.source ?? "?"} · ui ${kinds.ui ?? "?"} · styles ${kinds.styles ?? "?"} · data ${kinds.data ?? "?"} · configs ${kinds.configs ?? "?"} · scripts ${kinds.scripts ?? "?"} · other ${kinds.other ?? "?"}\n` +
                  `Env/keys/junk excluded; secret-like files blocked before the tree was built: ${blockedSecrets}`))
          : el("div", { class: "sub", style: "margin-top:8px" }, "This report has no tree/focus record (older run)."),
        el("div", { class: "sub", style: "margin-top:8px" }, el("strong", {}, "Where the AI focused (from the tree)")),
        el("div", { class: "sub" },
          focusLines.length
            ? focusLines.join("\n") + (focusItems.length > 24 ? `\n· … +${focusItems.length - 24} more` : "")
            : "(no focus recorded)"),
        el("div", { class: "sub", style: "margin-top:8px" }, el("strong", {}, "Projects sensed")),
        el("div", { class: "sub" }, projLines.length ? projLines.join("\n") : "(none)"),
        el("div", { class: "sub", style: "margin-top:8px" }, el("strong", {}, "Opened by project")),
        el("div", { class: "sub" }, coverageLines.length ? coverageLines.join("\n") : "(none)"),
        el("div", { class: "sub", style: "margin-top:8px" }, el("strong", {}, "Files opened (sample)")),
        el("div", { class: "sub" },
          sampleLines.join("\n") + (reads.length > 24 ? `\n· … +${reads.length - 24} more` : "")),
        el("div", { class: "sub", style: "margin-top:8px" }, advice),
        el("div", { class: "sub", style: "margin-top:8px" },
          el("strong", {}, "Images & secret protection"),
          el("div", {},
            (imgRead.length
              ? `Images shown to the visual pass: ${imgRead.join(", ")}`
              : `Images in tree: ${imgTotal} · visual pass: ${imgPass}${report.imageNote ? ` (${report.imageNote})` : ""}`) +
            `\nSecret-like files blocked by the first-pass filter: ${blockedSecrets}` +
            `\nRead filter: relevant text/code/doc/config extensions only (env/key/credential/token files, lockfiles, maps, minified and generated junk excluded); secret-looking values are redacted from sampled text before any provider call.`)),
        el("div", { class: "sub", style: "margin-top:4px" },
          "Full report: .clasp/distill-last.json · family notes: .clasp/distill-family-notes.md"),
      );
    };

    const refreshDistillReport = async () => {
      try {
        const res = await rpc("getDistillReport", {});
        if (res.report) {
          renderDistillReport(res.report);
          return;
        }
        const conflict = await rpc("standardConflictStatus", { name: "standard" }).catch(() => null);
        if (conflict?.hasAny) {
          distillReportHost.replaceChildren(
            el("strong", {}, "CHECKLIST ON DISK"),
            el("div", { class: "sub", style: "margin-top:4px" },
              [
                conflict.hasProject ? `project .clasp/standard.md (${conflict.projectChars} chars)` : null,
                conflict.hasGlobal ? `global ~/.clasp (${conflict.globalChars} chars)` : null,
                "No distill-last.json for this folder yet — Write checklist to record coverage.",
              ].filter(Boolean).join(" · ")),
          );
          return;
        }
        renderDistillReport(null);
      } catch {
        renderDistillReport(null);
      }
    };
    const mediaToolsHost = el("div", { class: "media-tools" }, skeleton());
    const mediaRestartBanner = el("div", {
      class: "restart-banner",
      hidden: true,
    });
    const refreshMediaTools = async () => {
      mediaToolsHost.replaceChildren(skeleton());
      try {
        const st = await rpc("getMediaToolchain");
        const rows = (st.tools || []).map((t) => {
          const installBtn = el("button", {
            class: "btn mini",
            type: "button",
            disabled: !!t.found || t.installable === false,
            title: t.found ? "Already found" : t.installable === false ? t.detail : `Install ${t.label}`,
          }, t.found ? "INSTALLED" : "INSTALL");
          installBtn.addEventListener("click", async () => {
            installBtn.disabled = true;
            installBtn.textContent = "INSTALLING…";
            try {
              const res = await rpc("installMediaTool", { tool: t.id });
              if (!res.ok) throw new Error(res.error || res.summary || "install failed");
              notify(res.summary || "installed", { tone: "ok", title: "Media tool" });
              if (res.restartRequired) showRestartBanner(res.summary);
              await refreshMediaTools();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Install failed" });
              installBtn.disabled = false;
              installBtn.textContent = "INSTALL";
            }
          });
          return el("div", { class: `media-tool-row ${t.found ? "ok" : "miss"}` },
            el("div", { class: "media-tool-copy" },
              el("strong", {}, t.label),
              el("div", { class: "sub" }, t.detail),
              el("div", { class: "sub" }, `needs: ${(t.needs || []).join(" · ")}`)),
            installBtn);
        });
        const integrations = await rpc("integrationsList").catch(() => []);
        const integrationRows = (integrations || []).map((item) => {
          const install = el("button", {
            class: "btn mini", type: "button",
            disabled: !!item.installed || !!item.repair,
            title: item.repair || "Install pinned checksummed component into the CLASP-managed store",
          }, item.installed ? "INSTALLED" : "INSTALL");
          install.addEventListener("click", async () => {
            install.disabled = true;
            try { await rpc("integrationInstall", { id: item.id }); await refreshMediaTools(); }
            catch (err) { notify(err.message, { tone: "error", title: "Component install" }); install.disabled = false; }
          });
          const uninstall = el("button", { class: "btn mini btn-ghost", type: "button", disabled: !item.installed }, "UNINSTALL");
          uninstall.addEventListener("click", async () => {
            uninstall.disabled = true;
            try { await rpc("integrationUninstall", { id: item.id, version: item.version }); await refreshMediaTools(); }
            catch (err) { notify(err.message, { tone: "error", title: "Component uninstall" }); uninstall.disabled = false; }
          });
          const start = el("button", { class: "btn mini", type: "button", disabled: !item.service || !item.installed || item.running }, "START");
          const stop = el("button", { class: "btn mini btn-ghost", type: "button", disabled: !item.running }, "STOP");
          const logs = el("button", { class: "btn mini btn-ghost", type: "button" }, "LOGS");
          start.addEventListener("click", async () => { try { await rpc("integrationStart", { id: item.id }); await refreshMediaTools(); } catch (err) { notify(err.message, { tone: "error", title: "Component start" }); } });
          stop.addEventListener("click", async () => { try { await rpc("integrationStop", { id: item.id }); await refreshMediaTools(); } catch (err) { notify(err.message, { tone: "error", title: "Component stop" }); } });
          logs.addEventListener("click", async () => { try { const out = await rpc("integrationLogs", { id: item.id }); notify(out.logs || "No logs yet.", { title: `${item.displayName} logs` }); } catch (err) { notify(err.message, { tone: "error", title: "Component logs" }); } });
          return el("div", { class: `media-tool-row ${item.installed ? "ok" : "miss"}` },
            el("div", { class: "media-tool-copy" },
              el("strong", {}, `${item.displayName}${item.recommended ? " · recommended" : ""}`),
              el("div", { class: "sub" }, `${item.version} · ${item.sizeBytes ? `${Math.round(item.sizeBytes / 1_000_000)} MB · ` : ""}${item.license} · ${item.healthy ? "healthy" : item.installed ? "installed / idle" : "not installed"}`),
              item.repair ? el("div", { class: "sub" }, item.repair) : null,
              el("details", { class: "sub" },
                el("summary", {}, "Advanced lifecycle"),
                el("div", { class: "action-row", style: "margin-top:8px" }, start, stop, logs))),
            el("div", { class: "action-row" }, install, uninstall));
        });
        mediaToolsHost.replaceChildren(
          el("p", { class: "sub", style: "margin:0 0 10px" },
            `Bins dir: ${st.claspBin || "~/.clasp/bin"}. ${st.visionNote || ""}`),
          ...rows,
          el("div", { class: "lbl", style: "margin-top:14px" }, "MANAGED OPTIONAL COMPONENTS"),
          ...integrationRows);
      } catch (err) {
        mediaToolsHost.replaceChildren(el("div", { class: "empty" }, err.message));
      }
    };
    const showRestartBanner = (reason) => {
      const restartBtn = el("button", { class: "btn primary", type: "button" }, "RESTART CLASP");
      restartBtn.addEventListener("click", async () => {
        restartBtn.disabled = true;
        try {
          await rpc("relaunchApp");
        } catch (err) {
          notify(err.message || "relaunch failed — quit and reopen CLASP manually", {
            tone: "error",
            title: "Restart",
          });
          restartBtn.disabled = false;
        }
      });
      const laterBtn = el("button", { class: "btn mini", type: "button" }, "LATER");
      laterBtn.addEventListener("click", () => {
        mediaRestartBanner.hidden = true;
        mediaRestartBanner.replaceChildren();
      });
      mediaRestartBanner.hidden = false;
      mediaRestartBanner.replaceChildren(
        el("strong", {}, "Restart required"),
        el("span", { class: "sub" },
          ` ${reason || "Toolchain changed"} — restart so PATH / bin overrides load cleanly.`),
        el("div", { class: "action-row", style: "margin-top:8px" }, restartBtn, laterBtn));
    };
    const probeOnPromoteInput = el("input", {
      type: "checkbox",
      id: "probeOnPromote",
      "aria-label": "Test memories before approving them",
    });
    const probeOnPromoteRow = el("label", { class: "field setup-toggle-row" },
      probeOnPromoteInput,
      el("span", { class: "setup-toggle-copy" },
        el("strong", {}, "Test memories before approving them"),
        el("span", { class: "sub" },
          "When you approve a saved memory, ask the AI once: “Could you actually use this?” " +
          "If the answer is too vague, approval is blocked so weak memories don’t steer future work. " +
          "Needs a working AI provider in SETUP.")));
    const mcpPortInput = el("input", {
      type: "number",
      id: "setupMcpPort",
      min: "1024",
      max: "65535",
      value: "7878",
      "aria-label": "MCP port",
    });
    const mcpFullControlInput = el("input", {
      type: "checkbox",
      id: "setupMcpFullControl",
      "aria-label": "Developer project control for MCP debugging",
    });
    const mcpFullControlRow = el("label", {
      class: "field setup-toggle-row mcp-full-control-row",
      title: "Ephemeral developer capability — never persists across stop, project change, or relaunch.",
    },
      mcpFullControlInput,
      el("span", { class: "setup-toggle-copy" },
        el("strong", {}, "DEV PROJECT CONTROL"),
        el("span", { class: "sub" },
          "Live benchmark/debug only. Exposes the real project tool registry, including write, " +
          "shell, git, and delete, to localhost MCP without per-call approval. OFF by default and never persisted.")));
    const mcpStatusEl = el("p", { class: "sub", id: "setupMcpStatus", style: "margin:8px 0 0" }, "");
    const mcpUrlEl = el("code", { class: "setup-mcp-url", style: "display:block; margin-top:6px; word-break:break-all" }, "");
    const mcpHealthEl = el("code", { class: "setup-mcp-url", style: "display:block; margin-top:4px; word-break:break-all; color:#9aa38c" }, "");
    const mcpSnippetEl = el("pre", {
      class: "setup-mcp-snippet",
      style: "margin:8px 0 0; padding:10px; overflow:auto; max-height:120px; font-size:11px",
    }, "");
    const mcpHandoffEl = el("textarea", {
      class: "setup-mcp-handoff",
      rows: "12",
      readonly: "readonly",
      "aria-label": "Handoff prompt for other LLM",
      style: "margin-top:8px; width:100%; font-size:11px; font-family:var(--mono)",
    });
    const mcpBridgeToolsEl = el("div", { class: "sub", style: "margin-top:8px; white-space:pre-wrap" }, "");
    const mcpCuratedToolsEl = el("div", { class: "sub", style: "margin-top:6px; white-space:pre-wrap; max-height:100px; overflow:auto" }, "");
    const mcpStartBtn = el("button", {
      class: "btn primary",
      type: "button",
      id: "setupMcpStart",
      title: "Start the localhost MCP bridge and shrink to MCP HUD",
    }, "START MCP MODE");
    const mcpStopBtn = el("button", {
      class: "btn danger",
      type: "button",
      id: "setupMcpStop",
      title: "Stop the MCP bridge and restore the full window",
      hidden: true,
    }, "STOP MCP MODE");
    const mcpCopySnippetBtn = el("button", { class: "btn mini", type: "button" }, "COPY CURSOR CONFIG");
    const mcpCopyHandoffBtn = el("button", { class: "btn mini", type: "button" }, "COPY HANDOFF FOR LLM");
    const mcpCopyUrlBtn = el("button", { class: "btn mini", type: "button" }, "COPY URL");
    const mcpClientConfig = el("textarea", {
      rows: "5",
      "aria-label": "External MCP config",
      placeholder:
        'Paste a URL, or Cursor JSON:\n{\n  "mcpServers": {\n    "my-server": { "url": "http://127.0.0.1:3000/mcp" }\n  }\n}',
    });
    const mcpClientName = el("input", {
      type: "text",
      placeholder: "optional name override",
      "aria-label": "MCP server name",
    });
    const mcpClientList = el("div", { class: "mcp-client-list", style: "margin-top:10px" });
    let mcpPrepared = null;
    const mcpInstallKind = el("select", {}, ...[["catalog", "Catalog — filesystem / fetch"], ["npm", "Custom npm package"], ["python", "Custom Python distribution"], ["http", "Remote HTTP endpoint"]].map(([value, label]) => el("option", { value }, label)));
    const mcpInstallPackage = el("input", { type: "text", placeholder: "filesystem or fetch" });
    const mcpInstallVersion = el("input", { type: "text", placeholder: "Optional — resolution pins an exact version" });
    const mcpInstallEntry = el("input", { type: "text", placeholder: "npm bin name / Python module (e.g. mcp_server_fetch)" });
    const mcpInstallArgs = el("textarea", { rows: "2", placeholder: "Optional arguments — one argument per line, no shell quoting" });
    const mcpRuntimePath = el("input", { type: "text", placeholder: "Auto-detect installed Node.js / Python; copied after approval" });
    const mcpPickRuntime = el("button", { type: "button", class: "btn mini" }, "BROWSE RUNTIME");
    const mcpPrepareBtn = el("button", { type: "button", class: "btn mini" }, "PREPARE INSTALL");
    const mcpInstallBtn = el("button", { type: "button", class: "btn mini primary", disabled: true }, "INSTALL & CONNECT");
    const mcpInstallReceipt = el("pre", { class: "sub", style: "white-space:pre-wrap;max-height:320px;overflow:auto;margin:12px 0", "aria-live": "polite" });
    const field = (label, input) => el("label", { class: "field wide" }, el("span", { class: "lbl" }, label), input);
    const mcpManagedPanel = el("details", { class: "setup-disclosure", style: "margin-top:16px" },
      el("summary", { class: "lbl" }, "MANAGED MCP INSTALLATION"),
      el("p", { class: "sub" }, "Install a catalog server or custom package without constructing launch commands. CLASP locks dependencies and copies the selected runtime into its own install storage. No environments are placed in your project. Third-party servers run with your account privileges, not a workspace sandbox. Build hooks stay disabled."),
      field("SOURCE", mcpInstallKind), field("PACKAGE / ENDPOINT", mcpInstallPackage), field("VERSION", mcpInstallVersion),
      field("ENTRYPOINT", mcpInstallEntry), field("ARGUMENTS", mcpInstallArgs), field("RUNTIME EXECUTABLE (OPTIONAL)", mcpRuntimePath),
      el("div", { class: "action-row" }, mcpPickRuntime, mcpPrepareBtn, mcpInstallBtn), mcpInstallReceipt);
    const showMcpProposal = (proposal) => { mcpPrepared = proposal; mcpInstallBtn.disabled = !proposal?.id || !proposal?.hash; mcpInstallReceipt.textContent = JSON.stringify(proposal, null, 2); mcpManagedPanel.open = true; };
    for (const input of [mcpInstallKind, mcpInstallPackage, mcpInstallVersion, mcpInstallEntry, mcpInstallArgs, mcpRuntimePath]) input.addEventListener("input", () => { mcpPrepared = null; mcpInstallBtn.disabled = true; });
    mcpPickRuntime.addEventListener("click", async () => {
      try { const out = await rpc("pickMcpRuntime"); if (out.path) { mcpRuntimePath.value = out.path; mcpPrepared = null; mcpInstallBtn.disabled = true; } }
      catch (error) { notify(error.message, { tone: "error", title: "MCP runtime" }); }
    });
    mcpPrepareBtn.addEventListener("click", async () => {
      const scope = await askMcpScope(mcpInstallPackage.value.trim()); if (!scope) return;
      mcpPrepareBtn.disabled = true; mcpInstallBtn.disabled = true;
      mcpInstallReceipt.textContent = "Resolving exact versions, dependency integrity and runtime files. No package code is executed.";
      try {
        showMcpProposal(await rpc("prepareMcpInstall", { kind: mcpInstallKind.value, package: mcpInstallPackage.value.trim(), scope,
          ...(mcpInstallVersion.value.trim() ? { version: mcpInstallVersion.value.trim() } : {}),
          ...(mcpInstallEntry.value.trim() ? { entrypoint: mcpInstallEntry.value.trim() } : {}),
          ...(mcpRuntimePath.value.trim() ? { runtimeExecutable: mcpRuntimePath.value.trim() } : {}), args: mcpInstallArgs.value.split(/\r?\n/).filter(line => line.length) }));
      } catch (error) { mcpInstallReceipt.textContent = error.message; notify(error.message, { tone: "error", title: "MCP resolution" }); }
      finally { mcpPrepareBtn.disabled = false; }
    });
    mcpInstallBtn.addEventListener("click", async () => {
      if (!mcpPrepared) return; mcpInstallBtn.disabled = true;
      try {
        const out = await rpc("installMcpProposal", { id: mcpPrepared.id, hash: mcpPrepared.hash });
        mcpInstallReceipt.textContent = JSON.stringify(out, null, 2);
        if (!out.ok) throw new Error(out.error || "MCP install did not activate");
        mcpPrepared = null; await refreshMcpClientList();
        notify("MCP installed and connected. A new run will include its schemas in the live tool list.", { tone: "ok", title: "MCP" });
      } catch (error) { notify(error.message, { tone: "error", title: "MCP installation" }); mcpInstallBtn.disabled = !mcpPrepared; }
    });
    const mcpImplementBtn = el("button", {
      class: "btn primary",
      type: "button",
      title: "Probe the server, then ask project vs global before saving",
    }, "IMPLEMENT EXTERNAL");
    const mcpRefreshClientsBtn = el("button", { class: "btn mini", type: "button" }, "REFRESH CONNECTIONS");

    // --- ASSISTANT MODE (compact HUD, no MCP) ---------------------------------
    const assistantStatusEl = el("p", { class: "sub", id: "setupAssistantStatus", style: "margin:8px 0 0" }, "");
    const assistantStartBtn = el("button", {
      class: "btn primary",
      type: "button",
      title: "Shrink to assistant HUD (does not start MCP)",
    }, "START ASSISTANT MODE");
    const assistantStopBtn = el("button", {
      class: "btn danger",
      type: "button",
      title: "Exit assistant HUD",
      hidden: true,
    }, "EXIT ASSISTANT MODE");
    const assistantTtsEngine = el("select", { "aria-label": "TTS engine" },
      el("option", { value: "native" }, "Native (system)"),
      el("option", { value: "gemini" }, "Gemini TTS"));
    const assistantSpeakOnDone = el("input", {
      type: "checkbox",
      id: "assistantSpeakOnDone",
      "aria-label": "Speak on done",
    });
    const assistantTtsRateValue = el("span", {
      class: "sub",
      style: "min-width:3.2em; text-align:right; font-weight:900",
    }, "1.00×");
    const assistantTtsRate = el("input", {
      type: "range",
      min: "0.5",
      max: "2",
      step: "0.05",
      value: "1",
      "aria-label": "TTS speed",
      style: "width:100%",
    });
    const syncTtsRateLabel = () => {
      const n = Number(assistantTtsRate.value);
      assistantTtsRateValue.textContent = `${(Number.isFinite(n) ? n : 1).toFixed(2)}×`;
    };
    const GEMINI_TTS_VOICES = [
      ["Zephyr", "Bright"],
      ["Puck", "Upbeat"],
      ["Charon", "Informative"],
      ["Kore", "Firm"],
      ["Fenrir", "Excitable"],
      ["Leda", "Youthful"],
      ["Orus", "Firm"],
      ["Aoede", "Breezy"],
      ["Callirrhoe", "Easy-going"],
      ["Autonoe", "Bright"],
      ["Enceladus", "Breathy"],
      ["Iapetus", "Clear"],
      ["Umbriel", "Easy-going"],
      ["Algieba", "Smooth"],
      ["Despina", "Smooth"],
      ["Erinome", "Clear"],
      ["Algenib", "Gravelly"],
      ["Rasalgethi", "Informative"],
      ["Laomedeia", "Upbeat"],
      ["Achernar", "Soft"],
      ["Alnilam", "Firm"],
      ["Schedar", "Even"],
      ["Gacrux", "Mature"],
      ["Pulcherrima", "Forward"],
      ["Achird", "Friendly"],
      ["Zubenelgenubi", "Casual"],
      ["Vindemiatrix", "Gentle"],
      ["Sadachbia", "Lively"],
      ["Sadaltager", "Knowledgeable"],
      ["Sulafat", "Warm"],
    ];
    const assistantGeminiVoice = el("select", { "aria-label": "Gemini TTS voice" },
      ...GEMINI_TTS_VOICES.map(([name, feel]) =>
        el("option", { value: name }, `${name} — ${feel}`)));
    const assistantGeminiModel = el("input", {
      type: "text",
      placeholder: "gemini-3.1-flash-tts-preview",
      "aria-label": "Gemini TTS model",
    });
    const assistantGeminiKeyStatus = el("p", { class: "sub", style: "margin:6px 0 0" }, "");
    const assistantGeminiOverride = el("input", {
      type: "password",
      placeholder: "optional TTS-only key",
      autocomplete: "off",
      "aria-label": "Gemini TTS API key override",
    });
    const assistantClearOverrideBtn = el("button", {
      class: "btn",
      type: "button",
      title: "Remove TTS override key",
    }, "CLEAR OVERRIDE");
    const assistantNativeVoice = el("select", { "aria-label": "Native TTS voice" },
      el("option", { value: "" }, "System default"));
    const assistantTtsPreviewBtn = el("button", {
      class: "btn primary",
      type: "button",
      title: "Play a short sample with the selected engine and voice",
    }, "PREVIEW VOICE");
    const assistantTtsPreviewStatus = el("span", { class: "sub", style: "margin:0" }, "");
    const assistantNativePanel = el("div", { class: "setup-engine-panel", dataset: { engine: "native" } },
      el("label", { class: "field", style: "margin-top:10px" },
        el("span", { class: "lbl" }, "NATIVE VOICE"),
        assistantNativeVoice));
    const assistantGeminiPanel = el("div", { class: "setup-engine-panel", dataset: { engine: "gemini" }, hidden: true },
      assistantGeminiKeyStatus,
      el("label", { class: "field", style: "margin-top:8px" },
        el("span", { class: "lbl" }, "VOICE"),
        assistantGeminiVoice),
      el("label", { class: "field", style: "margin-top:8px" },
        el("span", { class: "lbl" }, "MODEL"),
        assistantGeminiModel),
      el("label", { class: "field", style: "margin-top:8px" },
        el("span", { class: "lbl" }, "OPTIONAL KEY OVERRIDE"),
        assistantGeminiOverride,
        el("span", { class: "sub", style: "margin-top:4px" },
          "Only needed if you have no Gemini provider key (or want a separate TTS key).")),
      el("div", { class: "action-row", style: "margin-top:8px" }, assistantClearOverrideBtn));
    const syncAssistantTtsPanels = (eng) => {
      const engine = eng === "gemini" ? "gemini" : "native";
      assistantNativePanel.hidden = engine !== "native";
      assistantGeminiPanel.hidden = engine !== "gemini";
    };
    const fillNativeVoices = () => {
      try {
        if (!window.speechSynthesis) return;
        const voices = window.speechSynthesis.getVoices() || [];
        const cur = assistantNativeVoice.value;
        assistantNativeVoice.replaceChildren(el("option", { value: "" }, "System default"));
        for (const v of voices) {
          assistantNativeVoice.appendChild(
            el("option", { value: v.voiceURI || v.name }, `${v.name} (${v.lang})`),
          );
        }
        if (cur) assistantNativeVoice.value = cur;
      } catch {
        /* ignore */
      }
    };
    fillNativeVoices();
    if (window.speechSynthesis) {
      window.speechSynthesis.onvoiceschanged = fillNativeVoices;
    }
    const paintAssistantSetup = (prefs) => {
      const on = !!prefs?.assistantModeEnabled || !!ctx.isAssistantHud?.();
      assistantStartBtn.hidden = on;
      assistantStopBtn.hidden = !on;
      assistantStatusEl.textContent = on
        ? "ASSISTANT MODE ON — compact HUD"
        : "Off — full window";
      const eng = prefs?.ttsEngine === "gemini" ? "gemini" : "native";
      assistantTtsEngine.value = eng;
      syncAssistantTtsPanels(eng);
      assistantSpeakOnDone.checked = !!prefs?.ttsSpeakOnDone;
      const rate = Number(prefs?.ttsRate);
      assistantTtsRate.value = String(
        Number.isFinite(rate) ? Math.min(2, Math.max(0.5, rate)) : 1,
      );
      syncTtsRateLabel();
      const gVoice = prefs?.ttsGeminiVoice || "Kore";
      if (![...assistantGeminiVoice.options].some((o) => o.value === gVoice)) {
        assistantGeminiVoice.appendChild(el("option", { value: gVoice }, gVoice));
      }
      assistantGeminiVoice.value = gVoice;
      assistantGeminiModel.value = prefs?.ttsGeminiModel || "gemini-3.1-flash-tts-preview";
      if (prefs?.ttsNativeVoice) assistantNativeVoice.value = prefs.ttsNativeVoice;
      const ks = prefs?.ttsGeminiKeyStatus || "missing";
      assistantGeminiKeyStatus.textContent =
        ks === "provider"
          ? "Using Gemini provider API key"
          : ks === "override"
            ? "Using TTS override key"
            : "No Gemini provider key — set override below or add Gemini in Providers";
      if (prefs?.ttsHasOverrideKey) {
        assistantGeminiOverride.placeholder = "•••••••• (override set)";
      }
    };
    const persistAssistantPrefs = async (patch) => {
      const res = await rpc("saveAssistantPrefs", patch || {});
      paintAssistantSetup(res);
      return res;
    };
    assistantTtsEngine.addEventListener("change", () => {
      syncAssistantTtsPanels(assistantTtsEngine.value);
      void persistAssistantPrefs({ ttsEngine: assistantTtsEngine.value });
    });
    assistantSpeakOnDone.addEventListener("change", () => {
      const on = !!assistantSpeakOnDone.checked;
      void persistAssistantPrefs({ ttsSpeakOnDone: on }).then(() => {
        window.dispatchEvent(new CustomEvent("clasp:assistant-tts", { detail: { on } }));
      });
    });
    assistantTtsRate.addEventListener("input", () => {
      syncTtsRateLabel();
    });
    assistantTtsRate.addEventListener("change", () => {
      syncTtsRateLabel();
      void persistAssistantPrefs({ ttsRate: Number(assistantTtsRate.value) });
    });
    assistantGeminiVoice.addEventListener("change", () => {
      void persistAssistantPrefs({ ttsGeminiVoice: assistantGeminiVoice.value });
    });
    assistantGeminiModel.addEventListener("change", () => {
      void persistAssistantPrefs({ ttsGeminiModel: assistantGeminiModel.value });
    });
    assistantNativeVoice.addEventListener("change", () => {
      void persistAssistantPrefs({ ttsNativeVoice: assistantNativeVoice.value });
    });
    assistantGeminiOverride.addEventListener("change", () => {
      const v = String(assistantGeminiOverride.value || "").trim();
      if (!v) return;
      void persistAssistantPrefs({ ttsGeminiApiKeyOverride: v }).then(() => {
        assistantGeminiOverride.value = "";
      });
    });
    assistantClearOverrideBtn.addEventListener("click", () => {
      void persistAssistantPrefs({ clearTtsGeminiOverride: true });
    });
    const TTS_PREVIEW_LINE = "Hi — this is CLASP with the selected voice.";
    assistantTtsPreviewBtn.addEventListener("click", async () => {
      assistantTtsPreviewBtn.disabled = true;
      assistantTtsPreviewStatus.textContent = "Playing…";
      try {
        const eng = assistantTtsEngine.value === "gemini" ? "gemini" : "native";
        await persistAssistantPrefs({
          ttsEngine: eng,
          ttsNativeVoice: assistantNativeVoice.value,
          ttsGeminiVoice: assistantGeminiVoice.value,
          ttsGeminiModel: assistantGeminiModel.value,
          ttsRate: Number(assistantTtsRate.value),
        });
        if (eng === "native") {
          if (!window.speechSynthesis) throw new Error("native TTS unavailable");
          window.speechSynthesis.cancel();
          await new Promise((resolve, reject) => {
            const u = new SpeechSynthesisUtterance(TTS_PREVIEW_LINE);
            const rate = Number(assistantTtsRate.value);
            u.rate = Number.isFinite(rate) ? Math.min(2, Math.max(0.5, rate)) : 1;
            const uri = assistantNativeVoice.value;
            if (uri) {
              const voices = window.speechSynthesis.getVoices() || [];
              const hit = voices.find((v) => v.voiceURI === uri || v.name === uri);
              if (hit) u.voice = hit;
            }
            u.onend = () => resolve();
            u.onerror = () => reject(new Error("native preview failed"));
            window.speechSynthesis.speak(u);
          });
        } else {
          const res = await rpc("assistantSpeak", { text: TTS_PREVIEW_LINE });
          if (!res?.ok) throw new Error(res?.error || "Gemini TTS preview failed");
          if (res.audioBase64) {
            const mime = res.mimeType || "audio/wav";
            const rate = Number(assistantTtsRate.value);
            await window.UI.playAudioBase64(res.audioBase64, mime, {
              playbackRate: Number.isFinite(rate) ? rate : 1,
            });
          }
        }
        assistantTtsPreviewStatus.textContent = "Done";
        window.setTimeout(() => {
          if (assistantTtsPreviewStatus.textContent === "Done") {
            assistantTtsPreviewStatus.textContent = "";
          }
        }, 1600);
      } catch (err) {
        assistantTtsPreviewStatus.textContent = "";
        notify(err.message || String(err), { tone: "error", title: "TTS preview" });
      } finally {
        assistantTtsPreviewBtn.disabled = false;
      }
    });
    assistantStartBtn.addEventListener("click", async () => {
      try {
        await persistAssistantPrefs({ assistantModeEnabled: true });
        await ctx.setAssistantHud(true);
        paintAssistantSetup({ ...(await rpc("getAssistantPrefs")), assistantModeEnabled: true });
        notify("Assistant mode on", { tone: "ok", title: "Assistant" });
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Assistant" });
      }
    });
    assistantStopBtn.addEventListener("click", async () => {
      try {
        await ctx.setAssistantHud(false);
        await persistAssistantPrefs({ assistantModeEnabled: false });
        notify("Assistant mode off", { tone: "ok", title: "Assistant" });
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Assistant" });
      }
    });
    void rpc("getAssistantPrefs").then(paintAssistantSetup).catch(() => paintAssistantSetup({}));

    const askMcpScope = async (label) => {
      const choice = await choiceDialog({
        title: "MCP scope",
        message:
          `Implement ${label} for this project only, or globally for every CLASP project?\n\n` +
          "Project → .clasp/mcp-clients.json in the workdir.\n" +
          "Global → ~/.clasp/mcp-clients.json.",
        options: [
          { id: "project", label: "THIS PROJECT", primary: true },
          { id: "global", label: "GLOBAL" },
        ],
        cancelLabel: "Cancel",
      });
      if (choice === "project" || choice === "global") return choice;
      return null;
    };

    const refreshMcpClientList = async () => {
      try {
        const res = await rpc("listMcpClients");
        const servers = Array.isArray(res?.servers) ? res.servers : [];
        if (!servers.length) {
          mcpClientList.replaceChildren(
            el("p", { class: "sub", style: "margin:0" },
              "No external MCP servers yet. Paste a config above and IMPLEMENT EXTERNAL."));
          return;
        }
        setChildren(mcpClientList, servers.map((s) => {
          const tools = Array.isArray(s.tools) ? s.tools : [];
          const row = el("div", {
            class: "mcp-client-row",
            style: "border-top:1px solid var(--line,#333); padding:10px 0; display:grid; gap:6px",
          },
            el("div", {},
              el("strong", {}, s.name),
              el("span", { class: "sub" },
                ` · ${s.scope} · ${s.status}` +
                (s.connected ? " · connected" : "") +
                ` · ${tools.length} tool(s)`)),
            el("div", { class: "sub" },
              s.transport === "http"
                ? (s.url || "")
                : `${s.command || ""} ${(s.args || []).join(" ")}`.trim()),
            s.lastError
              ? el("div", { class: "fail", style: "font-size:11px" }, s.lastError)
              : null,
            tools.length
              ? el("div", { class: "sub", style: "font-size:10px" },
                  tools.slice(0, 12).map((t) => t.name).join(", ") +
                  (tools.length > 12 ? "…" : ""))
              : null,
            el("div", { class: "action-row" }));
          const actions = row.querySelector(".action-row");
          const mk = (label, fn, cls = "btn mini") => {
            const b = el("button", { class: cls, type: "button" }, label);
            b.addEventListener("click", async () => {
              b.disabled = true;
              try {
                await fn();
                await refreshMcpClientList();
              } catch (err) {
                notify(err.message || String(err), { tone: "error", title: "MCP client" });
              } finally {
                b.disabled = false;
              }
            });
            return b;
          };
          if (s.transport === "http") actions.append(mk("AUTHORIZE", async () => {
            const out = await rpc("authorizeMcpClient", { id: s.id });
            if (!out?.ok) throw new Error(out?.error || "authorization failed");
          }));
          if (s.managedInstall) {
            actions.append(mk("RECEIPT / ERRORS", async () => {
              const out = await rpc("manageMcpInstall", { id: s.id, action: "details" });
              mcpManagedPanel.open = true; mcpInstallReceipt.textContent = JSON.stringify(out, null, 2);
            }));
            actions.append(mk("UPDATE", async () => { showMcpProposal(await rpc("manageMcpInstall", { id: s.id, action: "update" })); }));
            for (const action of ["rollback", "uninstall"]) actions.append(mk(action.toUpperCase(), async () => {
              if (!await confirmDialog({ title: `${action} managed MCP`, message: `${action} ${s.name}? Previous files remain recoverable. Project dependencies are untouched.`, confirmLabel: action.toUpperCase(), danger: true })) return;
              const out = await rpc("manageMcpInstall", { id: s.id, action });
              mcpManagedPanel.open = true; mcpInstallReceipt.textContent = JSON.stringify(out, null, 2);
            }, "btn mini danger"));
          }
          if (s.status !== "enabled" || !s.connected) {
            actions.append(mk("ENABLE", async () => {
              const out = await rpc("setMcpClientStatus", { id: s.id, status: "enabled" });
              if (!out?.ok) throw new Error(out?.error || "enable failed");
              notify(`${s.name} enabled`, { tone: "ok", title: "MCP client" });
            }));
          }
          if (s.status === "enabled") {
            actions.append(mk("DISABLE", async () => {
              const out = await rpc("setMcpClientStatus", { id: s.id, status: "disabled" });
              if (!out?.ok) throw new Error(out?.error || "disable failed");
              notify(`${s.name} disabled`, { tone: "ok", title: "MCP client" });
            }));
          }
          actions.append(mk("REMOVE", async () => {
            const ok = await confirmDialog({
              title: "Remove MCP server",
              message: `Remove ${s.name} (${s.scope})?`,
              confirmLabel: "Remove",
              danger: true,
            });
            if (!ok) return;
            const out = await rpc("removeMcpClient", { id: s.id });
            if (!out?.ok) throw new Error(out?.error || "remove failed");
            notify(`Removed ${s.name}`, { tone: "ok", title: "MCP client" });
          }, "btn mini danger"));
          return row;
        }));
      } catch (err) {
        mcpClientList.replaceChildren(
          el("span", { class: "fail" }, "failed — "), err.message || String(err));
      }
    };

    const paintMcpServe = (st) => {
      const running = !!st?.running;
      const enabled = !!st?.enabled;
      if (st?.port) mcpPortInput.value = String(st.port);
      mcpStartBtn.hidden = running;
      mcpStopBtn.hidden = !running;
      mcpStartBtn.disabled = false;
      mcpStopBtn.disabled = false;
      mcpFullControlInput.checked = !!st?.fullControl;
      mcpFullControlRow.classList.toggle("is-active", !!st?.fullControl);
      mcpStatusEl.textContent = running
        ? (st?.fullControl
          ? "MCP MODE ON — DEV PROJECT CONTROL · project bound · ephemeral"
          : "MCP MODE ON — SAFE CURATED · project bound")
        : (enabled
          ? (st.error ? `Configured but not listening: ${st.error}` : "Configured — press START MCP MODE")
          : "Off — start the server, then give the handoff below to the other LLM");
      mcpUrlEl.textContent = st?.url || "http://127.0.0.1:7878/mcp";
      mcpHealthEl.textContent = st?.healthUrl || "http://127.0.0.1:7878/health";
      mcpSnippetEl.textContent = st?.cursorSnippet || "";
      mcpHandoffEl.value = st?.handoffPrompt || "";
      const bridge = Array.isArray(st?.bridgeTools) ? st.bridgeTools : [];
      mcpBridgeToolsEl.textContent = bridge.length
        ? bridge.map((t) => `${t.name} — ${t.blurb}`).join("\n")
        : "";
      const curated = Array.isArray(st?.curatedTools) ? st.curatedTools : [];
      mcpCuratedToolsEl.textContent = curated.length
        ? `${st?.fullControl ? "clasp_tool_call project-control allowlist" : "clasp_tool_call safe allowlist"}:\n${curated.join(", ")}`
        : "";
    };

    const refreshMcpSetup = async () => {
      try {
        const st = await rpc("getMcpStatus");
        paintMcpServe(st);
      } catch (err) {
        mcpStatusEl.textContent = err.message || String(err);
      }
      await refreshMcpClientList();
    };

    const copyText = async (text, label) => {
      try {
        if (!(await copyTextToClipboard(text || ""))) throw new Error("clipboard write denied");
        notify(`Copied ${label}`, { tone: "ok", title: "MCP" });
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Copy failed" });
      }
    };
    mcpCopySnippetBtn.addEventListener("click", () => copyText(mcpSnippetEl.textContent, "Cursor config"));
    mcpCopyHandoffBtn.addEventListener("click", () => copyText(mcpHandoffEl.value, "handoff prompt"));
    mcpCopyUrlBtn.addEventListener("click", () => copyText(mcpUrlEl.textContent, "MCP URL"));

    const setMcpModeRunning = async (enabled) => {
      const port = Number(mcpPortInput.value);
      const res = await rpc("setMcpServer", {
        enabled,
        port: Number.isFinite(port) ? port : 7878,
        fullControl: enabled && !!mcpFullControlInput.checked,
      });
      paintMcpServe(res);
      if (typeof ctx.setMcpHud === "function") {
        await ctx.setMcpHud(!!res.enabled && !!res.running);
      }
      window.dispatchEvent(new CustomEvent("clasp:mcp-changed", {
        detail: { enabled: !!res.enabled },
      }));
      return res;
    };

    mcpFullControlInput.addEventListener("change", async () => {
      if (mcpFullControlInput.checked) {
        const yes = await confirmDialog({
          title: "Enable MCP developer project control?",
          danger: true,
          confirmLabel: "ENABLE PROJECT CONTROL",
          message:
            "This grants localhost MCP clients direct access to project-scoped writes, delete, visual " +
            "verification, and the real CLASP task loop. Arbitrary shell, installers, custom execution, " +
            "git commit, and global-memory mutation stay excluded from the bridge's own tool surface. A task " +
            "started with clasp_run_task(readOnly=false) runs CLASP's own loop in the project and may execute " +
            "project commands, such as the project's test command. Use only for a supervised live benchmark. " +
            "It resets on MCP stop, project change, or relaunch.",
        });
        if (!yes) {
          mcpFullControlInput.checked = false;
          return;
        }
      }
      mcpFullControlRow.classList.toggle("is-active", !!mcpFullControlInput.checked);
      try {
        const current = await rpc("getMcpStatus");
        if (current?.running) {
          const res = await rpc("setMcpServer", {
            enabled: true,
            port: Number(mcpPortInput.value) || 7878,
            fullControl: !!mcpFullControlInput.checked,
          });
          paintMcpServe(res);
          notify(
            res?.fullControl
              ? "MCP DEV PROJECT CONTROL active — supervised debugging only"
              : "MCP returned to safe curated tools",
            { tone: res?.fullControl ? "warn" : "ok", title: "MCP" },
          );
        } else if (mcpFullControlInput.checked) {
          mcpStatusEl.textContent =
            "DEV PROJECT CONTROL armed for the next MCP start — ephemeral · supervised debugging only";
        }
      } catch (err) {
        mcpFullControlInput.checked = !mcpFullControlInput.checked;
        mcpFullControlRow.classList.toggle("is-active", !!mcpFullControlInput.checked);
        notify(err.message || String(err), { tone: "error", title: "MCP" });
      }
    });

    mcpStartBtn.addEventListener("click", async () => {
      mcpStartBtn.disabled = true;
      try {
        const res = await setMcpModeRunning(true);
        if (res?.error) notify(res.error, { tone: "error", title: "MCP" });
        else notify(res?.running ? `MCP MODE on — ${res.url}` : "MCP enabled", {
          tone: res?.running ? "ok" : "warn",
          title: "MCP MODE",
        });
        await refreshMcpSetup();
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "MCP" });
      } finally {
        mcpStartBtn.disabled = false;
      }
    });
    mcpStopBtn.addEventListener("click", async () => {
      mcpStopBtn.disabled = true;
      try {
        await setMcpModeRunning(false);
        notify("MCP MODE off", { tone: "ok", title: "MCP MODE" });
        await refreshMcpSetup();
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "MCP" });
      } finally {
        mcpStopBtn.disabled = false;
      }
    });
    mcpImplementBtn.addEventListener("click", async () => {
      const config = mcpClientConfig.value.trim();
      if (!config) {
        notify("Paste a URL or mcpServers JSON first", { tone: "warn", title: "MCP" });
        return;
      }
      const scope = await askMcpScope(mcpClientName.value.trim() || "this MCP server");
      if (!scope) return;
      mcpImplementBtn.disabled = true;
      try {
        const res = await rpc("implementMcpClient", {
          config,
          name: mcpClientName.value.trim() || undefined,
          scope,
        });
        if (!res?.ok) throw new Error(res?.error || "implement failed");
        const names = (res.servers || []).map((s) => s.name).join(", ");
        notify(
          `Implemented ${names || "MCP"} (${scope}) — tools available on next run`,
          { tone: "ok", title: "MCP client" },
        );
        mcpClientConfig.value = "";
        await refreshMcpClientList();
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "MCP client" });
      } finally {
        mcpImplementBtn.disabled = false;
      }
    });
    mcpRefreshClientsBtn.addEventListener("click", async () => {
      mcpRefreshClientsBtn.disabled = true;
      try {
        const res = await rpc("refreshMcpClients");
        const n = (res?.connected || []).length;
        notify(
          n ? `Connected ${n} MCP server(s)` : "No enabled MCP servers",
          { tone: res?.ok ? "ok" : "warn", title: "MCP client" },
        );
        if (res?.errors?.length) {
          notify(res.errors.map((e) => `${e.name}: ${e.error}`).join("; "), {
            tone: "error",
            title: "MCP client",
          });
        }
        await refreshMcpClientList();
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "MCP client" });
      } finally {
        mcpRefreshClientsBtn.disabled = false;
      }
    });
    const ingestSanitizeSel = el("select", {
      id: "ingestSanitizeRecommend",
      "aria-label": "Ingest integrity recommendation",
    },
      el("option", { value: "auto" }, "auto — recommend on large sources"),
      el("option", { value: "on" }, "on — always recommend"),
      el("option", { value: "off" }, "off — never recommend"),
    );
    const ingestSanitizeRow = el("label", { class: "field" },
      el("span", { class: "lbl" }, "INGEST INTEGRITY RECOMMEND"),
      ingestSanitizeSel,
      el("span", { class: "sub" },
        "Optional reminder for a mechanical provenance/receipt integrity check. Semantic role and link repair stays with reconstruction and mapping."));
    const ingestEarlyPartialInput = el("input", {
      type: "checkbox",
      id: "ingestAllowEarlyPartialAck",
      "aria-label": "Allow early partial ingest finish",
    });
    const ingestEarlyPartialRow = el("label", { class: "field setup-toggle-row" },
      ingestEarlyPartialInput,
      el("span", { class: "setup-toggle-copy" },
        el("strong", {}, "Allow early coveragePartialAck"),
        el("span", { class: "sub" },
          "Off by default — full ingest finishes only at COMPLETE. " +
          "Only enable if you want survey/sample stops without saying “survey” in the ask.")));

    const gitTokenInput = el("input", {
      type: "password",
      autocomplete: "off",
      "aria-label": "Git access token for private skill imports",
      placeholder: "not set",
    });
    const gitTokenSaveBtn = el("button", { class: "btn mini", type: "button" }, "SAVE TOKEN");
    const gitTokenClearBtn = el("button", { class: "btn mini", type: "button" }, "CLEAR");
    const gitTokenCreateBtn = el("button", {
      class: "btn mini",
      type: "button",
      title: "Open GitHub → Personal access tokens → generate a new token (repo read for private clones)",
    }, "CREATE ON GITHUB…");
    const autoApproveInstallsInput = el("input", {
      type: "checkbox",
      id: "autoApprovePackageInstalls",
      "aria-label": "Auto-approve package installs into project env",
    });
    const autoApproveInstallsRow = el("label", { class: "field setup-toggle-row" },
      autoApproveInstallsInput,
      el("span", { class: "setup-toggle-copy" },
        el("strong", {}, "Auto-approve package installs"),
        el("span", { class: "sub" },
          "Skip the approval prompt for npm/pip/npx skills installs. " +
          "Python still uses this project's .venv; npm stays in project node_modules (never global).")));
    const externalSkillsPanel = foldPanel("EXTERNAL SKILLS & INSTALLS",
      { id: "external-skills", open: false, persist: true },
      el("p", { class: "sub", style: "margin:0 0 10px" },
        "Git token for private skill_import clones. Create one on GitHub (repo contents read is enough), paste it here, Save. " +
        "Package installs always stay in this project (.venv for Python, node_modules for Node) — never global."),
      el("label", { class: "field wide" },
        el("span", { class: "lbl" }, "GIT ACCESS TOKEN"),
        gitTokenInput),
      el("div", { class: "action-row", style: "margin-top:8px" },
        gitTokenCreateBtn, gitTokenSaveBtn, gitTokenClearBtn),
      el("div", { style: "margin-top:14px" }, autoApproveInstallsRow));
    externalSkillsPanel.dataset.setupFocus = "git-token";

    // Durable RUN defaults — overridable per-run on the RUN screen.
    const setupBrainSel = el("select", {
      "aria-label": "Default brain judgment",
      id: "setupBrainJudgment",
    },
      el("option", { value: "auto" }, "auto — model judges craft / quality / recall"),
      el("option", { value: "on" }, "on — review + compare open design ideas"),
      el("option", { value: "off" }, "off — keyword / bag-of-words only"));
    const setupIntentSel = el("select", {
      "aria-label": "Default intent clarify",
      id: "setupIntentClarify",
    },
      el("option", { value: "auto" }, "auto — clarify when messy / attachments"),
      el("option", { value: "on" }, "on — always clarify the ask first"),
      el("option", { value: "off" }, "off — regex triage only"));
    const setupResearchSel = el("select", {
      "aria-label": "Default research stance",
      id: "setupResearchStance",
    },
      el("option", { value: "auto" }, "auto — look up when unsure"),
      el("option", { value: "eager" }, "eager — prefer looking things up"),
      el("option", { value: "deep" }, "deep — claim/evidence research loop"),
      el("option", { value: "off" }, "off — stay in the project"));
    const setupResearchGateSel = el("select", {
      "aria-label": "Research source gate",
      id: "setupResearchGate",
    },
      el("option", { value: "ungated" }, "ungated — deep-fetch any host"),
      el("option", { value: "gated" }, "gated — only approved research sources"));
    const setupSelfImproveSel = el("select", {
      "aria-label": "Post-run learning review",
      id: "setupSelfImproveMode",
      title: "Creates pending learning/amendment and macro-spine proposals only; approval is always required",
    },
      el("option", { value: "auto" }, "auto - review evidenced, non-trivial runs"),
      el("option", { value: "on" }, "on - review every completed run"),
      el("option", { value: "off" }, "off - no post-run learning review"));
    const pinterestInspireBtn = el("button", {
      class: "btn",
      type: "button",
      id: "setupPinterestInspiration",
      title:
        "Open a visible CLASP browser on Pinterest. Sign in manually and select the images you want CLASP to analyze. " +
        "Only your selected crops + source links are saved locally; no password or Pinterest cookie is stored by CLASP.",
    }, "PINTEREST INSPIRATION…");
    pinterestInspireBtn.addEventListener("click", async () => {
      pinterestInspireBtn.disabled = true;
      try {
        const res = await rpc("openPinterestInspiration");
        if (res?.cancelled) return;
        if (!res?.ok) throw new Error(res?.error || "Pinterest picker did not complete");
        const n = Array.isArray(res.selection?.items) ? res.selection.items.length : 0;
        notify(
          `${n} reference image(s) saved to .clasp-inspiration — the next visual run can inspect them`,
          { tone: "ok", title: "Pinterest inspiration" },
        );
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Pinterest inspiration" });
      } finally {
        pinterestInspireBtn.disabled = false;
      }
    });
    const pinterestTokenInput = el("input", {
      type: "password",
      autocomplete: "off",
      placeholder: "Pinterest developer access token (BYOK — stored encrypted)",
      "aria-label": "Pinterest API token",
      style: "width:100%",
    });
    const pinterestTokenSaveBtn = el("button", { class: "btn mini", type: "button" }, "SAVE PINTEREST TOKEN");
    const pinterestTokenStatus = el("span", { class: "sub" }, "");
    pinterestTokenSaveBtn.addEventListener("click", async () => {
      pinterestTokenSaveBtn.disabled = true;
      try {
        const res = await rpc("savePinterestApiToken", { token: pinterestTokenInput.value.trim() });
        pinterestTokenStatus.textContent = res?.configured
          ? "Pinterest API connected — pinterest_search is available on the next run."
          : "Pinterest API token cleared.";
        pinterestTokenInput.value = "";
        notify(pinterestTokenStatus.textContent, { tone: "ok", title: "Pinterest API" });
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Pinterest API" });
      } finally {
        pinterestTokenSaveBtn.disabled = false;
      }
    });
    void rpc("getPinterestApiConfigured").then((res) => {
      if (res?.configured) pinterestTokenStatus.textContent = "Pinterest API connected.";
    }).catch(() => {});
    const persistAgentDefaults = async (patch, label) => {
      try {
        const res = await rpc("saveAgentDefaults", patch);
        setupBrainSel.value = res.brainJudgment || "auto";
        setupIntentSel.value = res.intentClarify || "auto";
        setupResearchSel.value = res.researchStance || "auto";
        setupResearchGateSel.value = res.researchGate === "gated" ? "gated" : "ungated";
        setupSelfImproveSel.value = ["auto", "on", "off"].includes(res.selfImproveMode)
          ? res.selfImproveMode
          : "auto";
        // Keep RUN toolbar in sync for this session.
        try {
          localStorage.setItem("clasp.run.brain", setupBrainSel.value);
          localStorage.setItem("clasp.run.intent", setupIntentSel.value);
          localStorage.setItem("clasp.run.research", setupResearchSel.value);
          localStorage.setItem("clasp.run.researchGate", setupResearchGateSel.value);
        } catch { /* private mode */ }
        notify(label, { tone: "ok", title: "Agent defaults" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Agent defaults failed" });
      }
    };
    setupBrainSel.addEventListener("change", () => {
      void persistAgentDefaults(
        { brainJudgment: setupBrainSel.value },
        `Brain judgment → ${setupBrainSel.value}`,
      );
    });
    setupIntentSel.addEventListener("change", () => {
      void persistAgentDefaults(
        { intentClarify: setupIntentSel.value },
        `Intent clarify → ${setupIntentSel.value}`,
      );
    });
    setupResearchSel.addEventListener("change", () => {
      void persistAgentDefaults(
        { researchStance: setupResearchSel.value },
        `Look up → ${setupResearchSel.value}`,
      );
    });
    setupResearchGateSel.addEventListener("change", () => {
      void persistAgentDefaults(
        { researchGate: setupResearchGateSel.value },
        `Research gate → ${setupResearchGateSel.value}`,
      );
    });
    setupSelfImproveSel.addEventListener("change", () => {
      void persistAgentDefaults(
        { selfImproveMode: setupSelfImproveSel.value },
        `Post-run learning -> ${setupSelfImproveSel.value}`,
      );
    });

    // TOKEN BUDGETS — distill coverage + research capsuling (tokens only, with scale ladder).
    const budgetSampleInput = el("input", {
      type: "number",
      min: "0",
      max: "48",
      step: "1",
      id: "budgetDistillSamples",
      "aria-label": "Distill sample budget (0 = auto)",
      placeholder: "0 = auto",
    });
    const budgetBatchesInput = el("input", {
      type: "number",
      min: "0",
      max: "8",
      step: "1",
      id: "budgetDistillBatches",
      "aria-label": "Distill max batches (0 = auto)",
      placeholder: "0 = auto",
    });
    const budgetServeInput = el("input", {
      type: "number",
      min: "200",
      max: "4000",
      step: "50",
      id: "budgetResearchServe",
      "aria-label": "Research memory peel tokens",
    });
    const budgetPagesInput = el("input", {
      type: "number",
      min: "1",
      max: "8",
      step: "1",
      id: "budgetResearchPages",
      "aria-label": "Research brief max pages",
    });
    const budgetEnactInput = el("input", {
      type: "number",
      min: "400",
      max: "12000",
      step: "100",
      id: "budgetCapsuleEnact",
      "aria-label": "Research capsule enact chars (estimate)",
    });
    const budgetIngestPassInput = el("input", {
      type: "number",
      min: "0",
      max: "300000",
      step: "8000",
      id: "budgetIngestPass",
      "aria-label": "Ingest PDF pass chars (0 = auto 48k)",
      placeholder: "0 = auto 48k",
    });
    const budgetEstimateStatus = el("p", { class: "sub", style: "margin:8px 0 0;white-space:pre-wrap" }, "");
    const budgetSaveBtn = el("button", { class: "btn primary", type: "button" }, "SAVE BUDGETS");
    const budgetEstimateBtn = el("button", { class: "btn mini", type: "button" }, "ESTIMATE SCALE");

    const gatherTokenBudgets = () => ({
      distillSampleBudget: Number(budgetSampleInput.value) || 0,
      distillMaxBatches: Number(budgetBatchesInput.value) || 0,
      researchServeTokens: Number(budgetServeInput.value) || 700,
      researchBriefMaxPages: Number(budgetPagesInput.value) || 5,
      researchCapsuleEnactChars: Number(budgetEnactInput.value) || 2500,
      ingestPassChars: Number(budgetIngestPassInput.value) || 0,
    });

    const applyTokenBudgetsToInputs = (b) => {
      const tb = b || {};
      const clampInt = (v, lo, hi, fallback) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : fallback;
      };
      // Older configs may still say 120 samples / 16 batches; the model only sees evidence now
      // (auto ≤36 files, manual ceiling 48; batches ≤8), so clamp what the inputs display.
      budgetSampleInput.value = String(clampInt(tb.distillSampleBudget ?? 0, 0, 48, 0));
      budgetBatchesInput.value = String(clampInt(tb.distillMaxBatches ?? 0, 0, 8, 0));
      budgetServeInput.value = String(tb.researchServeTokens ?? 700);
      budgetPagesInput.value = String(tb.researchBriefMaxPages ?? 5);
      budgetEnactInput.value = String(tb.researchCapsuleEnactChars ?? 2500);
      budgetIngestPassInput.value = String(tb.ingestPassChars ?? 0);
    };

    const runBudgetEstimates = async () => {
      budgetEstimateBtn.disabled = true;
      budgetEstimateStatus.replaceChildren(el("span", { class: "spinner" }), "estimating…");
      try {
        // Persist first so estimates use the values in the boxes.
        const saved = await rpc("saveAgentDefaults", { tokenBudgets: gatherTokenBudgets() });
        applyTokenBudgetsToInputs(saved.tokenBudgets);
        const [distill, research] = await Promise.all([
          rpc("estimateBaselineDistillCost", {}),
          rpc("estimateResearchCapsuleCost", {}),
        ]);
        const tierLines = (distill.tiers || [])
          .map((t) =>
            `  ${t.label}: ${t.sampleBudget} samples × ${t.coverageBatches} batches ≈ ${Number(t.estimatedTokens || 0).toLocaleString()} tok`)
          .join("\n");
        budgetEstimateStatus.replaceChildren(
          el("span", { class: "ok" }, "scale — "),
          el("div", { style: "margin-top:6px;white-space:pre-wrap" },
            [
              `DISTILL: ${distill.summary || "—"}`,
              distill.scale?.label ? `  ${distill.scale.label}` : "",
              tierLines,
              "",
              `RESEARCH CYCLE: ${research.summary || "—"}`,
              research.scale?.label ? `  ${research.scale.label}` : "",
              (research.lines || [])
                .filter((l) => (Number(l.tokens) || 0) > 0)
                .map((l) => `  ${l.label}: ~${Number(l.tokens).toLocaleString()} — ${l.detail}`)
                .join("\n"),
            ].filter(Boolean).join("\n")),
        );
        notify("Token budget scale ready", { tone: "ok", title: "Budgets" });
      } catch (err) {
        budgetEstimateStatus.replaceChildren(
          el("span", { class: "fail" }, "estimate failed — "),
          err.message,
        );
        notify(err.message, { tone: "error", title: "Budget estimate failed" });
      } finally {
        budgetEstimateBtn.disabled = false;
      }
    };

    budgetSaveBtn.addEventListener("click", async () => {
      budgetSaveBtn.disabled = true;
      try {
        const res = await rpc("saveAgentDefaults", { tokenBudgets: gatherTokenBudgets() });
        applyTokenBudgetsToInputs(res.tokenBudgets);
        notify("Token budgets saved", { tone: "ok", title: "Budgets" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Budget save failed" });
      } finally {
        budgetSaveBtn.disabled = false;
      }
    });
    budgetEstimateBtn.addEventListener("click", () => {
      void runBudgetEstimates();
    });

    const tokenBudgetsPanel = foldPanel("TOKEN BUDGETS (RESEARCH & INGEST)",
      { id: "token-budgets", open: false, persist: true },
      el("p", { class: "sub", style: "margin:0 0 10px" },
        "Research peel / brief and PDF ingest pass size. " +
        "Baseline DISTILL sample/batch budgets live under WORKSPACE & QUALITY → QUALITY EXAMPLES. " +
        "0 on ingest-pass = auto 48k. ESTIMATE SCALE shows ladders vs your context window (tokens only — no USD)."),
      el("div", { class: "form-grid" },
        el("label", { class: "field" },
          el("span", { class: "lbl" }, "RESEARCH MEMORY PEEL"),
          budgetServeInput,
          el("span", { class: "sub", style: "margin-top:4px" },
            "Tokens served into ## RESEARCH MEMORY each run (200–4000).")),
        el("label", { class: "field" },
          el("span", { class: "lbl" }, "RESEARCH BRIEF PAGES"),
          budgetPagesInput,
          el("span", { class: "sub", style: "margin-top:4px" },
            "Default max pages research_brief fetches (1–8).")),
        el("label", { class: "field" },
          el("span", { class: "lbl" }, "CAPSULE ENACT (ESTIMATE)"),
          budgetEnactInput,
          el("span", { class: "sub", style: "margin-top:4px" },
            "Typical enact length for cost estimates (chars).")),
        el("label", { class: "field" },
          el("span", { class: "lbl" }, "INGEST PASS CHARS (0=AUTO 48K)"),
          budgetIngestPassInput,
          el("span", { class: "sub", style: "margin-top:4px" },
            "PDF/book body per coverage pass (24k–300k; default 48k). Smaller = more sequential passes = denser technique capsules."))),
      el("div", { class: "action-row", style: "margin-top:12px" },
        budgetEstimateBtn, budgetSaveBtn),
      budgetEstimateStatus);
    const syncPlaceholder = () => {
      baseUrlInput.placeholder = BASE_URL_HINTS[providerSel.value] || "";
    };
    const syncLlamaVisibility = () => {
      const isLlama = providerSel.value === "llamacpp";
      const isNinfer = providerSel.value === "ninfer";
      const isLocalNoKey = isLlama || isNinfer;
      const isOpenAiCompatible = providerSel.value === "openai";
      const apiKeyField = apiKeyInput.closest("label.field");
      const baseUrlField = baseUrlInput.closest("label.field");
      const ctxWinField = ctxWindowInput.closest("label.field");
      if (apiKeyField) apiKeyField.style.display = isLocalNoKey ? "none" : "";
      if (baseUrlField) baseUrlField.style.display = isLlama ? "none" : "";
      if (ctxWinField) ctxWinField.style.display = isLlama ? "none" : "";
      serverDefaultsRow.hidden = !isOpenAiCompatible;
      baseUrlInput.readOnly = isLlama;
      if (isLlama) {
        baseUrlInput.placeholder = BASE_URL_HINTS.llamacpp;
        serverDefaultsInput.checked = true;
        if (!toolModeSel.value || toolModeSel.value === "native") toolModeSel.value = "auto";
        modelInput.placeholder = "GGUF filename (set below)";
      } else if (isNinfer) {
        baseUrlInput.readOnly = false;
        baseUrlInput.placeholder = BASE_URL_HINTS.ninfer;
        modelInput.placeholder = "qwen4-35b-a3b";
      } else {
        baseUrlInput.readOnly = false;
        modelInput.placeholder = "model id";
      }
      const llamaPanel = llamaInlineHost;
      if (llamaPanel) {
        llamaPanel.closest(".setup-more").hidden = !isLlama;
        llamaPanel.style.display = isLlama ? "" : "none";
        llamaPanel.hidden = !isLlama;
        llamaPanel.style.outline = "";
      }
      const ninferPanel = ninferInlineHost;
      if (ninferPanel) {
        ninferPanel.closest(".setup-more").hidden = !isNinfer;
        ninferPanel.style.display = isNinfer ? "" : "none";
        ninferPanel.hidden = !isNinfer;
      }
      if (isLlama) loadLocalModels();
    };
    providerSel.addEventListener("change", () => {
      const prev = providerSel.dataset.prevProvider || "";
      const next = providerSel.value;
      const previousModel = modelInput.value.trim();
      if (prev && previousModel) {
        void rememberModelForProvider(prev, previousModel, { refresh: false });
      }
      providerSel.dataset.prevProvider = next;
      applyProviderProfile(next);
      applyVisionGuess({ force: true });
      syncSpecialistProviderFields("plan");
      syncSpecialistProviderFields("audit");
      if (next === "ninfer") void refreshNinferPanel();
      // Leaving llama → frontier restores provider-native sampling.
      if (prev === "llamacpp" && next !== "llamacpp") {
        serverDefaultsInput.checked = false;
      }
      void prev;
    });
    modelInput.addEventListener("change", () => {
      void rememberModelForProvider(providerSel.value, modelInput.value);
    });
    modelInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void rememberModelForProvider(providerSel.value, modelInput.value);
      }
    });
    modelQuickSelect.addEventListener("change", () => {
      const model = modelQuickSelect.value.trim();
      if (!model) return;
      modelInput.value = model;
      applyVisionGuess({ force: true });
      void rememberModelForProvider(providerSel.value, model);
    });
    modelRefreshBtn.addEventListener("click", async () => {
      modelRefreshBtn.disabled = true;
      try {
        const result = await rpc("refreshProviderModels", { provider: gather() });
        if (!result?.ok) throw new Error(result?.error || "model discovery failed");
        if (result.profile) {
          providerProfiles = { ...providerProfiles, [result.provider]: result.profile };
        }
        syncRecentModelsList(providerSel.value);
        notify(`${result.models.length} DeepSeek model(s) available`, {
          tone: "ok",
          title: "Models refreshed",
        });
      } catch (err) {
        notify(err.message || String(err), { tone: "error", title: "Model refresh failed" });
      } finally {
        modelRefreshBtn.disabled = false;
      }
    });

    const syncBaselineStatus = (dir, exists) => {
      if (!dir) {
        baselineStatus.replaceChildren(
          el("span", { class: "fail" }, "not set — "),
          "pick a real folder with BROWSE… (or type a path) and click Save folder. ",
          "Grey placeholder text in the box is not saved.");
        return;
      }
      baselineStatus.replaceChildren(
        el("span", { class: exists ? "ok" : "fail" }, exists ? "ok — " : "missing — "),
        dir,
        exists
          ? " · examples folder ready — Estimate size anytime, or Write quality checklist (again after you add files)"
          : " · path not found on disk — fix it and Save again");
    };

    const paintBaselineStatus = (status, fallbackDir) => {
      if (!status || status.source !== "git") {
        syncBaselineStatus(status?.localDir || status?.baselineDir || fallbackDir || null, !!status?.exists);
        return;
      }
      const git = status.git || {};
      const bits = [
        String(git.url || ""),
        git.ref ? `@ ${git.ref}` : "",
        git.subdir ? `· subfolder ${git.subdir}` : "",
      ].filter(Boolean);
      if (!status.exists) {
        baselineStatus.replaceChildren(
          el("span", { class: "fail" }, "repo — "),
          bits.join(" "),
          ` · ${status.error || "not cloned yet — press SYNC REPO"}`);
        return;
      }
      baselineStatus.replaceChildren(
        el("span", { class: "ok" }, "repo ok — "),
        bits.join(" "),
        git.commit ? ` · commit ${String(git.commit).slice(0, 8)}` : "",
        git.fetchedAt ? ` · fetched ${String(git.fetchedAt).replace("T", " ").slice(0, 19)}Z` : "",
        status.baselineDir ? ` · corpus cached at ${status.baselineDir}` : "",
        status.warning ? ` · ${status.warning}` : "");
    };

    const syncBaselineSourceUi = () => {
      const isGit = baselineSourceSel.value === "git";
      baselineLocalPanel.hidden = isGit;
      baselineGitPanel.hidden = !isGit;
    };

    const applyBaselineStatus = (status) => {
      if (!status) return;
      baselineSourceSel.value = status.source === "git" ? "git" : "local";
      if (status.source === "git") {
        // The cached clone path is NOT a user-selected local folder: keep the local input empty
        // so switching the source back to LOCAL FOLDER never silently saves the clone cache.
        baselineInput.value = "";
      } else if (status.localDir != null) {
        baselineInput.value = status.localDir || "";
      }
      if (status.git) {
        baselineGitUrlInput.value = status.git.url || "";
        baselineGitRefInput.value = status.git.ref || "";
        baselineGitSubdirInput.value = status.git.subdir || "";
      }
      syncBaselineSourceUi();
      paintBaselineStatus(status);
    };

    const refreshBaselineStatus = async () => {
      try {
        const st = await rpc("baselineStatus");
        applyBaselineStatus(st);
        return st;
      } catch {
        return null;
      }
    };

    baselineSourceSel.addEventListener("change", () => {
      syncBaselineSourceUi();
      if (baselineSourceSel.value === "git" && !baselineGitUrlInput.value.trim()) {
        baselineStatus.replaceChildren(
          "Git baseline — enter a repository URL and press SYNC REPO. The repo is shallow-cloned into ~/.clasp/baseline-cache; " +
          "private repos use the git credentials configured on this machine.");
      } else if (baselineSourceSel.value === "local") {
        const current = baselineInput.value.trim();
        syncBaselineStatus(current || null, false);
        if (current) baselineStatus.replaceChildren(
          el("span", { class: "sub" }, "Saved selection is applied when you press SAVE FOLDER (or keep the current status above)."));
      }
    });

    const persistBaseline = async (pathValue, { notifyOk = true } = {}) => {
      const res = await rpc("saveBaselineDir", { baselineDir: String(pathValue || "").trim() });
      baselineInput.value = res.baselineDir || "";
      baselineGitUrlInput.value = "";
      baselineGitRefInput.value = "";
      baselineGitSubdirInput.value = "";
      baselineSourceSel.value = "local";
      syncBaselineSourceUi();
      syncBaselineStatus(res.baselineDir, res.exists);
      if (notifyOk) {
        notify(res.baselineDir
          ? `baseline saved${res.exists ? "" : " (path missing on disk)"}`
          : "baseline cleared", {
          tone: res.exists || !res.baselineDir ? "ok" : "warn",
          title: "Baseline",
        });
      }
      return res;
    };

    serverDefaultsInput.addEventListener("change", () => {
      serverDefaultsRow.dataset.userTouched = "1";
    });
    const gather = () => {
      const provider = providerSel.value;
      let baseUrl = baseUrlInput.value.trim() || undefined;
      // Never send llama loopback to cloud providers (even if the field still shows it).
      if (
        (provider === "gemini" || provider === "anthropic" || provider === "deepseek") &&
        baseUrl &&
        /127\.0\.0\.1|localhost|::1/i.test(baseUrl)
      ) {
        baseUrl = undefined;
      }
      if (provider === "llamacpp") baseUrl = undefined; // managed
      const frontier = provider === "anthropic" || provider === "openai" || provider === "gemini" || provider === "deepseek";
      return {
        provider,
        model: modelInput.value.trim(),
        baseUrl,
        apiKey: apiKeyInput.value || undefined, // blank = keep stored
        // llama.cpp context is owned by the llama panel/server config, never by
        // a context value left over from NInfer.
        contextWindow: provider === "llamacpp"
          ? undefined
          : Number(ctxWindowInput.value) > 0 ? Number(ctxWindowInput.value) : undefined,
        toolMode: toolModeSel.value,
        useServerDefaults: serverDefaultsInput.checked,
        vision: !!visionInput.checked,
        ...(frontier
          ? {
              temperature: 1.0,
            }
          : {}),
      };
    };

    const applyPlanProvider = (pp) => {
      if (!pp || !pp.model) {
        planProviderSel.value = "";
        planModelInput.value = "";
        planProviderStatus.replaceChildren(
          el("span", { class: "sub" }, "PLAN MODE uses the main provider/model above."));
        syncSpecialistProviderFields("plan");
        return;
      }
      planProviderSel.value = PROVIDERS.includes(pp.provider) ? pp.provider : "";
      planModelInput.value = pp.model || "";
      planProviderStatus.replaceChildren(
        el("span", { class: "ok" }, "active — "),
        `${pp.provider || "?"} / ${pp.model} · connection from Provider`);
      syncSpecialistProviderFields("plan");
    };

    const applyTaskAuditProvider = (pp) => {
      if (!pp || !pp.model) {
        taskAuditProviderSel.value = "";
        taskAuditModelInput.value = "";
        taskAuditProviderStatus.replaceChildren(
          el("span", { class: "sub" },
            "Main provider judges completion in a separate no-tools context."));
        syncSpecialistProviderFields("audit");
        return;
      }
      taskAuditProviderSel.value = PROVIDERS.includes(pp.provider) ? pp.provider : "";
      taskAuditModelInput.value = pp.model || "";
      taskAuditProviderStatus.replaceChildren(
        el("span", { class: "ok" }, "independent — "),
        `${pp.provider || "?"} / ${pp.model} · no tools · connection from Provider`);
      syncSpecialistProviderFields("audit");
    };

    planSaveBtn.addEventListener("click", async () => {
      planSaveBtn.disabled = true;
      try {
        const model = planModelInput.value.trim();
        if (!model) {
          const res = await rpc("savePlanProvider", { planProvider: null });
          applyPlanProvider(res.planProvider);
          notify("Plan provider cleared — PLAN MODE uses main provider", { tone: "ok", title: "Plan provider" });
        } else {
          const res = await rpc("savePlanProvider", {
            planProvider: {
              provider: planProviderSel.value || providerSel.value,
              model,
            },
          });
          applyPlanProvider(res.planProvider);
          notify("Plan provider saved (PLAN MODE only)", { tone: "ok", title: "Plan provider" });
        }
      } catch (err) {
        notify(err.message, { tone: "error", title: "Plan provider save failed" });
      } finally {
        planSaveBtn.disabled = false;
      }
    });
    planClearBtn.addEventListener("click", async () => {
      try {
        const res = await rpc("savePlanProvider", { planProvider: null });
        applyPlanProvider(res.planProvider);
        notify("Plan provider cleared", { tone: "ok", title: "Plan provider" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Clear failed" });
      }
    });

    taskAuditSaveBtn.addEventListener("click", async () => {
      taskAuditSaveBtn.disabled = true;
      try {
        const model = taskAuditModelInput.value.trim();
        if (!model || !taskAuditProviderSel.value) {
          const res = await rpc("saveTaskAuditProvider", { taskAuditProvider: null });
          applyTaskAuditProvider(res.taskAuditProvider);
          notify("Task audit uses the main provider in a fresh context", {
            tone: "ok",
            title: "Task auditor",
          });
        } else {
          const res = await rpc("saveTaskAuditProvider", {
            taskAuditProvider: {
              provider: taskAuditProviderSel.value,
              model,
            },
          });
          applyTaskAuditProvider(res.taskAuditProvider);
          notify("Independent task auditor saved", { tone: "ok", title: "Task auditor" });
        }
      } catch (err) {
        notify(err.message, { tone: "error", title: "Task auditor save failed" });
      } finally {
        taskAuditSaveBtn.disabled = false;
      }
    });
    taskAuditClearBtn.addEventListener("click", async () => {
      try {
        const res = await rpc("saveTaskAuditProvider", { taskAuditProvider: null });
        applyTaskAuditProvider(res.taskAuditProvider);
        notify("Task audit uses the main provider", { tone: "ok", title: "Task auditor" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Clear failed" });
      }
    });

    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true;
      testResult.replaceChildren(el("span", { class: "spinner" }), "calling the provider…");
      try {
        const payload = gather();
        if (!payload.model) {
          testResult.replaceChildren(el("span", { class: "fail" }, "failed — "), "enter a model id first");
          return;
        }
        const res = await rpc("testProvider", { provider: payload });
        testResult.replaceChildren(
          el("span", { class: res.ok ? "ok" : "fail" }, res.ok ? "ok — " : "failed — "),
          res.message,
          !res.ok && providerSel.value === "openai"
            ? " (hint: for LM Studio start the local server and use http://localhost:1234/v1)" : "");
      } catch (err) {
        testResult.textContent = `failed — ${err.message}`;
      } finally {
        testBtn.disabled = false;
      }
    });

    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        const payload = gather();
        if (!PROVIDERS.includes(payload.provider)) {
          throw new Error("Choose anthropic, openai, gemini, deepseek, llamacpp, or ninfer");
        }
        if (!payload.model) {
          throw new Error(
            payload.provider === "llamacpp"
              ? "Select or download a GGUF model in the llama.cpp panel first"
              : "Model id is required",
          );
        }
        if (payload.provider === "llamacpp" && payload.contextWindow) {
          await rpc("saveLlamaConfig", { contextSize: payload.contextWindow });
        }
        await rpc("saveConfig", { provider: payload });
        apiKeyInput.value = "";
        // Optimistic: typed key was just written to the vault.
        if (payload.apiKey && payload.provider !== "llamacpp" && payload.provider !== "ninfer") {
          apiKeyByProvider[payload.provider] = true;
          activeProviderHasKey = true;
        }
        // Refresh vault flags + recent models after save.
        try {
          const [config, state] = await Promise.all([rpc("getConfig"), rpc("getState")]);
          providerProfiles = config.providerProfiles || {};
          apiKeyByProvider = config.apiKeyByProvider || apiKeyByProvider;
          apiKeyStateByProvider = config.apiKeyStateByProvider || apiKeyStateByProvider;
          activeProviderHasKey = !!(
            state?.provider?.hasApiKey ||
            config.provider?.apiKey ||
            apiKeyByProvider[providerSel.value]
          );
          syncRecentModelsList(providerSel.value);
          syncApiKeyStatus(providerSel.value);
        } catch {
          syncApiKeyStatus(providerSel.value);
        }
        notify("provider settings saved (keys encrypted per provider in ~/.clasp)", {
          tone: "ok",
          title: "Setup",
        });
        await ctx.refreshChrome();
      } catch (err) {
        notify(err.message, { tone: "error", title: "Save failed" });
      } finally {
        saveBtn.disabled = false;
      }
    });

    changeBtn.addEventListener("click", async () => {
      if (typeof ctx.changeProjectFolder === "function") {
        await ctx.changeProjectFolder();
        try {
          const state = await rpc("getState");
          setRootPath(state.projectRoot || "");
        } catch { /* chrome refresh already notified */ }
        return;
      }
      try {
        const res = await rpc("pickProjectFolder");
        if (res.root) {
          notify(`project root: ${res.root}`, { tone: "ok", title: "Setup" });
          await ctx.refreshChrome();
          setRootPath(res.root);
        }
      } catch (err) { notify(err.message, { tone: "error", title: "Folder picker" }); }
    });
    openRootBtn.addEventListener("click", () => {
      if (typeof ctx.openProjectInExplorer === "function") void ctx.openProjectInExplorer();
      else {
        void rpc("openProjectInExplorer")
          .then((res) => {
            if (!res.ok) notify(res.error || "could not open", { tone: "error", title: "Explorer" });
          })
          .catch((err) => notify(err.message, { tone: "error", title: "Explorer" }));
      }
    });
    rootRow.querySelector(".run-workspace-actions").append(changeBtn, openRootBtn, (() => {
      const input = el("input", {
        type: "checkbox",
        "aria-label": "Init git when opening a project folder",
      });
      const label = el("label", {
        class: "chk",
        title:
          "ON = CHANGE… / open folder without .git → git init + soft initial commit so git_diff works. OFF = leave as-is.",
      }, input, el("span", {}, "GIT ON OPEN"));
      void rpc("getProjectOpenPrefs")
        .then((p) => { input.checked = !!p?.initGitOnOpen; })
        .catch(() => {});
      input.addEventListener("change", () => {
        void rpc("setProjectOpenPrefs", { initGitOnOpen: !!input.checked })
          .then(() => {
            notify(
              input.checked
                ? "GIT ON OPEN — next folder open inits git if missing"
                : "GIT ON OPEN off",
              { tone: "ok", title: "Project" },
            );
          })
          .catch((err) => notify(err.message, { tone: "error", title: "Project prefs" }));
      });
      return label;
    })(), (() => {
      const btn = el("button", {
        class: "btn mini",
        type: "button",
        title: "git init + soft initial commit in the current project folder (if missing)",
      }, "INIT GIT NOW");
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          const res = await rpc("ensureProjectGit", {});
          if (res.already) {
            notify("Already a git repository", { tone: "ok", title: "Git" });
          } else if (res.created) {
            notify(res.output || "git initialized", { tone: "ok", title: "Git" });
          } else {
            notify(res.error || "git init failed", { tone: "error", title: "Git" });
          }
        } catch (err) {
          notify(err.message, { tone: "error", title: "Git" });
        } finally {
          btn.disabled = false;
        }
      });
      return btn;
    })());

    baselineBrowseBtn.addEventListener("click", async () => {
      baselineBrowseBtn.disabled = true;
      try {
        const res = await rpc("pickBaselineFolder");
        if (res.path) await persistBaseline(res.path);
      } catch (err) { notify(err.message, { tone: "error", title: "Baseline picker" }); }
      finally { baselineBrowseBtn.disabled = false; }
    });
    baselineSaveBtn.addEventListener("click", async () => {
      baselineSaveBtn.disabled = true;
      try {
        await persistBaseline(baselineInput.value);
      } catch (err) {
        notify(err.message, { tone: "error", title: "Baseline save failed" });
      } finally {
        baselineSaveBtn.disabled = false;
      }
    });
    baselineClearBtn.addEventListener("click", async () => {
      baselineClearBtn.disabled = true;
      try {
        await persistBaseline("");
      } catch (err) {
        notify(err.message, { tone: "error", title: "Baseline clear failed" });
      } finally {
        baselineClearBtn.disabled = false;
      }
    });
    baselineGitSaveBtn.addEventListener("click", async () => {
      const url = baselineGitUrlInput.value.trim();
      if (!url) {
        notify("Enter a repository URL first (https://github.com/owner/repo, owner/repo, or git@host:owner/repo.git).", {
          tone: "warn", title: "Baseline repo",
        });
        return;
      }
      baselineGitSaveBtn.disabled = true;
      baselineStatus.replaceChildren(el("span", { class: "spinner", "aria-hidden": "true" }), "syncing repository (shallow clone / fetch)…");
      const offProgress = typeof window.clasp?.onEvent === "function"
        ? window.clasp.onEvent((ev) => {
            if (ev?.type !== "status" || !ev?.data?.distill) return;
            const msg = String(ev.data.message || "").trim();
            if (/repo|baseline|clon|fetch/i.test(msg)) {
              baselineStatus.replaceChildren(el("span", { class: "spinner", "aria-hidden": "true" }), msg);
            }
          })
        : null;
      try {
        const res = await rpc("saveBaselineSource", {
          source: "git",
          url,
          ref: baselineGitRefInput.value.trim(),
          subdir: baselineGitSubdirInput.value.trim(),
        });
        if (!res?.ok) throw new Error((res && res.error) || "repository sync failed");
        applyBaselineStatus(res);
        notify(
          `repo ready — ${String(res.git?.commit || "").slice(0, 8)}${res.warning ? ` · ${res.warning}` : ""}`,
          { tone: res.warning ? "warn" : "ok", title: "Baseline repo" },
        );
      } catch (err) {
        paintBaselineStatus({ source: "git", exists: false, error: (err && err.message) || String(err) });
        notify((err && err.message) || String(err), { tone: "error", title: "Repo sync failed" });
      } finally {
        if (typeof offProgress === "function") offProgress();
        baselineGitSaveBtn.disabled = false;
      }
    });
    distillEstimateBtn.addEventListener("click", async () => {
      distillEstimateBtn.disabled = true;
      distillStatus.replaceChildren(el("span", { class: "spinner" }), "estimating distill tokens…");
      try {
        ctx.mascot?.set?.("researching", {
          status: "Clasp is estimating the quality-checklist job.",
        });
        await rpc("saveAgentDefaults", { tokenBudgets: gatherTokenBudgets() });
        const est = await rpc("estimateBaselineDistillCost", {});
        distillStatus.replaceChildren(
          el("span", { class: "ok" }, "est — "),
          est.summary || "no estimate",
          est.scale?.label
            ? el("div", { class: "sub", style: "margin-top:4px" }, est.scale.label)
            : "",
          est.map?.projects?.length
            ? el("div", { class: "sub", style: "margin-top:6px;white-space:pre-wrap" },
              `Projects sensed: ${est.map.projects.slice(0, 12).map((p) =>
                `${p.root}(${p.ambition})`).join(", ")}`)
            : "",
          est.tiers?.length
            ? el("div", { class: "sub", style: "margin-top:6px;white-space:pre-wrap" },
              est.tiers.map((t) =>
                `${t.label}: ${t.sampleBudget} samples × ${t.coverageBatches} batches ≈ ${Number(t.estimatedTokens || 0).toLocaleString()} tok`,
              ).join("\n"))
            : "",
          est.orphanBrief
            ? el("div", { class: "sub", style: "margin-top:6px;white-space:pre-wrap" },
              `ORPHANS:\n${est.orphanBrief}`)
            : "",
          est.lines?.length
            ? el("div", { class: "sub", style: "margin-top:6px;white-space:pre-wrap" },
              est.lines.map((l) => {
                const tok = Number(l.tokens) || 0;
                return tok > 0
                  ? `${l.label}: ~${tok.toLocaleString()} — ${l.detail}`
                  : `${l.label}: ${l.detail}`;
              }).join("\n"))
            : "");
        ctx.mascot?.set?.("success", {
          stickyMs: 1200,
          status: "Estimate ready.",
        });
        notify(est.summary || "estimate ready", { tone: "ok", title: "Distill estimate" });
      } catch (err) {
        ctx.mascot?.set?.("error", { stickyMs: 2000, status: err.message });
        distillStatus.replaceChildren(el("span", { class: "fail" }, "estimate failed — "), err.message);
        notify(err.message, { tone: "error", title: "Estimate failed" });
      } finally {
        distillEstimateBtn.disabled = false;
      }
    });
    distillBtn.addEventListener("click", async () => {
      distillBtn.disabled = true;
      try {
        await rpc("saveAgentDefaults", { tokenBudgets: gatherTokenBudgets() });
        // On the GIT source tab, save + sync edited repo fields first so DISTILL never silently
        // reads a stale local folder. When the fields match the saved git source, DISTILL itself
        // fetches the repo before mapping it.
        if (baselineSourceSel.value === "git") {
          const typedUrl = baselineGitUrlInput.value.trim();
          if (!typedUrl) throw new Error("Enter a repository URL first, or switch BASELINE SOURCE to LOCAL FOLDER.");
          try {
            const st = await rpc("baselineStatus");
            const savedUrl = String(st?.git?.url || "");
            const normalize = (u) => String(u || "").trim().replace(/\.git$/i, "");
            const sameSource = st?.source === "git";
            const sameUrl = savedUrl === typedUrl || normalize(savedUrl) === normalize(typedUrl) || normalize(savedUrl) === normalize(`https://github.com/${typedUrl}`);
            const sameRef = String(st?.git?.ref || "") === baselineGitRefInput.value.trim();
            const sameSubdir = String(st?.git?.subdir || "") === baselineGitSubdirInput.value.trim();
            if (!(sameSource && sameUrl && sameRef && sameSubdir)) {
              distillStatus.replaceChildren(el("span", { class: "spinner", "aria-hidden": "true" }), "saving and syncing baseline repo…");
              const saved = await rpc("saveBaselineSource", {
                source: "git",
                url: typedUrl,
                ref: baselineGitRefInput.value.trim(),
                subdir: baselineGitSubdirInput.value.trim(),
              });
              if (!saved?.ok) throw new Error((saved && saved.error) || "baseline repo sync failed");
              applyBaselineStatus(saved);
            }
          } catch (err) {
            throw new Error(`baseline repo: ${(err && err.message) || String(err)}`);
          }
        }
        let mode = "replace";
        try {
          const conflict = await rpc("standardConflictStatus", { name: "standard" });
          if (conflict?.hasAny) {
            const where = [
              conflict.hasProject ? `this project (${conflict.projectChars} chars)` : null,
              conflict.hasGlobal ? `global ~/.clasp (${conflict.globalChars} chars)` : null,
            ].filter(Boolean).join(" · ");
            const choice = await choiceDialog({
              title: "Existing quality checklist",
              message:
                `A checklist already exists (${where}). ` +
                "Replace removes the old bar for this project write. " +
                "Merge keeps prior axes and adds the new distill (good when the examples folder changed). " +
                "After success you can Promote to global so other folders keep the bar.",
              options: [
                { id: "replace", label: "Replace old", danger: true },
                { id: "merge", label: "Merge with old", primary: true },
              ],
            });
            if (!choice) {
              distillBtn.disabled = false;
              return;
            }
            mode = choice === "merge" ? "merge" : "replace";
          }
        } catch {
          /* no prior — first distill */
        }
        distillStatus.replaceChildren(
          el("span", { class: "spinner", "aria-hidden": "true" }),
          "structure map → prioritize projects → sample → compile…");
        ctx.mascot?.set?.("inspecting", {
          status: "Clasp is mapping the examples folder structure.",
        });
        // Live status line follows engine distill progress (mascot via clasp:event).
        const offProgress = typeof window.clasp?.onEvent === "function"
          ? window.clasp.onEvent((ev) => {
              if (ev?.type !== "status" || !ev?.data?.distill) return;
              const msg = String(ev.data.message || "").trim();
              if (!msg) return;
              distillStatus.replaceChildren(
                el("span", { class: "spinner", "aria-hidden": "true" }),
                msg);
            })
          : null;
        let res;
        try {
          res = await rpc("distillBaselineStandard", { mode });
        } finally {
          if (typeof offProgress === "function") offProgress();
        }
        if (!res.ok) {
          const mapBit = res.map
            ? ` (mapped ${res.map.files} files · ${res.map.dirs} dirs · budget ${res.map.sampleBudget})`
            : "";
          throw new Error((res.error || "distill failed") + mapBit);
        }
        const map = res.map || {};
        const readN = res.report?.pathsRead?.length ?? "?";
        const projN = (res.report?.projects || map.projects || []).length;
        const imgN = res.report?.imagesRead?.length ?? 0;
        const blockedN = res.report?.secretFilesBlocked ?? map.secretFiles ?? 0;
        const sampledChars = res.report?.budget?.sampledChars;
        const focusN = res.report?.focus?.items?.length ?? 0;
        const focusSource = res.report?.focus?.source || "?";
        const treeFiles = res.report?.tree?.textFiles;
        const passes = (res.report?.passes || []).join("→") || "tree→focus→read→compile";
        distillStatus.replaceChildren(
          el("span", { class: "ok" }, "ok — "),
          `projects ${projN} · focus ${focusN} (${focusSource})${treeFiles != null ? ` of ${treeFiles} tree file(s)` : ""} · ` +
          `read ${readN}/${map.sampleBudget ?? "?"} · ${res.chars || "?"} chars / ${res.bullets || "?"} bullets · ${passes}` +
          (sampledChars != null ? ` · sampled ${(sampledChars / 1000).toFixed(1)}k chars` : "") +
          (imgN ? ` · images ${imgN}` : "") +
          (blockedN ? ` · ${blockedN} secret-like blocked` : "") +
          (res.baseline?.source === "git"
            ? ` · repo ${String(res.baseline.commit || "").slice(0, 8)}${res.baseline.warning ? " (cached)" : ""}`
            : "") +
          (mode === "merge" ? " · merged" : ""));
        renderDistillReport(res.report || null);
        ctx.mascot?.set?.("success", {
          stickyMs: 1800,
          retrigger: true,
          status: "Quality checklist written.",
        });
        notify(
          `checklist written (${readN} focused file(s) · ${projN} projects · ${imgN} image(s))`,
          { tone: "ok", title: "Distill" },
        );
        const promote = await confirmDialog({
          title: "Promote to global?",
          message:
            "Save this checklist under ~/.clasp so the next project folder still has the bar " +
            "without reopening this examples folder. You can also promote later from STANDARDS.",
          confirmLabel: "Promote to global",
        });
        if (promote) {
          try {
            const g = await rpc("promoteStandardGlobal", { name: "standard" });
            if (!g.ok) throw new Error(g.error || "promote failed");
            notify(`global checklist saved (${g.chars || "?"} chars)`, {
              tone: "ok",
              title: "Global standard",
            });
          } catch (err) {
            notify(err.message, { tone: "error", title: "Promote failed" });
          }
        }
      } catch (err) {
        ctx.mascot?.set?.("error", { stickyMs: 2200, status: err.message });
        distillStatus.replaceChildren(el("span", { class: "fail" }, "failed — "), err.message);
        notify(err.message, { tone: "error", title: "Distill failed" });
        void refreshDistillReport();
      } finally {
        distillBtn.disabled = false;
      }
    });
    probeOnPromoteInput.addEventListener("change", async () => {
      try {
        const res = await rpc("saveProbeOnPromote", { enabled: !!probeOnPromoteInput.checked });
        probeOnPromoteInput.checked = !!res.probeOnPromote;
        notify(
          res.probeOnPromote
            ? "Memory test on approve is on — weak memories will be blocked"
            : "Memory test on approve is off",
          { tone: "ok", title: "Memory approval" },
        );
      } catch (err) {
        notify(err.message, { tone: "error", title: "Memory setting failed" });
      }
    });
    ingestSanitizeSel.addEventListener("change", async () => {
      try {
        const res = await rpc("saveIngestSanitizeRecommend", { mode: ingestSanitizeSel.value });
        ingestSanitizeSel.value = res.ingestSanitizeRecommend || "auto";
        notify(`Ingest integrity recommend: ${ingestSanitizeSel.value}`, {
          tone: "ok",
          title: "Ingest",
        });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Ingest setting failed" });
      }
    });
    ingestEarlyPartialInput.addEventListener("change", async () => {
      try {
        const res = await rpc("saveIngestAllowEarlyPartialAck", {
          enabled: !!ingestEarlyPartialInput.checked,
        });
        ingestEarlyPartialInput.checked = !!res.ingestAllowEarlyPartialAck;
        notify(
          res.ingestAllowEarlyPartialAck
            ? "Early partial ingest finish allowed"
            : "Early partial ingest finish blocked until COMPLETE",
          { tone: "ok", title: "Ingest" },
        );
      } catch (err) {
        notify(err.message, { tone: "error", title: "Ingest setting failed" });
      }
    });
    gitTokenSaveBtn.addEventListener("click", async () => {
      try {
        const res = await rpc("saveGitToken", { token: gitTokenInput.value });
        gitTokenInput.value = "";
        gitTokenInput.placeholder = res.hasGitToken ? "stored — leave blank to keep" : "not set";
        notify(
          res.hasGitToken ? "Git token saved for private skill clones" : "No token stored",
          { tone: "ok", title: "Git token" },
        );
      } catch (err) {
        notify(err.message, { tone: "error", title: "Git token failed" });
      }
    });
    gitTokenCreateBtn.addEventListener("click", async () => {
      try {
        // Classic PAT with repo scope works for private clones; description pre-filled.
        await rpc("openArtifact", {
          url: "https://github.com/settings/tokens/new?description=CLASP%20skill%20import&scopes=repo",
        });
        gitTokenInput.focus();
        notify(
          "Create a token on GitHub (repo scope for private repos), then paste it here and Save.",
          { tone: "ok", title: "GitHub token" },
        );
      } catch (err) {
        notify(err.message, { tone: "error", title: "Open GitHub failed" });
      }
    });
    gitTokenClearBtn.addEventListener("click", async () => {
      const yes = await confirmDialog({
        title: "Clear git token",
        danger: true,
        confirmLabel: "Clear",
        message: "Remove the stored Git access token used for private skill imports?",
      });
      if (!yes) return;
      try {
        await rpc("clearGitToken");
        gitTokenInput.value = "";
        gitTokenInput.placeholder = "not set";
        notify("Git token cleared", { tone: "ok", title: "Git token" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Clear failed" });
      }
    });
    autoApproveInstallsInput.addEventListener("change", async () => {
      try {
        const res = await rpc("saveAutoApprovePackageInstalls", {
          enabled: !!autoApproveInstallsInput.checked,
        });
        autoApproveInstallsInput.checked = !!res.autoApprovePackageInstalls;
        notify(
          res.autoApprovePackageInstalls
            ? "Package installs auto-approved (project .venv / node_modules only)"
            : "Package installs require approval again",
          { tone: "ok", title: "Installs" },
        );
      } catch (err) {
        notify(err.message, { tone: "error", title: "Install setting failed" });
      }
    });

    const TOOL_ACCESS_LEVELS = [
      { value: "safe", label: "safe — read / preview only", blurb: "Inspect files, search, memory recall, preview. No edits or shell." },
      { value: "standard", label: "standard — edit project files", blurb: "Safe + write/edit files, memory, skills, standards, and artifact inspection." },
      { value: "elevated", label: "elevated — shell + network + git (default)", blurb: "Standard + shell, tests, fetch/ingest, git. Risky calls still ask." },
      { value: "full", label: "full — custom tools + proposals", blurb: "Elevated + custom tools and proposing new tools (always user-approved)." },
    ];
    const toolAccessSel = el("select", { "aria-label": "Tool access level" },
      ...TOOL_ACCESS_LEVELS.map((o) => el("option", { value: o.value }, o.label)));
    const toolAccessBlurb = el("p", { class: "sub", style: "margin:8px 0 0" }, "");
    const allowCustomInput = el("input", {
      type: "checkbox",
      id: "allowCustomTools",
      "aria-label": "Allow custom tools at full",
    });
    const allowCustomRow = el("label", { class: "field setup-toggle-row", style: "margin-top:10px" },
      allowCustomInput,
      el("span", { class: "setup-toggle-copy" },
        el("strong", {}, "Allow custom tools when level is full"),
        el("span", { class: "sub" },
          "Even at full, turn this off to block custom_* and tool_propose.")));
    const syncToolAccessBlurb = () => {
      const hit = TOOL_ACCESS_LEVELS.find((o) => o.value === toolAccessSel.value);
      toolAccessBlurb.textContent = hit ? hit.blurb : "";
      allowCustomInput.disabled = toolAccessSel.value !== "full";
    };
    toolAccessSel.addEventListener("change", syncToolAccessBlurb);

    const customToolsHost = el("div", { class: "custom-tools-list", style: "margin-top:12px" });
    const refreshCustomTools = async () => {
      customToolsHost.replaceChildren(el("span", { class: "sub" }, "loading…"));
      try {
        const res = await rpc("listCustomTools");
        const tools = Array.isArray(res.tools) ? res.tools : [];
        if (!tools.length) {
          customToolsHost.replaceChildren(
            el("p", { class: "sub", style: "margin:0" },
              "No custom tools yet. Agent can propose via tool_propose (needs full), or add one below."));
          return;
        }
        setChildren(customToolsHost, tools.map((t) => {
          const row = el("div", {
            class: "custom-tool-row",
            style: "border-top:1px solid var(--line, #333); padding:10px 0; display:grid; gap:6px",
          },
            el("div", {},
              el("strong", {}, t.name),
              el("span", { class: "sub" }, ` · ${t.status} · ${t.proposedBy || "?"} `)),
            el("div", { class: "sub" }, t.description || ""),
            el("code", { class: "sub", style: "display:block; white-space:pre-wrap; word-break:break-all" },
              t.commandTemplate || ""),
            el("div", { class: "action-row" }));
          const actions = row.querySelector(".action-row");
          const mk = (label, status, cls = "btn mini") => {
            const b = el("button", { class: cls, type: "button" }, label);
            b.addEventListener("click", async () => {
              b.disabled = true;
              try {
                const out = await rpc("setCustomToolStatus", { id: t.id, status });
                if (!out.ok) throw new Error(out.error || "update failed");
                notify(`${t.name} → ${status}`, { tone: "ok", title: "Custom tool" });
                await refreshCustomTools();
              } catch (err) {
                notify(err.message, { tone: "error", title: "Custom tool failed" });
              } finally {
                b.disabled = false;
              }
            });
            return b;
          };
          if (t.status !== "approved") actions.append(mk("APPROVE", "approved"));
          if (t.status !== "rejected") actions.append(mk("REJECT", "rejected"));
          if (t.status !== "disabled" && t.status === "approved") {
            actions.append(mk("DISABLE", "disabled"));
          }
          if (t.status === "disabled") actions.append(mk("RE-ENABLE", "approved"));
          return row;
        }));
      } catch (err) {
        customToolsHost.replaceChildren(
          el("span", { class: "fail" }, "failed — "), err.message);
      }
    };

    const ctName = el("input", { type: "text", placeholder: "e.g. lint_fix", "aria-label": "Custom tool name" });
    const ctDesc = el("input", { type: "text", placeholder: "what it does", "aria-label": "Custom tool description" });
    const ctCmd = el("input", {
      type: "text",
      placeholder: "shell template, e.g. npm run {{script}}",
      "aria-label": "Command template",
    });
    const ctAddBtn = el("button", { class: "btn mini", type: "button" }, "PROPOSE CUSTOM TOOL");
    ctAddBtn.addEventListener("click", async () => {
      ctAddBtn.disabled = true;
      try {
        const res = await rpc("proposeCustomTool", {
          name: ctName.value.trim(),
          description: ctDesc.value.trim(),
          commandTemplate: ctCmd.value.trim(),
          scope: "project",
        });
        if (!res.ok) throw new Error(res.error || "propose failed");
        ctName.value = "";
        ctDesc.value = "";
        ctCmd.value = "";
        notify(`Proposed ${res.tool?.name || "tool"} — approve below`, { tone: "ok", title: "Custom tool" });
        await refreshCustomTools();
      } catch (err) {
        notify(err.message, { tone: "error", title: "Propose failed" });
      } finally {
        ctAddBtn.disabled = false;
      }
    });
    const saveToolPolicyBtn = el("button", { class: "btn", type: "button" }, "SAVE TOOL ACCESS");
    saveToolPolicyBtn.addEventListener("click", async () => {
      saveToolPolicyBtn.disabled = true;
      try {
        const res = await rpc("saveToolPolicy", {
          policy: {
            level: toolAccessSel.value,
            allowCustomTools: !!allowCustomInput.checked,
          },
        });
        const p = res.toolPolicy || {};
        toolAccessSel.value = p.level || "elevated";
        allowCustomInput.checked = p.allowCustomTools !== false;
        syncToolAccessBlurb();
        notify(`Tool access: ${toolAccessSel.value}`, { tone: "ok", title: "Tool access" });
      } catch (err) {
        notify(err.message, { tone: "error", title: "Tool access failed" });
      } finally {
        saveToolPolicyBtn.disabled = false;
      }
    });
    const toolAccessPanel = foldPanel("TOOL ACCESS",
      { id: "tool-access", open: false, persist: true },
      el("p", { class: "sub", style: "margin:0 0 10px" },
        "Ceiling for what CLASP may call. Dangerous tools still ask per call. " +
        "Raise to full only if you want custom shell tools."),
      el("label", { class: "field wide" },
        el("span", { class: "lbl" }, "ACCESS LEVEL"), toolAccessSel),
      toolAccessBlurb,
      allowCustomRow,
      el("div", { class: "action-row", style: "margin-top:12px" }, saveToolPolicyBtn),
      el("h3", { class: "lbl", style: "margin:18px 0 6px" }, "CUSTOM TOOLS"),
      el("p", { class: "sub", style: "margin:0 0 8px" },
        "Pending proposals need APPROVE. Approved tools run as custom_* and always ask again before shell."),
      customToolsHost,
      el("div", { class: "form-grid", style: "margin-top:14px" },
        el("label", { class: "field" }, el("span", { class: "lbl" }, "NAME"), ctName),
        el("label", { class: "field" }, el("span", { class: "lbl" }, "DESCRIPTION"), ctDesc),
        el("label", { class: "field wide" }, el("span", { class: "lbl" }, "COMMAND TEMPLATE"), ctCmd)),
      el("div", { class: "action-row", style: "margin-top:10px" }, ctAddBtn));

    const ACTIVITIES = [
      "idle", "planning", "inspecting", "researching", "remembering", "tooling",
      "editing", "verifying", "consulting", "waiting", "success", "degraded",
      "error", "cancelled",
    ];
    const motionSel = el("select", { "aria-label": "Motion" },
      ...["full", "reduced", "off"].map((m) => el("option", { value: m }, m)));
    motionSel.value = document.body.dataset.motion || "full";
    const intensity = el("input", {
      type: "range", min: "0", max: "2", step: "0.1", "aria-label": "Motion intensity",
      value: document.documentElement.style.getPropertyValue("--clasp-intensity") || "1",
    });
    const mascotGrid = el("div", { class: "mascot-preview-grid" });
    const rebuildMascotGrid = () => {
      const spec = window.Mascot.normalizeSpec({
        ...(typeof ctx.mascot?.syncSpecFromPrefs === "function"
          ? ctx.mascot.syncSpecFromPrefs()
          : window.Mascot.defaultSpec()),
        motion: motionSel.value,
        motion_intensity: Number(intensity.value) || 1,
      });
      setChildren(mascotGrid, ACTIVITIES.map((activity) => {
        const art = el("div", { class: "mascot-preview-art" });
        const root = window.Mascot.createSvg(spec);
        window.Mascot.setSvgActivity(root, activity, { force: true });
        art.append(root);
        return el("article", { class: "mascot-preview-card", dataset: { activity } },
          art, el("strong", {}, activity),
          el("span", { class: "sub" }, `data-activity="${activity}"`));
      }));
    };
    motionSel.addEventListener("change", () => {
      document.body.dataset.motion = motionSel.value;
      try { localStorage.setItem("clasp.motion", motionSel.value); } catch { /* private mode */ }
      if (typeof ctx.mascot?.applyPrefs === "function") ctx.mascot.applyPrefs();
      rebuildMascotGrid();
    });
    intensity.addEventListener("input", () => {
      document.documentElement.style.setProperty("--clasp-intensity", intensity.value);
      try { localStorage.setItem("clasp.intensity", intensity.value); } catch { /* private mode */ }
      if (typeof ctx.mascot?.applyPrefs === "function") ctx.mascot.applyPrefs();
      rebuildMascotGrid();
    });
    const llamaInlineHost = el("div", {
      id: "setupLlamaPanel",
      class: "setup-llama-inline",
      style:
        "display:none;margin-top:16px;padding-top:14px;" +
        "border-top:1px solid color-mix(in srgb, currentColor 18%, transparent)",
    });
    const ninferInlineHost = el("div", {
      id: "setupNinferPanel",
      class: "setup-llama-inline",
      style:
        "display:none;margin-top:16px;padding-top:14px;" +
        "border-top:1px solid color-mix(in srgb, currentColor 18%, transparent)",
    });
    const embeddingProviderHost = el("section", {
      id: "setupEmbeddingProvider",
      class: "setup-subsection setup-provider-embeddings setup-model-role setup-model-role-embedding",
      dataset: { setupFocus: "embeddings" },
    },
      el("strong", { class: "setup-subsection-title" }, "RETRIEVAL EMBEDDINGS"),
      el("p", { class: "sub" }, "Loading local and hosted embedding choices…"));

    const uiScaleSel = el("select", { "aria-label": "UI text size" },
      el("option", { value: "comfortable" }, "comfortable — larger labels (recommended)"),
      el("option", { value: "default" }, "default — balanced"),
      el("option", { value: "compact" }, "compact — denser"));
    uiScaleSel.value = readUiScale();
    applyUiScale(uiScaleSel.value);
    uiScaleSel.addEventListener("change", () => {
      applyUiScale(uiScaleSel.value);
      notify(`UI scale: ${uiScaleSel.value}`, { tone: "ok", title: "Look" });
    });
    const setupSection = (id, title, openDefault, ...body) =>
      foldPanel(title, { id, open: !!openDefault, persist: true }, ...body);
    // Each field has a single owner. Expanding, searching or switching views
    // must keep unsaved inputs and their original listeners intact.
    const setupMore = (title, ...children) =>
      el("details", { class: "setup-more" }, el("summary", {}, title), ...children);
    let loadLocalModels = () => {};
    const setupGroup = (id, index, title, description, panels) =>
      el("section", { class: "setup-group", dataset: { setupGroup: id } },
        el("header", { class: "setup-group-heading" },
          el("span", { class: "setup-group-index" }, String(index).padStart(2, "0")),
          el("div", {},
            el("h2", {}, title),
            el("p", {}, description))),
        el("div", { class: "setup-group-panels" }, ...panels));

    host.replaceChildren(surface(
      screenHeading("06 // SETUP", "Settings",
        "Choose a project and connect your main model.",
        null, "setup"),
      el("div", { id: "run-grid" },
        setupSection("provider", "MAIN MODEL & PROVIDER", true,
          sessionStatus,
          el("div", { class: "form-grid" },
            el("label", { class: "field" }, el("span", { class: "lbl" }, "PROVIDER"), providerSel),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "MAIN CHAT / AGENT MODEL"), modelInput, recentModelsList),
            el("label", { class: "field wide" },
              el("span", { class: "lbl" }, "RECENT MODELS"),
              el("div", { class: "action-row", style: "align-items:center;gap:8px" },
                modelQuickSelect,
                modelRefreshBtn),
              el("span", { class: "sub", style: "margin-top:4px" },
                "Choose a recent model or enter its ID above.")),
            el("label", { class: "field wide" },
              el("span", { class: "lbl" }, "API KEY"),
              apiKeyInput,
              apiKeyStatus)),
          endpointHint,
          setupMore("Connection, context & vision",
            el("div", { class: "form-grid" },
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "BASE URL"),
                baseUrlInput,
                el("span", { class: "sub", style: "margin-top:4px" },
                  "Blank = provider default. Custom URLs are remembered per provider.")),
              el("label", { class: "field" }, el("span", { class: "lbl" }, "CONTEXT WINDOW"), ctxWindowInput),
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "HOW TOOLS ARE CALLED"),
                toolModeSel,
                el("span", { class: "sub", style: "margin-top:4px" },
                  "auto = try the normal API way, fall back if needed. Leave on auto unless something breaks.")),
              serverDefaultsRow,
              visionRow,
              visionStatusEl,
              visionMmprojActions)),
          el("div", { class: "action-row", style: "margin-top:12px" }, testBtn, saveBtn),
          testResult,
          setupMore("llama.cpp server & local models", llamaInlineHost),
          setupMore("NInfer server & model pack", ninferInlineHost),
          setupMore("Generative media keys",
            el("label", { class: "field wide" },
              el("span", { class: "lbl" }, "GENERATIVE MEDIA KEYS"),
              el("div", { class: "action-row", style: "align-items:center;gap:8px" },
                falApiKeyInput, falApiKeySaveBtn, falApiKeyClearBtn),
              generatedMediaKeyStatus,
              el("span", { class: "sub", style: "margin-top:4px" },
                "Nano Banana reuses the Gemini provider key even when another model runs the agent. fal.ai has its own key. Neither tool is exposed unless @mentioned or toggled for a run."))),
          setupMore("Embeddings & model roles",
            el("div", { class: "setup-model-role-guide", "aria-label": "Model role overview" },
              el("article", { class: "setup-model-role-guide-item role-main" },
                el("strong", {}, "1 · MAIN MODEL"),
                el("span", {}, "Required. Understands the task, reasons, chats, and uses tools.")),
              el("article", { class: "setup-model-role-guide-item role-instruct" },
                el("strong", {}, "2 · INSTRUCT / SCOUT"),
                el("span", {}, "Optional local helper. Handles reconnaissance or light front-door work.")),
              el("article", { class: "setup-model-role-guide-item role-embedding" },
                el("strong", {}, "3 · EMBEDDING MODEL"),
                el("span", {}, "Optional retrieval engine. Finds related memory; it does not chat or use tools."))),
            el("div", { class: "setup-model-role-banner role-main" },
              el("strong", {}, "MAIN MODEL · REQUIRED"),
              el("span", {}, "This is the agent you talk to and the only model that owns the task loop.")),
            embeddingProviderHost)),
        setupSection("baseline", "QUALITY EXAMPLES (BASELINE)", false,
          el("p", { class: "sub" },
            "Examples that show what “good” looks like (sites, apps, papers — whatever you care about): a local folder, " +
            "or a git repository (yours or someone else's). DISTILL first maps the full structure (separates projects, " +
            "senses scale/ambition), then spends the sample budget on the highest-value files. That becomes a written " +
            "quality checklist — not memories (memories come from Memory → GRASP ingest)."),
          el("label", { class: "field", style: "max-width:320px" },
            el("span", { class: "lbl" }, "BASELINE SOURCE"), baselineSourceSel),
          baselineLocalPanel,
          baselineGitPanel,
          el("div", { class: "action-row", style: "margin-top:10px" }, baselineClearBtn),
          baselineStatus,
          el("div", { class: "form-grid", style: "margin-top:14px" },
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "DISTILL SAMPLES (0=AUTO)"),
              budgetSampleInput,
              el("span", { class: "sub", style: "margin-top:4px" },
                "How many entries the focus call may pick from the tree (8–48; auto ≤36). A folder counts as one pick; its most relevant files are opened inside the budget (each file up to ~2.5k chars).")),
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "DISTILL BATCHES (0=AUTO)"),
              budgetBatchesInput,
              el("span", { class: "sub", style: "margin-top:4px" },
                "Family-note coverage passes (1–8; auto from samples). Each note is capped at ~3.5k chars and only ~14k chars reach the compile."))),
          el("div", { class: "action-row", style: "margin-top:10px" },
            distillBudgetSaveBtn, distillEstimateBtn, distillBtn),
          distillStatus,
          distillReportHost,
          baselineHint),
        setupSection("project", "PROJECT", true,
          el("p", { class: "sub" },
            "Working folder for this project — where the agent reads and writes files."),
          rootRow,
          (() => {
            const auto = el("input", { type: "checkbox", "aria-label": "Automatically check for updates" });
            const status = el("p", { class: "sub", style: "margin:6px 0 0" }, "Checking update settings…");
            const check = el("button", { class: "btn mini", type: "button", id: "setupUpdateCheck" }, "CHECK NOW");
            const install = el("button", { class: "btn primary mini", type: "button", id: "setupUpdateInstall", hidden: true }, "REVIEW UPDATE");
            const release = el("button", { class: "btn mini btn-ghost", type: "button", hidden: true }, "RELEASE NOTES");
            let info = null;
            const paint = (state) => {
              if (!state) return;
              auto.checked = state.autoCheck !== false;
              status.textContent = "CLASP " + state.currentVersion + (state.autoCheck === false
                ? " · Automatic checks are off."
                : " · Checks at startup and every four hours.");
            };
            auto.addEventListener("change", async () => {
              try { paint(await rpc("saveUpdateSettings", { autoCheck: auto.checked })); }
              catch (error) { auto.checked = !auto.checked; notify(error.message || String(error), { tone: "error", title: "UPDATES" }); }
            });
            check.addEventListener("click", async () => {
              check.disabled = true;
              install.hidden = release.hidden = true;
              status.textContent = "Checking GitHub Releases…";
              try {
                info = await rpc("updateCheck", { force: true });
                if (!info?.ok) {
                  status.textContent = info?.error || "Could not check for updates.";
                  return;
                }
                if (info.available) {
                  status.textContent = `CLASP ${info.latestVersion} is available. You have ${info.currentVersion}.`;
                  install.hidden = false;
                  release.hidden = !info.releaseUrl;
                } else {
                  status.textContent = `CLASP ${info.currentVersion} is up to date.`;
                  install.hidden = true;
                  release.hidden = true;
                }
              } catch (error) {
                status.textContent = error.message || String(error);
              } finally { check.disabled = false; }
            });
            install.addEventListener("click", async () => {
              install.disabled = true;
              try {
                await window.ClaspUpdates.show(info);
              } catch (error) { status.textContent = error.message || String(error); }
              finally { install.disabled = false; }
            });
            release.addEventListener("click", () => {
              if (info?.releaseUrl) void rpc("openExternal", { url: info.releaseUrl });
            });
            void rpc("getUpdateSettings").then(paint).catch(() => {
              status.textContent = "Update settings unavailable.";
            });
            return setupMore("App updates",
              el("p", { class: "sub", style: "margin:4px 0 8px" },
                "Check GitHub Releases for new versions. You choose when to download, install and restart."),
              el("label", { class: "sub", style: "display:flex;gap:8px;align-items:center;margin-bottom:8px" }, auto, "Check for updates automatically"),
              el("div", { class: "action-row" }, check, install, release),
              status);
          })()),
        setupSection("plan-provider", "SPECIALIST MODELS (OPTIONAL)", false,
          el("p", { class: "sub", style: "margin:0 0 14px" },
            "Most users should keep both roles on the main model. If you assign a specialist, choose only its provider and model here; " +
            "connection details and credentials remain owned by Provider above."),
          el("div", { class: "setup-subsection" },
            el("strong", { class: "setup-subsection-title" }, "PLAN MODE MODEL"),
            el("p", { class: "sub", style: "margin:4px 0 10px" },
              "Optional model used only for read-only exploration and plan_write."),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "PROVIDER"), planProviderSel),
            planProviderFields,
            el("div", { class: "action-row", style: "margin-top:12px" }, planSaveBtn, planClearBtn),
            planProviderStatus),
          el("div", { class: "setup-subsection" },
            el("strong", { class: "setup-subsection-title" }, "FINAL AUDIT MODEL"),
            el("p", { class: "sub", style: "margin:4px 0 10px" },
              "Optional independent model for the fresh no-tools completion audit. " +
              "Leave on main provider to keep the same model with a clean context."),
            el("label", { class: "field" }, el("span", { class: "lbl" }, "PROVIDER"), taskAuditProviderSel),
            taskAuditProviderFields,
            el("div", { class: "action-row", style: "margin-top:12px" }, taskAuditSaveBtn, taskAuditClearBtn),
            taskAuditProviderStatus)),
        setupSection("agent-defaults", "AGENT DEFAULTS", false,
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Defaults for every RUN. The RUN screen can override them for one session."),
          el("div", { class: "form-grid" },
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "QUALITY JUDGMENT"),
              setupBrainSel,
              el("span", { class: "sub", style: "margin-top:4px" },
                "Craft taste, STANDARD/lesson quality, and memory re-rank — model owns the verdict when the judge succeeds.")),
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "INTENT CLARIFICATION"),
              setupIntentSel,
              el("span", { class: "sub", style: "margin-top:4px" },
                "Quick pass to normalize typos, other languages, and vague asks before tools.")),
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "RESEARCH LEVEL"),
              setupResearchSel,
              el("span", { class: "sub", style: "margin-top:4px" },
                "Auto/eager are soft biases. Deep runs a bounded claim/evidence research loop.")),
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "POST-RUN LEARNING"),
              setupSelfImproveSel,
              el("span", { class: "sub", style: "margin-top:4px" },
                "Model-authored learning and macro synthesis land pending. Approved/global capsules are never silently rewritten.")),
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "RESEARCH GATE"),
              setupResearchGateSel,
              el("span", { class: "sub", style: "margin-top:4px" },
                "Gated: approve meaningful sources before deep fetch/browse. " +
                "Findings land in .clasp/research.sqlite as research capsules.")),
            el("label", { class: "field wide" },
              el("span", { class: "lbl" }, "VISUAL INSPIRATION"),
              el("div", { class: "action-row", style: "align-items:center" }, pinterestInspireBtn),
              el("span", { class: "sub", style: "margin-top:4px" },
                "User-assisted Pinterest picking: CLASP opens a visible browser, you sign in manually and click the images " +
                "you want analyzed. Only your local selected crops + pin links are saved; no passwords or Pinterest cookies " +
                "are read by CLASP and no pins are scraped.")),
            el("label", { class: "field wide" },
              el("span", { class: "lbl" }, "PINTEREST API TOKEN (BYOK)"),
              pinterestTokenInput,
              el("div", { class: "action-row", style: "margin-top:6px;align-items:center" }, pinterestTokenSaveBtn, pinterestTokenStatus),
              el("span", { class: "sub", style: "margin-top:4px" },
                "Optional official API path for pinterest_search. Create a Pinterest developer app + token with pin read access; " +
                "the encrypted local vault stores the token (never a password or session cookie).")))),
        setupSection("assistant", "ASSISTANT MODE", false,
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Desktop quick assistant — same compact window as MCP, without starting the MCP bridge. " +
            "Voice or text → full agent run with minimal status."),
          assistantStatusEl,
          el("div", { class: "action-row", style: "margin-top:12px" }, assistantStartBtn, assistantStopBtn),
          el("strong", { style: "display:block; margin:18px 0 8px; font-size:11px; letter-spacing:1px" },
            "TTS (SPEAK ON DONE)"),
          el("label", { class: "field setup-toggle-row" },
            assistantSpeakOnDone,
            el("span", { class: "setup-toggle-copy" },
              el("strong", {}, "Speak when a run finishes"),
              el("span", { class: "sub" },
                "Final responses only — same as the mouth speaker toggle in Assistant mode."))),
          el("label", { class: "field", style: "margin-top:10px" },
            el("span", { class: "lbl" }, "ENGINE"),
            assistantTtsEngine),
          el("label", { class: "field", style: "margin-top:10px" },
            el("span", { class: "lbl" }, "SPEED"),
            el("div", {
              style: "display:flex; align-items:center; gap:10px; margin-top:4px",
            }, assistantTtsRate, assistantTtsRateValue),
            el("span", { class: "sub", style: "margin-top:4px" },
              "0.5× slow → 2× fast. Applies to native and Gemini playback.")),
          assistantNativePanel,
          assistantGeminiPanel,
          el("div", { class: "action-row", style: "margin-top:12px; align-items:center" },
            assistantTtsPreviewBtn,
            assistantTtsPreviewStatus)),
        setupSection("mcp", "MCP MODE", false,
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Start CLASP as an MCP server so another LLM / IDE can use this project's memory, research, ingest, skills, and curated tools. " +
            "Copy the handoff below into that client."),
          el("strong", { style: "display:block; margin:4px 0 8px; font-size:11px; letter-spacing:1px" },
            "SERVER"),
          mcpStatusEl,
          el("label", { class: "field", style: "margin-top:10px; max-width:160px" },
            el("span", { class: "lbl" }, "PORT"),
            mcpPortInput),
          mcpFullControlRow,
          el("div", { class: "action-row", style: "margin-top:12px" }, mcpStartBtn, mcpStopBtn),
          el("strong", { style: "display:block; margin:18px 0 6px; font-size:11px; letter-spacing:1px" },
            "GIVE TO THE OTHER LLM"),
          el("p", { class: "sub", style: "margin:0 0 4px" }, "Endpoint"),
          mcpUrlEl,
          el("p", { class: "sub", style: "margin:8px 0 4px" }, "Health"),
          mcpHealthEl,
          el("div", { class: "action-row", style: "margin-top:8px" }, mcpCopyUrlBtn),
          el("p", { class: "sub", style: "margin:12px 0 4px" }, "Cursor / MCP client config"),
          mcpSnippetEl,
          el("div", { class: "action-row", style: "margin-top:8px" }, mcpCopySnippetBtn),
          el("p", { class: "sub", style: "margin:12px 0 4px" }, "Handoff prompt (paste into the other agent)"),
          mcpHandoffEl,
          el("div", { class: "action-row", style: "margin-top:8px" }, mcpCopyHandoffBtn),
          el("p", { class: "sub", style: "margin:12px 0 4px" }, "Bridge tools"),
          mcpBridgeToolsEl,
          el("p", { class: "sub", style: "margin:10px 0 4px" }, "Curated tools (via clasp_tool_call)"),
          mcpCuratedToolsEl,
          el("strong", { style: "display:block; margin:22px 0 8px; font-size:11px; letter-spacing:1px" },
            "ALSO — implement external MCP into CLASP"),
          el("p", { class: "sub", style: "margin:0 0 8px" },
            "Paste a URL or Cursor mcpServers JSON. Always asks: this project only, or global."),
          el("label", { class: "field wide" },
            el("span", { class: "lbl" }, "CONFIG"),
            mcpClientConfig),
          el("label", { class: "field", style: "margin-top:8px" },
            el("span", { class: "lbl" }, "NAME (OPTIONAL)"),
            mcpClientName),
          el("div", { class: "action-row", style: "margin-top:10px" },
            mcpImplementBtn, mcpRefreshClientsBtn),
          mcpManagedPanel,
          mcpClientList),
        tokenBudgetsPanel,
        setupSection("memory", "MEMORY", false,
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Working store is SQLite (.clasp/memory.sqlite). EXPORT BUNDLE carries canonical capsules + A-plane archive records in one portable file; " +
            "import the same format back into capsule memory. Approval probe + repair notes below."),
          (() => {
            const infoEl = el("p", { class: "sub", id: "setupMemoryPersist", style: "margin:0 0 10px" }, "…");
            const refreshInfo = () => {
              void rpc("memoryPersistenceInfo").then((info) => {
                if (!info?.project) {
                  infoEl.textContent = "";
                  return;
                }
                const p = info.project;
                const g = info.global;
                infoEl.textContent =
                  `Project ${p.backend} · ${p.capsuleCount} capsules` +
                  (p.migratedFromJson ? " (migrated from memory.json)" : "") +
                  ` · Global ${g.backend} · ${g.capsuleCount}`;
              }).catch(() => {
                infoEl.textContent = "";
              });
            };
            refreshInfo();
            const exportProjectBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Save project capsules as memory.json for investigation or backup",
            }, "EXPORT PROJECT JSON…");
            const exportGlobalBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Save global capsules as memory.json",
            }, "EXPORT GLOBAL JSON…");
            const importModeSel = el("select", { "aria-label": "Import mode" },
              el("option", { value: "merge", selected: "selected" }, "merge (upsert)"),
              el("option", { value: "replace" }, "replace (wipe target first)"));
            const trustedBundleInput = el("input", { type: "checkbox", "aria-label": "Trust imported capsule status" });
            const trustedBundleRow = el("label", { class: "field", style: "margin:0;min-width:180px" },
              el("span", { class: "lbl" }, "BUNDLE TRUST"),
              el("span", { class: "sub" }, "unchecked = imported capsules become pending; check only for your own backup"),
              trustedBundleInput);
            const importProjectBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Import a memory.json into this project's capsule store",
            }, "IMPORT → PROJECT…");
            const importGlobalBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Import a memory.json into ~/.clasp global capsule store",
            }, "IMPORT → GLOBAL…");
            const exportBundleProjectBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Self-contained project capsule bundle: canonical capsules + A-plane archive records",
            }, "EXPORT PROJECT BUNDLE…");
            const exportBundleGlobalBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Self-contained global capsule bundle: canonical capsules + A-plane archive records",
            }, "EXPORT GLOBAL BUNDLE…");
            const importBundleProjectBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Import a portable capsule bundle into this project's capsule store",
            }, "IMPORT BUNDLE → PROJECT…");
            const importBundleGlobalBtn = el("button", {
              class: "btn mini",
              type: "button",
              title: "Import a portable capsule bundle into the global capsule store",
            }, "IMPORT BUNDLE → GLOBAL…");
            const runExportBundle = async (scope) => {
              try {
                const pick = await rpc("pickMemoryExportPath", { scope });
                if (!pick || pick.cancelled || !pick.path) return;
                const res = await rpc("memoryExportBundle", { scope, path: pick.path });
                notify(
                  `Exported ${res.count} capsule(s) + ${res.archiveCount} archive(s) → ${res.path} · ${res.digest}`,
                  { tone: "ok", title: "Capsule bundle" },
                );
                refreshInfo();
              } catch (err) {
                notify(err.message || String(err), { tone: "error", title: "Bundle export failed" });
              }
            };
            const runImportBundle = async (scope) => {
              try {
                const mode = importModeSel.value === "replace" ? "replace" : "merge";
                if (mode === "replace") {
                  const ok = window.confirm(
                    scope === "global"
                      ? "Replace ALL global capsules with this portable bundle?"
                      : "Replace ALL project capsules with this portable bundle?",
                  );
                  if (!ok) return;
                }
                const pick = await rpc("pickMemoryImportPath");
                if (!pick || pick.cancelled || !pick.path) return;
                const res = await rpc("memoryImportBundle", { scope, path: pick.path, mode, trusted: trustedBundleInput.checked });
                notify(
                  `Imported ${res.imported} capsule(s) + ${res.archiveCount} archive(s) → ${scope} (${res.mode}); store now ${res.total}`,
                  { tone: "ok", title: "Capsule bundle" },
                );
                refreshInfo();
              } catch (err) {
                notify(err.message || String(err), { tone: "error", title: "Bundle import failed" });
              }
            };
            const runExport = async (scope) => {
              try {
                const pick = await rpc("pickMemoryExportPath", { scope });
                if (!pick || pick.cancelled || !pick.path) return;
                const res = await rpc("memoryExportJson", { scope, path: pick.path });
                notify(
                  `Exported ${res.count} capsule(s) → ${res.path}`,
                  { tone: "ok", title: "Memory export" },
                );
                refreshInfo();
              } catch (err) {
                notify(err.message || String(err), { tone: "error", title: "Export failed" });
              }
            };
            const runImport = async (scope) => {
              try {
                const mode = importModeSel.value === "replace" ? "replace" : "merge";
                if (mode === "replace") {
                  const ok = window.confirm(
                    scope === "global"
                      ? "Replace ALL global capsules with the imported JSON?"
                      : "Replace ALL project capsules with the imported JSON?",
                  );
                  if (!ok) return;
                }
                const pick = await rpc("pickMemoryImportPath");
                if (!pick || pick.cancelled || !pick.path) return;
                const res = await rpc("memoryImportJson", {
                  scope,
                  path: pick.path,
                  mode,
                });
                notify(
                  `Imported ${res.imported} → ${scope} (${res.mode}); store now ${res.total}`,
                  { tone: "ok", title: "Memory import" },
                );
                refreshInfo();
              } catch (err) {
                notify(err.message || String(err), { tone: "error", title: "Import failed" });
              }
            };
            exportProjectBtn.addEventListener("click", () => void runExport("project"));
            exportGlobalBtn.addEventListener("click", () => void runExport("global"));
            importProjectBtn.addEventListener("click", () => void runImport("project"));
            importGlobalBtn.addEventListener("click", () => void runImport("global"));
            exportBundleProjectBtn.addEventListener("click", () => void runExportBundle("project"));
            exportBundleGlobalBtn.addEventListener("click", () => void runExportBundle("global"));
            importBundleProjectBtn.addEventListener("click", () => void runImportBundle("project"));
            importBundleGlobalBtn.addEventListener("click", () => void runImportBundle("global"));
            return el("div", { style: "margin-bottom:12px" },
              infoEl,
              el("div", { class: "action-row", style: "flex-wrap:wrap;gap:8px" },
                exportProjectBtn, exportGlobalBtn),
              el("div", { class: "action-row", style: "flex-wrap:wrap;gap:8px;margin-top:8px" },
                exportBundleProjectBtn, exportBundleGlobalBtn),
              el("div", { class: "action-row", style: "flex-wrap:wrap;gap:8px;margin-top:8px;align-items:center" },
                el("label", { class: "field", style: "margin:0;min-width:140px" },
                  el("span", { class: "lbl" }, "IMPORT MODE"),
                  importModeSel),
                trustedBundleRow,
                importProjectBtn, importGlobalBtn),
              el("div", { class: "action-row", style: "flex-wrap:wrap;gap:8px;margin-top:8px" },
                importBundleProjectBtn, importBundleGlobalBtn));
          })(),
          probeOnPromoteRow,
          ingestSanitizeRow,
          ingestEarlyPartialRow,
          (() => {
            const memRepairNote = el("p", { class: "sub", id: "setupMemoryRepair", style: "margin-top:12px" }, "");
            void rpc("getMemoryRepairStatus").then((st) => {
              if (st && st.message) {
                memRepairNote.replaceChildren(
                  el("span", { class: "fail" }, "memory repair — "),
                  st.message,
                  " Approve useful failure/media capsules in Memory after re-checking.");
              } else {
                memRepairNote.textContent =
                  "Corrupt B2 capsules are auto-demoted on load. Approve failure + media capsules when useful.";
              }
            }).catch(() => {
              memRepairNote.textContent = "";
            });
            return memRepairNote;
          })()),
        externalSkillsPanel,
        toolAccessPanel,
        (() => {
          const hwStrip = el("p", { class: "sub", id: "setupLlamaHw" }, "Probing hardware…");
          const statusEl = el("p", { class: "sub", id: "setupLlamaStatus" }, "—");
          const catalogHost = el("div", { class: "llama-catalog", style: "margin-top:10px" });
          const localHost = el("div", { class: "llama-local", style: "margin-top:10px" });
          const refreshLocalBtn = el("button", { class: "btn mini", type: "button" }, "SCAN FOLDER");
          const pasteInput = el("input", {
            type: "text",
            placeholder: "org/repo, HF URL, or qwen2.5-7b-instruct",
            "aria-label": "Find GGUF on Hugging Face",
            style: "width:100%",
          });
          const resolveBtn = el("button", { class: "btn", type: "button" }, "RESOLVE");
          const resolveHost = el("div", { class: "llama-resolve", style: "margin-top:8px" });
          const portInput = el("input", { type: "text", inputmode: "numeric", "aria-label": "llama port", value: "8080" });
          const ctxInput = el("input", { type: "text", inputmode: "numeric", "aria-label": "context", value: "8192" });
          const nglInput = el("input", { type: "text", inputmode: "numeric", "aria-label": "gpu layers", value: "-1" });
          const cpuMoeInput = el("input", {
            type: "number",
            inputmode: "numeric",
            min: "0",
            max: "256",
            step: "1",
            value: "0",
            "aria-label": "MoE layers forced to CPU",
          });
          const autoTuneInput = el("input", {
            type: "checkbox",
            checked: "checked",
            "aria-label": "Auto-tune context and GPU layers",
          });
          const localNoTokenCapInput = el("input", {
            type: "checkbox",
            checked: "checked",
            "aria-label": "Local models: no cumulative run-token cap and no reasoning-token cap",
          });
          const presetSummaryEl = el("p", { class: "sub", id: "setupLlamaPreset" },
            "Family sampling/template preset applies on Select / Retune. Reasoning is controlled only beside the task composer.");
          const tuneSummaryEl = el("p", { class: "sub", id: "setupLlamaTune" },
            "AUTO PROFILE picks -c / -ngl / -t / KV cache / MTP / reasoning / sampling from the exact GGUF card + this PC’s RAM/VRAM. Applied on every model selection; BENCH TUNE measures real tok/s via llama-bench.");
          const retuneBtn = el("button", { class: "btn mini", type: "button" }, "RETUNE NOW");
          const applyPresetBtn = el("button", { class: "btn mini", type: "button" }, "APPLY RUN PRESET");
          const benchTuneBtn = el("button", { class: "btn mini", type: "button" }, "BENCH TUNE");
          const benchCancelBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "CANCEL BENCH");
          benchCancelBtn.disabled = true;
          const benchProfileSel = el("select", { "aria-label": "Bench profile" });
          for (const [val, label] of [
            ["interactive", "interactive (chat)"],
            ["balanced", "balanced"],
            ["prompt", "prompt (docs)"],
            ["generation", "generation"],
          ]) {
            benchProfileSel.appendChild(el("option", { value: val }, label));
          }
          const benchKvSel = el("select", { "aria-label": "Bench KV policy" });
          for (const [val, label] of [
            ["balanced", "kv balanced"],
            ["f16", "kv f16"],
            ["speed", "kv speed"],
          ]) {
            benchKvSel.appendChild(el("option", { value: val }, label));
          }
          const benchQuickInput = el("input", { type: "checkbox", checked: "checked", "aria-label": "Quick bench" });
          const benchExhaustiveInput = el("input", { type: "checkbox", "aria-label": "Exhaustive ngl" });
          const benchStatusEl = el("p", { class: "sub", id: "setupLlamaBenchStatus" },
            "Follow-ups in this session reuse warm model + KV prefix; NEW SESSION / folder change starts cold.");
          const benchResultsHost = el("div", { id: "setupLlamaBenchResults" });
          let benchResultsCache = [];
          const pasteCliBtn = el("button", { class: "btn mini", type: "button" }, "PARSE PASTE");
          const clearExtraBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "CLEAR ARGS");
          const serverBinInput = el("input", {
            type: "text",
            placeholder: "llama-server.exe — or folder that contains it",
            "aria-label": "llama-server binary path",
            style: "width:100%",
          });
          const modelsDirInput = el("input", {
            type: "text",
            placeholder: "~/.lmstudio/models or any folder of .gguf files",
            "aria-label": "models folder",
            style: "width:100%",
          });
          const modelPathInput = el("input", {
            type: "text",
            placeholder: "absolute .gguf path or filename in models folder",
            "aria-label": "model path",
            style: "width:100%",
          });
          const cliPasteInput = el("textarea", {
            rows: "3",
            placeholder:
              "Paste llama-server line from HF/docs, e.g.\nllama-server -m model.gguf -c 65536 -ngl 99 --jinja -fa --temp 0.6 --top-k 20 --top-p 0.95 --reasoning-format deepseek",
            "aria-label": "Paste llama-server command",
            style: "width:100%;font-family:ui-monospace,monospace;font-size:12px",
          });
          const extraArgsInput = el("textarea", {
            rows: "2",
            placeholder: "--jinja -fa --reasoning-format deepseek   (manual / leftover flags)",
            "aria-label": "Extra llama-server launch args",
            style: "width:100%;font-family:ui-monospace,monospace;font-size:12px",
          });
          const skipAutoArgsInput = el("input", {
            type: "checkbox",
            "aria-label": "Skip auto family server flags",
          });
          const hfTokenInput = el("input", {
            type: "password",
            autocomplete: "off",
            placeholder: "optional HF token for gated models",
            "aria-label": "Hugging Face token",
          });
          const browseServerBtn = el("button", { class: "btn mini", type: "button" }, "EXE…");
          const browseServerDirBtn = el("button", { class: "btn mini", type: "button" }, "FOLDER…");
          const browseModelsBtn = el("button", { class: "btn mini", type: "button" }, "BROWSE…");
          const browseModelBtn = el("button", { class: "btn mini", type: "button" }, "BROWSE…");
          const localPick = el("select", {
            "aria-label": "Select local GGUF model",
            style: "width:100%;max-width:100%",
          });
          localPick.appendChild(el("option", { value: "" }, "— scan models folder first —"));
          let localModelsCache = [];
          const embeddingModeSelect = el("select", { "aria-label": "Embedding retrieval mode" });
          for (const [value, label] of [["auto", "AUTO — choose a compatible local embed model"], ["selected", "PIN ONE EMBEDDING MODEL"], ["off", "OFF — no embedding model (lexical only)"]]) {
            embeddingModeSelect.appendChild(el("option", { value }, label));
          }
          const embeddingModelSelect = el("select", { "aria-label": "Embedding model", style: "width:100%;max-width:100%" });
          embeddingModelSelect.appendChild(el("option", { value: "" }, "— no compatible embedding model found —"));
          const embeddingStatusEl = el("span", { class: "sub", style: "margin-top:4px" }, "Embedding status not loaded.");
          const embeddingUseBtn = el("button", { class: "btn mini", type: "button" }, "USE SELECTED");
          const embeddingDisableBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "DESELECT / TURN OFF");
          const embeddingInstallBtn = el("button", { class: "btn mini", type: "button", hidden: true }, "DOWNLOAD LOCAL");
          const embeddingProbeBtn = el("button", { class: "btn mini", type: "button" }, "PROBE");
          const embeddingReindexBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "REINDEX");
          let embeddingModelsCache = [];
          const installBtn = el("button", { class: "btn", type: "button" }, "INSTALL SERVER");
          const startBtn = el("button", { class: "btn primary", type: "button" }, "START");
          const stopBtn = el("button", { class: "btn btn-ghost", type: "button" }, "STOP");
          const saveLlamaBtn = el("button", { class: "btn", type: "button" }, "SAVE LLAMA SETTINGS");
          // The server is spawned detached with its output redirected to a log
          // file, so its console was unreachable from the harness. This panel
          // reads that file: warm-up and prefill progress, plus the flags,
          // port clashes and VRAM failures that explain a stuck load.
          const consoleBtn = el("button", { class: "btn btn-ghost", type: "button" }, "CONSOLE…");
          const llamaConsoleBody = el("pre", {
            style:
              "margin:8px 0 0;max-height:280px;overflow:auto;font:11px/1.45 ui-monospace,Consolas,monospace;" +
              "white-space:pre-wrap;background:rgba(0,0,0,.28);border:1px solid rgba(255,255,255,.09);" +
              "border-radius:8px;padding:8px",
          });
          const llamaConsoleMeta = el("div", { class: "sub", style: "margin-top:6px" });
          let llamaConsoleTimer = null;
          const llamaConsoleHost = el("div", {
            hidden: true,
            style:
              "margin-top:12px;padding:10px;border:1px solid rgba(255,255,255,.1);border-radius:10px;" +
              "background:rgba(255,255,255,.03)",
          },
            el("div", { style: "display:flex;align-items:center;gap:8px" },
              el("strong", {}, "llama-server console"),
              el("span", { class: "sub" }, "raw server output — warm-up, prefill, failures"),
              el("span", { style: "flex:1" }),
              el("button", {
                class: "btn mini btn-ghost",
                type: "button",
                onclick: () => setLlamaConsoleOpen(false),
              }, "CLOSE")),
            llamaConsoleMeta,
            llamaConsoleBody);
          async function paintLlamaConsole() {
            try {
              const res = await rpc("llamaServerConsole", { lines: 400 });
              const lines = Array.isArray(res.lines) ? res.lines : [];
              llamaConsoleMeta.textContent = res.readable
                ? `${res.path} · ${lines.length} line(s)` +
                  (res.headline ? ` · last: ${res.headline.phase}${res.headline.text ? ` — ${res.headline.text}` : ""}` : "")
                : `${res.path} — no console yet (the server has not been started)`;
              llamaConsoleBody.textContent = lines.length ? lines.join("\n") : "(empty)";
              llamaConsoleBody.scrollTop = llamaConsoleBody.scrollHeight;
            } catch (err) {
              llamaConsoleMeta.textContent = err.message || String(err);
            }
          }
          function setLlamaConsoleOpen(open) {
            llamaConsoleHost.hidden = !open;
            if (open && !llamaConsoleTimer) {
              void paintLlamaConsole();
              llamaConsoleTimer = setInterval(() => {
                if (!llamaConsoleHost.isConnected) setLlamaConsoleOpen(false);
                else if (llamaConsoleHost.checkVisibility()) void paintLlamaConsole();
              }, 1500);
            } else if (!open && llamaConsoleTimer) {
              clearInterval(llamaConsoleTimer);
              llamaConsoleTimer = null;
            }
          }
          ctx.onLeave?.(() => setLlamaConsoleOpen(false));
          consoleBtn.addEventListener("click", () => setLlamaConsoleOpen(!!llamaConsoleHost.hidden));
          const gatherLlamaPatch = () => ({
            port: Number(portInput.value) || 8080,
            contextSize: Number(ctxInput.value) || 8192,
            gpuLayers: Number(nglInput.value),
            cpuMoeLayers: Number(cpuMoeInput.value) || 0,
            serverBinary: serverBinInput.value.trim() || "",
            modelsDir: modelsDirInput.value.trim() || "",
            modelPath: modelPathInput.value.trim() || "",
            hfToken: hfTokenInput.value || undefined,
            autoTune: !!autoTuneInput.checked,
            localNoTokenCap: !!localNoTokenCapInput.checked,
            applyModelSampling: true,
            extraArgs: extraArgsInput.value.trim() || "",
            skipAutoServerArgs: !!skipAutoArgsInput.checked,
            scoutEnabled: !!scoutEnableInput.checked,
            scoutModelPath: scoutModelPick.value.trim() || scoutModelPathInput.value.trim() || "",
            scoutMmprojPath: scoutMmprojInput.value.trim() || "",
            scoutPort: Number(scoutPortInput.value) || 8081,
            scoutContextSize: Number(scoutCtxInput.value) || 8192,
            scoutGpuLayers: Number(scoutNglInput.value),
            scoutExtraArgs: scoutExtraArgsInput.value.trim() || "",
            scoutSkipAutoServerArgs: !!scoutSkipAutoInput.checked,
          });
          const scoutEnableInput = el("input", {
            type: "checkbox",
            id: "setupScoutEnabled",
            "aria-label": "Enable scout recon model",
          });
          const scoutPortInput = el("input", {
            type: "number",
            min: "1",
            max: "65535",
            value: "8081",
            "aria-label": "Scout dual-server port",
            style: "max-width:100px",
          });
          const scoutCtxInput = el("input", {
            type: "number",
            min: "2048",
            max: "131072",
            value: "8192",
            "aria-label": "Scout context size",
            style: "max-width:100px",
          });
          const scoutNglInput = el("input", {
            type: "number",
            min: "-1",
            max: "999",
            value: "99",
            "aria-label": "Scout GPU layers",
            style: "max-width:100px",
          });
          const scoutCliPasteInput = el("textarea", {
            rows: "3",
            placeholder: "Paste scout llama-server command (maps to scout paths / -c / -ngl / extras)…",
            "aria-label": "Paste scout llama-server CLI",
            style: "width:100%;font-family:ui-monospace,monospace;font-size:12px",
          });
          const scoutExtraArgsInput = el("textarea", {
            rows: "2",
            placeholder: "--jinja -fa …",
            "aria-label": "Scout launch args",
            style: "width:100%;font-family:ui-monospace,monospace;font-size:12px",
          });
          const scoutSkipAutoInput = el("input", {
            type: "checkbox",
            "aria-label": "Skip auto --jinja for scout when extras already set",
          });
          const pasteScoutCliBtn = el("button", { class: "btn mini", type: "button" }, "PARSE SCOUT PASTE");
          const scoutModelPick = el("select", {
            "aria-label": "Scout instruct GGUF",
            style: "width:100%;max-width:100%",
          });
          scoutModelPick.appendChild(el("option", { value: "" }, "NO INSTRUCT MODEL — main model handles all work"));
          const scoutModelPathInput = el("input", {
            type: "text",
            placeholder: "or absolute / relative GGUF path",
            "aria-label": "Scout model path",
            style: "width:100%",
          });
          const scoutMmprojInput = el("input", {
            type: "text",
            placeholder: "optional mmproj for VL scout",
            "aria-label": "Scout mmproj path",
            style: "width:100%",
          });
          const scoutStatusEl = el("p", { class: "sub", id: "setupScoutStatus" }, "Instruct role: off — Main model handles all work");
          const scoutFitBtn = el("button", { class: "btn mini", type: "button" }, "REFRESH FIT");
          const scoutStopBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "STOP DUAL");
          const scoutUseBtn = el("button", { class: "btn mini", type: "button" }, "USE INSTRUCT MODEL");
          const scoutClearBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "DESELECT / TURN OFF");
          const browseScoutMmprojBtn = el("button", { class: "btn mini", type: "button" }, "MMPROJ…");
          pasteScoutCliBtn.addEventListener("click", async () => {
            try {
              const raw = scoutCliPasteInput.value.trim();
              if (!raw) {
                notify("Paste a scout llama-server command first", {
                  tone: "warn",
                  title: "scout paste",
                });
                return;
              }
              const res = await rpc("llamaPasteScoutCli", { raw });
              notify(res.message || "parsed", {
                tone: res.ok ? "ok" : "error",
                title: "scout paste",
              });
              scoutCliPasteInput.value = "";
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "scout paste" });
            }
          });
          const fillScoutModelPick = (models, selected) => {
            const cur = selected || scoutModelPick.value || "";
            scoutModelPick.replaceChildren(
              el("option", { value: "" }, "NO INSTRUCT MODEL — main model handles all work"),
            );
            for (const m of models || []) {
              const pathVal = m.path || m.filename || "";
              if (!pathVal) continue;
              const label = m.filename || pathVal.split(/[/\\]/).pop() || pathVal;
              const opt = el("option", { value: pathVal }, label);
              scoutModelPick.appendChild(opt);
            }
            if (cur) {
              const has = [...scoutModelPick.options].some((o) => o.value === cur);
              if (!has) {
                scoutModelPick.appendChild(
                  el("option", { value: cur }, cur.split(/[/\\]/).pop() || cur),
                );
              }
              scoutModelPick.value = cur;
            }
          };
          const refreshScoutStatusLine = async () => {
            try {
              const st = await rpc("getScoutStatus");
              const mode = st.dualRunning ? "dual" : (st.modeHint || "off");
              scoutStatusEl.textContent =
                `Instruct role: ${st.enabled ? mode : "off — Main model handles all work"}` +
                (st.fitSummary ? ` · ${st.fitSummary}` : "") +
                (st.scoutModelPath
                  ? ` · ${String(st.scoutModelPath).split(/[/\\]/).pop()}`
                  : "") +
                (st.dualRunning && st.scoutUrl ? ` · ${st.scoutUrl}` : "");
            } catch (err) {
              scoutStatusEl.textContent = `scout: ${err.message || err}`;
            }
          };
          scoutEnableInput.addEventListener("change", async () => {
            const selected = scoutModelPick.value.trim() || scoutModelPathInput.value.trim();
            if (scoutEnableInput.checked && !selected) {
              scoutEnableInput.checked = false;
              notify("Select an Instruct model before enabling this optional role.", {
                tone: "warn",
                title: "Instruct model",
              });
              return;
            }
            try {
              await rpc("saveLlamaConfig", {
                scoutEnabled: !!scoutEnableInput.checked,
                scoutModelPath: selected,
                scoutMmprojPath: scoutMmprojInput.value.trim() || "",
                scoutPort: Number(scoutPortInput.value) || 8081,
              });
              if (scoutEnableInput.checked) {
                await rpc("refreshScoutFit");
              }
              await refreshScoutStatusLine();
              notify(
                scoutEnableInput.checked
                  ? "scout_recon enabled for next RUN"
                  : "scout disabled",
                { tone: "ok", title: "Scout" },
              );
            } catch (err) {
              notify(err.message, { tone: "error", title: "Scout" });
            }
          });
          scoutModelPick.addEventListener("change", async () => {
            const selected = scoutModelPick.value.trim();
            scoutModelPathInput.value = selected;
            if (!selected) scoutEnableInput.checked = false;
            try {
              await rpc("saveLlamaConfig", {
                scoutModelPath: selected,
                scoutEnabled: selected ? !!scoutEnableInput.checked : false,
              });
              if (selected && scoutEnableInput.checked) await rpc("refreshScoutFit");
              await refreshScoutStatusLine();
              if (!selected) notify(
                "Instruct model deselected. Main model now handles all work; no files were deleted.",
                { tone: "ok", title: "Instruct model" },
              );
            } catch (err) {
              notify(err.message, { tone: "error", title: "Scout" });
            }
          });
          scoutUseBtn.addEventListener("click", async () => {
            const selected = scoutModelPick.value.trim() || scoutModelPathInput.value.trim();
            if (!selected) {
              notify("Choose an Instruct GGUF or enter its path first.", { tone: "warn", title: "Instruct model" });
              return;
            }
            scoutModelPathInput.value = selected;
            try {
              await rpc("saveLlamaConfig", {
                scoutModelPath: selected,
                scoutEnabled: !!scoutEnableInput.checked,
              });
              if (scoutEnableInput.checked) await rpc("refreshScoutFit");
              await refreshLlama();
              notify(
                `${selected.split(/[/\\]/).pop() || selected} selected as the optional Instruct model.`,
                { tone: "ok", title: "Instruct model" },
              );
            } catch (err) {
              notify(err.message, { tone: "error", title: "Instruct model" });
            }
          });
          scoutClearBtn.addEventListener("click", async () => {
            scoutModelPick.value = "";
            scoutModelPathInput.value = "";
            scoutEnableInput.checked = false;
            try {
              await rpc("saveLlamaConfig", { scoutModelPath: "", scoutEnabled: false });
              await refreshLlama();
              notify(
                "Instruct model deselected. Main model now handles all work; no files were deleted.",
                { tone: "ok", title: "Instruct model" },
              );
            } catch (err) {
              notify(err.message, { tone: "error", title: "Instruct model" });
            }
          });
          scoutFitBtn.addEventListener("click", async () => {
            try {
              await rpc("saveLlamaConfig", {
                scoutEnabled: !!scoutEnableInput.checked,
                scoutModelPath:
                  scoutModelPick.value.trim() || scoutModelPathInput.value.trim() || "",
                scoutMmprojPath: scoutMmprojInput.value.trim() || "",
                scoutPort: Number(scoutPortInput.value) || 8081,
              });
              const fit = await rpc("refreshScoutFit");
              scoutStatusEl.textContent =
                `scout: ${fit.mode} · ${fit.fitSummary || fit.reason || ""}`;
              notify(fit.fitSummary || fit.reason || fit.mode, {
                tone: "ok",
                title: "Scout fit",
              });
            } catch (err) {
              notify(err.message, { tone: "error", title: "Scout fit" });
            }
          });
          scoutStopBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("stopScoutDual");
              notify(res.message || "stopped", { tone: "ok", title: "Scout" });
              await refreshScoutStatusLine();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Scout" });
            }
          });
          browseScoutMmprojBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("pickLlamaPath", { kind: "mmprojFile" });
              if (!res?.path) return;
              scoutMmprojInput.value = res.path;
              await rpc("saveLlamaConfig", { scoutMmprojPath: res.path });
              await refreshScoutStatusLine();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Scout mmproj" });
            }
          });
          const syncTuneFieldsLocked = () => {
            const locked = !!autoTuneInput.checked;
            ctxInput.readOnly = locked;
            nglInput.readOnly = locked;
            ctxInput.title = locked
              ? "Locked while auto-tune is on — values come from model + hardware"
              : "";
            nglInput.title = ctxInput.title;
          };
          autoTuneInput.addEventListener("change", () => {
            syncTuneFieldsLocked();
            void rpc("saveLlamaConfig", { autoTune: !!autoTuneInput.checked });
          });
          const renderBenchResults = (result) => {
            benchResultsCache = (result?.trials || []).filter((t) => t.ok);
            const recommended = result?.recommendedId || result?.best?.id;
            setChildren(benchResultsHost,
              el("p", { class: "sub", style: "margin:0 0 6px" },
                result?.ok
                  ? `Bench done — ${benchResultsCache.length} ok trial(s). APPLY recommended or another row.`
                  : (result?.message || "No bench results yet")),
              ...benchResultsCache
                .slice()
                .sort((a, b) => b.score - a.score)
                .slice(0, 12)
                .map((t) => {
                  const c = t.config || {};
                  const row = el("div", {
                    class: "action-row",
                    style: "flex-wrap:wrap;align-items:flex-start;gap:8px;margin:6px 0;padding:6px 0;border-top:1px solid rgba(0,0,0,.08)",
                  },
                    t.id === recommended ? featureBadge("RECOMMENDED", "ok") : "",
                    el("div", { style: "flex:1;min-width:180px" },
                      el("strong", {},
                        `ngl=${c.ngl} t=${c.threads} b=${c.batch} ub=${c.ubatch} fa=${c.flashAttn}`),
                      el("div", { class: "sub" },
                        `PP ${Number(t.ppTps || 0).toFixed(1)} · TG ${Number(t.tgTps || 0).toFixed(1)} · score ${Number(t.score || 0).toFixed(3)} · kv ${c.cacheK}/${c.cacheV}`)),
                    (() => {
                      const apply = el("button", { class: "btn mini", type: "button" }, "APPLY");
                      apply.addEventListener("click", async () => {
                        try {
                          const res = await rpc("llamaBenchTuneApply", { trialId: t.id });
                          notify(res.message || "applied", { tone: res.ok ? "ok" : "error", title: "bench apply" });
                          await refreshLlama();
                        } catch (err) {
                          notify(err.message, { tone: "error", title: "bench apply" });
                        }
                      });
                      return apply;
                    })(),
                    (() => {
                      const pin = el("button", { class: "btn mini", type: "button" }, "QUICK RUN");
                      pin.addEventListener("click", async () => {
                        try {
                          const res = await rpc("llamaBenchTuneApply", {
                            trialId: t.id,
                            pinQuickRun: true,
                          });
                          notify(res.message || "pinned", { tone: res.ok ? "ok" : "error", title: "bench quick-run" });
                          await refreshLlama();
                        } catch (err) {
                          notify(err.message, { tone: "error", title: "bench quick-run" });
                        }
                      });
                      return pin;
                    })());
                  return row;
                }));
          };

          const paintBenchLive = (state) => {
            const stage = String(state.stage || "…");
            const done = Number(state.trialIndex || 0);
            const okN = (state.liveTrials || []).filter((t) => t.ok).length;
            const failN = Math.max(0, done - okN);
            const bestLine = state.bestLabel
              ? `Best so far: ${state.bestLabel} · PP ${Number(state.bestPp || 0).toFixed(1)} · TG ${Number(state.bestTg || 0).toFixed(1)} · score ${Number(state.bestScore || 0).toFixed(3)}`
              : "Best so far: — (waiting for first ok trial)";
            benchStatusEl.replaceChildren(
              el("span", { class: "spinner", "aria-hidden": "true" }),
              el("span", {},
                `BENCH · stage ${stage} · trials ${done}` +
                (okN || failN ? ` (${okN} ok` + (failN ? ` / ${failN} fail` : "") + ")" : "") +
                (state.runningTrial ? " · measuring…" : "")),
            );
            const recent = (state.liveTrials || []).slice(-8).reverse();
            setChildren(benchResultsHost,
              el("div", { class: "bench-live" },
                el("div", { class: "bench-live-track", "aria-hidden": "true" },
                  el("span", { class: "bench-live-fill" })),
                el("p", { class: "sub", style: "margin:8px 0 4px" }, bestLine),
                el("p", { class: "sub", style: "margin:0 0 8px" },
                  String(state.message || "Starting llama-bench…")),
                recent.length
                  ? el("div", { class: "bench-live-log" },
                      ...recent.map((t) => {
                        const c = t.config || {};
                        const mark = t.ok ? "ok" : "fail";
                        return el("div", { class: `bench-live-row ${mark}` },
                          el("strong", {}, mark.toUpperCase()),
                          el("span", {},
                            `${t.stage || "?"} · ngl=${c.ngl ?? "?"} t=${c.threads ?? "?"} · ` +
                            (t.ok
                              ? `PP ${Number(t.ppTps || 0).toFixed(1)} TG ${Number(t.tgTps || 0).toFixed(1)}`
                              : "failed")));
                      }))
                  : el("p", { class: "sub" }, "Waiting for first measurement…")));
          };

          benchTuneBtn.addEventListener("click", async () => {
            const live = {
              stage: "init",
              trialIndex: 0,
              liveTrials: [],
              message: "Stopping llama-server if needed, then searching…",
              runningTrial: false,
            };
            let offBench = null;
            try {
              benchTuneBtn.disabled = true;
              benchCancelBtn.disabled = false;
              startBtn.disabled = true;
              paintBenchLive(live);
              offBench = typeof window.clasp?.onEvent === "function"
                ? window.clasp.onEvent((ev) => {
                    if (ev?.type !== "status" || !ev?.data?.bench) return;
                    const d = ev.data;
                    live.stage = d.stage || live.stage;
                    live.trialIndex = Number(d.trialIndex || live.trialIndex || 0);
                    live.message = String(d.message || "");
                    live.runningTrial = !!d.runningTrial;
                    live.bestScore = d.bestScore;
                    live.bestPp = d.bestPp;
                    live.bestTg = d.bestTg;
                    live.bestLabel = d.bestLabel;
                    if (d.benchTrial && d.benchTrial.id) {
                      const idx = live.liveTrials.findIndex((t) => t.id === d.benchTrial.id);
                      const row = {
                        id: d.benchTrial.id,
                        ok: !!d.benchTrial.ok,
                        score: d.benchTrial.score,
                        ppTps: d.benchTrial.ppTps,
                        tgTps: d.benchTrial.tgTps,
                        stage: d.benchTrial.stage || d.stage,
                        config: d.benchTrial.config || {},
                      };
                      if (idx >= 0) live.liveTrials[idx] = row;
                      else live.liveTrials.push(row);
                    }
                    paintBenchLive(live);
                  })
                : null;
              const res = await rpc("llamaBenchTuneStart", {
                profile: benchProfileSel.value || "interactive",
                kv: benchKvSel.value || "balanced",
                quick: !!benchQuickInput.checked,
                exhaustive: !!benchExhaustiveInput.checked,
                context: Number(ctxInput.value) || undefined,
              });
              benchStatusEl.textContent = res.message || (res.ok ? "done" : "failed");
              if (res.stoppedServer) {
                benchStatusEl.textContent += " · start server again after APPLY";
              }
              renderBenchResults(res);
              notify(res.message || (res.ok ? "bench done" : "bench failed"), {
                tone: res.ok ? "ok" : "error",
                title: "bench tune",
              });
              await refreshLlama();
            } catch (err) {
              benchStatusEl.textContent = err.message;
              notify(err.message, { tone: "error", title: "bench tune" });
            } finally {
              if (typeof offBench === "function") offBench();
              benchTuneBtn.disabled = false;
              benchCancelBtn.disabled = true;
              startBtn.disabled = false;
            }
          });
          benchCancelBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("llamaBenchTuneCancel");
              notify(res.message || "cancelled", { tone: "warn", title: "bench tune" });
            } catch (err) {
              notify(err.message, { tone: "error", title: "bench cancel" });
            }
          });
          retuneBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("llamaAutoTune", {
                modelPath: modelPathInput.value.trim() || undefined,
                force: true,
              });
              notify(res.message || "retuned", {
                tone: res.ok ? "ok" : "error",
                title: "llama auto-tune",
              });
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "llama auto-tune" });
            }
          });
          applyPresetBtn.addEventListener("click", async () => {
            try {
              await rpc("saveLlamaConfig", {
                modelPath: modelPathInput.value.trim() || undefined,
              });
              const res = await rpc("llamaApplyRunPreset", {});
              notify(res.message || "preset applied", {
                tone: "ok",
                title: "run preset",
              });
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "run preset" });
            }
          });
          pasteCliBtn.addEventListener("click", async () => {
            try {
              const raw = cliPasteInput.value.trim();
              if (!raw) {
                notify("Paste a llama-server command first", { tone: "warn", title: "launch args" });
                return;
              }
              const res = await rpc("llamaPasteCli", { raw });
              notify(res.message || "parsed", {
                tone: res.ok ? "ok" : "error",
                title: "paste CLI",
              });
              cliPasteInput.value = "";
              const pastedPath =
                res.llama?.modelPath ||
                res.quickRun?.modelPath ||
                "";
              if (pastedPath) {
                modelPathInput.value = pastedPath;
                setProviderModelDraft(
                  "llamacpp",
                  String(pastedPath).split(/[/\\]/).pop() || pastedPath,
                );
              }
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "paste CLI" });
            }
          });
          clearExtraBtn.addEventListener("click", async () => {
            extraArgsInput.value = "";
            skipAutoArgsInput.checked = false;
            try {
              await rpc("saveLlamaConfig", { extraArgs: "", skipAutoServerArgs: false });
              notify("cleared launch args — family auto flags on again", {
                tone: "ok",
                title: "launch args",
              });
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "launch args" });
            }
          });
          syncTuneFieldsLocked();
          browseServerBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("pickLlamaPath", { kind: "serverBinary" });
              if (res.path) {
                serverBinInput.value = res.path;
                await rpc("saveLlamaConfig", { serverBinary: res.path });
                notify(res.message || `server → ${res.path}`, {
                  tone: res.resolved || res.path ? "ok" : "warn",
                  title: "llama-server",
                });
                await refreshLlama();
              }
            } catch (err) {
              notify(err.message, { tone: "error", title: "Browse" });
            }
          });
          browseServerDirBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("pickLlamaPath", { kind: "serverDir" });
              if (res.path) {
                serverBinInput.value = res.path;
                const saved = await rpc("saveLlamaConfig", { serverBinary: res.path });
                const resolved = saved.llama?.serverBinary || res.path;
                serverBinInput.value = resolved;
                notify(res.message || `server → ${resolved}`, {
                  tone: /no llama-server/i.test(res.message || "") ? "error" : "ok",
                  title: "llama-server folder",
                });
                await refreshLlama();
              }
            } catch (err) {
              notify(err.message, { tone: "error", title: "Browse" });
            }
          });
          browseModelsBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("pickLlamaPath", { kind: "modelsDir" });
              if (res.path) {
                modelsDirInput.value = res.path;
                await rpc("saveLlamaConfig", { modelsDir: res.path });
                await refreshLlama();
                notify(`models folder set — pick from LOCAL MODELS`, {
                  tone: "ok",
                  title: "llama.cpp",
                });
              }
            } catch (err) {
              notify(err.message, { tone: "error", title: "Browse" });
            }
          });
          browseModelBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("pickLlamaPath", { kind: "modelFile" });
              if (res.path) {
                modelPathInput.value = res.path;
                modelInput.value = res.path.split(/[/\\]/).pop() || res.path;
                await rpc("llamaAutoTune", { modelPath: res.path, force: true });
                autoTuneInput.checked = true;
                syncTuneFieldsLocked();
                await refreshLlama();
              }
            } catch (err) {
              notify(err.message, { tone: "error", title: "Browse" });
            }
          });
          locateMmprojBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("llamaLocateMmproj");
              await refreshLlama();
              notify(res.message || (res.found ? "mmproj located" : "mmproj not found"), {
                tone: res.found ? "ok" : "warn",
                title: "vision mmproj",
              });
            } catch (err) {
              notify(err.message, { tone: "error", title: "Locate mmproj" });
            }
          });
          browseMmprojBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("pickLlamaPath", { kind: "mmprojFile" });
              if (!res.path) return;
              await rpc("saveLlamaConfig", {
                mmprojPath: res.path,
                visionMmproj: true,
              });
              visionInput.checked = true;
              visionRow.dataset.userTouched = "1";
              const cfg = await rpc("getConfig");
              if ((cfg.provider || {}).provider === "llamacpp") {
                await rpc("saveConfig", {
                  provider: {
                    ...cfg.provider,
                    provider: "llamacpp",
                    vision: true,
                  },
                });
              }
              await refreshLlama();
              notify(`mmproj set: ${res.path.split(/[/\\]/).pop()}`, {
                tone: "ok",
                title: "vision mmproj",
              });
            } catch (err) {
              notify(err.message, { tone: "error", title: "Browse mmproj" });
            }
          });
          const commitModelsDir = async () => {
            const dir = modelsDirInput.value.trim();
            if (!dir) return;
            await rpc("saveLlamaConfig", { modelsDir: dir });
            await refreshLlama();
          };
          modelsDirInput.addEventListener("change", () => { void commitModelsDir(); });
          modelsDirInput.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              void commitModelsDir();
            }
          });
          refreshLocalBtn.addEventListener("click", async () => {
            try {
              await commitModelsDir();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Scan models" });
            }
          });
          localPick.addEventListener("change", async () => {
            const idx = Number(localPick.value);
            if (!Number.isFinite(idx) || idx < 0 || !localModelsCache[idx]) return;
            try {
              await selectLocalModel(localModelsCache[idx]);
            } catch (err) {
              notify(err.message, { tone: "error", title: "llama select" });
            }
          });
          const persistEmbeddingSelection = async () => {
            const mode = embeddingModeSelect.value;
            const index = Number(embeddingModelSelect.value);
            const choice = Number.isFinite(index) && index >= 0 ? embeddingModelsCache[index] : null;
            if (mode === "selected" && !choice) {
              embeddingStatusEl.textContent = "Choose an embedding model before using selected mode.";
              return;
            }
            try {
              const state = await rpc("saveEmbeddingConfig", {
                embedding: { mode, ...(mode === "selected" ? { selected: choice.ref } : {}) },
              });
              const resolved = state.resolved;
              embeddingStatusEl.textContent = resolved?.healthy
                ? `Resolved: ${resolved.label}`
                : `Reduced semantic coverage: ${state.fallback || "lexical/structural fallback"}`;
              if (choice && !choice.recognized) notify(
                "This GGUF is not recognized as a dedicated embedding model. CLASP will probe it before use and fall back visibly if incompatible.",
                { title: "Embeddings" },
              );
            } catch (err) {
              notify(err.message, { tone: "error", title: "Embedding model" });
            }
          };
          const selectedEmbeddingChoice = () => {
            const index = Number(embeddingModelSelect.value);
            return Number.isFinite(index) && index >= 0 ? embeddingModelsCache[index] || null : null;
          };
          const syncEmbeddingActions = () => {
            const choice = selectedEmbeddingChoice();
            const managedMissing = choice?.ref?.source === "managed" && !choice.installed;
            embeddingInstallBtn.hidden = !managedMissing;
            embeddingInstallBtn.disabled = !managedMissing;
            embeddingUseBtn.disabled = embeddingModeSelect.value === "selected" && !choice;
            embeddingProbeBtn.disabled = !choice || !choice.healthy;
          };
          embeddingModeSelect.addEventListener("change", () => {
            syncEmbeddingActions();
            if (embeddingModeSelect.value !== "selected") void persistEmbeddingSelection();
          });
          embeddingModelSelect.addEventListener("change", () => {
            const choice = selectedEmbeddingChoice();
            if (choice) {
              embeddingModeSelect.value = "selected";
              embeddingStatusEl.textContent = `${choice.label} selected — click USE to make it the application-wide embedding backend.`;
            }
            syncEmbeddingActions();
          });
          embeddingUseBtn.addEventListener("click", () => { void persistEmbeddingSelection(); });
          embeddingDisableBtn.addEventListener("click", async () => {
            embeddingModeSelect.value = "off";
            embeddingModelSelect.value = "";
            try {
              const state = await rpc("saveEmbeddingConfig", { embedding: { mode: "off" } });
              embeddingStatusEl.textContent = `Off: ${state.fallback || "lexical/structural retrieval remains available"}.`;
              syncEmbeddingActions();
              notify(
                "Embedding model deselected. Retrieval now uses lexical/structural matching; no model files were deleted.",
                { tone: "ok", title: "Embedding model" },
              );
            } catch (err) {
              notify(err.message, { tone: "error", title: "Embedding model" });
            }
          });
          embeddingInstallBtn.addEventListener("click", async () => {
            const choice = selectedEmbeddingChoice();
            if (choice?.ref?.source !== "managed") return;
            embeddingInstallBtn.disabled = true;
            embeddingInstallBtn.textContent = "DOWNLOADING…";
            try {
              if (hfTokenInput.value) {
                await rpc("saveLlamaConfig", { llama: gatherLlamaPatch() });
              }
              await rpc("integrationInstall", { id: choice.ref.integrationId });
              await rpc("saveEmbeddingConfig", { embedding: { mode: "selected", selected: choice.ref } });
              notify(`${choice.label} installed in the CLASP-managed integration store.`, { tone: "ok", title: "Embedding download" });
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Embedding download" });
            } finally {
              embeddingInstallBtn.textContent = "DOWNLOAD LOCAL";
              syncEmbeddingActions();
            }
          });
          embeddingProbeBtn.addEventListener("click", async () => {
            const choice = selectedEmbeddingChoice();
            if (!choice) return;
            embeddingProbeBtn.disabled = true;
            embeddingStatusEl.textContent = `Probing ${choice.label}…`;
            try {
              const result = await rpc("embeddingProbe", { ref: choice.ref });
              embeddingStatusEl.textContent = `Verified: ${choice.label} · ${result.dimension} dimensions · ${result.provider}`;
              notify("Embedding vectors are finite, non-zero, and dimensionally consistent.", { tone: "ok", title: "Embedding probe" });
            } catch (err) {
              embeddingStatusEl.textContent = `Probe failed: ${err.message}`;
              notify(err.message, { tone: "error", title: "Embedding probe" });
            } finally {
              syncEmbeddingActions();
            }
          });
          embeddingReindexBtn.addEventListener("click", async () => {
            embeddingReindexBtn.disabled = true;
            embeddingStatusEl.textContent = "Reindexing approved memory bands…";
            try {
              const result = await rpc("memoryReindex");
              if (!result?.ok) throw new Error(result?.error || result?.fallback || "embedding reindex failed");
              embeddingStatusEl.textContent = `Reindexed ${result.indexed || 0} approved capsules with ${result.provider}.`;
              notify(`Reindexed ${result.indexed || 0} approved capsules.`, { tone: "ok", title: "Memory embeddings" });
            } catch (err) {
              embeddingStatusEl.textContent = `Reindex degraded: ${err.message}`;
              notify(err.message, { tone: "error", title: "Memory embeddings" });
            } finally {
              embeddingReindexBtn.disabled = false;
            }
          });
          // Keep PROVIDER → CONTEXT WINDOW aligned with llama -c (compaction budget).
          ctxInput.addEventListener("change", () => {
            if (providerSel.value === "llamacpp") {
              ctxWindowInput.value = ctxInput.value;
            }
          });
          const bandBadge = (band) => {
            const label = band === "fits" ? "FITS" : band === "tight" ? "TIGHT" : "WONT FIT";
            const cls = band === "fits" ? "ok" : band === "tight" ? "warn" : "fail";
            return el("span", { class: cls, style: "font-weight:600;margin-right:6px" }, label);
          };
          const featureBadge = (text, tone) =>
            el("span", {
              class: tone || "ok",
              style: "font-weight:600;margin-right:6px;font-size:11px",
            }, text);
          const selectLocalModel = async (m) => {
            const abs = m.path || m.modelPath;
            // QUICK entries are a shortcut to the MODEL, not a license to keep a
            // stale pasted launch recipe: every selector choice is auto-profiled.
            if (m.fromPaste && m.quickRun) {
              const qr = m.quickRun;
              const target = qr.modelPath || abs;
              const pastedVision = !!(qr.mmprojPath && qr.visionMmproj !== false);
              await rpc("saveLlamaConfig", {
                modelPath: target,
                ...(pastedVision ? { mmprojPath: qr.mmprojPath, visionMmproj: true } : {}),
                autoTune: true,
              });
              setProviderModelDraft(
                "llamacpp",
                (target || "").split(/[/\\]/).pop() || target,
              );
              modelPathInput.value = target;
              const tuned = await rpc("llamaAutoTune", { modelPath: target, force: true });
              const llama = tuned.llama || {};
              if (llama.contextSize) ctxInput.value = String(llama.contextSize);
              if (llama.gpuLayers != null) nglInput.value = String(llama.gpuLayers);
              if (llama.cpuMoeLayers != null) cpuMoeInput.value = String(llama.cpuMoeLayers);
              extraArgsInput.value = llama.extraArgs || "";
              skipAutoArgsInput.checked = !!llama.skipAutoServerArgs;
              autoTuneInput.checked = true;
              syncTuneFieldsLocked();
              const hasVision = !!(llama.mmprojPath && llama.visionMmproj !== false);
              visionInput.checked = hasVision;
              visionRow.dataset.userTouched = "1";
              syncLlamaVisibility();
              notify(
                `quick-run model selected — optimal MODEL PROFILE applied` +
                  (hasVision ? " · own mmproj" : "") +
                  (tuned.message ? ` · ${tuned.message}` : ""),
                { tone: "ok", title: "llama.cpp" },
              );
              await refreshLlama();
              return;
            }
            const hasVision = !!(m.vision && m.mmprojPath);
            await rpc("saveLlamaConfig", {
              modelPath: abs,
              mmprojPath: hasVision ? m.mmprojPath : "",
              visionMmproj: hasVision,
              autoTune: true,
            });
            setProviderModelDraft(
              "llamacpp",
              (m.filename || abs || "").split(/[/\\]/).pop() || abs,
            );
            modelPathInput.value = abs;
            visionInput.checked = hasVision;
            visionRow.dataset.userTouched = "1";
            if (m.visionNeedsMmproj && !hasVision) {
              notify(
                `"${m.filename}" looks like a vision model but no sibling mmproj-*.gguf was found — images will not work until you add the projector.`,
                { tone: "warn", title: "vision mmproj missing" },
              );
            }
            syncLlamaVisibility();
            // EVERY model gets its exact card/hardware profile on selection — no
            // inherited flags from the previously selected GGUF.
            const tuned = await rpc("llamaAutoTune", {
              modelPath: abs,
              force: true,
            });
            autoTuneInput.checked = true;
            syncTuneFieldsLocked();
            const ctxSize = tuned.llama?.contextSize || m.tune?.contextSize || 8192;
            await rpc("saveConfig", {
              provider: {
                provider: "llamacpp",
                model: modelInput.value,
                apiKey: "llamacpp",
                contextWindow: ctxSize,
                useServerDefaults: true,
                vision: hasVision,
              },
            });
            notify(tuned.message || `selected ${m.label || m.filename}`, {
              tone: hasVision || !m.visionNeedsMmproj ? "ok" : "warn",
              title: "llama.cpp",
            });
            await refreshLlama();
          };
          const fillLocalPick = (models, selectedPath) => {
            localModelsCache = models || [];
            localPick.replaceChildren();
            localPick.appendChild(
              el("option", { value: "" },
                localModelsCache.length
                  ? `— pick a local model (${localModelsCache.length}) —`
                  : "— no GGUFs in models folder —"),
            );
            localModelsCache.forEach((m, i) => {
              const bits = [
                m.fromPaste ? "QUICK" : "",
                m.label || m.filename,
                m.quant || "",
                m.moe && m.activeParamsB ? `MoE~${m.activeParamsB}B` : "",
                m.vision ? "VISION" : m.visionNeedsMmproj ? "NEEDS MMPROJ" : "",
                m.sizeBytes
                  ? `~${Math.round((m.sizeBytes || 0) / 1e9 * 10) / 10}GB`
                  : "",
              ].filter(Boolean);
              const opt = el("option", { value: String(i) }, bits.join(" · "));
              if (m.selected) {
                opt.selected = true;
              } else if (
                selectedPath &&
                m.path &&
                pathResolveLoose(selectedPath) === pathResolveLoose(m.path)
              ) {
                // Include quick-runs: paste must highlight the matching top entry.
                opt.selected = true;
              }
              localPick.appendChild(opt);
            });
          };
          const pathResolveLoose = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();
          const refreshLlama = async () => {
            try {
              const [st, cat, local, visionSt, embeddingState] = await Promise.all([
                rpc("getLlamaStatus"),
                rpc("llamaCatalogWithFit"),
                rpc("llamaListLocalModels").catch(() => ({ models: [], modelsDir: "", message: "" })),
                rpc("getLlamaVisionStatus").catch(() => null),
                rpc("embeddingModels").catch(() => ({ config: { mode: "auto" }, models: [], fallback: "embedding status unavailable" })),
              ]);
              embeddingModelsCache = Array.isArray(embeddingState.models) ? embeddingState.models : [];
              embeddingModeSelect.value = embeddingState.config?.mode || "auto";
              embeddingModelSelect.replaceChildren();
              embeddingModelSelect.appendChild(el("option", { value: "" }, embeddingModelsCache.length ? "— choose local or hosted embedding —" : "— no embedding backend found —"));
              const selectedRef = embeddingState.config?.selected;
              const embeddingGroups = new Map();
              embeddingModelsCache.forEach((choice, index) => {
                const source = choice.ref?.source === "provider"
                  ? choice.ref.provider === "openai" ? "HOSTED · OPENAI" : "HOSTED · GEMINI"
                  : choice.ref?.source === "managed" ? "LOCAL · DOWNLOADABLE" : "LOCAL · MODELS FOLDER";
                let group = embeddingGroups.get(source);
                if (!group) {
                  group = el("optgroup", { label: source });
                  embeddingGroups.set(source, group);
                  embeddingModelSelect.appendChild(group);
                }
                const bits = [choice.label, choice.recognized ? "EMBED" : "UNRECOGNIZED", choice.healthy ? "READY" : choice.installed ? "KEY / RUNTIME NEEDED" : "DOWNLOAD", choice.sizeBytes ? `~${Math.round(choice.sizeBytes / 1e6)} MB` : ""].filter(Boolean);
                const option = el("option", { value: String(index), title: choice.reason || "" }, bits.join(" · "));
                if (selectedRef && JSON.stringify(choice.ref) === JSON.stringify(selectedRef)) option.selected = true;
                group.appendChild(option);
              });
              const resolved = embeddingState.resolved;
              embeddingStatusEl.textContent = resolved?.healthy
                ? `Resolved: ${resolved.label} · vectors are candidate recall; the semantic selector remains authoritative.`
                : `Reduced semantic coverage: ${embeddingState.fallback || resolved?.reason || "lexical/structural fallback"}`;
              syncEmbeddingActions();
              latestLocalVisionStatus = visionSt;
              // Always resolve against the provider selected *now*. A slow
              // llama status response must never paint local mmproj state over
              // a cloud provider selected while the request was in flight.
              syncVisionUi();
              const hw = cat.hardware || {};
              hwStrip.textContent =
                `RAM ${Number(hw.totalRamGb || 0).toFixed(1)} GB ` +
                `(free ${Number(hw.freeRamGb || 0).toFixed(1)}) · ` +
                `disk free ~${hw.freeDiskGb ?? "?"} GB · ` +
                (hw.gpuName
                  ? `GPU ${hw.gpuName}${hw.vramGb != null ? ` (${hw.vramGb} GB VRAM)` : ""}`
                  : "CPU only / GPU unknown");
              statusEl.textContent =
                `installed: ${st.installed ? "yes" : "no"} · running: ${st.running ? "yes" : "no"} · ` +
                `healthy: ${st.healthy ? "yes" : "no"} · port ${st.port || "—"} · -c ${st.contextSize || "—"}` +
                ` · -ngl ${st.gpuLayers ?? "—"} · -ncmoe ${st.cpuMoeLayers ?? 0}` +
                ` · KV ${st.kvOffload === false ? "CPU" : "GPU"}` +
                (st.needsRestart ? " · RESTART NEEDED" : "") +
                ` · ${st.message || st.modelPath || ""}`;
              try {
                const cfg = await rpc("getConfig");
                const L = cfg.llama || {};
                if (L.port) portInput.value = String(L.port);
                if (L.contextSize) {
                  ctxInput.value = String(L.contextSize);
                  if (providerSel.value === "llamacpp") ctxWindowInput.value = String(L.contextSize);
                }
                if (L.gpuLayers != null) nglInput.value = String(L.gpuLayers);
                if (L.cpuMoeLayers != null) cpuMoeInput.value = String(L.cpuMoeLayers);
                if (typeof L.serverBinary === "string" && L.serverBinary.trim()) {
                  serverBinInput.value = L.serverBinary;
                } else if (st.serverBinary && st.installed) {
                  serverBinInput.value = st.serverBinary;
                }
                if (typeof L.modelsDir === "string" && L.modelsDir) {
                  modelsDirInput.value = L.modelsDir;
                } else if (local.modelsDir && !modelsDirInput.value.trim()) {
                  modelsDirInput.value = local.modelsDir;
                }
                if (typeof L.modelPath === "string") modelPathInput.value = L.modelPath;
                if (typeof L.extraArgs === "string") extraArgsInput.value = L.extraArgs;
                skipAutoArgsInput.checked = L.skipAutoServerArgs === true;
                // Top PROVIDER → MODEL field: keep basename in sync after paste / quick-run.
                if (providerSel.value === "llamacpp" && L.modelPath) {
                  const base =
                    String(L.modelPath).split(/[/\\]/).pop() || String(L.modelPath);
                  if (base) modelInput.value = base;
                }
                autoTuneInput.checked = L.autoTune !== false;
                localNoTokenCapInput.checked = L.localNoTokenCap !== false;
                syncTuneFieldsLocked();
                if (L.lastTuneSummary) {
                  tuneSummaryEl.textContent = `Last tune: ${L.lastTuneSummary}`;
                }
                if (L.lastPresetSummary) {
                  presetSummaryEl.textContent = `Run preset: ${L.lastPresetSummary}`;
                } else {
                  presetSummaryEl.textContent =
                    "Family sampling/template preset applies on Select / Retune / Apply. Reasoning stays composer-owned.";
                }
                const cpuMoeHint = document.getElementById("setupLlamaCpuMoeHint");
                const modelName = (L.modelPath || modelPathInput.value || "").split(/[/\\]/).pop() || "";
                const isQwen36A3B = /qwen3\.6.*35b.*a3b|qwen36_35b/i.test(modelName);
                cpuMoeInput.max = isQwen36A3B ? "40" : "256";
                if (cpuMoeHint) {
                  cpuMoeHint.textContent = isQwen36A3B
                    ? "Qwen3.6 has 40 MoE layers. Keep 0 for full GPU; raise 1–40 only to relieve VRAM. Restart required."
                    : "0 keeps all experts on GPU. Raise only for an MoE model that needs VRAM relief; restart required.";
                }
                scoutEnableInput.checked = L.scoutEnabled === true;
                scoutPortInput.value = String(L.scoutPort || 8081);
                scoutCtxInput.value = String(L.scoutContextSize || 8192);
                scoutNglInput.value = String(L.scoutGpuLayers != null ? L.scoutGpuLayers : 99);
                scoutModelPathInput.value = L.scoutModelPath || "";
                scoutMmprojInput.value = L.scoutMmprojPath || "";
                if (typeof L.scoutExtraArgs === "string") scoutExtraArgsInput.value = L.scoutExtraArgs;
                scoutSkipAutoInput.checked = L.scoutSkipAutoServerArgs === true;
                fillScoutModelPick(local.models || [], L.scoutModelPath || "");
                void refreshScoutStatusLine();
              } catch { /* ignore */ }
              const localModels = local.models || [];
              const quickCount = localModels.filter((m) => m.fromPaste).length;
              fillLocalPick(localModels, modelPathInput.value.trim());
              setChildren(localHost,
                el("p", { class: "sub", style: "margin:0 0 6px" },
                  localModels.length
                    ? `${localModels.length} entr${localModels.length === 1 ? "y" : "ies"}` +
                      (quickCount ? ` (${quickCount} quick-run from paste)` : "") +
                      ` under ${local.modelsDir || modelsDirInput.value || "models folder"} — paste a llama-server command to pin a quick-run at the top`
                    : (local.message || "No weight GGUFs found — set Models folder to ~/.lmstudio/models then SCAN")),
                ...localModels.slice(0, 40).map((m) => {
                  const row = el("div", {
                    class: "action-row",
                    style: "flex-wrap:wrap;align-items:flex-start;gap:8px;margin:6px 0;padding:6px 0;border-top:1px solid rgba(0,0,0,.08)" +
                      (m.selected ? ";outline:1px solid currentColor" : ""),
                  },
                    m.fromPaste ? featureBadge("QUICK RUN", "ok") : "",
                    m.vision
                      ? featureBadge("VISION", "ok")
                      : m.visionNeedsMmproj
                        ? featureBadge("NEEDS MMPROJ", "warn")
                        : "",
                    m.moe ? featureBadge(
                      m.activeParamsB
                        ? `MoE ${m.paramsB}B~${m.activeParamsB}B`
                        : "MoE",
                      "warn",
                    ) : featureBadge(`${m.paramsB || "?"}B`, ""),
                    el("div", { style: "flex:1;min-width:180px" },
                      el("strong", {}, m.label || m.filename),
                      el("div", { class: "sub" },
                        `${m.quant || "GGUF"}` +
                        (m.sizeBytes
                          ? ` · ~${Math.round((m.sizeBytes || 0) / 1e9 * 10) / 10} GB`
                          : "") +
                        (m.fromPaste && m.quickRun?.mmprojPath
                          ? ` · mmproj pinned: ${(m.quickRun.mmprojPath || "").split(/[/\\]/).pop()}`
                          : m.vision
                            ? " · mmproj ready"
                            : m.visionNeedsMmproj
                              ? " · VL weight, add sibling mmproj"
                              : "") +
                        (m.relPath ? ` · ${m.relPath}` : "") +
                        (m.fromPaste && m.quickRun?.extraArgs
                          ? ` · ${String(m.quickRun.extraArgs).slice(0, 80)}${String(m.quickRun.extraArgs).length > 80 ? "…" : ""}`
                          : "")),
                      m.tune?.summary
                        ? el("div", { class: "sub", style: "margin-top:2px" },
                          m.fromPaste ? `pasted: ${m.tune.summary}` : `optimal: ${m.tune.summary}`)
                        : ""),
                    (() => {
                      const sel = el("button", { class: "btn mini", type: "button" },
                        m.selected ? "SELECTED" : "SELECT");
                      if (m.selected) sel.disabled = true;
                      sel.addEventListener("click", async () => {
                        try {
                          await selectLocalModel(m);
                        } catch (err) {
                          notify(err.message, { tone: "error", title: "llama select" });
                        }
                      });
                      return sel;
                    })(),
                    m.fromPaste && m.quickRunId
                      ? (() => {
                        const remove = el("button", {
                          class: "btn mini danger",
                          type: "button",
                          title: "Remove this Quick Load shortcut only; model files are kept",
                        }, "REMOVE SHORTCUT");
                        remove.addEventListener("click", async () => {
                          const label = m.label || m.filename || "this quick-run";
                          if (!window.confirm(
                            `Remove the Quick Load shortcut "${label}"?\n\n` +
                            "The GGUF, mmproj, and current launch settings will not be deleted.",
                          )) return;
                          remove.disabled = true;
                          try {
                            const res = await rpc("llamaDeleteQuickRun", { id: m.quickRunId });
                            notify(res.message || "Quick-run shortcut removed", {
                              tone: res.ok ? "ok" : "warn",
                              title: "Quick Load",
                            });
                            await refreshLlama();
                          } catch (err) {
                            remove.disabled = false;
                            notify(err.message, { tone: "error", title: "Quick Load removal failed" });
                          }
                        });
                        return remove;
                      })()
                      : "");
                  return row;
                }));
              const suggested = cat.suggested?.id;
              setChildren(catalogHost,
                el("p", { class: "sub", style: "margin:0 0 6px" },
                  suggested
                    ? `Suggested for this machine: ${cat.suggested.label || suggested}`
                    : "Curated models (sorted by fit)"),
                ...((cat.models || []).map((m) => {
                  const row = el("div", {
                    class: "action-row",
                    style: "flex-wrap:wrap;align-items:flex-start;gap:8px;margin:6px 0;padding:6px 0;border-top:1px solid rgba(0,0,0,.08)",
                  },
                    bandBadge(m.fit?.band || "wontFit"),
                    suggested && m.id === suggested ? featureBadge("RECOMMENDED", "ok") : "",
                    m.vision ? featureBadge("VISION", "ok") : "",
                    el("div", { style: "flex:1;min-width:180px" },
                      el("strong", {}, m.label || m.id),
                      el("div", { class: "sub" },
                        `${m.quant} · ~${Math.round((m.sizeBytes || 0) / 1e9 * 10) / 10} GB · ` +
                        (m.fit?.reasons || []).slice(0, 2).join("; ")),
                      m.tune?.summary
                        ? el("div", { class: "sub", style: "margin-top:2px" }, `optimal: ${m.tune.summary}`)
                        : ""),
                    (() => {
                      const dl = el("button", { class: "btn mini", type: "button" }, "DOWNLOAD");
                      dl.addEventListener("click", async () => {
                        dl.disabled = true;
                        try {
                          const res = await rpc("llamaDownloadModel", {
                            repo: m.hfRepo,
                            filename: m.filename,
                            catalogId: m.id,
                          });
                          notify(res.message || (res.ok ? "downloaded" : "download failed"), {
                            tone: res.ok ? "ok" : "error",
                            title: "llama.cpp model",
                          });
                          if (res.ok) {
                            setProviderModelDraft(
                              "llamacpp",
                              (m.filename || "").split("/").pop() || m.filename,
                            );
                            syncLlamaVisibility();
                            await ctx.refreshChrome?.();
                          }
                          await refreshLlama();
                        } catch (err) {
                          notify(err.message, { tone: "error", title: "llama download" });
                        } finally {
                          dl.disabled = false;
                        }
                      });
                      return dl;
                    })(),
                    (() => {
                      const sel = el("button", { class: "btn mini", type: "button" }, "SELECT");
                      sel.addEventListener("click", async () => {
                        try {
                          await rpc("saveLlamaConfig", {
                            modelPath: m.filename,
                            autoTune: true,
                          });
                          setProviderModelDraft("llamacpp", m.filename);
                          syncLlamaVisibility();
                          const tuned = await rpc("llamaAutoTune", {
                            modelPath: m.filename,
                            catalogId: m.id,
                            force: true,
                          });
                          autoTuneInput.checked = true;
                          syncTuneFieldsLocked();
                          const ctxSize = tuned.llama?.contextSize || m.tune?.contextSize || m.suggestedCtx || 8192;
                          await rpc("saveConfig", {
                            provider: {
                              provider: "llamacpp",
                              model: m.filename,
                              apiKey: "llamacpp",
                              contextWindow: ctxSize,
                              useServerDefaults: true,
                              vision: !!m.vision,
                            },
                          });
                          if (m.vision) {
                            visionInput.checked = true;
                            visionRow.dataset.userTouched = "1";
                          }
                          notify(tuned.message || `selected ${m.label}`, {
                            tone: "ok",
                            title: "llama.cpp",
                          });
                          await refreshLlama();
                        } catch (err) {
                          notify(err.message, { tone: "error", title: "llama select" });
                        }
                      });
                      return sel;
                    })());
                  if (suggested && m.id === suggested) {
                    row.style.outline = "1px solid currentColor";
                  }
                  return row;
                })));
            } catch (err) {
              hwStrip.textContent = err.message || String(err);
              statusEl.textContent = "llama.cpp status unavailable";
            }
          };
          resolveBtn.addEventListener("click", async () => {
            resolveBtn.disabled = true;
            resolveHost.replaceChildren(el("span", { class: "spinner" }), " searching Hugging Face…");
            try {
              const res = await rpc("llamaResolveModel", { query: pasteInput.value.trim() });
              if (!res.ok) {
                resolveHost.replaceChildren(
                  el("span", { class: "fail" }, "resolve failed — "),
                  res.message || "no candidates");
                return;
              }
              const cands = res.candidates || [];
              if (!cands.length) {
                resolveHost.replaceChildren(el("span", { class: "fail" }, "no GGUF files found"));
                return;
              }
              setChildren(resolveHost,
                ...cands.slice(0, 12).map((c) => {
                  const row = el("div", { class: "action-row", style: "flex-wrap:wrap;gap:8px;margin:6px 0" },
                    bandBadge(c.fitBand || "tight"),
                    el("div", { style: "flex:1;min-width:160px" },
                      el("strong", {}, c.filename || c.id),
                      el("div", { class: "sub" },
                        `${c.hfRepo || c.repo || ""} · ${c.quant || ""} · ~${c.sizeBytes ? Math.round(c.sizeBytes / 1e9 * 10) / 10 + " GB" : "size ?"}` +
                        ((c.fitReasons || []).length ? ` · ${(c.fitReasons || []).slice(0, 1).join("")}` : ""))),
                    (() => {
                      const dl = el("button", { class: "btn mini", type: "button" }, "DOWNLOAD");
                      dl.addEventListener("click", async () => {
                        dl.disabled = true;
                        try {
                          const r = await rpc("llamaDownloadModel", {
                            repo: c.hfRepo || c.repo,
                            filename: c.filename,
                          });
                          notify(r.message || (r.ok ? "downloaded" : "failed"), {
                            tone: r.ok ? "ok" : "error",
                            title: "llama.cpp",
                          });
                          if (r.ok) {
                            setProviderModelDraft("llamacpp", c.filename);
                            syncLlamaVisibility();
                          }
                          await refreshLlama();
                        } catch (err) {
                          notify(err.message, { tone: "error", title: "llama download" });
                        } finally {
                          dl.disabled = false;
                        }
                      });
                      return dl;
                    })());
                  return row;
                }));
            } catch (err) {
              resolveHost.replaceChildren(el("span", { class: "fail" }, err.message || String(err)));
            } finally {
              resolveBtn.disabled = false;
            }
          });
          installBtn.addEventListener("click", async () => {
            installBtn.disabled = true;
            try {
              const res = await rpc("llamaInstall");
              notify(res.message || (res.ok ? "installed" : "install failed"), {
                tone: res.ok ? "ok" : "error",
                title: "llama-server",
              });
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "llama install" });
            } finally {
              installBtn.disabled = false;
            }
          });
          startBtn.addEventListener("click", async () => {
            startBtn.disabled = true;
            try {
              await rpc("saveLlamaConfig", gatherLlamaPatch());
              if (providerSel.value === "llamacpp") {
                ctxWindowInput.value = ctxInput.value;
              }
              const res = await rpc("llamaStart");
              notify(res.message || (res.ok ? "started" : "start failed"), {
                tone: res.ok ? "ok" : "error",
                title: "llama.cpp",
              });
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "llama start" });
            } finally {
              startBtn.disabled = false;
            }
          });
          stopBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("llamaStop");
              notify(res.message || "stopped", { tone: res.ok ? "ok" : "error", title: "llama.cpp" });
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "llama stop" });
            }
          });
          saveLlamaBtn.addEventListener("click", async () => {
            try {
              const patch = gatherLlamaPatch();
              await rpc("saveLlamaConfig", patch);
              if (patch.modelPath && autoTuneInput.checked) {
                // Manual model-path entry with AUTO PROFILE on: apply the exact
                // card/hardware profile, never leave hand fields half-tuned.
                const tuned = await rpc("llamaAutoTune", { modelPath: patch.modelPath, force: true });
                const llama = tuned.llama || {};
                if (llama.contextSize) ctxInput.value = String(llama.contextSize);
                if (llama.gpuLayers != null) nglInput.value = String(llama.gpuLayers);
                if (llama.cpuMoeLayers != null) cpuMoeInput.value = String(llama.cpuMoeLayers);
                extraArgsInput.value = llama.extraArgs || "";
                skipAutoArgsInput.checked = !!llama.skipAutoServerArgs;
              }
              if (providerSel.value === "llamacpp") {
                ctxWindowInput.value = String(patch.contextSize);
                if (patch.modelPath) {
                  modelInput.value = patch.modelPath.split(/[/\\]/).pop() || patch.modelPath;
                }
                await rpc("saveConfig", {
                  provider: {
                    provider: "llamacpp",
                    model: modelInput.value.trim() || patch.modelPath.split(/[/\\]/).pop() || "model.gguf",
                    contextWindow: patch.contextSize,
                    apiKey: "llamacpp",
                    useServerDefaults: true,
                  },
                });
              }
              hfTokenInput.value = "";
              notify(
                `llama settings saved (−c ${patch.contextSize}; CLASP will compact before that limit). Restart server if it was already running.`,
                { tone: "ok", title: "llama.cpp" },
              );
              await refreshLlama();
            } catch (err) {
              notify(err.message, { tone: "error", title: "llama save" });
            }
          });
          setChildren(embeddingProviderHost,
            el("div", { class: "setup-model-role-banner role-embedding" },
              el("strong", {}, "EMBEDDING MODEL · OPTIONAL"),
              el("span", {}, "Retrieval only—this model never answers the user or calls tools.")),
            el("p", { class: "sub", style: "margin:4px 0 10px" },
              "Choose the one embedding backend used by memory, semantic search, Serve Field, and headless/MCP runs. " +
              "This is independent of the chat model above."),
            el("div", { class: "form-grid" },
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "POLICY"),
                embeddingModeSelect,
                el("span", { class: "sub", style: "margin-top:4px" },
                  "Auto uses an available local embedding model only; hosted providers are never selected silently.")),
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "EMBEDDING MODEL (NOT A CHAT MODEL)"),
                embeddingModelSelect)),
            el("div", { class: "action-row", style: "gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap" },
              embeddingUseBtn, embeddingDisableBtn, embeddingInstallBtn, embeddingProbeBtn, embeddingReindexBtn),
            el("span", { class: "sub", style: "display:block;margin-top:8px" },
              "LOCAL keeps source text on this machine. OPENAI/GEMINI sends indexed excerpts to that provider using its encrypted API key. " +
              "Changing the model creates a separate vector fingerprint; use REINDEX after switching."),
            embeddingStatusEl);

          setChildren(llamaInlineHost,
            el("p", { class: "lbl", style: "margin:0 0 6px" }, "LLAMA.CPP (MANAGED LOCAL)"),
            el("p", { class: "sub", style: "margin:0 0 10px" },
              "Managed local OpenAI-compatible server. CONTEXT sets llama-server −c and CLASP’s compaction budget " +
              "(history is distilled before prompts exceed the window). Point Models folder at ~/.lmstudio/models " +
              "(publisher/model/*.gguf + sibling mmproj) — SCAN lists them with MoE/vision badges and optimal -c/-ngl. " +
              "Restart after changing context. Delete src/core/integrations/llamacpp to remove."),
            hwStrip,
            statusEl,
            el("div", { class: "form-grid", style: "margin-top:10px" },
              el("label", { class: "field" }, el("span", { class: "lbl" }, "PORT"), portInput),
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "CONTEXT (−c + compact)"),
                ctxInput,
                el("span", { class: "sub", style: "margin-top:4px" },
                  "Auto-tune fills this from model + RAM/VRAM. Uncheck Auto-tune to set manually.")),
              el("label", { class: "field" }, el("span", { class: "lbl" }, "GPU LAYERS (−1=all)"), nglInput),
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "MOE LAYERS ON CPU (0=GPU)"),
                cpuMoeInput,
                el("span", { class: "sub", id: "setupLlamaCpuMoeHint", style: "margin-top:4px" },
                  "0 keeps all experts on GPU. Raise only when an MoE model needs VRAM relief; restart required.")),
              el("label", { class: "field wide", style: "display:flex;gap:10px;align-items:flex-start" },
                autoTuneInput,
                el("span", { class: "setup-toggle-copy" },
                  el("strong", {}, "Auto-tune for this PC"),
                  el("span", { class: "sub" },
                    "On Select / Download / Start, pick optimal -c, -ngl, and CPU -t from the model (MoE active params, mmproj VRAM) and your hardware."))),
              el("label", { class: "field wide", style: "display:flex;gap:10px;align-items:flex-start" },
                localNoTokenCapInput,
                el("span", { class: "setup-toggle-copy" },
                  el("strong", {}, "NO TOKEN CAP (local models)"),
                  el("span", { class: "sub" },
                    "Local runs ignore the cumulative RUN TOKENS cap, and thinking uses llama.cpp's default unrestricted budget instead of an explicit flag. Stops only at STEPS, finish, cancel, or the model context window."))),
              el("label", { class: "field wide" }, el("span", { class: "lbl" }, "HF TOKEN"), hfTokenInput),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "SERVER BINARY (EXISTING)"),
                el("div", { class: "action-row", style: "gap:8px;align-items:center" },
                  serverBinInput, browseServerDirBtn, browseServerBtn),
                el("span", { class: "sub", style: "margin-top:4px" },
                  "FOLDER… = ~/.lmstudio or backends (we find llama-server.exe deep inside). EXE… = pick the file. Leave empty to auto-use LM Studio backends.")),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "MODELS FOLDER (LM STUDIO / GGUF)"),
                el("div", { class: "action-row", style: "gap:8px;align-items:center" }, modelsDirInput, browseModelsBtn, refreshLocalBtn),
                el("span", { class: "sub", style: "margin-top:4px" },
                  "After BROWSE / Enter, models appear in the dropdown below — pick one to auto-tune.")),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "MAIN CHAT MODEL (QUICK PICK)"),
                localPick),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "MAIN CHAT MODEL PATH (.gguf)"),
                el("div", { class: "action-row", style: "gap:8px;align-items:center" }, modelPathInput, browseModelBtn)),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "PASTE LLAMA-SERVER COMMAND"),
                cliPasteInput,
                el("div", { class: "action-row", style: "gap:8px;margin-top:6px;align-items:center" },
                  pasteCliBtn,
                  el("span", { class: "sub" },
                    "Maps -c / -ngl / --temp / --top-p / thinking into fields; leftover flags → Launch args."))),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "LAUNCH ARGS (MANUAL / LEFTOVERS)"),
                extraArgsInput,
                el("label", {
                  style: "display:flex;gap:8px;align-items:center;margin-top:6px",
                },
                  skipAutoArgsInput,
                  el("span", { class: "sub" },
                    "Skip auto family flags (--jinja / reasoning) — use when Launch args already have them")),
                el("div", { class: "action-row", style: "gap:8px;margin-top:6px" }, clearExtraBtn))),
            tuneSummaryEl,
            presetSummaryEl,
            el("label", { class: "field wide" },
              el("span", { class: "lbl" }, "BENCH TUNE (llama-bench)"),
              el("div", { class: "action-row", style: "gap:8px;flex-wrap:wrap;align-items:center" },
                benchProfileSel, benchKvSel,
                el("label", { style: "display:flex;gap:6px;align-items:center" },
                  benchQuickInput, el("span", { class: "sub" }, "Quick")),
                el("label", { style: "display:flex;gap:6px;align-items:center" },
                  benchExhaustiveInput, el("span", { class: "sub" }, "Exhaustive")),
                benchTuneBtn, benchCancelBtn),
              benchStatusEl,
              benchResultsHost),
            el("div", { class: "action-row", style: "margin-top:12px" },
              installBtn, startBtn, stopBtn, consoleBtn, saveLlamaBtn, retuneBtn, applyPresetBtn),
            llamaConsoleHost,
            el("div", { class: "setup-model-role-banner role-instruct", style: "margin-top:18px" },
              el("strong", {}, "INSTRUCT / SCOUT MODEL · OPTIONAL"),
              el("span", {}, "A second local helper—not the Main model and not the Embedding model.")),
            el("p", { class: "sub", style: "margin:0 0 8px" },
              "Small second GGUF for scout_recon: dual when free VRAM fits, else swap. " +
              "Paste a scout llama-server command like main. Main can pass systemPrompt + mode on scout_recon."),
            el("label", { class: "field wide", style: "display:flex;gap:10px;align-items:center;margin-bottom:8px" },
              scoutEnableInput,
              el("span", {}, "Enable scout_recon on RUN (llamacpp)")),
            scoutStatusEl,
            el("div", { class: "form-grid", style: "margin-top:8px" },
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "SCOUT PORT (DUAL)"),
                scoutPortInput),
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "SCOUT -c"),
                scoutCtxInput),
              el("label", { class: "field" },
                el("span", { class: "lbl" }, "SCOUT -ngl"),
                scoutNglInput),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "INSTRUCT MODEL GGUF"),
                scoutModelPick,
                scoutModelPathInput),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "SCOUT MMPROJ (OPTIONAL VL)"),
                el("div", { class: "action-row", style: "gap:8px;align-items:center" },
                  scoutMmprojInput, browseScoutMmprojBtn)),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "PASTE SCOUT LLAMA-SERVER COMMAND"),
                scoutCliPasteInput,
                el("div", { class: "action-row", style: "gap:8px;margin-top:6px;align-items:center" },
                  pasteScoutCliBtn,
                  el("span", { class: "sub" },
                    "Maps scout -m / -c / -ngl / --mmproj / --temp; leftovers → scout launch args."))),
              el("label", { class: "field wide" },
                el("span", { class: "lbl" }, "SCOUT LAUNCH ARGS"),
                scoutExtraArgsInput,
                el("label", {
                  style: "display:flex;gap:8px;align-items:center;margin-top:6px",
                },
                  scoutSkipAutoInput,
                  el("span", { class: "sub" },
                    "Skip auto --jinja when launch args already include it")))),
            el("div", { class: "action-row", style: "margin-top:8px;gap:8px" },
              scoutUseBtn, scoutClearBtn, scoutFitBtn, scoutStopBtn),
            el("p", { class: "lbl", style: "margin:14px 0 4px" }, "CHAT + INSTRUCT GGUF LIBRARY"),
            el("p", { class: "sub", style: "margin:0 0 6px" },
              "Use these rows for the Main or Instruct role. Dedicated embedding choices stay in the separate Embedding Model card above."),
            localHost,
            el("p", { class: "lbl", style: "margin:14px 0 4px" }, "CURATED MODELS"),
            catalogHost,
            el("div", { class: "action-row", style: "gap:8px;align-items:center;margin-top:8px" },
              el("button", {
                class: "btn mini",
                type: "button",
                title: "Installed models, recommendations, portable profile export/import",
                onClick: () => {
                  if (window.ClaspModelManager && typeof window.ClaspModelManager.open === "function") {
                    window.ClaspModelManager.open();
                  } else {
                    notify("Model manager unavailable — rebuild the app", { tone: "error", title: "Models" });
                  }
                },
              }, "OPEN MODEL MANAGER"),
              el("span", { class: "sub" }, "overview · portable export/import · recommended Qwen4 top pick")),
            el("p", { class: "lbl", style: "margin:14px 0 4px" }, "FIND MODEL (PASTE)"),
            el("div", { class: "action-row", style: "gap:8px;align-items:center" }, pasteInput, resolveBtn),
            resolveHost);
          // Enumerating local files is only needed by llama.cpp or the embedding picker.
          let requested = false;
          loadLocalModels = () => {
            if (requested) return;
            requested = true;
            void refreshLlama();
          };
          const embeddingsFold = embeddingProviderHost.closest(".setup-more");
          embeddingsFold.addEventListener("toggle", () => {
            if (embeddingsFold.open) loadLocalModels();
          });
          return null;
        })(),
        (() => {
          const instaticEnable = el("input", {
            type: "checkbox",
            id: "setupInstaticEnabled",
            "aria-label": "Enable Instatic CMS integration",
          });
          const instaticStatus = el("p", { class: "sub", id: "setupInstaticStatus" }, "—");
          const instaticDetail = el("p", {
            class: "sub setup-install-detail",
            id: "setupInstaticDetail",
          }, "Install is managed by CLASP and does not modify your shell PATH.");
          const refreshInstatic = async () => {
            try {
              const st = await rpc("getInstaticStatus");
              instaticEnable.checked = !!st.enabled;
              instaticStatus.textContent =
                `bun: ${st.bun ? (st.bunManaged ? "managed" : "system") : "not installed"} · ` +
                `Instatic: ${st.dependenciesReady ? "ready" : st.installed ? "dependencies missing" : "not installed"} · ` +
                `server: ${st.reachable ? "ready" : st.running ? "starting" : "stopped"} · ${st.url || ""}`;
              installBtn.textContent = st.dependenciesReady
                ? "REPAIR DEPENDENCIES"
                : st.installed
                  ? "INSTALL DEPENDENCIES"
                : st.bun
                  ? "INSTALL INSTATIC"
                  : "INSTALL BUN + INSTATIC";
              startBtn.disabled = !st.dependenciesReady || st.running;
              stopBtn.disabled = !st.running;
              openBtn.disabled = !st.reachable;
              instaticDetail.textContent = st.bun
                ? `${st.bunManaged ? "CLASP-managed" : "System"} Bun: ${st.bun}`
                : "Install will first add an isolated CLASP-managed Bun runtime, then Instatic and all package dependencies.";
            } catch (err) {
              instaticStatus.textContent = err.message || String(err);
            }
          };
          const saveEnabled = async () => {
            try {
              await rpc("saveInstaticConfig", { enabled: !!instaticEnable.checked });
              notify(
                instaticEnable.checked
                  ? "Instatic tools enabled for next RUN"
                  : "Instatic tools disabled",
                { tone: "ok", title: "Instatic" },
              );
              await refreshInstatic();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Instatic" });
            }
          };
          instaticEnable.addEventListener("change", () => { void saveEnabled(); });
          const installBtn = el("button", { class: "btn primary", type: "button" }, "INSTALL BUN + INSTATIC");
          const startBtn = el("button", { class: "btn", type: "button", disabled: "disabled" }, "START");
          const stopBtn = el("button", { class: "btn danger", type: "button", disabled: "disabled" }, "STOP");
          const openBtn = el("button", { class: "btn", type: "button", disabled: "disabled" }, "OPEN ADMIN");
          installBtn.addEventListener("click", async () => {
            installBtn.disabled = true;
            startBtn.disabled = true;
            stopBtn.disabled = true;
            openBtn.disabled = true;
            instaticStatus.replaceChildren(el("span", { class: "spinner" }),
              " preparing managed runtime and CMS…");
            instaticDetail.textContent =
              "Step 1/3 Bun runtime · Step 2/3 Instatic source · Step 3/3 package dependencies. This can take a few minutes.";
            try {
              if (!instaticEnable.checked) {
                await rpc("saveInstaticConfig", { enabled: true });
                instaticEnable.checked = true;
              }
              const res = await rpc("instaticInstall");
              await refreshInstatic();
              instaticDetail.replaceChildren(
                el("span", { class: res.ok ? "ok" : "fail" }, res.ok ? "ready — " : "failed — "),
                res.message || (res.ok ? "installed" : "installation failed"));
              notify(res.message || (res.ok ? "installed" : "failed"), {
                tone: res.ok ? "ok" : "error",
                title: "Instatic install",
              });
            } catch (err) {
              await refreshInstatic();
              instaticDetail.replaceChildren(el("span", { class: "fail" }, "failed — "), err.message);
              notify(err.message, { tone: "error", title: "Instatic install" });
            } finally {
              installBtn.disabled = false;
            }
          });
          startBtn.addEventListener("click", async () => {
            startBtn.disabled = true;
            try {
              const res = await rpc("instaticStart");
              notify(res.message || "", { tone: res.ok ? "ok" : "error", title: "Instatic start" });
              await refreshInstatic();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Instatic start" });
            } finally {
              await refreshInstatic();
            }
          });
          stopBtn.addEventListener("click", async () => {
            stopBtn.disabled = true;
            try {
              const res = await rpc("instaticStop");
              notify(res.message || "", { tone: res.ok ? "ok" : "error", title: "Instatic stop" });
              await refreshInstatic();
            } catch (err) {
              notify(err.message, { tone: "error", title: "Instatic stop" });
            } finally {
              await refreshInstatic();
            }
          });
          openBtn.addEventListener("click", async () => {
            try {
              const st = await rpc("getInstaticStatus");
              if (!st.reachable) throw new Error("Instatic is not ready yet. Press Start and wait for server: ready.");
              await rpc("openArtifact", { url: st.url });
            } catch (err) {
              notify(err.message, { tone: "error", title: "Instatic open" });
            }
          });
          void refreshInstatic();
          return setupSection("instatic", "INSTATIC CMS (OPTIONAL)", false,
            el("p", { class: "sub", style: "margin:0 0 10px" },
              "Use this for multi-page sites that need an editor, CMS, publishing, or multiple authors. " +
              "Keep CLASP's plain HTML workflow for simple pages and visual clones. The integration stays off until enabled."),
            el("label", { class: "field wide", style: "display:flex;gap:10px;align-items:center;margin-bottom:8px" },
              instaticEnable,
              el("span", {}, "Enable Instatic tools on RUN")),
            instaticStatus,
            instaticDetail,
            el("div", { class: "action-row", style: "margin-top:12px" },
              installBtn, startBtn, stopBtn, openBtn));
        })(),
        setupSection("media-tools", "MEDIA TOOLS (FOR VIDEO & IMAGES)", false,
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Install pinned helpers and models under CLASP_HOME/integrations. Workspaces keep only references, indexes, evidence, and user output. Enable image input in Models → Main model & provider → Connection, context & vision."),
          mediaRestartBanner,
          mediaToolsHost),
        setupSection("appearance", "MASCOT & APPEARANCE", false,
          el("p", { class: "sub", style: "margin:0 0 10px" },
            "Text size across CLASP, plus the live character that mirrors what the agent is doing."),
          el("label", { class: "field", style: "margin-bottom:14px" },
            el("span", { class: "lbl" }, "TEXT SIZE"),
            uiScaleSel,
            el("span", { class: "sub", style: "margin-top:4px" },
              "Comfortable bumps field labels that used to sit around 8–9px.")),
          el("div", { class: "action-row", style: "margin-bottom:12px" },
            el("span", { class: "lbl" }, "MOTION"), motionSel,
            el("span", { class: "lbl" }, "INTENSITY"), intensity),
          mascotGrid),
        (() => {
          const unlockInput = el("input", {
            type: "password",
            autocomplete: "off",
            placeholder: "password",
            "aria-label": "Developer unlock password",
            style: "max-width:160px",
          });
          const unlockBtn = el("button", { class: "btn mini", type: "button" }, "UNLOCK");
          const lockBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "LOCK");
          const exportBtn = el("button", { class: "btn primary mini", type: "button" }, "EXPORT CTX JSON");
          const peelCalBtn = el("button", { class: "btn primary mini", type: "button" }, "RUN PEEL CAL");
          const peelAbortBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "ABORT CAL");
          const snapJudgeBtn = el("button", { class: "btn mini", type: "button" }, "SNAPSHOT CURRENT → JUDGE");
          const clearJudgeBtn = el("button", { class: "btn mini btn-ghost", type: "button" }, "CLEAR JUDGE");
          const saveJudgeBtn = el("button", { class: "btn mini", type: "button" }, "SAVE JUDGE");
          const trialsSel = el("select", { "aria-label": "Trials per level" },
            el("option", { value: "1" }, "1 trial/level (diagnostic — never activates)"),
            el("option", { value: "3", selected: "selected" }, "3 trials/level × 3 fixtures (protocol → LIVE)"),
          );
          const judgeProviderSel = el("select", { "aria-label": "Peel judge provider" },
            el("option", { value: "gemini" }, "gemini"),
            el("option", { value: "openai" }, "openai"),
            el("option", { value: "anthropic" }, "anthropic"),
            el("option", { value: "deepseek" }, "deepseek"),
            el("option", { value: "llamacpp" }, "llamacpp"),
            el("option", { value: "ninfer" }, "ninfer"),
          );
          const judgeModelInput = el("input", {
            type: "text",
            placeholder: "judge model id",
            "aria-label": "Peel judge model",
            style: "min-width:180px",
          });
          const statusEl = el("p", { class: "sub", style: "margin-top:10px" }, "");
          const vectorEl = el("p", {
            class: "sub",
            style: "margin-top:8px;word-break:break-word;font-family:ui-monospace,monospace;font-size:11px",
          }, "");
          const peelModeHelp = el("p", {
            class: "sub",
            style: "margin:7px 0 0",
          },
            "MODE is only the serving policy. L0–L6 below are measured calibration conditions; " +
            "a promoted run automatically selects separate minimum bands for spark, perform, and harden, then switches to LIVE.");
          const peelLevelsEl = el("div", {
            class: "peel-level-grid",
            "aria-label": "Calibration levels L0 through L6",
          });
          const rolesEl = el("p", {
            class: "sub",
            style: "margin-top:6px;word-break:break-word;white-space:pre-wrap",
          }, "");
          const lockedBox = el("div", { class: "form-grid" },
            el("p", { class: "sub", style: "grid-column:1/-1;margin:0" },
              "Hidden tools for inspecting live context. Unlock with the developer password."),
            el("label", { class: "field" },
              el("span", { class: "lbl" }, "PASSWORD"),
              unlockInput),
            el("div", { class: "action-row", style: "align-items:end" }, unlockBtn));
          const openBox = el("div", { style: "display:none" },
            el("p", { class: "sub", style: "margin:0 0 10px" },
              "Receiver = current SETUP provider. Judge = snapshot below (keep your strong model as judge, then switch SETUP to a weak local for the receiver)."),
            el("div", { class: "action-row" }, exportBtn, lockBtn),
            el("div", { class: "action-row", style: "margin-top:10px;align-items:end;gap:8px;flex-wrap:wrap" },
              el("label", { class: "field", style: "margin:0" },
                el("span", { class: "lbl" }, "JUDGE PROVIDER"),
                judgeProviderSel),
              el("label", { class: "field", style: "margin:0;flex:1" },
                el("span", { class: "lbl" }, "JUDGE MODEL"),
                judgeModelInput)),
            el("div", { class: "action-row", style: "margin-top:8px;gap:8px;flex-wrap:wrap" },
              snapJudgeBtn, saveJudgeBtn, clearJudgeBtn),
            el("div", { class: "action-row", style: "margin-top:10px;align-items:end;gap:8px;flex-wrap:wrap" },
              el("label", { class: "field", style: "margin:0" },
                el("span", { class: "lbl" }, "TRIALS / LEVEL"),
                trialsSel),
              peelCalBtn,
              peelAbortBtn),
            rolesEl,
            statusEl,
            vectorEl);

          const peelEnableRow = el("div", {
            class: "action-row",
            style: "margin-top:10px;align-items:center;gap:8px;flex-wrap:wrap",
          });
          // 2.4: three-state peel mode — off / shadow (log would-cap) / live.
          const peelModeSel = el("select", {
            id: "receiver-peel-mode",
            "aria-label": "Calibrated peel mode",
          },
            el("option", { value: "off" }, "OFF — ignore profile; stock depths"),
            el("option", { value: "shadow" }, "SHADOW — compare only; no caps"),
            el("option", { value: "live" }, "LIVE — auto profile by task intent"),
          );
          const activePeelEl = el("p", {
            class: "sub",
            style: "margin:4px 0 0;word-break:break-word;font-family:ui-monospace,monospace;font-size:11px;white-space:pre-wrap",
          }, "");
          peelEnableRow.append(
            el("label", { for: "receiver-peel-mode", class: "lbl", style: "margin:0" },
              "CALIBRATED PEEL (MEMORY)"),
            peelModeSel,
          );
          // Insert peel enable before rolesEl
          openBox.insertBefore(peelEnableRow, rolesEl);
          openBox.insertBefore(peelModeHelp, rolesEl);
          openBox.insertBefore(peelLevelsEl, rolesEl);
          openBox.insertBefore(activePeelEl, rolesEl);

          // HIDDEN DEVELOPER TIER — elevated system control is not advertised to the
          // model until the user enables it here AND turns on the per-run toggle.
          const elevatedSettingInput = el("input", { type: "checkbox" });
          const elevatedShellInput = el("input", { type: "checkbox" });
          const elevatedSettingsStatus = el("p", { class: "sub", style: "margin:4px 0 0" }, "");
          const elevatedSettingsRow = el("div", { class: "form-grid", style: "margin-top:12px;border-top:1px solid rgba(255,255,255,0.12);padding-top:10px" },
            el("p", { class: "sub", style: "grid-column:1/-1;margin:0" },
              "ELEVATED SYSTEM CONTROL — hidden developer tier. Tools are invisible to the model unless this is enabled and ELEVATED CONTROL is on for a run. UAC still prompts; no elevation bypass."),
            el("label", { class: "field wide", style: "display:flex;gap:10px;align-items:center" },
              elevatedSettingInput,
              el("span", {}, "Enable ELEVATED CONTROL tools (curated service/DNS operations)")),
            el("label", { class: "field wide", style: "display:flex;gap:10px;align-items:center" },
              elevatedShellInput,
              el("span", {}, "Allow ARBITRARY elevated shell (UAC) — hidden developer-only B mode")),
            elevatedSettingsStatus);
          openBox.insertBefore(elevatedSettingsRow, rolesEl);
          const paintElevatedSettings = (settings) => {
            elevatedSettingInput.checked = settings?.elevatedControl === true;
            elevatedShellInput.checked = settings?.allowElevatedShell === true;
            elevatedSettingsStatus.textContent = elevatedSettingInput.checked
              ? (elevatedShellInput.checked
                ? "Curated elevated ops + arbitrary UAC shell are available for runs that enable ELEVATED CONTROL."
                : "Curated elevated ops are available for runs that enable ELEVATED CONTROL.")
              : "Elevated system control is off and invisible to the model.";
          };
          const saveElevatedSettings = async (patch) => {
            try {
              const res = await rpc("setDeveloperSettings", patch);
              if (!res?.ok) throw new Error(res?.error || "could not save developer settings");
              paintElevatedSettings(res);
              window.dispatchEvent(new CustomEvent("clasp:developer-settings", { detail: res }));
            } catch (error) {
              paintElevatedSettings(await rpc("getDeveloperSettings").catch(() => ({})));
              notify(error.message || String(error), { tone: "error", title: "Elevated control" });
            }
          };
          elevatedSettingInput.addEventListener("change", () => {
            if (elevatedSettingInput.checked && !window.confirm("Enable the hidden elevated system-control tier? The per-run ELEVATED CONTROL toggle will appear in RUN. Every elevated action still needs CLASP approval and Windows UAC consent.")) {
              elevatedSettingInput.checked = false;
              return;
            }
            if (!elevatedSettingInput.checked) elevatedShellInput.checked = false;
            void saveElevatedSettings({ elevatedControl: elevatedSettingInput.checked, ...(elevatedSettingInput.checked ? {} : { allowElevatedShell: false }) });
          });
          elevatedShellInput.addEventListener("change", () => {
            if (elevatedShellInput.checked && !window.confirm("Allow an ARBITRARY elevated shell? This is the hidden B mode: any cmd.exe command can be requested, with CLASP approval and a UAC prompt each time. Only enable this if you understand it.")) {
              elevatedShellInput.checked = false;
              return;
            }
            void saveElevatedSettings({ allowElevatedShell: elevatedShellInput.checked });
          });
          void rpc("getDeveloperSettings").then((settings) => paintElevatedSettings(settings)).catch(() => paintElevatedSettings({}));

          const paintDev = (enabled) => {
            lockedBox.style.display = enabled ? "none" : "";
            openBox.style.display = enabled ? "" : "none";
            if (!enabled) {
              statusEl.textContent = "";
              vectorEl.textContent = "";
              rolesEl.textContent = "";
              activePeelEl.textContent = "";
            }
          };

          const paintJudgeFields = (judge, receiver) => {
            if (judge && judge.model) {
              if (judge.provider && [...judgeProviderSel.options].some((o) => o.value === judge.provider)) {
                judgeProviderSel.value = judge.provider;
              }
              judgeModelInput.value = String(judge.model || "");
            }
            const recvProv = receiver?.provider || "";
            const recvModel = receiver?.model || "";
            const recv = recvProv || recvModel
              ? `${recvProv || "?"}/${recvModel || "(no model)"}`
              : "(open SETUP and set a primary model — that is the receiver)";
            const fieldModel = String(judgeModelInput.value || "").trim();
            const fieldProv = judgeProviderSel.value;
            const saved = !!(judge && judge.model);
            const jdg = saved
              ? `${judge.provider}/${judge.model}`
              : fieldModel
                ? `${fieldProv}/${fieldModel} (not saved — click SAVE JUDGE or SNAPSHOT)`
                : "(same as receiver — snapshot your strong model first)";
            const sameRuntime = saved &&
              String(judge.provider || "") === String(recvProv) &&
              String(judge.model || "") === String(recvModel);
            rolesEl.textContent =
              `Receiver = SETUP primary: ${recv}\nJudge = peel scorer only: ${jdg}` +
              (sameRuntime
                ? "\n⚠ Same runtime: the three-trial protocol is blocked before provider calls."
                : "");
            rolesEl.classList.toggle("fail", sameRuntime);
          };

          const paintPeelLevels = (levels) => {
            const rows = Array.isArray(levels) ? levels : [];
            if (!rows.length) {
              peelLevelsEl.textContent = "L0–L6 protocol legend unavailable";
              return;
            }
            peelLevelsEl.replaceChildren(...rows.map((level) =>
              el("div", { class: `peel-level${level.operational ? " operational" : " overlay"}` },
                el("strong", {}, String(level.id || "?")),
                el("span", { class: "peel-level-bands" },
                  Array.isArray(level.bands) && level.bands.length
                    ? level.bands.join(" + ")
                    : "NO CAPSULE"),
                el("span", { class: "peel-level-name" }, String(level.name || ""))),
            ));
          };

          const refreshPeelVector = async () => {
            try {
              const [st, cfg] = await Promise.all([
                rpc("getPeelCalibrationStatus").catch(() => null),
                rpc("getConfig").catch(() => null),
              ]);
              if (st?.activePeelProfile) {
                vectorEl.textContent =
                  `current receiver profile${st.activePeelStale ? " (legacy/stale)" : " (exact runtime)"}: ` +
                  st.activePeelVector;
              } else if (st?.vector && st?.latestProfileReceiver) {
                vectorEl.textContent =
                  `latest stored profile (not current: ${st.latestProfileReceiver.provider}/` +
                  `${st.latestProfileReceiver.model}): ${st.vector}`;
              } else {
                vectorEl.textContent = "current receiver profile: none — run protocol calibration";
              }
              paintPeelLevels(st?.calibrationLevels);
              if (st?.running) {
                const progress = st?.calibrationProgress;
                const completed = Number(progress?.completed_trials || 0);
                const total = Number(progress?.total_trials || 0);
                statusEl.textContent = progress?.message
                  ? `${progress.message}${total ? ` — ${completed}/${total} complete` : ""}`
                  : "Calibration running…";
              }
              const receiver = st?.receiver || (cfg?.provider
                ? { provider: cfg.provider.provider, model: cfg.provider.model }
                : null);
              const judge = st?.peelJudgeProvider || cfg?.peelJudgeProvider || null;
              paintJudgeFields(judge, receiver);
              // Mode from host status; fall back to the legacy boolean mapping.
              const mode = st?.receiverPeelMode ||
                (st?.receiverPeelEnabled === false || cfg?.receiverPeelEnabled === false
                  ? "off"
                  : cfg?.receiverPeelEnabled === true
                    ? "live"
                    : "shadow");
              peelModeSel.value = mode;
              peelModeSel.dataset.current = mode;
              const vec = st?.activePeelVector || "(none for this SETUP model)";
              activePeelEl.textContent =
                mode === "off"
                  ? "active peel: OFF (stock dose depth — A/B vs calibrated)"
                  : mode === "shadow"
                    ? `shadow peel: uncapped serve, logging would-cap → ${vec}`
                    : `active peel: ${vec}`;
              // 2.1: fingerprint drift → one-line recalibration-due status.
              if (st?.recalibrationDue) {
                activePeelEl.textContent += `\n⚠ ${st.recalibrationDue}`;
              }
            } catch {
              /* ignore */
            }
          };

          const saveJudgeFromFields = async () => {
            const model = String(judgeModelInput.value || "").trim();
            if (!model) {
              throw new Error("Enter a judge model id (or SNAPSHOT CURRENT → JUDGE first)");
            }
            const res = await rpc("savePeelJudgeProvider", {
              peelJudgeProvider: {
                provider: judgeProviderSel.value,
                model,
              },
            });
            if (!res?.ok && res?.error) throw new Error(res.error);
            return res?.peelJudgeProvider || {
              provider: judgeProviderSel.value,
              model,
            };
          };

          peelModeSel.addEventListener("change", async () => {
            const prev = peelModeSel.dataset.current || "shadow";
            try {
              const res = await rpc("setReceiverPeelMode", { mode: peelModeSel.value });
              if (res?.ok === false) {
                notify(res?.error || "failed", { tone: "error", title: "Peel" });
                peelModeSel.value = prev;
                return;
              }
              await refreshPeelVector();
              notify(
                peelModeSel.value === "live"
                  ? "Calibrated peel LIVE for MEMORY"
                  : peelModeSel.value === "shadow"
                    ? "Shadow peel — serve uncapped, logging would-cap"
                    : "Calibrated peel OFF (stock depth)",
                { tone: "ok", title: "Peel" },
              );
            } catch (err) {
              peelModeSel.value = prev;
              notify(err.message || String(err), { tone: "error", title: "Peel" });
            }
          });

          unlockBtn.addEventListener("click", async () => {
            try {
              const res = await rpc("unlockDeveloperMode", { password: unlockInput.value });
              unlockInput.value = "";
              if (!res?.enabled) {
                notify(res?.error || "incorrect password", { tone: "error", title: "Developer" });
                paintDev(false);
                return;
              }
              paintDev(true);
              notify("Developer mode unlocked", { tone: "ok", title: "Developer" });
              void rpc("getDeveloperSettings")
                .then((settings) => window.dispatchEvent(new CustomEvent("clasp:developer-settings", { detail: { elevatedControl: settings?.elevatedControl === true } })))
                .catch(() => {});
              void refreshPeelVector();
            } catch (err) {
              notify(err.message || String(err), { tone: "error", title: "Developer" });
            }
          });
          unlockInput.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              unlockBtn.click();
            }
          });
          lockBtn.addEventListener("click", async () => {
            try {
              await rpc("setDeveloperMode", { enabled: false });
              paintDev(false);
              window.dispatchEvent(new CustomEvent("clasp:developer-settings", { detail: { elevatedControl: false } }));
              notify("Developer mode locked", { title: "Developer" });
            } catch (err) {
              notify(err.message || String(err), { tone: "error", title: "Developer" });
            }
          });
          exportBtn.addEventListener("click", async () => {
            try {
              statusEl.textContent = "Exporting…";
              const res = await rpc("exportContextJson");
              if (res?.cancelled) {
                statusEl.textContent = "Cancelled";
                return;
              }
              if (!res?.ok) {
                statusEl.textContent = res?.error || "export failed";
                notify(res?.error || "export failed", { tone: "error", title: "Export" });
                return;
              }
              statusEl.textContent = `Saved ${res.tokens || 0} tok → ${res.path}`;
              notify(`Context exported (${res.tokens || 0} tok)`, { tone: "ok", title: "Export" });
            } catch (err) {
              statusEl.textContent = err.message || String(err);
              notify(err.message || String(err), { tone: "error", title: "Export" });
            }
          });
          snapJudgeBtn.addEventListener("click", async () => {
            try {
              const cfg = await rpc("getConfig");
              const p = cfg?.provider || {};
              if (!String(p.model || "").trim()) {
                notify("SETUP has no model — set the primary provider/model first", {
                  tone: "error",
                  title: "Peel cal",
                });
                return;
              }
              const res = await rpc("savePeelJudgeProvider", {
                peelJudgeProvider: {
                  provider: p.provider,
                  model: p.model,
                  baseUrl: p.baseUrl || undefined,
                  contextWindow: p.contextWindow || undefined,
                },
              });
              if (res?.ok === false) {
                notify(res?.error || "save failed", { tone: "error", title: "Peel cal" });
                return;
              }
              paintJudgeFields(res?.peelJudgeProvider || { provider: p.provider, model: p.model }, {
                provider: p.provider,
                model: p.model,
              });
              notify("Current SETUP saved as peel judge", { tone: "ok", title: "Peel cal" });
              statusEl.textContent =
                "Judge locked. Switch SETUP primary to the weak local receiver, then RUN PEEL CAL.";
            } catch (err) {
              notify(err.message || String(err), { tone: "error", title: "Peel cal" });
            }
          });
          saveJudgeBtn.addEventListener("click", async () => {
            try {
              const saved = await saveJudgeFromFields();
              const cfg = await rpc("getConfig");
              paintJudgeFields(saved, cfg?.provider
                ? { provider: cfg.provider.provider, model: cfg.provider.model }
                : null);
              notify("Peel judge saved", { tone: "ok", title: "Peel cal" });
              statusEl.textContent = `Judge saved: ${saved.provider}/${saved.model}`;
            } catch (err) {
              notify(err.message || String(err), { tone: "error", title: "Peel cal" });
            }
          });
          clearJudgeBtn.addEventListener("click", async () => {
            try {
              await rpc("savePeelJudgeProvider", { peelJudgeProvider: null });
              judgeModelInput.value = "";
              const cfg = await rpc("getConfig");
              paintJudgeFields(null, cfg?.provider
                ? { provider: cfg.provider.provider, model: cfg.provider.model }
                : null);
              notify("Peel judge cleared (same as receiver)", { title: "Peel cal" });
            } catch (err) {
              notify(err.message || String(err), { tone: "error", title: "Peel cal" });
            }
          });
          peelCalBtn.addEventListener("click", async () => {
            const trials = Number(trialsSel.value) || 3;
            peelCalBtn.disabled = true;
            statusEl.textContent = "Checking receiver, judge, fixtures, and protocol eligibility…";
            try {
              // Persist judge fields if filled so typed-but-unsaved judge still applies.
              if (String(judgeModelInput.value || "").trim()) {
                try {
                  await saveJudgeFromFields();
                } catch (err) {
                  statusEl.textContent = err.message || String(err);
                  notify(err.message || String(err), { tone: "error", title: "Peel cal" });
                  return;
                }
              }
              if (trials >= 3) {
                const preflight = await rpc("getPeelCalibrationStatus");
                const recv = preflight?.receiver;
                const judge = preflight?.peelJudgeProvider;
                if (!judge?.model) {
                  throw new Error(
                    "Protocol calibration requires a separate stronger judge. " +
                    "Snapshot/save the judge before switching SETUP to the receiver.",
                  );
                }
                if (judge.provider === recv?.provider && judge.model === recv?.model) {
                  throw new Error(
                    "Protocol calibration blocked before provider calls: judge runtime matches receiver. " +
                    "Choose a separate stronger judge, or use the one-trial diagnostic.",
                  );
                }
              }
              statusEl.textContent =
                `Starting peel calibration (${trials} trial${trials === 1 ? "" : "s"}/level × ` +
                `L0–L6 × 3 fixtures)… this uses many provider calls.`;
              let progressPollBusy = false;
              const progressPoll = setInterval(() => {
                if (progressPollBusy) return;
                progressPollBusy = true;
                void refreshPeelVector().finally(() => { progressPollBusy = false; });
              }, 2_000);
              let res;
              try {
                res = await rpc("runPeelCalibration", { trialsPerLevel: trials });
              } finally {
                clearInterval(progressPoll);
              }
              if (!res?.ok) {
                statusEl.textContent = res?.error || "calibration failed";
                notify(res?.error || "calibration failed", { tone: "error", title: "Peel cal" });
                return;
              }
              paintJudgeFields(
                res.judge ? { provider: res.judge.provider, model: res.judge.model } : null,
                res.receiver || null,
              );
              const notes = Array.isArray(res.selection_notes)
                ? res.selection_notes.join(" · ")
                : "";
              const promoted = res.promotion_eligible === true;
              const activated = res.activated_live === true;
              const blockers = Array.isArray(res.promotion_blockers)
                ? res.promotion_blockers.join("; ")
                : "";
              await refreshPeelVector();
              statusEl.textContent = [
                promoted && activated
                  ? "Done — exact receiver profile promoted and activated LIVE automatically."
                  : promoted
                    ? "Done and promotion-eligible, but live activation failed."
                    : "Diagnostic complete — profile NOT promoted or activated.",
                res.receiver ? `receiver ${res.receiver.provider}/${res.receiver.model}` : "",
                res.judge ? `judge ${res.judge.provider}/${res.judge.model}` : "",
                res.profile_path ? `profile → ${res.profile_path}` : "",
                res.receipt_path ? `receipt → ${res.receipt_path}` : "",
                blockers ? `blockers: ${blockers}` : "",
                notes,
              ].filter(Boolean).join(" ");
              notify(
                promoted && activated
                  ? "Peel calibration promoted — LIVE is active"
                  : promoted
                    ? "Peel calibration promoted but not activated"
                    : "Peel diagnostic saved; promotion blocked",
                { tone: promoted && activated ? "ok" : "warn", title: "Peel cal" },
              );
            } catch (err) {
              statusEl.textContent = err.message || String(err);
              notify(err.message || String(err), { tone: "error", title: "Peel cal" });
            } finally {
              peelCalBtn.disabled = false;
            }
          });
          peelAbortBtn.addEventListener("click", async () => {
            try {
              await rpc("abortPeelCalibration");
              statusEl.textContent = "Abort requested…";
            } catch (err) {
              notify(err.message || String(err), { tone: "error", title: "Peel cal" });
            }
          });

          void rpc("getDeveloperMode").then((st) => {
            paintDev(!!st?.enabled);
            if (st?.enabled) void refreshPeelVector();
          }).catch(() => paintDev(false));

          return setupSection("developer", "DEVELOPER", false, lockedBox, openBox);
        })())));

    // One settings information architecture: categories own related panels.
    // Reordering existing nodes preserves every event handler and persisted fold state.
    let revealSetupTarget = () => {};
    const setupGrid = host.querySelector("#run-grid");
    if (setupGrid) {
      const takePanels = (ids) => ids
        .map((id) => setupGrid.querySelector(`:scope > details[data-fold-id="${id}"]`))
        .filter(Boolean);
      const groups = [
        setupGroup("workspace", 1, "Workspace & quality",
          "Choose what CLASP may edit and the examples that define your quality floor.",
          takePanels(["project", "baseline"])),
        setupGroup("models", 2, "AI & run behavior",
          "Configure the main model, optional specialist models, run judgment, and bounded budgets.",
          takePanels(["provider", "plan-provider", "agent-defaults", "token-budgets"])),
        setupGroup("knowledge", 3, "Knowledge & skills",
          "Manage capsule persistence, ingest behavior, private skill access, and project-local installs.",
          takePanels(["memory", "external-skills"])),
        setupGroup("connections", 4, "Interfaces & connections",
          "Choose how people and other agents connect to this CLASP project.",
          takePanels(["assistant", "mcp"])),
        setupGroup("tools", 5, "Tools & integrations",
          "Set the execution ceiling and install optional runtimes only when their workflow needs them.",
          takePanels(["tool-access", "media-tools", "instatic"])),
        setupGroup("interface", 6, "Interface",
          "Adjust readability and motion without changing agent behavior.",
          takePanels(["appearance"])),
        setupGroup("advanced", 7, "Advanced diagnostics",
          "Calibration and low-level context diagnostics stay isolated from everyday settings.",
          takePanels(["developer"])),
      ];
      const assigned = new Set(groups.flatMap((group) =>
        [...group.querySelectorAll(":scope > .setup-group-panels > details.panel-fold")]));
      const leftovers = [...setupGrid.querySelectorAll(":scope > details.panel-fold")]
        .filter((panel) => !assigned.has(panel));
      if (leftovers.length) {
        groups.push(setupGroup("other", 8, "Other settings",
          "Settings not yet assigned to a primary category.", leftovers));
      }
      setupGrid.replaceChildren(...groups);
      const page = setupGrid.parentElement;
      page.classList.add("settings-surface");
      const entries = groups.flatMap(group => [...group.querySelectorAll(":scope > .setup-group-panels > details.panel-fold")].map(panel => ({
        panel, group, id: panel.dataset.foldId,
        title: panel.querySelector(":scope > summary .panel-fold-title").textContent.trim(),
        heading: group.querySelector("h2").textContent,
      })));
      const byId = new Map(entries.map(entry => [entry.id, entry]));
      const initializers = new Map([
        ["baseline", refreshDistillReport], ["mcp", refreshMcpSetup],
        ["appearance", rebuildMascotGrid], ["tool-access", refreshCustomTools], ["media-tools", refreshMediaTools],
      ]);
      // A persisted open fold may still be offscreen in a different category.
      // Load on first reveal only so revisiting a section cannot overwrite drafts.
      const hydrate = ({ id, panel, group }) => {
        if (!panel.open || group.hidden || panel.hidden || !initializers.has(id)) return;
        const init = initializers.get(id);
        initializers.delete(id);
        void init();
      };
      for (const entry of entries) entry.panel.addEventListener("toggle", () => hydrate(entry));

      let essentials = true;
      try { essentials = localStorage.getItem("clasp.setup.essentials") !== "0"; } catch { /* private mode */ }
      let activeGroup = groups[0];
      const search = el("input", { type: "search", class: "setup-search-input",
        placeholder: "Search all settings…", "aria-label": "Search settings",
        "aria-controls": "setup-matches", autocomplete: "off", spellcheck: "false" });
      const results = el("div", { id: "setup-matches", class: "setup-search-results", hidden: true, "aria-live": "polite" });
      const jump = el("select", { class: "setup-jump-select", "aria-label": "Jump directly to a setting" },
        el("option", { value: "" }, "Jump to a setting…"));
      const mode = el("button", { class: "btn mini setup-mode-btn", type: "button" });
      const nav = el("nav", { class: "setup-map", "aria-label": "Find a setting" }, search, jump, mode, results);
      const categories = el("nav", { class: "setup-categories", "aria-label": "Settings categories" });
      const shortcuts = el("nav", { class: "setup-shortcuts", "aria-label": "More settings" },
        el("strong", {}, "More settings"));
      const clearSearch = () => {
        search.value = "";
        results.hidden = true;
        results.replaceChildren();
      };
      const applySetupMode = () => {
        page.dataset.view = essentials ? "essentials" : "all";
        page.querySelector(".screen-heading .eyebrow").textContent = essentials ? "06 // ESSENTIALS" : "06 // ALL SETTINGS";
        page.querySelector(".screen-heading p").textContent = essentials
          ? "Choose a project and connect your main model."
          : "Choose a category or search across every setting.";
        mode.textContent = essentials ? "Show all settings" : "Back to essentials";
        shortcuts.hidden = !essentials;
        categories.hidden = essentials;
        for (const group of groups) group.hidden = essentials
          ? !["workspace", "models"].includes(group.dataset.setupGroup) : group !== activeGroup;
        for (const entry of entries) {
          entry.panel.hidden = essentials && !["project", "provider"].includes(entry.id);
          hydrate(entry);
        }
        for (const button of categories.children) {
          button.setAttribute("aria-pressed", String(button.dataset.setupGroup === activeGroup.dataset.setupGroup));
        }
      };
      mode.addEventListener("click", () => {
        clearSearch();
        essentials = !essentials;
        try { localStorage.setItem("clasp.setup.essentials", essentials ? "1" : "0"); } catch { /* private mode */ }
        applySetupMode();
        host.scrollTop = 0;
      });

      // All entry points resolve the panel AND its section. A hidden sibling in
      // an otherwise visible group (e.g. baseline) also needs the full view.
      revealSetupTarget = (id, target) => {
        const entry = byId.get(id);
        if (!entry) return;
        clearSearch();
        const { panel, group } = entry;
        if (group.hidden || panel.hidden) essentials = false;
        activeGroup = group;
        if (target?.closest(".setup-more[hidden]")) target = id === "provider" ? providerSel : panel;
        target = target || panel;
        for (let node = target; node && node !== setupGrid; node = node.parentElement) {
          if (node.matches("details")) node.open = true;
        }
        panel.open = true;
        applySetupMode();
        const focus = target.matches("details") ? target.querySelector("summary") :
          target.matches("input,select,button,textarea") ? target : target.querySelector("input,select,button,textarea");
        (focus || panel.querySelector("summary")).focus({ preventScroll: true });
        if (target === panel) panel.scrollIntoView({ block: "start" });
        else (focus || target).scrollIntoView({ block: "center" });
      };

      const shortNames = { workspace: "Workspace", models: "Models", knowledge: "Memory & skills",
        connections: "Connections", tools: "Tools", interface: "Appearance", advanced: "Developer" };
      for (const group of groups) {
        const label = group.querySelector("h2").textContent;
        const key = group.dataset.setupGroup;
        const options = el("optgroup", { label });
        for (const item of entries.filter(entry => entry.group === group)) {
          options.append(el("option", { value: item.id }, item.title));
        }
        jump.append(options);
        categories.append(el("button", { type: "button", dataset: { setupGroup: key }, title: label,
          onclick: () => { clearSearch(); activeGroup = group; applySetupMode(); host.scrollTop = 0; },
        }, shortNames[key] || label));
      }
      jump.addEventListener("change", () => { revealSetupTarget(jump.value); jump.value = ""; });
      for (const [id,label] of [["memory","Memory"],["mcp","MCP connections"],["tool-access","Tool access"],["appearance","Appearance"]]) {
        shortcuts.append(el("button", { type: "button", dataset: { target: id }, onclick: () => revealSetupTarget(id) }, label));
      }

      // Read labels at query time so asynchronous runtime and integration
      // controls are discoverable. Don't index input values or credentials.
      const describe = node => (node.textContent + " " + [...node.querySelectorAll("[aria-label]")]
        .map(control => control.getAttribute("aria-label")).join(" ")).toLowerCase();
      const renderSetupSearch = () => {
        const tokens = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
        if (!tokens.length) { clearSearch(); return; }
        const matches = text => tokens.every(token => text.includes(token));
        results.hidden = false;
        const rows = [];
        for (const { id, panel, title, heading } of entries) {
          const label = title.toLowerCase();
          if (!matches(label + " " + heading.toLowerCase() + " " + describe(panel))) continue;
          const folds = [...panel.querySelectorAll(".setup-more")];
          const fold = folds.find(node => matches(node.querySelector("summary").textContent.toLowerCase()))
            || folds.find(node => matches(describe(node)));
          const subject = fold?.querySelector("summary").textContent;
          const hint = fold?.hidden ? "Choose " + (fold.contains(ninferInlineHost) ? "NInfer" : "llama.cpp") + " as provider" : subject;
          const button = el("button", { class: "setup-search-result", type: "button", dataset: { target: id },
            onclick: () => revealSetupTarget(id, fold) }, el("span", { class: "setup-search-result-group" }, heading),
            el("strong", {}, title + (hint ? " / " + hint : "")));
          rows.push({ button, rank: matches(label) ? 0 : fold ? 1 : 2 });
        }
        results.replaceChildren(rows.length
          ? el("div", { class: "setup-search-list" }, ...rows.sort((a,b) => a.rank-b.rank).map(row => row.button))
          : el("p", { class: "sub" }, "No matches. Try a model, tool or setting name."));
      };
      search.addEventListener("input", renderSetupSearch);
      nav.addEventListener("keydown", event => {
        if (event.key === "Escape" && !results.hidden) { clearSearch(); search.focus(); }
        if (event.target === search && event.key === "Enter") results.querySelector("button")?.click();
        if (event.target === search && event.key === "ArrowDown") results.querySelector("button")?.focus();
      });
      setupGrid.before(nav, categories);
      setupGrid.append(shortcuts);
      applySetupMode();
    }

    async function buildNinferPanel(config) {
      if (ninferInlineHost.dataset.built === "1") { await refreshNinferPanel(); return; }
      ninferInlineHost.dataset.built = "1";
      const cfg = config?.ninfer || {};
      const exeInput = el("input", { type: "text", "aria-label": "NInfer executable", placeholder: "…\\ninfer-serve.exe" });
      const modelInput = el("input", { type: "text", "aria-label": "NInfer model pack", placeholder: "…\\Qwen4-…-DFlash2.ninfer" });
      const engramInput = el("input", { type: "text", "aria-label": "NInfer Engram table", placeholder: "…\\Qwen4-Engram-IQ4_NL.ninfer" });
      const portInput = el("input", { type: "text", inputmode: "numeric", "aria-label": "NInfer port" });
      const ctxInput = el("input", { type: "text", inputmode: "numeric", "aria-label": "NInfer context" });
      const loopInput = el("input", { type: "text", "aria-label": "NInfer loop adapter", placeholder: "optional — Looped Qwen adapter .ninfer" });
      const passesInput = el("input", { type: "text", inputmode: "numeric", "aria-label": "Recurrent passes", placeholder: "3" });
      const omegaInput = el("input", { type: "text", inputmode: "decimal", "aria-label": "LoopCD omega", placeholder: "adapter default" });
      const cdRefSel = el("select", { "aria-label": "LoopCD reference" },
        el("option", { value: "" }, "adapter default"),
        el("option", { value: "prev" }, "previous pass"),
        el("option", { value: "first" }, "first pass"));
      const loopKvSel = el("select", { "aria-label": "Loop KV mode" },
        el("option", { value: "" }, "adapter default"),
        el("option", { value: "per-pass" }, "per-pass"),
        el("option", { value: "last-full" }, "last-full"),
        el("option", { value: "last-all" }, "last-all"));
      exeInput.value = cfg.exePath || "";
      modelInput.value = cfg.modelPath || "";
      engramInput.value = cfg.engramPath || "";
      portInput.value = String(cfg.port || 8090);
      ctxInput.value = String(cfg.maxContext || 204800);
      loopInput.value = cfg.loopAdapterPath || "";
      passesInput.value = cfg.loopPasses ? String(cfg.loopPasses) : "";
      omegaInput.value = cfg.loopCdOmega != null ? String(cfg.loopCdOmega) : "";
      cdRefSel.value = cfg.loopCdRef || "";
      loopKvSel.value = cfg.loopKv || "";
      const statusEl = el("p", { class: "sub", style: "margin:8px 0 0" }, "Checking NInfer…");
      const buttons = {
        save: el("button", { class: "btn mini", type: "button" }, "SAVE NINFER SETTINGS"),
        start: el("button", { class: "btn primary mini", type: "button" }, "START NINFER"),
        stop: el("button", { class: "btn mini btn-ghost", type: "button" }, "STOP NINFER"),
      };
      const values = () => ({
        exePath: exeInput.value.trim(),
        modelPath: modelInput.value.trim(),
        engramPath: engramInput.value.trim(),
        port: Number(portInput.value) || 8090,
        maxContext: Number(ctxInput.value) || 204800,
        loopAdapterPath: loopInput.value.trim() || undefined,
        loopPasses: Number(passesInput.value) || undefined,
        loopCdOmega: omegaInput.value.trim() === "" ? undefined : Number(omegaInput.value),
        loopCdRef: cdRefSel.value || undefined,
        loopKv: loopKvSel.value || undefined,
      });
      const paint = (status) => {
        const c = status?.config || {};
        if (!exeInput.value && c.exePath) exeInput.value = c.exePath;
        if (!modelInput.value && c.modelPath) modelInput.value = c.modelPath;
        if (!engramInput.value && c.engramPath) engramInput.value = c.engramPath;
        if (!loopInput.value && c.loopAdapterPath) loopInput.value = c.loopAdapterPath;
        if (!passesInput.value && c.loopPasses) passesInput.value = String(c.loopPasses);
        if (!omegaInput.value && c.loopCdOmega != null) omegaInput.value = String(c.loopCdOmega);
        if (!cdRefSel.value && c.loopCdRef) cdRefSel.value = c.loopCdRef;
        if (!loopKvSel.value && c.loopKv) loopKvSel.value = c.loopKv;
        statusEl.textContent = status?.message || "NInfer status unavailable";
        statusEl.className = `sub ${status?.healthy ? "ok" : status?.ok ? "warn" : "fail"}`;
        buttons.start.disabled = !status?.installed || (!!status?.healthy && !status?.restartRequired);
        buttons.stop.disabled = !status?.managed;
      };
      refreshNinferPanel = async () => {
        try { paint(await rpc("ninferStatus")); }
        catch (err) { statusEl.textContent = `NInfer status failed: ${err.message || err}`; statusEl.className = "sub fail"; }
      };
      buttons.save.addEventListener("click", async () => {
        buttons.save.disabled = true;
        try { await rpc("saveNinferConfig", values()); await refreshNinferPanel(); notify("NInfer settings saved", { tone: "ok", title: "NInfer" }); }
        catch (err) { notify(err.message || String(err), { tone: "error", title: "NInfer" }); }
        finally { buttons.save.disabled = false; }
      });
      buttons.start.addEventListener("click", async () => {
        buttons.start.disabled = true;
        try {
          await rpc("saveNinferConfig", values());
          statusEl.textContent = "Starting NInfer… llama.cpp is stopped first to free the GPU and RAM.";
          const status = await rpc("ninferStart");
          paint(status);
          if (status?.healthy) notify(`NInfer ready at ${status.url}`, { tone: "ok", title: "NInfer" });
          else notify(status?.message || "NInfer did not start", { tone: "error", title: "NInfer" });
        } catch (err) { notify(err.message || String(err), { tone: "error", title: "NInfer" }); }
        finally { buttons.start.disabled = false; }
      });
      buttons.stop.addEventListener("click", async () => {
        buttons.stop.disabled = true;
        try { await rpc("ninferStop"); await refreshNinferPanel(); notify("NInfer stop requested", { tone: "ok", title: "NInfer" }); }
        catch (err) { notify(err.message || String(err), { tone: "error", title: "NInfer" }); }
        finally { buttons.stop.disabled = false; }
      });
      setChildren(ninferInlineHost,
        el("p", { class: "lbl", style: "margin:0 0 6px" }, "NINFER BOOST (LOCAL)"),
        el("p", { class: "sub", style: "margin:0 0 10px" },
          "Uncensored Qwen4 boost server. It uses port 8090 so the managed llama.cpp server keeps 8080. " +
          "Starting NInfer stops llama.cpp first; starting llama.cpp stops a CLASP-managed NInfer. " +
          "Optional loop adapter enables recurrent Qwen4 passes; leave it empty for the protected baseline."),
        el("div", { class: "form-grid" },
          el("label", { class: "field wide" }, el("span", { class: "lbl" }, "NINFER EXECUTABLE"), exeInput),
          el("label", { class: "field wide" }, el("span", { class: "lbl" }, "MODEL PACK (.ninfer)"), modelInput),
          el("label", { class: "field wide" }, el("span", { class: "lbl" }, "ENGRAM TABLE (.ninfer)"), engramInput),
          el("label", { class: "field" }, el("span", { class: "lbl" }, "PORT"), portInput),
          el("label", { class: "field" }, el("span", { class: "lbl" }, "CONTEXT"), ctxInput),
          el("label", { class: "field wide" }, el("span", { class: "lbl" }, "LOOP ADAPTER (.ninfer, optional)"), loopInput),
          el("label", { class: "field" }, el("span", { class: "lbl" }, "RECURRENT PASSES"), passesInput),
          el("label", { class: "field" }, el("span", { class: "lbl" }, "LOOPCD OMEGA"), omegaInput),
          el("label", { class: "field" }, el("span", { class: "lbl" }, "LOOPCD REFERENCE"), cdRefSel),
          el("label", { class: "field" }, el("span", { class: "lbl" }, "LOOP KV MODE"), loopKvSel)),
        el("div", { class: "action-row", style: "margin-top:10px" }, buttons.save, buttons.start, buttons.stop),
        statusEl);
      if (providerSel.value === "ninfer") await refreshNinferPanel();
    }

    try {
      const [state, config] = await Promise.all([rpc("getState"), rpc("getConfig",{forSetup:true})]);
      const savedProvider = String(config.provider.provider || "");
      paintRuntime(config.runtimeProfile);
      if (window.ClaspModelManager?.open) {
        void rpc("claspedStatus").then(status=>{
          if (status?.available || status?.external) providerSel.append(claspedEntry);
        }).catch(()=>{});
      }
      providerProfiles = config.providerProfiles || {};
      apiKeyByProvider = config.apiKeyByProvider || {};
      apiKeyStateByProvider = config.apiKeyStateByProvider || {};
      activeProviderHasKey = !!(
        (!runtimeProfile && state.provider?.hasApiKey) ||
        config.provider?.apiKey ||
        apiKeyByProvider[PROVIDERS.includes(savedProvider) ? savedProvider : ""]
      );
      providerSel.value = PROVIDERS.includes(savedProvider) ? savedProvider : "anthropic";
      modelInput.value = PROVIDERS.includes(savedProvider) ? (config.provider.model || "") : "";
      if (!PROVIDERS.includes(savedProvider)) {
        testResult.replaceChildren(
          el("span", { class: "fail" }, "not configured — "),
          "pick anthropic, openai, gemini, deepseek, llamacpp, or ninfer, enter a model (+ API key for cloud), then Save.");
      }
      baseUrlInput.value = config.provider.baseUrl || "";
      // Prefer per-provider stored base URL when active provider has a profile.
      {
        const prof = (providerProfiles[providerSel.value] || {});
        if (!runtimeProfile && prof.baseUrl && providerSel.value !== "llamacpp") {
          baseUrlInput.value = prof.baseUrl;
        }
      }
      ctxWindowInput.value = config.provider.contextWindow ? String(config.provider.contextWindow) : "";
      toolModeSel.value = config.provider.toolMode || "auto";
      serverDefaultsInput.checked = !!config.provider.useServerDefaults;
      if (typeof config.provider.vision === "boolean") {
        visionInput.checked = config.provider.vision;
        visionRow.dataset.userTouched = "1";
      } else {
        applyVisionGuess({ force: true });
      }
      syncVisionUi();
      syncLlamaVisibility();
      await buildNinferPanel(config);
      syncApiKeyStatus(providerSel.value);
      syncRecentModelsList(providerSel.value);
      setRootPath(state.projectRoot);
      // Baseline source: local folder or git repo. The status RPC carries source/url/ref/subdir
      // plus the cached commit; fall back to the legacy folder fields if it is unavailable.
      const baseline = state.baselineDir || config.baselineDir || "";
      baselineInput.value = baseline;
      syncBaselineSourceUi();
      syncBaselineStatus(baseline || null, !!state.baselineExists);
      void refreshBaselineStatus();
      probeOnPromoteInput.checked = !!config.probeOnPromote;
      ingestSanitizeSel.value =
        config.ingestSanitizeRecommend === "on" || config.ingestSanitizeRecommend === "off"
          ? config.ingestSanitizeRecommend
          : "auto";
      ingestEarlyPartialInput.checked = !!config.ingestAllowEarlyPartialAck;
      gitTokenInput.placeholder = config.gitToken ? "stored — leave blank to keep" : "not set";
      autoApproveInstallsInput.checked = !!config.autoApprovePackageInstalls;
      setupBrainSel.value =
        config.brainJudgment === "on" || config.brainJudgment === "off"
          ? config.brainJudgment
          : "auto";
      setupIntentSel.value =
        config.intentClarify === "on" || config.intentClarify === "off"
          ? config.intentClarify
          : "auto";
      setupResearchSel.value =
        config.researchStance === "eager" || config.researchStance === "deep" || config.researchStance === "off"
          ? config.researchStance
          : "auto";
      setupResearchGateSel.value = config.researchGate === "gated" ? "gated" : "ungated";
      setupSelfImproveSel.value =
        config.selfImproveMode === "on" || config.selfImproveMode === "off"
          ? config.selfImproveMode
          : "auto";
      applyTokenBudgetsToInputs(config.tokenBudgets);
      applyPlanProvider(config.planProvider);
      applyTaskAuditProvider(config.taskAuditProvider);
      const tp = config.toolPolicy || {};
      toolAccessSel.value = tp.level || "elevated";
      allowCustomInput.checked = tp.allowCustomTools !== false;
      syncToolAccessBlurb();
      syncPlaceholder();
      syncLlamaVisibility();
      providerSel.dataset.prevProvider = providerSel.value;
      // Sanitize UI if a leftover loopback URL was loaded for a cloud provider.
      if (
        (providerSel.value === "gemini" || providerSel.value === "anthropic" || providerSel.value === "deepseek") &&
        /127\.0\.0\.1|localhost|::1/i.test(baseUrlInput.value)
      ) {
        baseUrlInput.value = "";
      }
      syncEndpointHint();
      let focus;
      try {
        focus = sessionStorage.getItem("clasp.setup.focus");
        sessionStorage.removeItem("clasp.setup.focus");
      } catch { /* private mode */ }
      if (focus === "vision") revealSetupTarget("provider", visionInput);
      else if (focus === "embeddings") revealSetupTarget("provider", embeddingProviderHost);
      else if (focus === "git-token" || focus === "external-skills") revealSetupTarget("external-skills", gitTokenInput);
      else if (focus === "tools") revealSetupTarget("tool-access");
      else if (focus === "media") revealSetupTarget("media-tools");
      else if (focus) revealSetupTarget(focus);
    } catch (err) {
      notify(err.message, { tone: "error", title: "Setup load failed" });
    }
  }

  return {
    run: renderRun,
    memory: renderMemory,
    skills: renderSkills,
    standards: renderStandards,
    sessions: renderSessions,
    setup: renderSetup,
  };
})();
