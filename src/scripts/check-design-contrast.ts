/**
 * PROOF: measured contrast in the browse design probe.
 *
 * Run:  node dist/scripts/check-design-contrast.js
 *
 * Three independent halves, strongest last:
 *
 *  A. MATH — the real functions against published WCAG values (21:1 black-on-white, 1:1 same colour,
 *     the 4.58:1 and 2.32:1 reference pairs), plus the alpha flattening and the size/weight floor.
 *
 *  B. THRESHOLD BEHAVIOUR — one colour pair that PASSES at body size and FAILS as large text's floor
 *     is not implied; each branch is checked on its own numbers.
 *
 *  C. THE INJECTED SCRIPT, ACTUALLY RUN — `designContrastProbeSource()` returns the exact string
 *     `browse-page.ts` hands to `executeJavaScript`. Here it is evaluated against a fake `document`
 *     and `getComputedStyle`, so the DOM walk and the `push` wiring are exercised for real, with no
 *     Electron and no browser.
 */
import {
  contrastFloor,
  contrastProbeLine,
  contrastRatio,
  designContrastProbeSource,
  flattenOver,
  parseColour,
  readContrast,
  relativeLuminance,
} from "../core/research/design-contrast";

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail}]`}`);
}
function near(actual: number, expected: number, tolerance = 0.01): boolean {
  return Math.abs(actual - expected) <= tolerance;
}

const WHITE = { r: 255, g: 255, b: 255, a: 1 };
const BLACK = { r: 0, g: 0, b: 0, a: 1 };
/** #767676 on white is the classic 4.54:1 AA boundary pair. */
const GREY_767676 = { r: 0x76, g: 0x76, b: 0x76, a: 1 };
/** #7777ff on white measures 3.58:1 (clear of 3:1, short of 4.5:1). */
const BLUE_7777FF = { r: 0x77, g: 0x77, b: 0xff, a: 1 };
/** #999999 on white measures 2.85:1 — below every floor. */
const GREY_999999 = { r: 0x99, g: 0x99, b: 0x99, a: 1 };

function mathProof(): void {
  check(
    "parseColour reads rgb / rgba / slash-alpha / percentage alpha",
    JSON.stringify(parseColour("rgb(1, 2, 3)")) === JSON.stringify({ r: 1, g: 2, b: 3, a: 1 }) &&
      parseColour("rgba(1, 2, 3, 0.5)")?.a === 0.5 &&
      parseColour("rgb(1 2 3 / 0.25)")?.a === 0.25 &&
      parseColour("rgba(1, 2, 3, 50%)")?.a === 0.5 &&
      parseColour("not-a-colour") === null,
    JSON.stringify({
      rgb: parseColour("rgb(1, 2, 3)"),
      slash: parseColour("rgb(1 2 3 / 0.25)"),
      pct: parseColour("rgba(1, 2, 3, 50%)"),
    }),
  );
  check(
    "relative luminance of black is 0 and of white is 1",
    near(relativeLuminance(BLACK), 0) && near(relativeLuminance(WHITE), 1),
    JSON.stringify({ black: relativeLuminance(BLACK), white: relativeLuminance(WHITE) }),
  );
  check(
    "contrast ratio matches the published WCAG values",
    near(contrastRatio(BLACK, WHITE), 21) &&
      near(contrastRatio(BLACK, BLACK), 1) &&
      // The classic AA boundary pair: #767676 on white is 4.54:1.
      near(contrastRatio(GREY_767676, WHITE), 4.54, 0.02) &&
      // #7777ff on white is 3.58:1 — clear of the large-text floor, short of the body floor.
      near(contrastRatio(BLUE_7777FF, WHITE), 3.58, 0.02) &&
      // #999999 on white is 2.85:1 — below every floor.
      near(contrastRatio(GREY_999999, WHITE), 2.85, 0.02),
    JSON.stringify({
      blackWhite: contrastRatio(BLACK, WHITE),
      greyWhite: contrastRatio(GREY_767676, WHITE),
      blueWhite: contrastRatio(BLUE_7777FF, WHITE),
      grey999: contrastRatio(GREY_999999, WHITE),
    }),
  );
  check(
    "the ratio is order-independent",
    near(contrastRatio(WHITE, BLACK), contrastRatio(BLACK, WHITE)),
    `${contrastRatio(WHITE, BLACK)} vs ${contrastRatio(BLACK, WHITE)}`,
  );
  check(
    "flattenOver composites a translucent layer onto what is underneath",
    // 50% black over white is mid-grey, not black and not white.
    near(flattenOver({ r: 0, g: 0, b: 0, a: 0.5 }, WHITE).r, 127.5, 0.6) &&
      // Fully opaque top replaces the base entirely.
      flattenOver(BLACK, WHITE).r === 0,
    JSON.stringify({
      half: flattenOver({ r: 0, g: 0, b: 0, a: 0.5 }, WHITE),
      opaque: flattenOver(BLACK, WHITE),
    }),
  );
  check(
    "the floor is 4.5:1 for body text and 3:1 for large text",
    contrastFloor(16, 400) === 4.5 &&
      contrastFloor(23, 400) === 4.5 &&
      // >=24px is large regardless of weight.
      contrastFloor(24, 400) === 3 &&
      // >=18.66px counts as large only when bold.
      contrastFloor(19, 400) === 4.5 &&
      contrastFloor(19, 700) === 3,
    JSON.stringify({
      body: contrastFloor(16, 400),
      px23: contrastFloor(23, 400),
      px24: contrastFloor(24, 400),
      px19regular: contrastFloor(19, 400),
      px19bold: contrastFloor(19, 700),
    }),
  );
}

function thresholdProof(): void {
  // #767676 on white is 4.54:1 — it clears the body floor and also the large floor.
  const bodyPass = readContrast({
    color: "rgb(118, 118, 118)",
    background: WHITE,
    fontSizePx: 16,
    fontWeight: 400,
  });
  check(
    "a 4.54:1 grey is reported as PASSING body text",
    !!bodyPass && bodyPass.verdict === "PASSES" && near(bodyPass.ratio, 4.54, 0.02) && bodyPass.floor === 4.5,
    JSON.stringify(bodyPass),
  );
  // #999999 on white is 2.85:1 — it fails body text and the large-text floor alike.
  const bodyFail = readContrast({
    color: "rgb(153, 153, 153)",
    background: WHITE,
    fontSizePx: 16,
    fontWeight: 400,
  });
  check(
    "a 2.85:1 colour is reported as FAILING body text",
    !!bodyFail && bodyFail.verdict === "FAILS" && near(bodyFail.ratio, 2.85, 0.02),
    JSON.stringify(bodyFail),
  );
  check(
    "a 3.58:1 colour fails body text and passes as large text — the same pair, two floors",
    (() => {
      const asBody = readContrast({ color: "rgb(119, 119, 255)", background: WHITE, fontSizePx: 16, fontWeight: 400 });
      const asLarge = readContrast({ color: "rgb(119, 119, 255)", background: WHITE, fontSizePx: 32, fontWeight: 400 });
      return (
        !!asBody && !!asLarge &&
        near(asBody.ratio, asLarge.ratio, 0.001) &&
        asBody.verdict === "FAILS" &&
        asLarge.verdict === "PASSES"
      );
    })(),
    JSON.stringify({
      body: readContrast({ color: "rgb(119, 119, 255)", background: WHITE, fontSizePx: 16, fontWeight: 400 }),
      large: readContrast({ color: "rgb(119, 119, 255)", background: WHITE, fontSizePx: 32, fontWeight: 400 }),
    }),
  );
  check(
    "a translucent text colour is flattened onto its background before scoring",
    // 50% black over white reads as mid-grey (~3.9:1), never as black-on-white (21:1).
    (() => {
      const reading = readContrast({
        color: "rgba(0, 0, 0, 0.5)",
        background: WHITE,
        fontSizePx: 16,
        fontWeight: 400,
      });
      return !!reading && reading.ratio < 4.5 && reading.ratio > 3.5;
    })(),
    JSON.stringify(
      readContrast({ color: "rgba(0, 0, 0, 0.5)", background: WHITE, fontSizePx: 16, fontWeight: 400 }),
    ),
  );
  check(
    "an effectively invisible text colour is not scored at all",
    readContrast({ color: "rgba(0,0,0,0)", background: WHITE, fontSizePx: 16, fontWeight: 400 }) === null,
    "expected null",
  );
  check(
    "the probe line states the ratio, the floor, the size and the verdict",
    (() => {
      const reading = readContrast({
        color: "rgb(118, 118, 118)",
        background: WHITE,
        fontSizePx: 16,
        fontWeight: 400,
      });
      if (!reading) return false;
      const line = contrastProbeLine("body", reading, 16);
      return /^body contrast: 4\.5\d:1 \(needs 4\.5:1 for body text at 16px; PASSES\)$/.test(line);
    })(),
    (() => {
      const reading = readContrast({
        color: "rgb(118, 118, 118)",
        background: WHITE,
        fontSizePx: 16,
        fontWeight: 400,
      });
      return reading ? contrastProbeLine("body", reading, 16) : "(null)";
    })(),
  );
}

/** The smallest fake page that satisfies the injected script's DOM usage. */
function runInjectedProbe(input: {
  colour: string;
  fontWeight?: string;
  fontSize?: string;
  /** Backgrounds from the element up to the root. */
  backgrounds: string[];
  documentBackground: string;
  text?: string;
}): { lines: string[]; errors: string[] } {
  type FakeEl = { parentElement: FakeEl | null; textContent: string | null } | null;
  const styleFor = (el: FakeEl): Record<string, string> | null => {
    if (!el) return null;
    return (el as unknown as { __style: Record<string, string> }).__style;
  };
  const chain: FakeEl[] = [];
  let parent: FakeEl = null;
  for (let i = input.backgrounds.length - 1; i >= 0; i -= 1) {
    const el = {
      parentElement: parent,
      textContent: input.text ?? "Some readable text",
      __style: {
        backgroundColor: input.backgrounds[i],
        color: i === 0 ? input.colour : "rgb(0, 0, 0)",
        fontSize: i === 0 ? (input.fontSize ?? "16px") : "16px",
        fontWeight: i === 0 ? (input.fontWeight ?? "400") : "400",
      },
    } as unknown as FakeEl;
    parent = el;
    chain.unshift(el);
  }
  const leaf = chain[0] ?? null;
  const documentRoot = {
    parentElement: null,
    textContent: null,
    __style: { backgroundColor: input.documentBackground, color: "rgb(0, 0, 0)", fontSize: "16px", fontWeight: "400" },
  } as unknown as FakeEl;

  const lines: string[] = [];
  const errors: string[] = [];
  const push = (label: string, value: string): void => {
    lines.push(`${label}: ${value}`);
  };
  const sandbox = {
    push,
    document: {
      querySelector: (selector: string): FakeEl => (selector === "body" ? leaf : null),
      documentElement: documentRoot,
    },
    getComputedStyle: (el: unknown): Record<string, string> => styleFor(el as FakeEl) ?? {},
  };
  const source = `(function(document, getComputedStyle){ ${designContrastProbeSource()} })`;
  try {
    // eslint-disable-next-line no-new-func
    const fn = new Function("push", "return " + source)(push);
    (fn as (d: unknown, g: unknown) => void)(sandbox.document, sandbox.getComputedStyle);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { lines, errors };
}

function injectedProof(): void {
  // A dark page with white body text: 21:1, must PASS. The body's own background is transparent, so
  // the walk has to reach the painted ancestor to score it at all.
  const dark = runInjectedProbe({
    colour: "rgb(255, 255, 255)",
    backgrounds: ["rgba(0, 0, 0, 0)", "rgb(17, 17, 17)"],
    documentBackground: "rgba(0, 0, 0, 0)",
  });
  check(
    "the injected script runs against a page at all (no ReferenceError)",
    dark.errors.length === 0,
    dark.errors.join(" | "),
  );
  check(
    "the painted ancestor is found through a transparent element, and white-on-#111 PASSES",
    dark.lines.length === 1 && /^body contrast: 1[5-9]\.\d\d:1.*PASSES\)$/.test(dark.lines[0]),
    JSON.stringify(dark.lines),
  );
  // A translucent page background is composited down to the white canvas.
  const translucent = runInjectedProbe({
    colour: "rgb(255, 255, 255)",
    backgrounds: ["rgba(0, 0, 0, 0.5)"],
    documentBackground: "rgba(0, 0, 0, 0)",
  });
  check(
    "a 50%-opaque painted background is flattened onto white before scoring",
    translucent.errors.length === 0 &&
      translucent.lines.length === 1 &&
      // white on 50% black over white = white on #7f7f7f ≈ 4.0:1 → FAILS body text.
      /^body contrast: [34]\.\d\d:1.*FAILS\)$/.test(translucent.lines[0]),
    JSON.stringify(translucent.lines),
  );
  const large = runInjectedProbe({
    colour: "rgb(119, 119, 255)",
    fontSize: "32px",
    backgrounds: ["rgb(255, 255, 255)"],
    documentBackground: "rgb(255, 255, 255)",
  });
  check(
    "a large-text element is scored against 3:1, not 4.5:1",
    large.errors.length === 0 && /needs 3:1 for large text at 32px; PASSES\)$/.test(large.lines[0] || ""),
    JSON.stringify(large.lines),
  );
  const empty = runInjectedProbe({
    colour: "rgb(0, 0, 0)",
    backgrounds: ["rgb(255, 255, 255)"],
    documentBackground: "rgb(255, 255, 255)",
    text: "   ",
  });
  check(
    "an element with no text is skipped rather than reported",
    empty.errors.length === 0 && empty.lines.length === 0,
    JSON.stringify(empty.lines),
  );
}

console.log("== A. the WCAG maths ==");
mathProof();
console.log("== B. thresholds and compositing ==");
thresholdProof();
console.log("== C. the injected script, run against a fake page ==");
injectedProof();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
