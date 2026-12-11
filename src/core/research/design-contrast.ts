/**
 * CONTRAST, MEASURED — the design fact the probe could not previously report.
 *
 * WHY THIS EXISTS
 * ---------------
 * The browse probe measured fonts, type scale, palette, grid, transitions and effects, and could not
 * answer the one question a readability verdict rests on: **is the text on that colour actually
 * readable?** Counting colours tells you what a palette IS, never whether it works. Measured gap, in
 * the owner's words: *"i want it to ... see how things look and feel"* — and a design handover that
 * cannot state a contrast ratio cannot state whether a reference is legible.
 *
 * THE MATH IS HERE, THE MEASUREMENT IS IN THE PAGE
 * ------------------------------------------------
 * Luminance and the ratio are pure functions of two colours, so they live in this module where they
 * are unit-testable, instead of inside a template string handed to `executeJavaScript` where nothing
 * could check them. Only the DOM walk (which element, which painted ancestor) has to run in the page,
 * and that part is generated from `designContrastProbeSource()`.
 *
 * The thresholds are WCAG 2.x: 4.5:1 for body text, 3:1 for large text (≥24px, or ≥18.66px bold).
 * The resolved background follows what a browser actually paints: walk ancestors to the first OPAQUE
 * background, then flatten any translucent layers onto it — so a text colour is never scored against
 * a guess.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Parse `rgb()` / `rgba()` / `rgb(r g b / a)` into channels. Anything else is `null`. */
export function parseColour(value: unknown): Rgba | null {
  const m = String(value ?? "").match(
    /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i,
  );
  if (!m) return null;
  const alphaRaw = m[4];
  const a =
    alphaRaw === undefined
      ? 1
      : String(alphaRaw).endsWith("%")
        ? parseFloat(alphaRaw) / 100
        : parseFloat(alphaRaw);
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: Number.isFinite(a) ? a : 1,
  };
}

/** WCAG 2.x relative luminance. */
export function relativeLuminance(colour: Rgba): number {
  const channel = (value: number): number => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);
}

/** WCAG 2.x contrast ratio, 1:1 … 21:1. Order-independent. */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** Composite `top` over `base` using `top.a`. */
export function flattenOver(top: Rgba, base: Rgba): Rgba {
  if (top.a >= 0.999) return { ...top, a: 1 };
  return {
    r: top.r * top.a + base.r * (1 - top.a),
    g: top.g * top.a + base.g * (1 - top.a),
    b: top.b * top.a + base.b * (1 - top.a),
    a: 1,
  };
}

/** The WCAG floor that applies to text at this size and weight. */
export function contrastFloor(fontSizePx: number, fontWeight: number): number {
  const large = fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeight >= 700);
  return large ? 3 : 4.5;
}

export interface ContrastReading {
  /** `PASSES` / `FAILS` against the floor for this text size. */
  verdict: "PASSES" | "FAILS";
  ratio: number;
  floor: number;
  large: boolean;
  foreground: Rgba;
  background: Rgba;
}

/** The whole reading for one measured element, from its computed colours and metrics. */
export function readContrast(input: {
  color: string;
  /** The resolved, opaque background — see the page-side walk. */
  background: Rgba;
  fontSizePx: number;
  fontWeight: number;
  backgroundStack?: Rgba[];
}): ContrastReading | null {
  const foreground = parseColour(input.color);
  if (!foreground || foreground.a < 0.05) return null;
  let background = input.background;
  for (const layer of [...(input.backgroundStack ?? [])].reverse()) {
    background = flattenOver(layer, background);
  }
  const flat = flattenOver(foreground, background);
  const ratio = contrastRatio(flat, background);
  const floor = contrastFloor(input.fontSizePx, input.fontWeight);
  return {
    verdict: ratio >= floor ? "PASSES" : "FAILS",
    ratio,
    floor,
    large: floor === 3,
    foreground: flat,
    background,
  };
}

/** One rendered line of the design probe: `selector contrast: 4.83:1 (needs 4.5:1 …; PASSES)`. */
export function contrastProbeLine(
  selector: string,
  reading: ContrastReading,
  fontSizePx: number,
): string {
  return (
    `${selector} contrast: ${reading.ratio.toFixed(2)}:1 ` +
    `(needs ${reading.floor}:1 for ${reading.large ? "large" : "body"} text at ${fontSizePx}px; ` +
    `${reading.verdict})`
  );
}

/**
 * The page-side half: resolve each element's painted background, then push one probe line.
 *
 * THE WHOLE MODULE IS INLINED AS ONE SCOPE, deliberately. `Function.prototype.toString()` returns the
 * source of ONE function, so an inlining that relied on the maths' cross-references (a bare
 * `contrastRatio` inside `readContrast`) would fail in the page with `parseColour is not defined`.
 * `designContrastScope` therefore takes the DOM as PARAMETERS, keeps `styleOf` inside the function, and
 * hands its own functions to `measureContrast` explicitly — nothing in the bundle resolves a
 * module-level name, so `scope.toString()` is a complete, self-contained program. Verified by the
 * fake-page harness in `scripts/check-design-contrast.ts`, which really evaluates the injected string.
 *
 * `push` is NOT in the bundle: it is the probe's own line setter, passed in by the caller.
 *
 * The DOM is typed LOCALLY rather than through the `DOM` lib: this module lives in `core/`, which is
 * Electron-free, and the only place these functions' bodies run is inside a page via
 * `executeJavaScript`. Nothing here touches the DOM at build time or in a test.
 */
type DomStyle = {
  backgroundColor: string;
  color: string;
  fontSize: string;
  fontWeight: string;
};
type DomElement = {
  parentElement: DomElement | null;
  textContent: string | null;
} | null;
type DomDocument = {
  querySelector(selector: string): DomElement;
  documentElement: DomElement;
};

export function designContrastScope(
  doc: DomDocument,
  getStyle: (el: unknown) => DomStyle,
  /**
   * EVERY name this scope needs, passed in — never captured from the enclosing module.
   *
   * This is the whole trick, and it was learned the hard way: `Function.prototype.toString()` returns
   * ONE function's source, and a closure over anything outside it is GONE in the page. The first
   * inlining attempt kept `styleOf` and `paintedBackground` as sibling closures and failed with
   * `parseColour is not defined`. So `styleOf` is declared inside `paintedBackground`, every helper is
   * a parameter, and there is nothing left to capture — while still exactly one implementation of the
   * maths, handed over from this module.
   */
  maths: {
    parseColour: typeof parseColour;
    readContrast: typeof readContrast;
    contrastProbeLine: typeof contrastProbeLine;
  },
): Record<string, unknown> {
  const paintedBackground = (start: DomElement): { base: Rgba; stack: Rgba[] } => {
    const styleOf = (el: unknown): DomStyle | null => {
      try {
        return el ? getStyle(el) : null;
      } catch {
        return null;
      }
    };
    const stack: Rgba[] = [];
    let el = start;
    let guard = 0;
    while (el && guard < 40) {
      guard += 1;
      const style = styleOf(el);
      const bg = maths.parseColour(style ? style.backgroundColor : "");
      if (bg && bg.a > 0) {
        stack.push(bg);
        if (bg.a >= 0.999) break;
      }
      el = el.parentElement;
    }
    // The canvas the browser actually paints on. A transparent document background is white.
    let base = maths.parseColour((styleOf(doc.documentElement) || { backgroundColor: "" }).backgroundColor);
    if (!base || base.a < 0.999) base = { r: 255, g: 255, b: 255, a: 1 };
    return { base, stack };
  };
  const measureContrast = (push: (label: string, value: string) => void): void => {
    const styleOf = (el: unknown): DomStyle | null => {
      try {
        return el ? getStyle(el) : null;
      } catch {
        return null;
      }
    };
    const sizeOf = (style: DomStyle): number =>
      parseFloat(String(style.fontSize || "16").replace(/[^\d.]/g, "")) || 16;
    let tested = 0;
    for (const selector of ["body", "h1", "h2", "h3", "p", "a", "button", "li", "nav a"]) {
      if (tested >= 6) break;
      const el = doc.querySelector(selector);
      const style = styleOf(el);
      if (!style || !el) continue;
      if (!String(el.textContent || "").trim()) continue;
      const { base, stack } = paintedBackground(el);
      const size = sizeOf(style);
      const reading = maths.readContrast({
        color: style.color,
        background: base,
        backgroundStack: stack,
        fontSizePx: size,
        fontWeight: Number(style.fontWeight) || 400,
      });
      if (!reading) continue;
      push(
        selector + " contrast",
        maths.contrastProbeLine(selector, reading, size).replace(selector + " contrast: ", ""),
      );
      tested += 1;
    }
  };
  return { paintedBackground, measureContrast };
}

/** The source string injected into the page: build the scope, then measure and push. */
export function designContrastProbeSource(): string {
  return `(() => {
    ${designContrastMathsSource()}
    const _contrast = (${designContrastScope.toString()})(
      document,
      (el) => getComputedStyle(el),
      { parseColour: parseColour, readContrast: readContrast, contrastProbeLine: contrastProbeLine },
    );
    _contrast.measureContrast(push);
  })();`;
}

/**
 * The maths bundle as source, in dependency order, as ONE block.
 *
 * Emitted as a block (not as separate parameters) so every function can keep calling its siblings by
 * name — the reason a per-function inlining fails. Function declarations are hoisted, so the order
 * inside the block is documentation rather than a requirement.
 */
export function designContrastMathsSource(): string {
  return [
    `const parseColour = ${parseColour.toString()};`,
    `const relativeLuminance = ${relativeLuminance.toString()};`,
    `const contrastRatio = ${contrastRatio.toString()};`,
    `const flattenOver = ${flattenOver.toString()};`,
    `const contrastFloor = ${contrastFloor.toString()};`,
    `const readContrast = ${readContrast.toString()};`,
    `const contrastProbeLine = ${contrastProbeLine.toString()};`,
  ].join("\n    ");
}
