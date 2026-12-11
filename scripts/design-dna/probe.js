/**
 * DESIGN-DNA PROBE — the in-page measurement function.
 *
 * Runs inside the live page (Electron `webContents.executeJavaScript`) and returns one
 * JSON-serializable object describing HOW the document is built: measured type scale, palette
 * weighted by painted area, layout grid, motion parameters, effect mechanisms, libraries,
 * WebGL canvases, media, custom cursor, loader, data-attribute driven behaviour and contrast.
 *
 * Measured, not reported. Every section is guarded so one broken feature cannot lose the rest.
 * This file is loaded by extract.cjs and stringified into the page — it must stay dependency-free
 * and side-effect free.
 */
module.exports = function designProbe() {
  const out = {
    ok: true,
    errors: [],
    url: location.href,
    origin: location.origin,
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
  };
  const guard = (name, fn, fallback) => {
    try {
      const v = fn();
      return v === undefined ? fallback : v;
    } catch (e) {
      out.errors.push(name + ": " + ((e && e.message) || String(e)));
      return fallback;
    }
  };
  const px = (v) => {
    const n = parseFloat(String(v || ""));
    return Number.isFinite(n) ? n : null;
  };
  const clean = (s, n) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, n || 120);
  const visible = (el) => {
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const s = getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0.02;
    } catch {
      return false;
    }
  };
  const attrsOf = (el, limit) => {
    const o = {};
    let n = 0;
    for (const a of el.attributes || []) {
      if (!a.name.startsWith("data-")) continue;
      o[a.name] = clean(a.value, 60);
      if (++n >= (limit || 8)) break;
    }
    return o;
  };
  const classesOf = (el, limit) => {
    const list = Array.from(el.classList || []);
    return list.slice(0, limit || 4);
  };
  const selectorPath = (el) => {
    try {
      const parts = [];
      let node = el;
      let depth = 0;
      while (node && node.nodeType === 1 && depth < 4) {
        let p = node.tagName.toLowerCase();
        if (node.id) p += "#" + node.id;
        else if (node.classList && node.classList.length) p += "." + Array.from(node.classList).slice(0, 2).join(".");
        parts.unshift(p);
        node = node.parentElement;
        depth += 1;
      }
      return parts.join(" > ");
    } catch {
      return "";
    }
  };

  /* ---------------------------------------------------------------- meta */
  out.meta = guard("meta", () => {
    const meta = (name) =>
      clean(
        (document.querySelector(`meta[name="${name}"]`) || document.querySelector(`meta[property="${name}"]`) || {}).content,
        200,
      );
    return {
      title: clean(document.title, 160),
      description: meta("description"),
      ogTitle: meta("og:title"),
      themeColor: meta("theme-color"),
      generator: meta("generator"),
      viewportMeta: meta("viewport"),
      lang: document.documentElement.lang || "",
      htmlClasses: classesOf(document.documentElement, 6),
      bodyClasses: classesOf(document.body, 6),
      bodyAttrs: attrsOf(document.body, 8),
      favicons: Array.from(document.querySelectorAll('link[rel*="icon"]'))
        .map((l) => l.getAttribute("href"))
        .filter(Boolean)
        .slice(0, 3),
      jsonLd: Array.from(document.querySelectorAll('script[type="application/ld+json"]')).length,
      noscript: !!document.querySelector("noscript"),
      scripts: Array.from(document.querySelectorAll("script[src]"))
        .map((s) => s.getAttribute("src"))
        .slice(0, 40),
      stylesheets: Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .map((l) => l.getAttribute("href"))
        .slice(0, 20),
      preloads: Array.from(document.querySelectorAll('link[rel="preload"][as="font"], link[rel="modulepreload"]'))
        .map((l) => l.getAttribute("href"))
        .filter(Boolean)
        .slice(0, 12),
    };
  }, {});

  /* --------------------------------------------------------------- fonts */
  out.fonts = guard("fonts", () => {
    const loaded = [];
    try {
      document.fonts.forEach((f) =>
        loaded.push({ family: clean(f.family, 60), weight: f.weight, style: f.style, status: f.status }),
      );
    } catch {}
    const faceSrcs = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of Array.from(rules || [])) {
        if (rule.constructor && rule.constructor.name === "CSSFontFaceRule") {
          faceSrcs.push(clean(rule.cssText, 300));
          if (faceSrcs.length >= 24) break;
        }
      }
      if (faceSrcs.length >= 24) break;
    }
    const stacks = {};
    for (const el of Array.from(document.querySelectorAll("body, h1, h2, h3, h4, p, a, button, span")).slice(0, 260)) {
      const s = getComputedStyle(el);
      const fam = clean(s.fontFamily, 120);
      if (!fam) continue;
      stacks[fam] = (stacks[fam] || 0) + 1;
    }
    return {
      loaded: loaded.slice(0, 30),
      declaredFaceCount: faceSrcs.length,
      faceSamples: faceSrcs.slice(0, 14),
      computedStacks: Object.entries(stacks)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([family, count]) => ({ family, count })),
    };
  }, {});

  /* -------------------------------------------- custom properties (:root) */
  out.customProps = guard("customProps", () => {
    const found = {};
    const scan = (rules, depth) => {
      for (const rule of Array.from(rules || [])) {
        if (rule.cssRules && depth < 3) {
          scan(rule.cssRules, depth + 1);
          continue;
        }
        if (!rule.style) continue;
        for (const prop of Array.from(rule.style)) {
          if (!prop.startsWith("--")) continue;
          const value = clean(rule.style.getPropertyValue(prop), 80);
          if (value && !found[prop]) found[prop] = value;
          if (Object.keys(found).length > 90) return;
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        scan(sheet.cssRules, 0);
      } catch {
        /* cross-origin sheet — raw CSS is retrieved over CDP instead */
      }
    }
    return { count: Object.keys(found).length, vars: found };
  }, { count: 0, vars: {} });

  /* ---------------------------------------------------------- type samples */
  out.type = guard("type", () => {
    const rows = [];
    const seen = new Set();
    const nodes = Array.from(
      document.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,a,button,blockquote,figcaption,span,small,time,label,div"),
    ).slice(0, 1400);
    for (const el of nodes) {
      if (!visible(el)) continue;
      const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
      if (!direct) continue;
      const s = getComputedStyle(el);
      const size = px(s.fontSize);
      if (!size) continue;
      const key = [el.tagName, Math.round(size * 2) / 2, s.fontWeight, s.fontFamily.slice(0, 30), s.textTransform].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        sel: selectorPath(el),
        tag: el.tagName.toLowerCase(),
        text: clean(el.textContent, 48),
        family: clean(s.fontFamily, 70),
        size: s.fontSize,
        weight: s.fontWeight,
        lineHeight: s.lineHeight,
        tracking: s.letterSpacing,
        transform: s.textTransform,
        style: s.fontStyle,
        color: s.color,
        align: s.textAlign,
        width: Math.round(el.getBoundingClientRect().width),
        sizePx: size,
      });
      if (rows.length >= 90) break;
    }
    rows.sort((a, b) => b.sizePx - a.sizePx);
    const sizes = Array.from(new Set(rows.map((r) => r.sizePx))).sort((a, b) => b - a);
    return { samples: rows, distinctSizes: sizes.slice(0, 24), maxSize: sizes[0] || 0, minSize: sizes[sizes.length - 1] || 0 };
  }, { samples: [], distinctSizes: [] });

  /* ---------------------------------------------------- palette by area */
  out.palette = guard("palette", () => {
    const bg = {};
    const fg = {};
    const pairs = [];
    const nodes = Array.from(document.querySelectorAll("body *")).slice(0, 3000);
    for (const el of nodes) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const area = Math.min(r.width * r.height, 4_000_000);
      if (area < 400) continue;
      const s = getComputedStyle(el);
      const b = s.backgroundColor;
      if (b && b !== "rgba(0, 0, 0, 0)" && b !== "transparent") {
        bg[b] = (bg[b] || 0) + area;
        const text = clean(el.textContent, 40);
        if (text.length > 8 && pairs.length < 40 && s.color && s.color !== b) {
          pairs.push({ bg: b, fg: s.color, sample: text.slice(0, 30), sel: selectorPath(el) });
        }
      }
      fg[s.color] = (fg[s.color] || 0) + area * 0.05;
    }
    const top = (o, n) => {
      const total = Object.values(o).reduce((a, b) => a + b, 0) || 1;
      return Object.entries(o)
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([value, area]) => ({ value, share: Math.round((area / total) * 1000) / 10 }));
    };
    const images = {};
    for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 1500)) {
      const s = getComputedStyle(el);
      for (const img of [s.backgroundImage]) {
        if (!img || img === "none") continue;
        const short = clean(img, 90);
        if (/gradient/i.test(short)) images[short] = (images[short] || 0) + 1;
      }
    }
    return { backgrounds: top(bg, 12), textColors: top(fg, 8), pairs: pairs.slice(0, 24), gradients: top(images, 8) };
  }, {});

  /* ------------------------------------------------------------ contrast */
  out.contrast = guard("contrast", () => {
    const lum = (rgb) => {
      const m = String(rgb).match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const parts = m[1].split(",").map((v) => parseFloat(v));
      const [r, g, b] = parts;
      const a = parts.length > 3 ? parts[3] : 1;
      if (a < 0.5) return null;
      const f = (c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a, b) => {
      const hi = Math.max(a, b);
      const lo = Math.min(a, b);
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
    };
    const effBg = (el) => {
      let node = el;
      let alphaBg = null;
      while (node && node.nodeType === 1) {
        const s = getComputedStyle(node);
        const c = s.backgroundColor;
        if (c && c !== "rgba(0, 0, 0, 0)" && c !== "transparent") {
          if (!alphaBg) alphaBg = c;
          const l = lum(c);
          if (l !== null || !/rgba/.test(c)) return c;
        }
        node = node.parentElement;
      }
      return alphaBg || "rgb(255, 255, 255)";
    };
    const rows = [];
    const nodes = Array.from(document.querySelectorAll("h1,h2,h3,h4,p,li,a,button,span,label,time,small")).slice(0, 900);
    for (const el of nodes) {
      const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
      if (!direct || !visible(el)) continue;
      const s = getComputedStyle(el);
      const lf = lum(s.color);
      const lb = lum(effBg(el));
      if (lf === null || lb === null) continue;
      const size = px(s.fontSize) || 16;
      const weight = parseInt(s.fontWeight, 10) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      rows.push({
        sel: selectorPath(el),
        ratio: ratio(lf, lb),
        fg: s.color,
        bg: effBg(el),
        size: s.fontSize,
        large,
        passAA: ratio(lf, lb) >= (large ? 3 : 4.5),
      });
      if (rows.length >= 160) break;
    }
    const ratios = rows.map((r) => r.ratio).sort((a, b) => a - b);
    return {
      sampleCount: rows.length,
      min: ratios[0] ?? null,
      median: ratios.length ? ratios[Math.floor(ratios.length / 2)] : null,
      max: ratios[ratios.length - 1] ?? null,
      failing: rows.filter((r) => !r.passAA).slice(0, 12),
      // The "wow" sites are mostly huge low-contrast display type — record where that happens.
      lowest: rows.sort((a, b) => a.ratio - b.ratio).slice(0, 12),
    };
  }, {});

  /* -------------------------------------------------------------- layout */
  out.layout = guard("layout", () => {
    const body = getComputedStyle(document.body);
    const html = getComputedStyle(document.documentElement);
    const containers = [];
    const gridCount = {};
    const radii = {};
    const borders = {};
    for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 2200)) {
      if (!visible(el)) continue;
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (s.gridTemplateColumns && s.gridTemplateColumns !== "none" && r.width > 200) {
        const key = s.gridTemplateColumns.split(" ").length + "col :: " + clean(s.gridTemplateColumns, 80);
        gridCount[key] = (gridCount[key] || 0) + 1;
      }
      const mw = s.maxWidth;
      if (mw && mw !== "none" && px(mw) > 500 && containers.length < 14) {
        containers.push({ sel: selectorPath(el), maxWidth: mw, width: Math.round(r.width), margin: s.marginLeft });
      }
      if (s.borderRadius && s.borderRadius !== "0px") radii[s.borderRadius] = (radii[s.borderRadius] || 0) + 1;
      if (s.borderTopWidth && s.borderTopWidth !== "0px")
        borders[s.borderTopWidth + " " + s.borderTopStyle + " " + s.borderTopColor] =
          (borders[s.borderTopWidth + " " + s.borderTopStyle + " " + s.borderTopColor] || 0) + 1;
    }
    const topN = (o, n) =>
      Object.entries(o)
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([value, count]) => ({ value, count }));
    const sections = [];
    for (const el of Array.from(
      document.querySelectorAll("body > *, main > *, main section, section, header, footer, article, [class*=section]"),
    )) {
      const r = el.getBoundingClientRect();
      if (r.height < 160) continue;
      const s = getComputedStyle(el);
      sections.push({
        sel: selectorPath(el),
        tag: el.tagName.toLowerCase(),
        top: Math.round(r.top + scrollY),
        height: Math.round(r.height),
        bg: s.backgroundColor,
        color: s.color,
        display: s.display,
        cols: s.gridTemplateColumns === "none" ? "" : clean(s.gridTemplateColumns, 60),
        position: s.position,
        padding: s.paddingTop + " " + s.paddingBottom,
        overflow: s.overflow,
        data: attrsOf(el, 6),
        children: el.children.length,
      });
      if (sections.length >= 40) break;
    }
    return {
      htmlBg: html.backgroundColor,
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      bodyFont: clean(body.fontFamily, 90),
      bodyFontSize: body.fontSize,
      lineHeight: body.lineHeight,
      scrollBehavior: html.scrollBehavior || body.scrollBehavior,
      overflowX: body.overflowX,
      gridSignatures: topN(gridCount, 8),
      containers,
      radii: topN(radii, 8),
      borders: topN(borders, 8),
      sectionCount: sections.length,
      sections,
    };
  }, {});

  /* -------------------------------------------------------------- motion */
  out.motion = guard("motion", () => {
    const anims = [];
    const transitions = {};
    let sticky = 0;
    let snap = 0;
    let willChange = 0;
    let scrollTimeline = 0;
    const stickyEls = [];
    for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 2600)) {
      let s;
      try {
        s = getComputedStyle(el);
      } catch {
        continue;
      }
      if (s.animationName && s.animationName !== "none" && anims.length < 24) {
        const r = el.getBoundingClientRect();
        anims.push({
          sel: selectorPath(el),
          name: clean(s.animationName, 60),
          duration: s.animationDuration,
          easing: s.animationTimingFunction,
          delay: s.animationDelay,
          iteration: s.animationIterationCount,
          direction: s.animationDirection,
          fill: s.animationFillMode,
          timeline: s.animationTimeline || "",
          range: s.animationRange || "",
          size: Math.round(r.width) + "x" + Math.round(r.height),
        });
      }
      if (s.transitionProperty && s.transitionProperty !== "none" && s.transitionDuration && s.transitionDuration !== "0s") {
        const key = clean(s.transitionProperty, 60) + " @ " + s.transitionDuration + " " + s.transitionTimingFunction;
        transitions[key] = (transitions[key] || 0) + 1;
      }
      if (s.position === "sticky" && stickyEls.length < 12) {
        sticky += 1;
        stickyEls.push({ sel: selectorPath(el), top: s.top, height: Math.round(el.getBoundingClientRect().height) });
      }
      if (s.scrollSnapType && s.scrollSnapType !== "none") snap += 1;
      if (s.willChange && s.willChange !== "auto") willChange += 1;
      if (s.animationTimeline && s.animationTimeline !== "auto") scrollTimeline += 1;
    }
    const live = [];
    try {
      for (const a of document.getAnimations()) {
        const t = a.effect && a.effect.getTiming ? a.effect.getTiming() : {};
        live.push({
          type: a.constructor && a.constructor.name,
          duration: t.duration,
          easing: t.easing,
          iterations: t.iterations,
          playState: a.playState,
          target: a.effect && a.effect.target ? selectorPath(a.effect.target) : "",
        });
        if (live.length >= 30) break;
      }
    } catch {}
    // GSAP / ScrollTrigger introspection, when the library exposes itself.
    let scrollTrigger = null;
    try {
      if (window.ScrollTrigger && typeof window.ScrollTrigger.getAll === "function") {
        const all = window.ScrollTrigger.getAll();
        scrollTrigger = {
          count: all.length,
          items: all.slice(0, 30).map((t) => ({
            trigger: t.trigger ? selectorPath(t.trigger) : "",
            start: String(t.start),
            end: String(t.end),
            scrub: typeof t.vars?.scrub === "number" ? t.vars.scrub : !!t.vars?.scrub,
            pin: !!t.pin,
            pinSpacing: t.vars?.pinSpacing !== false,
            snap: !!t.vars?.snap,
            toggleActions: t.vars?.toggleActions || "",
            animationDuration: t.animation ? t.animation.duration() : null,
            ease: t.animation && t.animation.vars ? String(t.animation.vars.ease || "") : "",
            properties: t.vars?.animation ? "" : "",
            markers: !!t.vars?.markers,
          })),
        };
      }
    } catch {}
    let lenis = null;
    try {
      const l = window.lenis || window.__lenis || (window.Lenis && window.Lenis.instance);
      if (l) lenis = { lerp: l.options?.lerp, duration: l.options?.duration, smoothWheel: l.options?.smoothWheel, wheelMultiplier: l.options?.wheelMultiplier, easing: typeof l.options?.easing === "function" ? clean(String(l.options.easing), 80) : "" };
    } catch {}
    return {
      animationCount: anims.length,
      animations: anims,
      liveAnimations: live,
      liveAnimationCount: (() => {
        try {
          return document.getAnimations().length;
        } catch {
          return 0;
        }
      })(),
      transitionSignatures: Object.entries(transitions)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 16)
        .map(([value, count]) => ({ value, count })),
      stickyElements: sticky,
      stickySamples: stickyEls,
      scrollSnapElements: snap,
      willChangeElements: willChange,
      scrollDrivenElements: scrollTimeline,
      scrollTrigger,
      lenis,
    };
  }, {});

  /* ----------------------------------------------------------- libraries */
  out.libraries = guard("libraries", () => {
    const globals = [
      ["gsap", () => window.gsap],
      ["ScrollTrigger", () => window.ScrollTrigger],
      ["ScrollSmoother", () => window.ScrollSmoother],
      ["SplitText", () => window.SplitText],
      ["Lenis", () => window.Lenis],
      ["locomotive", () => window.LocomotiveScroll || window.locomotiveScroll],
      ["THREE", () => window.THREE],
      ["Spline", () => window.Spline || (window.spline && window.spline.Spline)],
      ["framer-motion", () => window.Motion],
      ["anime", () => window.anime],
      ["barba", () => window.barba],
      ["Swup", () => window.Swup],
      ["curtains", () => window.Curtains],
      ["OGL", () => window.ogl || window.OGL],
      ["PIXI", () => window.PIXI],
      ["Matter", () => window.Matter],
      ["p5", () => window.p5],
      ["Rive", () => window.rive || window.Rive],
      ["Howler", () => window.Howl],
      ["Swiper", () => window.Swiper],
      ["Embla", () => window.EmblaCarousel],
      ["jQuery", () => window.jQuery],
      ["React", () => window.React],
      ["Vue", () => window.Vue],
      ["__NEXT_DATA__", () => window.__NEXT_DATA__],
      ["__NUXT__", () => window.__NUXT__],
      ["webflow", () => window.Webflow],
      ["Shopify", () => window.Shopify],
      ["Alpine", () => window.Alpine],
      ["htmx", () => window.htmx],
      ["quicklink", () => window.quicklink],
      ["zoompinch", () => window.ZoomPinch],
    ];
    const found = [];
    for (const [name, get] of globals) {
      try {
        if (get()) found.push(name);
      } catch {}
    }
    let gsapVersion = "";
    try {
      if (window.gsap && window.gsap.version) gsapVersion = window.gsap.version;
    } catch {}
    let threeRevision = "";
    try {
      if (window.THREE && window.THREE.REVISION) threeRevision = String(window.THREE.REVISION);
    } catch {}
    let scrollTriggerPlugins = [];
    try {
      if (window.ScrollTrigger && window.ScrollTrigger.getAll) scrollTriggerPlugins = ["ScrollTrigger"];
      if (window.gsap && window.gsap.plugins) scrollTriggerPlugins = scrollTriggerPlugins.concat(Object.keys(window.gsap.plugins || {}));
    } catch {}
    return { globals: found, gsapVersion, threeRevision, plugins: scrollTriggerPlugins.slice(0, 12) };
  }, {});

  /* ------------------------------------------------------------- canvases */
  out.canvases = guard("canvases", () => {
    const list = [];
    for (const c of Array.from(document.querySelectorAll("canvas"))) {
      const r = c.getBoundingClientRect();
      let kind = "unknown";
      try {
        if (c.__webglKind) kind = c.__webglKind;
        else if (c.getContext) {
          const g2 = c.getContext("webgl2");
          if (g2) {
            kind = "webgl2";
            c.__webglKind = kind;
          } else {
            const g1 = c.getContext("webgl");
            if (g1) {
              kind = "webgl";
              c.__webglKind = kind;
            } else if (c.getContext("2d")) {
              kind = "2d";
              c.__webglKind = kind;
            }
          }
        }
      } catch {
        kind = "locked";
      }
      let gl = null;
      try {
        gl = c.getContext("webgl2") || c.getContext("webgl");
      } catch {}
      list.push({
        sel: selectorPath(c),
        w: c.width,
        h: c.height,
        cssW: Math.round(r.width),
        cssH: Math.round(r.height),
        kind,
        coverage: Math.round(((r.width * r.height) / (innerWidth * innerHeight)) * 100),
        renderer: gl ? clean(gl.getParameter(gl.RENDERER), 60) : "",
        vendor: gl ? clean(gl.getParameter(gl.VENDOR), 60) : "",
        attrs: (() => {
          try {
            const a = gl && gl.getContextAttributes ? gl.getContextAttributes() : null;
            return a ? { alpha: a.alpha, antialias: a.antialias, preserveDrawingBuffer: a.preserveDrawingBuffer, powerPreference: a.powerPreference } : null;
          } catch {
            return null;
          }
        })(),
      });
    }
    return { count: list.length, list };
  }, { count: 0, list: [] });

  /* ---------------------------------------------------------------- media */
  out.media = guard("media", () => {
    const videos = Array.from(document.querySelectorAll("video")).map((v) => ({
      sel: selectorPath(v),
      src: clean(v.currentSrc || v.getAttribute("src"), 160),
      sources: Array.from(v.querySelectorAll("source")).map((s) => clean(s.getAttribute("src"), 160)),
      poster: clean(v.getAttribute("poster"), 160),
      autoplay: v.autoplay,
      loop: v.loop,
      muted: v.muted,
      playsInline: v.playsInline,
      controls: v.controls,
      duration: Number.isFinite(v.duration) ? Math.round(v.duration * 100) / 100 : null,
      currentTime: Math.round(v.currentTime * 100) / 100,
      paused: v.paused,
      w: Math.round(v.getBoundingClientRect().width),
      h: Math.round(v.getBoundingClientRect().height),
    }));
    const audio = Array.from(document.querySelectorAll("audio")).map((a) => ({ src: clean(a.currentSrc || a.getAttribute("src"), 120), loop: a.loop, muted: a.muted }));
    const images = Array.from(document.querySelectorAll("img")).map((i) => ({
      src: clean(i.currentSrc || i.getAttribute("src"), 200),
      srcset: clean(i.getAttribute("srcset"), 200),
      alt: clean(i.getAttribute("alt"), 60),
      loading: i.getAttribute("loading") || "",
      w: Math.round(i.getBoundingClientRect().width),
      h: Math.round(i.getBoundingClientRect().height),
      natural: i.naturalWidth + "x" + i.naturalHeight,
    }));
    const svgFilters = Array.from(document.querySelectorAll("svg filter")).map((f) => ({
      id: f.getAttribute("id") || "",
      primitives: Array.from(f.children).map((c) => c.tagName.toLowerCase()),
    }));
    let pictureCount = 0;
    const formats = {};
    for (const i of Array.from(document.querySelectorAll("img"))) {
      const s = i.currentSrc || i.getAttribute("src") || "";
      const ext = (s.split("?")[0].match(/\.([a-z0-9]+)$/i) || [])[1];
      if (ext) formats[ext.toLowerCase()] = (formats[ext.toLowerCase()] || 0) + 1;
      if (i.closest("picture")) pictureCount += 1;
    }
    const backdrop = [];
    for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 1500)) {
      const s = getComputedStyle(el);
      if (s.backdropFilter && s.backdropFilter !== "none" && backdrop.length < 8)
        backdrop.push({ sel: selectorPath(el), value: clean(s.backdropFilter, 60) });
    }
    return {
      videos,
      audio,
      imageCount: images.length,
      images: images.slice(0, 24),
      imageFormats: formats,
      pictureCount,
      svgFilters,
      backdropFilters: backdrop,
      svgCount: document.querySelectorAll("svg").length,
      lottie: !!document.querySelector("[data-animation-type], lottie-player, .lottie"),
    };
  }, {});

  /* ---------------------------------------------- cursor / loader / chrome */
  out.chrome = guard("chrome", () => {
    const fixedFull = [];
    const possibleCursor = [];
    for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 2500)) {
      let s;
      try {
        s = getComputedStyle(el);
      } catch {
        continue;
      }
      if (s.position !== "fixed") continue;
      const r = el.getBoundingClientRect();
      const z = parseInt(s.zIndex, 10) || 0;
      if (r.width >= innerWidth * 0.8 && r.height >= innerHeight * 0.6 && fixedFull.length < 10) {
        fixedFull.push({
          sel: selectorPath(el),
          z,
          bg: s.backgroundColor,
          bgImage: clean(s.backgroundImage, 60),
          opacity: s.opacity,
          mixBlend: s.mixBlendMode,
          pointerEvents: s.pointerEvents,
          display: s.display,
        });
      }
      if (r.width > 4 && r.width < 90 && r.height > 4 && r.height < 90 && z > 10 && s.pointerEvents === "none" && possibleCursor.length < 8) {
        possibleCursor.push({ sel: selectorPath(el), w: Math.round(r.width), h: Math.round(r.height), z, bg: s.backgroundColor, border: s.borderTopWidth + " " + s.borderTopColor, radius: s.borderRadius, mixBlend: s.mixBlendMode, text: clean(el.textContent, 24) });
      }
    }
    const htmlCursor = getComputedStyle(document.documentElement).cursor;
    const bodyCursor = getComputedStyle(document.body).cursor;
    const noise = Array.from(document.querySelectorAll("body *")).slice(0, 1500).filter((el) => {
      const s = getComputedStyle(el);
      return /noise|grain|static|film/i.test(el.className + " " + el.id) || /noise|grain/i.test(s.backgroundImage);
    }).length;
    return {
      htmlCursor,
      bodyCursor,
      customCursorLikely: htmlCursor === "none" || possibleCursor.length > 0,
      cursorCandidates: possibleCursor,
      fixedOverlays: fixedFull,
      noiseLayerCount: noise,
      selectionStyles: (() => {
        for (const sheet of Array.from(document.styleSheets)) {
          try {
            for (const rule of Array.from(sheet.cssRules || [])) {
              if (rule.selectorText && /::selection|::-webkit-scrollbar|:root\s*\{/.test(rule.selectorText)) return clean(rule.cssText, 400);
            }
          } catch {}
        }
        return "";
      })(),
    };
  }, {});

  /* ------------------------------------------- data attributes + vocabulary */
  out.structure = guard("structure", () => {
    const dataAttrs = {};
    const classTokens = {};
    const tagCounts = {};
    let nodeCount = 0;
    for (const el of Array.from(document.querySelectorAll("*"))) {
      nodeCount += 1;
      tagCounts[el.tagName.toLowerCase()] = (tagCounts[el.tagName.toLowerCase()] || 0) + 1;
      for (const a of el.attributes || []) {
        if (a.name.startsWith("data-")) dataAttrs[a.name] = (dataAttrs[a.name] || 0) + 1;
      }
      for (const c of Array.from(el.classList || [])) classTokens[c] = (classTokens[c] || 0) + 1;
      if (nodeCount > 6000) break;
    }
    const topN = (o, n, min) =>
      Object.entries(o)
        .filter(([, c]) => c >= (min || 1))
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([value, count]) => ({ value, count }));
    return {
      nodeCount,
      depth: (() => {
        let max = 0;
        for (const el of Array.from(document.querySelectorAll("*")).slice(0, 4000)) {
          let d = 0;
          let n = el;
          while (n.parentElement && d < 40) {
            d += 1;
            n = n.parentElement;
          }
          if (d > max) max = d;
        }
        return max;
      })(),
      dataAttributes: topN(dataAttrs, 22),
      classTokens: topN(classTokens, 44),
      tagCounts: topN(tagCounts, 24),
      scrollHeight: document.documentElement.scrollHeight,
      viewportHeight: innerHeight,
      screens: Math.round((document.documentElement.scrollHeight / innerHeight) * 10) / 10,
      scrollContainer: (() => {
        let best = null;
        for (const el of Array.from(document.querySelectorAll("body, body *")).slice(0, 800)) {
          const s = getComputedStyle(el);
          if (!/(auto|scroll|overlay)/.test(s.overflowY)) continue;
          if (el.scrollHeight - el.clientHeight < 200) continue;
          const score = el.scrollHeight - el.clientHeight;
          if (!best || score > best.score)
            best = { score, sel: selectorPath(el), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflow: s.overflowY, behavior: s.scrollBehavior };
        }
        return best;
      })(),
      landmarks: {
        nav: document.querySelectorAll("nav, [role=navigation]").length,
        header: document.querySelectorAll("header").length,
        footer: document.querySelectorAll("footer").length,
        main: document.querySelectorAll("main").length,
        sections: document.querySelectorAll("section").length,
        article: document.querySelectorAll("article").length,
        canvas: document.querySelectorAll("canvas").length,
        videos: document.querySelectorAll("video").length,
        buttons: document.querySelectorAll("button, [role=button], a[class*=btn]").length,
        links: document.querySelectorAll("a[href]").length,
        forms: document.querySelectorAll("form").length,
        details: document.querySelectorAll("details").length,
      },
      textSample: {
        headings: Array.from(document.querySelectorAll("h1,h2,h3"))
          .slice(0, 14)
          .map((h) => h.tagName.toLowerCase() + ": " + clean(h.textContent, 70)),
        nav: Array.from(document.querySelectorAll("nav a, header a"))
          .slice(0, 14)
          .map((a) => clean(a.textContent, 40))
          .filter(Boolean),
        bodyChars: clean(document.body.innerText, 120000).length,
      },
    };
  }, {});

  return out;
};
