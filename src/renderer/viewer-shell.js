    (() => {
      window.__claspShellRev = 22;
      let state = { mode: "message", url: "", text: "", title: "Viewer", previewPath: "", live: false };
      let localAppUrl = "";
      let localAppCheckPending = false;
      let projectRevision = 0, fileRequest = 0;
      let addressDraft = "";
      let addressEditing = false;
      let addressError = "";
      let filePanelOpen = false;
      let reasoningText = "";
      let reasoningLive = false;
      let reasoningProvider = "";
      let reasoningModel = "";
      let reasoningPinned = true;
      let consolePinned = true;
      let inspectOn = false;
      let consoleOn = false;
      let consoleFilter = "all";
      const consoleRows = [];
      const mainSplit = () => $("mainSplit");
      const DEFAULT_REASON_PCT = 38;
      let reasonHeightSeeded = false;
      let splitDragging = false;

      function readReasonHeightPct() {
        try {
          const n = Number(localStorage.getItem("clasp.viewer.reasonPct"));
          if (Number.isFinite(n) && n >= 15 && n <= 82) return n;
        } catch (_) {}
        return DEFAULT_REASON_PCT;
      }
      function writeReasonHeightPct(pct) {
        try { localStorage.setItem("clasp.viewer.reasonPct", String(Math.round(pct))); }
        catch (_) {}
      }
      function applyReasonHeightPct(pct) {
        const split = mainSplit();
        if (!split) return;
        const clamped = Math.max(15, Math.min(82, Number(pct) || DEFAULT_REASON_PCT));
        split.style.setProperty("--reason-h", clamped + "%");
        reasonHeightSeeded = true;
        return clamped;
      }
      function syncSplitLayout() {
        const split = mainSplit();
        const box = $("reasoningBox");
        if (!split || !box) return;
        const visible = !box.hidden && !!(reasoningText || reasoningLive);
        split.classList.toggle("has-reasoning", visible);
        split.classList.toggle("reason-collapsed", visible && !box.open);
        if (!visible) {
          // Keep seeded height across temporary hides so stream ticks don't reset drag.
          return;
        }
        if (box.open && !reasonHeightSeeded && !splitDragging) {
          applyReasonHeightPct(readReasonHeightPct());
        }
        if (box.open) {
          const sum = box.querySelector("summary");
          if (sum) {
            box.style.setProperty(
              "--reason-head",
              Math.max(28, sum.offsetHeight) + "px",
            );
          }
        }
      }
      function bindSplitResize() {
        const handle = $("splitHandle");
        const split = mainSplit();
        if (!handle || !split) return;
        let originY = 0;
        let originPct = DEFAULT_REASON_PCT;

        const endDrag = () => {
          if (!splitDragging) return;
          splitDragging = false;
          document.body.classList.remove("resizing");
          const raw = String(split.style.getPropertyValue("--reason-h") || "").replace("%", "");
          const pct = Number(raw);
          if (Number.isFinite(pct)) writeReasonHeightPct(pct);
          requestAnimationFrame(() => fitGuestToStage());
        };

        handle.addEventListener("pointerdown", (ev) => {
          if (ev.button != null && ev.button !== 0) return;
          const box = $("reasoningBox");
          if (!box || box.hidden || !box.open) return;
          splitDragging = true;
          originY = ev.clientY;
          const raw = String(split.style.getPropertyValue("--reason-h") || "").replace("%", "");
          originPct = Number(raw);
          if (!Number.isFinite(originPct)) originPct = readReasonHeightPct();
          document.body.classList.add("resizing");
          try { handle.setPointerCapture(ev.pointerId); } catch (_) {}
          ev.preventDefault();
          ev.stopPropagation();
        });
        handle.addEventListener("pointermove", (ev) => {
          if (!splitDragging) return;
          const rect = split.getBoundingClientRect();
          if (rect.height < 40) return;
          const dPct = ((ev.clientY - originY) / rect.height) * 100;
          applyReasonHeightPct(originPct + dPct);
        });
        handle.addEventListener("pointerup", endDrag);
        handle.addEventListener("pointercancel", endDrag);
        handle.addEventListener("lostpointercapture", endDrag);
        handle.addEventListener("dblclick", (ev) => {
          ev.preventDefault();
          applyReasonHeightPct(DEFAULT_REASON_PCT);
          writeReasonHeightPct(DEFAULT_REASON_PCT);
          requestAnimationFrame(() => fitGuestToStage());
        });
        applyReasonHeightPct(readReasonHeightPct());
      }

      const $ = (id) => document.getElementById(id);
      const follow = window.ClaspPreviewFollow?.mount($("stagePane"),$("followPreview"));
      const editor = window.ClaspLiveEditor?.mount({
        stage: $("stagePane"), guest: () => $("frame"), page: () => state,
        changed: () => { follow?.sync(); paintToolbar(); requestAnimationFrame(fitGuestToStage); },
      });

      function attachScrollPin(el, getPinned, setPinned) {
        if (!el) return;
        el.addEventListener("scroll", () => {
          const slack = 64;
          const nearBottom =
            el.scrollHeight - el.scrollTop - el.clientHeight <= slack;
          setPinned(nearBottom);
        }, { passive: true });
      }
      function scrollIfPinned(el, pinned) {
        if (!el || !pinned) return;
        el.scrollTop = el.scrollHeight;
      }

      /** Normalize model thrash markers before rich paint (text nodes only). */
      function normalizeReasoningText(raw) {
        return String(raw ?? "")
          .replace(/\u00b4\u00b4/g, "``")
          .replace(/\u00b4/g, "`")
          .replace(/\*\*\*\*/g, "")
          .replace(/____/g, "");
      }

      const INLINE_MD =
        /(\*\*([^*]+)\*\*|__([^_\n]+)__|\*((?:[^*\n]|\*(?!\*))*?)\*|`([^`\n]+)`)/g;

      function appendInline(host, text) {
        let last = 0;
        const s = String(text ?? "");
        for (const match of s.matchAll(INLINE_MD)) {
          if (match.index > last) {
            host.appendChild(document.createTextNode(s.slice(last, match.index)));
          }
          if (match[2] !== undefined) {
            const el = document.createElement("strong");
            el.textContent = match[2];
            host.appendChild(el);
          } else if (match[3] !== undefined) {
            const el = document.createElement("strong");
            el.textContent = match[3];
            host.appendChild(el);
          } else if (match[4] !== undefined) {
            const el = document.createElement("em");
            el.textContent = match[4];
            host.appendChild(el);
          } else if (match[5] !== undefined) {
            const el = document.createElement("code");
            el.textContent = match[5];
            host.appendChild(el);
          }
          last = match.index + match[0].length;
        }
        if (last < s.length) host.appendChild(document.createTextNode(s.slice(last)));
      }

      function renderReasoningRich(host, raw) {
        host.replaceChildren();
        const value = normalizeReasoningText(raw);
        if (!value) return;
        const lines = value.split("\n");
        let fence = null;
        let painted = false;
        const br = () => {
          if (painted) host.appendChild(document.createElement("br"));
          painted = true;
        };
        for (const line of lines) {
          if (/^```/.test(line.trim())) {
            if (fence === null) fence = [];
            else {
              br();
              const code = document.createElement("code");
              code.className = "md-fence";
              code.textContent = fence.join("\n") || " ";
              host.appendChild(code);
              fence = null;
            }
            continue;
          }
          if (fence !== null) {
            fence.push(line);
            continue;
          }
          const heading = /^(#{1,4})\s+(.*)$/.exec(line);
          const rule = /^\s*(---+|\*\*\*+)\s*$/.test(line);
          const numbered = /^(\s*)(\d+)\.\s+(.*)$/.exec(line);
          const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
          br();
          if (heading) {
            const span = document.createElement("span");
            span.className = "md-h" + heading[1].length;
            appendInline(span, heading[2]);
            host.appendChild(span);
          } else if (rule) {
            const span = document.createElement("span");
            span.className = "md-hr";
            span.setAttribute("aria-hidden", "true");
            span.textContent = "────────";
            host.appendChild(span);
          } else if (numbered) {
            const span = document.createElement("span");
            span.className = "md-li";
            span.appendChild(document.createTextNode(numbered[2] + ". "));
            appendInline(span, numbered[3]);
            host.appendChild(span);
          } else if (bullet) {
            const span = document.createElement("span");
            span.className = "md-li";
            span.appendChild(document.createTextNode("• "));
            appendInline(span, bullet[2]);
            host.appendChild(span);
          } else {
            appendInline(host, line);
          }
        }
        if (fence !== null) {
          br();
          const code = document.createElement("code");
          code.className = "md-fence";
          code.textContent = fence.join("\n") || " ";
          host.appendChild(code);
        }
      }

      // Injected into same-origin iframe — highlight + role label + click-to-tag.
      const INSPECT_SCRIPT = `(() => {
        if (window.__claspInspectInstalled) {
          window.__claspInspectSet && window.__claspInspectSet(true);
          return;
        }
        window.__claspInspectInstalled = true;
        let on = true;
        let last = null;
        const root = document.createElement("div");
        root.id = "__claspInspectRoot";
        root.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
        const hl = document.createElement("div");
        hl.style.cssText = "position:fixed;pointer-events:none;border:2px solid #122BFF;outline:1px solid #caff00;background:rgba(18,43,255,.12);display:none;box-sizing:border-box;";
        const badge = document.createElement("div");
        badge.style.cssText = "position:fixed;pointer-events:none;display:none;padding:3px 7px;background:#122BFF;color:#fff;font:700 11px/1.2 Consolas,monospace;border:1px solid #caff00;white-space:nowrap;max-width:70vw;overflow:hidden;text-overflow:ellipsis;z-index:2147483647;";
        root.appendChild(hl);
        root.appendChild(badge);
        document.documentElement.appendChild(root);

        function niceName(el) {
          if (!el || el.nodeType !== 1) return "node";
          const tag = el.tagName.toLowerCase();
          const type = (el.getAttribute("type") || "").toLowerCase();
          const role = (el.getAttribute("role") || "").toLowerCase();
          if (tag === "button" || role === "button") return "button";
          if (tag === "a") return "link";
          if (tag === "input") return type ? ("input:" + type) : "input";
          if (tag === "textarea") return "textarea";
          if (tag === "select") return "select";
          if (tag === "img") return "image";
          if (/^h[1-6]$/.test(tag)) return tag;
          if (tag === "p") return "text";
          if (tag === "label") return "label";
          if (tag === "nav") return "nav";
          if (tag === "form") return "form";
          if (tag === "ul" || tag === "ol") return "list";
          if (tag === "li") return "list-item";
          if (tag === "table") return "table";
          if (tag === "video" || tag === "audio") return tag;
          return tag;
        }
        function shortText(el) {
          const aria = (el.getAttribute("aria-label") || "").trim();
          if (aria) return aria.slice(0, 40);
          const ph = (el.getAttribute("placeholder") || "").trim();
          if (ph) return ph.slice(0, 40);
          const alt = (el.getAttribute("alt") || "").trim();
          if (alt) return alt.slice(0, 40);
          const title = (el.getAttribute("title") || "").trim();
          if (title) return title.slice(0, 40);
          const val = el.value != null ? String(el.value).trim() : "";
          if (val && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) {
            return val.slice(0, 32);
          }
          const t = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
          return t.slice(0, 40);
        }
        function pageMeta() {
          let favicon = "";
          try {
            const link = document.querySelector("link[rel~='icon'], link[rel='shortcut icon']");
            favicon = link ? new URL(link.getAttribute("href") || "", location.href).href : new URL("/favicon.ico", location.href).href;
          } catch (_) { favicon = ""; }
          let canonical = "";
          try {
            const c = document.querySelector("link[rel='canonical']");
            canonical = c ? new URL(c.getAttribute("href") || "", location.href).href : "";
          } catch (_) { canonical = ""; }
          return {
            pageUrl: location.href,
            pageTitle: String(document.title || "").slice(0, 240),
            favicon,
            canonical,
          };
        }
        function contextOf(el) {
          let section = "";
          let node = el;
          for (let depth = 0; node && node !== document.body && depth < 7 && !section; depth += 1) {
            if (node.querySelector) {
              const heading = node.querySelector("h1,h2,h3,h4,[role=heading]");
              if (heading && heading !== el) section = String((heading.innerText || heading.textContent || "").replace(/\\s+/g, " ").trim()).slice(0, 180);
            }
            node = node.parentElement;
          }
          const parent = el.parentElement ? String((el.parentElement.innerText || "").replace(/\\s+/g, " ").trim()).slice(0, 260) : "";
          const previous = el.previousElementSibling ? String((el.previousElementSibling.innerText || "").replace(/\\s+/g, " ").trim()).slice(0, 180) : "";
          const next = el.nextElementSibling ? String((el.nextElementSibling.innerText || "").replace(/\\s+/g, " ").trim()).slice(0, 180) : "";
          return { section, parent, previous, next };
        }
        function mediaInfo(el) {
          const tag = String(el.tagName || "").toLowerCase();
          if (!["img", "video", "picture", "canvas", "svg", "iframe"].includes(tag)) return null;
          const src = el.currentSrc || el.src || el.getAttribute("src") || "";
          const poster = el.poster || el.getAttribute("poster") || "";
          const absolute = (value) => { try { return value ? new URL(value, location.href).href : ""; } catch (_) { return String(value || ""); } };
          return {
            kind: tag,
            src: absolute(src),
            poster: absolute(poster),
            alt: String(el.alt || el.getAttribute("aria-label") || "").slice(0, 240),
            width: Number(el.naturalWidth || el.videoWidth || 0),
            height: Number(el.naturalHeight || el.videoHeight || 0),
          };
        }

        function cssPath(el) {
          if (!el || el.nodeType !== 1) return "";
          if (el.id) return "#" + CSS.escape(el.id);
          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && parts.length < 4) {
            let part = cur.tagName.toLowerCase();
            if (cur.classList && cur.classList.length) {
              part += "." + Array.from(cur.classList).slice(0, 2).map((c) => CSS.escape(c)).join(".");
            }
            const parent = cur.parentElement;
            if (parent) {
              const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
              if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
            }
            parts.unshift(part);
            cur = parent;
            if (cur && cur.id) { parts.unshift("#" + CSS.escape(cur.id)); break; }
          }
          return parts.join(" > ");
        }
        function makeTag(el) {
          const kind = niceName(el);
          const id = el.id ? ("#" + el.id) : "";
          const cls = el.classList && el.classList.length
            ? ("." + Array.from(el.classList).slice(0, 2).join("."))
            : "";
          const txt = shortText(el);
          let core = kind + id + cls;
          if (txt) core += ' "' + txt.replace(/"/g, "'") + '"';
          return "[" + core + "]";
        }
        function paint(el) {
          if (!el || el === root || root.contains(el)) {
            hl.style.display = "none";
            badge.style.display = "none";
            return;
          }
          const r = el.getBoundingClientRect();
          if (r.width < 1 && r.height < 1) {
            hl.style.display = "none";
            badge.style.display = "none";
            return;
          }
          hl.style.display = "block";
          hl.style.left = r.left + "px";
          hl.style.top = r.top + "px";
          hl.style.width = Math.max(2, r.width) + "px";
          hl.style.height = Math.max(2, r.height) + "px";
          const label = niceName(el).toUpperCase()
            + (el.id ? (" #" + el.id) : "")
            + (shortText(el) ? (" · " + shortText(el)) : "");
          badge.textContent = label;
          badge.style.display = "block";
          const by = Math.max(4, r.top - 22);
          let bx = r.left;
          if (bx + 180 > window.innerWidth) bx = Math.max(4, window.innerWidth - 184);
          badge.style.left = bx + "px";
          badge.style.top = by + "px";
        }
        function move(ev) {
          if (!on) return;
          const t = ev.target;
          if (!t || t === hl || t === badge || root.contains(t)) return;
          last = t;
          paint(t);
        }
        function click(ev) {
          if (!on) return;
          ev.preventDefault();
          ev.stopPropagation();
          const t = ev.target || last;
          if (!t || t.nodeType !== 1 || root.contains(t)) return;
          const payload = {
            type: "clasp-live-inspect",
            tag: makeTag(t),
            kind: niceName(t),
            selector: cssPath(t),
            text: shortText(t),
            tagName: t.tagName.toLowerCase(),
            id: t.id || "",
            className: String(t.className || "").slice(0, 80),
            ...pageMeta(),
            href: (() => { try { return t.href || (t.getAttribute("href") ? new URL(t.getAttribute("href"), location.href).href : ""); } catch (_) { return ""; } })(),
            role: String(t.getAttribute("role") || ""),
            context: contextOf(t),
            media: mediaInfo(t),
            styles: (() => {
              try {
                const s = getComputedStyle(t);
                return {
                  display: s.display, position: s.position, font: s.font, color: s.color, background: s.backgroundColor,
                  transform: s.transform, transition: s.transitionProperty + " " + s.transitionDuration + " " + s.transitionTimingFunction,
                  animation: s.animationName + " " + s.animationDuration + " " + s.animationTimingFunction,
                  opacity: s.opacity, filter: s.filter, clipPath: s.clipPath, mixBlendMode: s.mixBlendMode,
                };
              } catch (_) { return {}; }
            })(),
            html: String(t.outerHTML || "").slice(0, 2_500),
            capturedAt: new Date().toISOString(),
          };
          try {
            if (window.claspLiveGuest && window.claspLiveGuest.send) {
              window.claspLiveGuest.send("clasp-live-inspect", payload);
            } else {
              console.log("__CLASP_MSG__" + JSON.stringify(payload));
            }
          } catch (_) {
            try { console.log("__CLASP_MSG__" + JSON.stringify(payload)); } catch (__) {}
          }
        }
        document.addEventListener("mousemove", move, true);
        document.addEventListener("click", click, true);
        window.__claspInspectSet = (v) => {
          on = !!v;
          last = null;
          if (!on) {
            hl.style.display = "none";
            badge.style.display = "none";
          }
        };
      })();`;

      const CONSOLE_SCRIPT = `(() => {
        if (window.__claspConsoleInstalled) return;
        window.__claspConsoleInstalled = true;
        const nativeLog = console.log.bind(console);
        const send = (level, args) => {
          try {
            const msg = Array.from(args).map((a) => {
              try {
                if (typeof a === "string") return a;
                if (a instanceof Error) return a.stack || a.message;
                return JSON.stringify(a, null, 0);
              } catch { return String(a); }
            }).join(" ");
            const payload = { type: "clasp-live-console", level, msg };
            if (window.claspLiveGuest && window.claspLiveGuest.send) {
              window.claspLiveGuest.send("clasp-live-console", payload);
            } else {
              nativeLog("__CLASP_MSG__" + JSON.stringify(payload));
            }
          } catch (_) {}
        };
        ["log", "info", "warn", "error", "debug"].forEach((level) => {
          const orig = console[level] ? console[level].bind(console) : console.log.bind(console);
          console[level] = (...args) => { send(level === "debug" ? "log" : level, args); return orig(...args); };
        });
        window.addEventListener("error", (ev) => {
          send("error", [ev.message || "error", ev.filename ? (ev.filename + ":" + ev.lineno) : ""]);
        });
        window.addEventListener("unhandledrejection", (ev) => {
          send("error", ["Unhandled rejection:", ev.reason]);
        });
      })();`;

      function paintConsoleFilters() {
        const host = $("consoleFilters");
        if (!host) return;
        host.replaceChildren();
        const mk = (id, label) => {
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = label;
          if (consoleFilter === id) b.className = "active";
          b.addEventListener("click", () => {
            consoleFilter = id;
            renderConsole();
            paintConsoleFilters();
          });
          host.append(b);
        };
        mk("all", "All");
        mk("error", "Errors");
        mk("warn", "Warnings");
        mk("info", "Info");
        mk("log", "Logs");
      }

      let consoleTimer=0;
      const consoleClock = new Intl.DateTimeFormat(undefined,{hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});
      function renderConsole() {
        clearTimeout(consoleTimer); consoleTimer=0;
        const host = $("consoleLog");
        if (!host) return;
        const savedTop=host.scrollTop;
        const fragment = document.createDocumentFragment();
        const rows = consoleRows.filter((r) => {
          if (consoleFilter === "all") return true;
          if (consoleFilter === "error") return r.level === "error";
          if (consoleFilter === "warn") return r.level === "warn";
          if (consoleFilter === "info") return r.level === "info" || r.level === "inspect";
          return r.level === "log";
        });
        for (const r of rows.slice(-400)) {
          const row = document.createElement("div");
          row.className = "clog level-" + r.level;
          const t = document.createElement("span");
          t.className = "t";
          t.textContent = r.time;
          const lv = document.createElement("span");
          lv.className = "lv";
          lv.textContent = r.level;
          const msg = document.createElement("pre");
          msg.className = "msg";
          msg.textContent = r.msg;
          row.append(t, lv, msg);
          fragment.append(row);
        }
        host.replaceChildren(fragment);
        if (!consolePinned) host.scrollTop=savedTop;
        scrollIfPinned(host, consolePinned);
      }

      function appendConsole(level, msg) {
        const now = new Date();
        const time = consoleClock.format(now);
        consoleRows.push({
          level: String(level || "log"),
          msg: String(msg || "").slice(0,8000),
          time,
        });
        if (consoleRows.length > 800) consoleRows.splice(0, consoleRows.length - 800);
        if (consoleOn && !consoleTimer && !document.hidden) consoleTimer=setTimeout(renderConsole,100);
      }

      function flashTagged() {
        const el = $("tagFlash");
        if (!el) return;
        el.hidden = false;
        el.classList.add("show");
        window.setTimeout(() => {
          el.classList.remove("show");
          window.setTimeout(() => { el.hidden = true; }, 200);
        }, 1200);
      }

      async function forwardTag(data) {
        if (!inspectOn || state.mode !== "site") return;
        const tag = String(data?.tag || "").trim();
        if (!tag) return;
        appendConsole("inspect", tag + (data.selector ? "  →  " + data.selector : ""));
        consoleOn = true;
        document.body.classList.add("console-on");
        paintConsoleFilters();
        paintToolbar();
        renderConsole();
        try {
          if (window.clasp?.rpc) {
            const delivery = await window.clasp.rpc("liveInspectTag", {
              tag,
              kind: data.kind || "",
              selector: data.selector || "",
              text: data.text || "",
              tagName: data.tagName || "",
              pageUrl: data.pageUrl || "",
              pageTitle: data.pageTitle || "",
              favicon: data.favicon || "",
              canonical: data.canonical || "",
              href: data.href || "",
              role: data.role || "",
              context: data.context || null,
              media: data.media || null,
              styles: data.styles || null,
              html: data.html || "",
              capturedAt: data.capturedAt || "",
            });
            if (!delivery?.ok || delivery.result?.ok === false) throw new Error(delivery?.error || delivery?.result?.error || "No tag recipient");
            flashTagged();
          } else {
            appendConsole("warn", "Tag bridge unavailable — relaunch CLASP");
          }
        } catch (err) {
          appendConsole("error", "tag failed: " + (err.message || err));
        }
      }

      let guestPreloadPath = "";
      let guestLoading = false;
      let guestFailed = false;
      let guestReloadQueued = false;
      let guestReloadTimer = 0;
      let guestNavigationTimer = 0;
      let guestDesiredUrl = "";
      let guestAssignedUrl = "";

      async function resolveGuestPreload() {
        if (guestPreloadPath) return guestPreloadPath;
        try {
          if (window.clasp?.rpc) {
            const res = await window.clasp.rpc("getAppPaths", {});
            const p = res?.ok ? res.result?.viewerGuestPreload : "";
            if (p) {
              const local = String(p).replace(/\\/g,"/");
              // A Windows path beginning C: is interpreted as a URL scheme by a webview.
              guestPreloadPath = local.startsWith("file:") ? local :
                "file://" + (local.startsWith("/") ? "" : "/") + encodeURI(local).replace(/#/g,"%23").replace(/\?/g,"%3F");
            }
          }
        } catch (_) {}
        return guestPreloadPath;
      }

      async function ensureGuest() {
        const wrap = $("frameWrap");
        const preload = await resolveGuestPreload();
        if (state.mode !== "site") return null;
        let wv = $("frame");
        const needsNew =
          !wv ||
          wv.tagName.toLowerCase() !== "webview" ||
          (preload && wv.getAttribute("preload") !== preload);
        if (needsNew) {
          if (wv) wv.remove();
          wv = document.createElement("webview");
          wv.id = "frame";
          wv.setAttribute("partition", "persist:clasp-live");
          // Guest links stay inside Live. New windows are never granted the CLASP preload.
          if (preload) wv.setAttribute("preload", preload);
          wv.setAttribute(
            "webpreferences",
            "contextIsolation=yes, javascript=yes, nodeIntegration=no",
          );
          const flash = $("tagFlash");
          if (flash) wrap.insertBefore(wv, flash);
          else wrap.appendChild(wv);
        }
        prepareGuest(wv);
        fitGuestToStage();
        return wv;
      }

      function fitGuestToStage() {
        const wrap = $("frameWrap");
        const wv = $("frame");
        if (!wrap || !wv || wrap.hidden) return;
        const w = Math.max(1, Math.floor(wrap.clientWidth || 0));
        const h = Math.max(1, Math.floor(wrap.clientHeight || 0));
        if (w < 2 || h < 2) return;
        if (wv.style.width === w + "px" && wv.style.height === h + "px") return;
        wv.style.width = w + "px";
        wv.style.height = h + "px";
        // Some Electron builds expose setSize on webview.
        try {
          if (typeof wv.setSize === "function") wv.setSize({ width: w, height: h });
        } catch (_) {}
      }

      function bindStageResize() {
        const stage = $("stagePane");
        const wrap = $("frameWrap");
        if (!stage) return;
        const ro = new ResizeObserver(() => {
          fitGuestToStage();
        });
        ro.observe(stage);
        if (wrap) ro.observe(wrap);
        window.addEventListener("resize", () => fitGuestToStage());
      }

      function prepareGuest(wv) {
        if (!wv || wv.__claspPrepared) return;
        wv.__claspPrepared = true;
        wv.addEventListener("ipc-message", (e) => {
          if (wv !== $("frame")) return;
          const ch = e.channel;
          const arg = (e.args && e.args[0]) || {};
          if (ch === "clasp-live-inspect") void forwardTag(arg);
          if (ch === "clasp-live-console") appendConsole(arg.level || "log", arg.msg || "");
        });
        wv.addEventListener("console-message", (e) => {
          if (wv !== $("frame")) return;
          const m = String(e.message || "");
          if (!m.startsWith("__CLASP_MSG__")) {
            // Console wrappers are installed at dom-ready. Preserve early failures too.
            if (!wv.__logReady) appendConsole(["debug","info","warn","error"][e.level] || "log",m);
            return;
          }
          try {
            const d = JSON.parse(m.slice("__CLASP_MSG__".length));
            if (d.type === "clasp-live-inspect") void forwardTag(d);
            if (d.type === "clasp-live-console") appendConsole(d.level || "log", d.msg || "");
          } catch (_) {}
        });
        wv.addEventListener("dom-ready", () => {
          if (wv !== $("frame")) return;
          injectTools();
          editor?.loaded();
          paintToolbar();
        });
        wv.addEventListener("did-start-loading", () => {
          if (wv !== $("frame")) return;
          guestLoading = true;
          $("livePill").dataset.loading = "1";
        });
        wv.addEventListener("did-start-navigation",e=>{
          if (e.isMainFrame!==false && !e.isInPlace) {
            wv.__logReady=false;
            if (wv === $("frame")) editor?.navigating();
          }
        });
        wv.addEventListener("did-stop-loading", () => {
          if (wv !== $("frame")) return;
          guestLoading = false;
          $("livePill").dataset.loading = "0";
          if (!guestFailed) scheduleDesiredGuestNavigation();
        });
        wv.addEventListener("did-navigate", (e) => {
          if (wv !== $("frame")) return;
          if (!e.httpResponseCode || e.httpResponseCode>0) {
            guestFailed=false; $("guestFailure").hidden=true;
          }
          const u = String(e?.url || "").trim();
          // A slower previous load must not replace the address requested
          // while it was loading. did-stop-loading will dispatch that address.
          if (u && guestAssignedUrl === guestDesiredUrl) {
            state.url = u;
            guestDesiredUrl = u;
            guestAssignedUrl = u;
            paintToolbar();
          }
        });
        wv.addEventListener("did-navigate-in-page", (e) => {
          if (e.isMainFrame === false) return;
          const u = String(e?.url || "").trim();
          if (u && guestAssignedUrl === guestDesiredUrl) {
            state.url = u;
            guestDesiredUrl = u;
            guestAssignedUrl = u;
            paintToolbar();
          }
        });
        wv.addEventListener("did-fail-load", (e) => {
          if (wv !== $("frame") || e?.isMainFrame === false) return;
          if (e && e.errorCode === -3) {
            if (wv !== $("frame")) return;
            guestLoading = false;
            scheduleDesiredGuestNavigation();
            return; // superseded/cancelled navigation
          }
          if (guestDesiredUrl && guestDesiredUrl !== guestAssignedUrl) return;
          guestLoading=false; guestReloadQueued=false; guestFailed=true;
          $("livePill").dataset.loading="0";
          $("guestFailure").hidden=false;
          $("failureDetail").textContent=String(e.errorDescription || e.errorCode || "Network error");
          appendConsole("error", "guest load failed: " + $("failureDetail").textContent);
        });
      }

      function guestCurrentUrl(wv) {
        try { return String(wv?.getURL?.() || wv?.src || "").trim(); }
        catch (_) { return ""; }
      }

      function scheduleDesiredGuestNavigation() {
        if (guestNavigationTimer) window.clearTimeout(guestNavigationTimer);
        guestNavigationTimer = window.setTimeout(async () => {
          guestNavigationTimer = 0;
          const wv = await ensureGuest();
          if (!wv || state.mode !== "site" || guestLoading || guestFailed) return;
          const desired = String(guestDesiredUrl || state.url || "").trim();
          const current = guestCurrentUrl(wv);
          if (desired && (current !== desired || !guestAssignedUrl)) {
            // Reserve the navigation synchronously. Electron emits
            // did-start-loading later; without this edge another presentation
            // can assign src again and abort the first guest load.
            guestLoading = true;
            try {
              guestAssignedUrl = desired;
              wv.src = desired;
            } catch (err) {
              guestLoading = false;
              appendConsole("error", "guest navigation failed: " + (err?.message || err));
            }
            return;
          }
          if (guestReloadQueued) scheduleGuestReload();
        }, 40);
      }

      function requestGuestNavigation(url) {
        guestFailed=false;
        $("guestFailure").hidden=true;
        guestDesiredUrl = String(url || "").trim();
        scheduleDesiredGuestNavigation();
      }

      function injectTools() {
        const wv = $("frame");
        if (!wv) return;
        if (typeof wv.executeJavaScript !== "function") {
          appendConsole("warn", "Inspect needs <webview> — relaunch CLASP");
          return;
        }
        void (async () => {
          try {
            await wv.executeJavaScript(CONSOLE_SCRIPT, false);
            wv.__logReady=true;
            if (inspectOn) await wv.executeJavaScript(INSPECT_SCRIPT, false);
            else {
              await wv.executeJavaScript(
                "window.__claspInspectSet && window.__claspInspectSet(false)",
                false,
              );
            }
            if (inspectOn) appendConsole("info", "Inspect on — hover to highlight, click to tag");
          } catch (err) {
            appendConsole("warn", "inject failed: " + (err.message || err));
          }
        })();
      }

      async function navigateAddress(value) {
        try {
          const envelope = await window.clasp.rpc("viewerNavigate", { url: String(value || "").trim() });
          if (!envelope?.ok || !envelope.result?.ok) throw new Error(envelope?.error || envelope?.result?.error || "Could not open address.");
          addressEditing = false;
          addressError = "";
        } catch (err) {
          addressError = err.message || String(err);
        }
        paintToolbar();
      }

      async function refreshLocalApp() {
        if (localAppCheckPending || document.hidden || !window.clasp?.rpc) return;
        const revision=projectRevision;
        localAppCheckPending = true;
        try {
          const envelope = await window.clasp.rpc("viewerLocalApp", {});
          if (revision !== projectRevision) return;
          if (envelope?.ok) localAppUrl = String(envelope.result?.url || "");
          const button = $("localAppButton");
          if (button) {
            button.disabled = !localAppUrl;
            button.title = localAppUrl ? "Open " + localAppUrl : "No local project server detected yet. You can enter its address manually.";
          }
        } catch (_) { /* Manual navigation stays available. */ }
        finally { if (revision===projectRevision) localAppCheckPending = false; }
      }

      function paintToolbar() {
        const bar = $("toolbar");
        const closeHost = $("chromeClose");
        const addressFocused = document.activeElement?.id === "liveAddress";
        const selection = addressFocused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
        bar.replaceChildren();
        if (closeHost) closeHost.replaceChildren();
        const btn = (host, label, cls, fn) => {
          const b = document.createElement("button");
          b.type = "button";
          if (cls) b.className = cls;
          b.textContent = label;
          b.addEventListener("click", fn);
          host.append(b);
          return b;
        };
        if (state.mode === "site" && state.url) {
          const wv = $("frame");
          let canBack = false;
          let canFwd = false;
          // Electron history methods can throw before the guest's first
          // dom-ready. Address navigation must remain available throughout.
          try {
            canBack = wv && typeof wv.canGoBack === "function" ? !!wv.canGoBack() : false;
            canFwd = wv && typeof wv.canGoForward === "function" ? !!wv.canGoForward() : false;
          } catch (_) {}
          const back = btn(bar, "←", canBack ? "" : "ghost", () => {
            try {
              if (wv && typeof wv.goBack === "function") wv.goBack();
            } catch (_) {}
          });
          back.disabled = !canBack;
          back.title="Back"; back.setAttribute("aria-label","Back");
          const fwd = btn(bar, "→", canFwd ? "" : "ghost", () => {
            try {
              if (wv && typeof wv.goForward === "function") wv.goForward();
            } catch (_) {}
          });
          fwd.disabled = !canFwd;
          fwd.title="Forward"; fwd.setAttribute("aria-label","Forward");
          btn(bar, "Refresh", "", () => reload("manual"));
          btn(bar, "Files", filePanelOpen ? "on" : "", () => {
            filePanelOpen = !filePanelOpen;
            void loadFilePanel();
            paintToolbar();
          });
          if (editor) {
            const edit = btn(bar, "Edit", editor.active() ? "on" : "primary", () => {
              if (editor.active()) return editor.close();
              inspectOn=false;
              consoleOn=false; document.body.classList.remove("console-on");
              filePanelOpen=false; $("filePanel").hidden=true;
              follow?.clear(); injectTools(); void editor.open();
            });
            edit.title="Edit elements in Live Preview and ask CLASP to update the project";
            edit.setAttribute("aria-pressed",String(editor.active()));
          }
          btn(bar, "Inspect", inspectOn ? "on" : "", () => {
            if (editor?.active() && !editor.close()) return;
            follow?.clear();
            inspectOn = !inspectOn;
            injectTools();
            paintToolbar();
          });
          btn(bar, "Console", consoleOn ? "on primary" : "", () => {
            consoleOn = !consoleOn;
            document.body.classList.toggle("console-on", consoleOn);
            if (consoleOn) {
              paintConsoleFilters();
              renderConsole();
            }
            paintToolbar();
          });
          btn(bar, "OS browser", "ghost", async () => {
            try {
              if (window.clasp?.rpc) {
                const res = await window.clasp.rpc("openExternal", { url: state.url });
                if (res && res.ok === false) throw new Error(res.error || "openExternal failed");
              } else {
                window.open(state.url, "_blank", "noopener,noreferrer");
              }
            } catch (err) {
              appendConsole("error", "OS browser failed: " + (err.message || err));
            }
          });
        } else {
          btn(bar, "Files", filePanelOpen ? "on" : "", () => {
            filePanelOpen = !filePanelOpen;
            void loadFilePanel();
            paintToolbar();
          });
          btn(bar, "Copy", "", async () => {
            try { await navigator.clipboard.writeText(state.text || ""); }
            catch (_) {}
          });
        }
        for (const control of bar.children) {
          const stateByName = {Files:filePanelOpen,Inspect:inspectOn,Console:consoleOn};
          if (Object.hasOwn(stateByName,control.textContent)) control.setAttribute("aria-pressed",String(stateByName[control.textContent]));
        }
        const addressForm = document.createElement("form");
        addressForm.className = "address-form";
        const addressInput = document.createElement("input");
        addressInput.id = "liveAddress";
        addressInput.className = "url-chip";
        addressInput.type = "text";
        addressInput.placeholder = "http://localhost:3000";
        addressInput.setAttribute("aria-label", "Live preview address");
        addressInput.autocomplete = "off";
        addressInput.spellcheck = false;
        addressInput.value = addressEditing ? addressDraft : state.url;
        addressInput.addEventListener("input", () => { addressDraft = addressInput.value; addressEditing = true; });
        addressInput.addEventListener("keydown", event => {
          if (event.key === "Escape") { addressEditing = false; addressError = ""; paintToolbar(); }
        });
        addressForm.append(addressInput);
        const go = document.createElement("button");
        go.type = "submit";
        go.textContent = "Go";
        addressForm.append(go);
        addressForm.addEventListener("submit", event => { event.preventDefault(); void navigateAddress(addressInput.value); });
        bar.prepend(addressForm);
        const localButton = btn(bar, "Local app", "primary", () => { if (localAppUrl) void navigateAddress(localAppUrl); });
        localButton.id = "localAppButton";
        localButton.disabled = !localAppUrl;
        localButton.title = localAppUrl ? "Open " + localAppUrl : "No local project server detected yet. You can enter its address manually.";
        if (addressError) {
          const error = document.createElement("div");
          error.className = "address-error";
          error.setAttribute("role", "alert");
          error.textContent = addressError;
          bar.append(error);
        }
        btn(closeHost || bar, "Close", "danger", () => window.close());
        $("pathLine").textContent=state.previewPath ? ("WATCHING  " + state.previewPath) : "";
        if (addressFocused) {
          addressInput.focus({ preventScroll: true });
          if (selection) addressInput.setSelectionRange(selection[0], selection[1]);
        }
      }

      async function loadFilePanel() {
        const request=++fileRequest;
        const panel = $("filePanel");
        if (!panel) return;
        panel.hidden = !filePanelOpen;
        if (!filePanelOpen) return;
        panel.replaceChildren();
        const hint = document.createElement("div");
        hint.className = "file-empty";
        hint.textContent = "Loading workspace files…";
        panel.append(hint);
        try {
          const envelope = await window.clasp.rpc("viewerListPresentable", {});
          if (request!==fileRequest || !filePanelOpen) return;
          if (!envelope || envelope.ok !== true) {
            throw new Error(envelope?.error || "list failed");
          }
          const files = Array.isArray(envelope.result?.files) ? envelope.result.files : [];
          panel.replaceChildren();
          if (!files.length) {
            const empty = document.createElement("div");
            empty.className = "file-empty";
            empty.textContent = "No HTML, image, SVG, or PDF files in this folder yet.";
            panel.append(empty);
            return;
          }
          const watching = String(state.previewPath || "").replace(/\\/g, "/").toLowerCase();
          for (const file of files) {
            const row = document.createElement("button");
            row.type = "button";
            row.className = "file-row";
            const rel = String(file.path || "").replace(/\\/g, "/");
            if (rel.toLowerCase() === watching) row.classList.add("on");
            const kind = document.createElement("span");
            kind.className = "file-kind";
            kind.textContent = file.kind || "file";
            const pathEl = document.createElement("span");
            pathEl.className = "file-path";
            pathEl.textContent = rel;
            row.title = rel;
            row.append(kind, pathEl);
            row.addEventListener("click", async () => {
              try {
                const envelope = await window.clasp.rpc("viewerOpenWorkspaceFile", { path: rel });
                const body = envelope?.result || envelope || {};
                if (!envelope || envelope.ok !== true || body.ok === false) {
                  throw new Error(body.error || envelope?.error || "open failed");
                }
                filePanelOpen = false;
                panel.hidden = true;
                paintToolbar();
              } catch (err) {
                if (request!==fileRequest || !filePanelOpen) return;
                const msg="Could not open file: " + (err.message || err);
                appendConsole("error",msg);
                const alert=panel.querySelector("[role=alert]") || document.createElement("div");
                alert.setAttribute("role","alert"); alert.className="file-empty"; alert.textContent=msg;
                panel.prepend(alert);
              }
            });
            panel.append(row);
          }
        } catch (err) {
          if (request!==fileRequest || !filePanelOpen) return;
          panel.replaceChildren();
          const empty = document.createElement("div");
          empty.className = "file-empty";
          empty.textContent = "Could not list files: " + (err.message || err);
          panel.append(empty);
        }
      }

      function scheduleGuestReload() {
        guestReloadQueued = true;
        if (guestReloadTimer) window.clearTimeout(guestReloadTimer);
        guestReloadTimer = window.setTimeout(async () => {
          guestReloadTimer = 0;
          const wv = await ensureGuest();
          if (!wv || state.mode !== "site" || guestLoading) return;
          if (guestDesiredUrl && guestCurrentUrl(wv) !== guestDesiredUrl) {
            scheduleDesiredGuestNavigation();
            return;
          }
          guestReloadQueued = false;
          const pill = $("livePill");
          if (pill) {
            pill.hidden = false;
            pill.dataset.pulse = "1";
            window.setTimeout(() => { pill.dataset.pulse = "0"; }, 1000);
          }
          try {
            // Mark the guest busy before Electron posts did-start-loading.
            // Without this synchronous edge, two successful writes separated
            // by the debounce could both enter reload and the second would
            // cancel the first with noisy GUEST_VIEW ERR_ABORTED output.
            guestLoading = true;
            if (typeof wv.reloadIgnoringCache === "function") wv.reloadIgnoringCache();
            else wv.reload();
          } catch (err) {
            guestLoading = false;
            appendConsole("warn", "live reload deferred: " + (err?.message || err));
          }
        }, 180);
      }

      function reload(reason) {
        if (state.mode !== "site") return;
        if (reason==="manual") follow?.clear();
        if (guestFailed) {
          guestLoading=false; guestReloadQueued=false; guestAssignedUrl="";
          $("frame")?.remove();
          requestGuestNavigation(state.url);
          return;
        }
        scheduleGuestReload();
      }
      $("retryPage").addEventListener("click",()=>reload("manual"));
      document.addEventListener("visibilitychange",()=>{
        if (!document.hidden && consoleOn) renderConsole();
        if (!document.hidden) void refreshLocalApp();
        if (!document.hidden && reasoningBox.open) paintReasoning(reasoningLive);
      });

      window.__reloadLive = (reason) => reload(reason || "write");

      // --- REASONING panel (live thinking feed from the engine) ---------------
      const reasoningBox = $("reasoningBox");
      const reasoningBody = $("reasoningBody");
      const reasoningState = $("reasoningState");
      attachScrollPin(
        reasoningBody,
        () => reasoningPinned,
        (v) => { reasoningPinned = v; },
      );
      attachScrollPin(
        $("consoleLog"),
        () => consolePinned,
        (v) => { consolePinned = v; },
      );
      const readReasoningOpen = () => {
        try { return localStorage.getItem("clasp.viewer.reasoningOpen") !== "0"; }
        catch (_) { return true; }
      };
      reasoningBox.open = readReasoningOpen();
      reasoningBox.addEventListener("toggle", () => {
        try { localStorage.setItem("clasp.viewer.reasoningOpen", reasoningBox.open ? "1" : "0"); }
        catch (_) {}
        if (reasoningBox.open) paintReasoning(reasoningLive);
        else syncSplitLayout();
      });
      const paintReasoning = (live) => {
        const waiting = reasoningLive && !reasoningText;
        const keepTop = reasoningBody.scrollTop;
        const pin = reasoningPinned;
        reasoningBody.classList.toggle("waiting", waiting);
        if (waiting) {
          const source = [reasoningProvider, reasoningModel].filter(Boolean).join(" · ");
          reasoningBody.textContent =
            `Waiting for ${source || "the model"}. Provider-exposed reasoning or thought summaries stream here when the selected API/model supplies them; CLASP never invents hidden reasoning.`;
        } else if (reasoningBox.open && !document.hidden) {
          // A moving tail is cheap even if a long-running model exports 400k chars.
          // Keep the entire bounded buffer for the final paint or a manual scroll.
          const tail = live && pin && reasoningText.length>24000;
          renderReasoningRich(reasoningBody, tail ? "… Earlier reasoning retained · full view on completion\n" + reasoningText.slice(-20000) : reasoningText);
        } else if (!reasoningText) reasoningBody.replaceChildren();
        if (pin) {
          reasoningBody.scrollTop = reasoningBody.scrollHeight;
        } else {
          // Preserve reading position when the user scrolled up (DOM rebuild would jump).
          reasoningBody.scrollTop = keepTop;
        }
        reasoningBox.hidden = !(waiting || reasoningText);
        const sourceLabel = reasoningProvider ? `· ${reasoningProvider}` : "";
        reasoningState.textContent = waiting
          ? `${sourceLabel} · waiting`
          : reasoningText ? `${sourceLabel} · ${live ? "live" : "done"}` : "";
        syncSplitLayout();
      };
      window.__reasoning = (p) => {
        if (!p) return;
        if (p.reset) {
          reasoningText = "";
          reasoningLive = true;
          reasoningProvider = String(p.provider || "");
          reasoningModel = String(p.model || "");
          reasoningPinned = true;
          reasoningBox.open = readReasoningOpen();
          paintReasoning(true);
          return;
        }
        if (typeof p.append === "string" && p.append) {
          reasoningLive=p.final!==true && p.live!==false;
          reasoningText += p.append;
          if (reasoningText.length>400000) reasoningText=reasoningText.slice(-300000);
          paintReasoning(reasoningLive);
          return;
        }
        if (p.final) {
          reasoningLive = false;
          paintReasoning(false);
        }
      };

      window.__present = (payload) => {
        follow?.clear();
        addressEditing=false; addressError="";
        if (state.url!==String(payload?.url || "")) {
          if (editor?.active()) editor.close(true);
          consoleRows.length=0; consolePinned=true; $("consoleLog").replaceChildren();
          guestReloadQueued=false;
          clearTimeout(guestReloadTimer);
        }
        state = {
          mode: payload?.mode === "site" ? "site" : "message",
          url: String(payload?.url || ""),
          text: String(payload?.text || ""),
          title: String(payload?.title || (payload?.mode === "site" ? "Live sandbox" : "Result")),
          previewPath: String(payload?.previewPath || ""),
          live: !!payload?.live || payload?.mode === "site",
        };
        $("title").textContent = state.title;
        document.title = state.title + " — CLASP Live";
        document.body.classList.toggle("site", state.mode === "site");
        const pill = $("livePill");
        if (pill) pill.hidden = !state.live;
        const pathLine = $("pathLine");
        if (pathLine) {
          pathLine.textContent = state.previewPath
            ? ("WATCHING  " + state.previewPath + (state.url ? "  ·  " + state.url : ""))
            : (state.url || "");
        }
        const frameWrap = $("frameWrap");
        const msgWrap = $("messageWrap");
        if (state.mode === "site" && state.url) {
          msgWrap.hidden = true;
          frameWrap.hidden = false;
          void ensureGuest().then((wv) => {
            if (!wv) return;
            requestGuestNavigation(state.url);
          });
        } else {
          guestLoading=false; guestFailed=false; guestAssignedUrl=""; guestDesiredUrl="";
          $("livePill").dataset.loading="0"; clearTimeout(guestNavigationTimer);
          $("frame")?.remove(); $("guestFailure").hidden=true;
          inspectOn=false; consoleOn=false; document.body.classList.remove("console-on");
          frameWrap.hidden = true;
          msgWrap.hidden = false;
          $("messageBody").textContent = state.text || "Open a local address or choose a workspace file to preview it here.";
        }
        paintToolbar();
        void refreshLocalApp();
        paintConsoleFilters();
        if (payload?.showFiles === true) {
          filePanelOpen = true;
          void loadFilePanel();
          paintToolbar();
        } else if (state.mode === "site") {
          filePanelOpen = false;
          const panel = $("filePanel");
          if (panel) panel.hidden = true;
        }
        // Replay any in-flight reasoning feed handed over with the payload.
        if (typeof payload?.reasoning === "string") {
          reasoningText = payload.reasoning;
          reasoningLive = !!payload.reasoningLive;
          reasoningProvider = String(payload.reasoningProvider || "");
          reasoningModel = String(payload.reasoningModel || "");
          paintReasoning(reasoningLive);
        }
      };

      window.__resetRun = () => {
        follow?.clear();
        reasoningText=""; reasoningLive=false; reasoningProvider=""; reasoningModel="";
        reasoningPinned=true; reasoningBody.replaceChildren(); paintReasoning(false);
      };
      window.__resetProject=()=>{
        editor?.close(true);
        window.__resetRun();
        ++projectRevision; ++fileRequest;
        localAppCheckPending=false; localAppUrl="";
        filePanelOpen=false;
        $("filePanel").replaceChildren(); $("filePanel").hidden=true;
        consoleRows.length=0; $("consoleLog").replaceChildren();
        window.__present({mode:"message",title:"CLASP Live",text:"Project changed. Choose a file or enter a local address."});
      };
      $("consoleClear").addEventListener("click", () => {
        consoleRows.length = 0;
        renderConsole();
      });

      window.addEventListener("message", (ev) => {
        const d = ev.data;
        if (!d || typeof d !== "object") return;
        if (d.type === "clasp-live-console") {
          appendConsole(d.level || "log", d.msg || "");
        }
        if (d.type === "clasp-live-inspect") {
          void forwardTag(d);
        }
      });

      paintConsoleFilters();
      bindSplitResize();
      bindStageResize();
      syncSplitLayout();
      fitGuestToStage();
      const appPoll = window.setInterval(() => { void refreshLocalApp(); }, 15000);
      window.addEventListener("focus",()=>{ void refreshLocalApp(); });
      window.addEventListener("pagehide",()=>{
        clearInterval(appPoll); clearTimeout(guestReloadTimer); clearTimeout(guestNavigationTimer); clearTimeout(consoleTimer);
      },{once:true});
    })();
