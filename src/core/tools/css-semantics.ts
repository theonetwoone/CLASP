// CSS SEMANTIC CORRUPTION DETECTION (local runs).
//
// FORENSICS (2026-11-25, all sessions): corrupted text is already present in the
// recorded `tool_call.arguments` — e.g. `rgba(25592260.18)` for
// `rgba(255,92,26,0.18)`, `#0a0c1` for `#0a0c12`, `radial-g(` for `radial-gradient(`,
// `transp60%` for `transparent 60%`. The bytes are balanced, so `cssStructuralError`
// cannot see them and the file is written "successfully" while the page breaks.
//
// This is the last local gate before a corrupted stylesheet lands: it checks the
// shapes corruption actually takes (truncated function names, invalid hex colours,
// malformed rgb()/rgba() argument lists, gradient stops with no colour, percentages
// glued to the next token). It is deliberately narrow to keep false positives near
// zero, and it only refuses when the rewrite does not IMPROVE an already-corrupted
// file.

export interface CssSemanticIssue {
  line: number;
  kind: string;
  detail: string;
}

const KNOWN_FUNCTIONS = new Set([
  "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color", "color-mix",
  "linear-gradient", "radial-gradient", "conic-gradient", "repeating-linear-gradient",
  "repeating-radial-gradient", "repeating-conic-gradient",
  "url", "var", "calc", "min", "max", "clamp", "env", "attr", "image-set", "cross-fade",
  "translate", "translatex", "translatey", "translatez", "translate3d",
  "scale", "scalex", "scaley", "scalez", "scale3d", "rotate", "rotatex", "rotatey", "rotatez",
  "rotate3d", "skew", "skewx", "skewy", "matrix", "matrix3d", "perspective",
  "blur", "brightness", "contrast", "drop-shadow", "grayscale", "hue-rotate", "invert",
  "opacity", "saturate", "sepia",
  "cubic-bezier", "steps", "minmax", "repeat", "fit-content", "circle", "ellipse", "inset",
  "polygon", "path", "rect", "xywh", "shape", "anchor", "anchor-size", "light-dark",
  "counter", "counters", "format", "local", "paint", "linear", "radial", "conic",
]);

const SELECTOR_FUNCTIONS = new Set([
  "nth-child", "nth-last-child", "nth-of-type", "nth-last-of-type", "nth-col", "nth-last-col",
  "not", "is", "where", "has", "lang", "dir", "host", "host-context", "slotted", "part",
  "state", "cue", "cue-region", "heading", "active-view-transition-type", "scrollable",
  "selector", "matches", "any", "current", "past", "future", "global", "local",
]);

const ALLOWED_PROPERTY_PREFIXES = [
  "--", "-webkit-", "-moz-", "-ms-", "-o-",
];

/** Common property names + patterns; only used to flag clearly truncated names. */
const KNOWN_PROPERTIES = new Set([
  "accent-color", "align-content", "align-items", "align-self", "all", "animation",
  "animation-delay", "animation-direction", "animation-duration", "animation-fill-mode",
  "animation-iteration-count", "animation-name", "animation-play-state", "animation-timing-function",
  "aspect-ratio", "backdrop-filter", "backface-visibility", "background", "background-attachment",
  "background-blend-mode", "background-clip", "background-color", "background-image",
  "background-origin", "background-position", "background-repeat", "background-size",
  "block-size", "border", "border-block", "border-bottom", "border-bottom-color",
  "border-bottom-left-radius", "border-bottom-right-radius", "border-bottom-style",
  "border-bottom-width", "border-collapse", "border-color", "border-image", "border-inline",
  "border-left", "border-left-color", "border-left-style", "border-left-width", "border-radius",
  "border-right", "border-right-color", "border-right-style", "border-right-width",
  "border-spacing", "border-style", "border-top", "border-top-color", "border-top-left-radius",
  "border-top-right-radius", "border-top-style", "border-top-width", "border-width", "bottom",
  "box-shadow", "box-sizing", "break-after", "break-before", "break-inside", "caret-color",
  "clear", "clip-path", "color", "color-scheme", "column-count", "column-gap", "column-rule",
  "column-span", "column-width", "columns", "contain", "container", "container-name",
  "container-type", "content", "content-visibility", "counter-increment", "counter-reset",
  "cursor", "direction", "display", "filter", "flex", "flex-basis", "flex-direction",
  "flex-flow", "flex-grow", "flex-shrink", "flex-wrap", "float", "font", "font-family",
  "font-feature-settings", "font-size", "font-style", "font-variant", "font-weight", "gap",
  "grid", "grid-area", "grid-auto-columns", "grid-auto-flow", "grid-auto-rows", "grid-column",
  "grid-column-end", "grid-column-start", "grid-row", "grid-row-end", "grid-row-start",
  "grid-template", "grid-template-areas", "grid-template-columns", "grid-template-rows",
  "height", "hyphens", "inline-size", "inset", "inset-block", "inset-inline", "isolation",
  "justify-content", "justify-items", "justify-self", "left", "letter-spacing", "line-height",
  "list-style", "list-style-image", "list-style-position", "list-style-type", "margin",
  "margin-block", "margin-bottom", "margin-inline", "margin-left", "margin-right",
  "margin-top", "mask", "mask-image", "max-block-size", "max-height", "max-inline-size",
  "max-width", "min-block-size", "min-height", "min-inline-size", "min-width", "mix-blend-mode",
  "object-fit", "object-position", "opacity", "order", "outline", "outline-offset",
  "overflow", "overflow-x", "overflow-y", "padding", "padding-block", "padding-bottom",
  "padding-inline", "padding-left", "padding-right", "padding-top", "perspective",
  "perspective-origin", "place-content", "place-items", "place-self", "pointer-events",
  "position", "resize", "right", "rotate", "scale", "scroll-behavior", "scroll-margin",
  "scroll-padding", "scroll-snap-align", "scroll-snap-type", "scroll-timeline", "shape-rendering",
  "text-align", "text-align-last", "text-decoration", "text-decoration-color",
  "text-decoration-line", "text-decoration-style", "text-indent", "text-overflow",
  "text-rendering", "text-shadow", "text-transform", "text-wrap", "top", "touch-action",
  "transform", "transform-origin", "transform-style", "transition", "transition-delay",
  "transition-duration", "transition-property", "transition-timing-function", "translate",
  "user-select", "vertical-align", "visibility", "white-space", "width", "will-change",
  "word-break", "word-spacing", "word-wrap", "writing-mode", "z-index", "zoom",
]);

/** Colour-ish token: hex, rgb()/hsl() family, var(), currentcolor, transparent, or a named colour. */
const COLOR_TOKEN =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\s*\(|\bvar\s*\(|\b(?:transparent|currentcolor|inherit|initial|unset|revert|canvas|canvastext)\b/i;

const NAMED_COLORS =
  /^(?:aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen)$/i;

function stripCommentsAndStrings(line: string): string {
  return line
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

function splitTopLevel(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

export function cssSemanticIssues(content: string): CssSemanticIssue[] {
  const issues: CssSemanticIssue[] = [];
  const lines = String(content || "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const line = stripCommentsAndStrings(raw);
    const lineNo = index + 1;
    const atRule = /^\s*@/.test(line);
    // Value checks only inspect what follows a `{` on a one-line declaration or the
    // whole line otherwise, so selector prefixes (`.card:nth-child(2) {`) are never
    // mistaken for values.
    const valuePart = line.includes("{") ? line.slice(line.indexOf("{") + 1) : line;
    const declarationish = valuePart.includes(":") || valuePart.includes(";") || valuePart.includes("(");
    // 1. Invalid hex colours (#0a0c1 has no 3/4/6/8 digits).
    if (!atRule && declarationish) {
      for (const match of valuePart.matchAll(/#([0-9a-zA-Z]+)/g)) {
        const digits = match[1];
        const validLength = [3, 4, 6, 8].includes(digits.length);
        const validHex = /^[0-9a-f]+$/i.test(digits);
        if (!validLength || !validHex) {
          issues.push({ line: lineNo, kind: "invalid-colour", detail: `#${digits} is not a valid hex colour (3/4/6/8 hex digits)` });
        }
      }
    }
    // 2. Truncated / unknown function names: `radial-g(`, `svar(`, `transp(`.
    if (!atRule) {
      for (const match of valuePart.matchAll(/([a-zA-Z][a-zA-Z0-9-]*)\(/g)) {
        const fn = match[1].toLowerCase();
        if (KNOWN_FUNCTIONS.has(fn) || SELECTOR_FUNCTIONS.has(fn)) continue;
        if (fn.startsWith("--")) continue;
        issues.push({ line: lineNo, kind: "unknown-function", detail: `unknown function ${match[1]}( — likely a truncated CSS function name` });
      }
    }
    // 3. rgb()/rgba()/hsl() argument count (corruption drops the commas/spaces).
    for (const match of valuePart.matchAll(/\b(rgba?|hsla?)\s*\(([^)]*)\)/gi)) {
      const fn = match[1].toLowerCase();
      const inner = match[2];
      const args = splitTopLevel(inner);
      // Modern space syntax (`rgb(255 92 26 / 0.18)`) has no commas; count its
      // components so a legitimate declaration is never flagged.
      const spaceTokens = inner.split("/")[0].trim().split(/\s+/).filter(Boolean);
      const validComma = args.length === 3 || args.length === 4;
      const validSpace = args.length === 1 && (spaceTokens.length === 3 || spaceTokens.length === 4);
      if (!validComma && !validSpace) {
        issues.push({
          line: lineNo,
          kind: "colour-arguments",
          detail: `${fn}() has ${args.length} argument group(s); 3 or 4 are required (missing commas/spaces?) — ${match[0].slice(0, 80)}`,
        });
      }
    }
    // 4. Percentage glued to a following token: `at75%70%`, `transp60%`.
    if (declarationish && /\d%[a-zA-Z0-9.%-]|at\d|%\d{2,}/.test(valuePart)) {
      issues.push({ line: lineNo, kind: "mangled-percent", detail: "a percentage is glued to the next token (missing space or truncated word)" });
    }
    // 5. Gradient stops that carry no colour: corruption drops the colour token.
    //    The FIRST top-level segment may be a direction/position/interpolation clause
    //    (`180deg`, `to right`, `at 50% 50%`, `ellipse closest-side`, `from 45deg`,
    //    `in oklab`), which has no colour and is valid CSS — skip it.
    for (const match of valuePart.matchAll(/\b((?:repeating-)?(?:linear|radial|conic)-gradient)\s*\(([^;{}]*)\)/gi)) {
      const segments = splitTopLevel(match[2]);
      const direction = /^(?:from\b|to\b|at\b|in\b|circle\b|ellipse\b|closest-side\b|closest-corner\b|farthest-side\b|farthest-corner\b|cover\b|contain\b|-?\d*\.?\d+(?:deg|turn|rad|grad|%|px|em|rem|vw|vh|ch|ex|fr)?\b)/i;
      const candidates = direction.test(segments[0] || "") ? segments.slice(1) : segments;
      for (const stop of candidates) {
        if (COLOR_TOKEN.test(stop)) continue;
        const named = NAMED_COLORS.test(stop.replace(/[\d.%]+.*$/, "").trim());
        if (named) continue;
        // A bare position token (e.g. `0 1px`) is a legal stop position for the
        // previous colour; only flag a segment that contains a word-like token with
        // no colour and no pure length.
        const tokens = splitTopLevel(stop);
        const isPurePosition = tokens.length === 1 && /^-?\d*\.?\d+(?:%|px|em|rem|vw|vh|deg|turn|rad|grad)?$/.test(tokens[0].trim());
        if (!isPurePosition) {
          issues.push({ line: lineNo, kind: "gradient-stop", detail: `gradient stop has no colour: "${stop.slice(0, 60)}"` });
        }
      }
    }
    // 6. Unknown property names are deliberately NOT reported: CSS gains properties
    // constantly and a false positive here would block legitimate local edits. The
    // value-level checks above catch the measured corruption (`svar(`, `radial-g(` etc.).
  }
  return issues;
}
