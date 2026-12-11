// Polymorphic B2/B3 schemas by source type (paper Phase 6).
// Compilers: skill, concept, narrative, formal/exact.

export type SourceSchema =
  | "skill"
  | "concept"
  | "narrative"
  | "formal"
  | "argument"
  | "causal"
  | "procedure"
  | "research";

export type B2Shape =
  | "procedure"
  | "causal"
  | "narrative"
  | "argument"
  | "formal";

export interface PolymorphicB2 {
  shape: B2Shape;
  /** Rendered enact / story moves / proof steps — also mirrored into procedure. */
  body: string;
  /** Skill: needs body practice (bike limit). */
  embodimentRequired?: boolean;
  steps?: string[];
  causalLinks?: Array<{ from: string; to: string; because?: string }>;
  beats?: Array<{ name: string; what: string }>;
  claims?: Array<{ claim: string; warrant?: string }>;
  formalSteps?: string[];
  /**
   * Reconstructability honesty — what the source teaches vs what remains unknown.
   * Do not invent endpoints; register gaps explicitly.
   */
  calibration?: {
    source_supported?: string[];
    unresolved?: string[];
  };
  /** Ambiguities the source leaves open (e.g. oil listed but unused in steps). */
  uncertainty?: string[];
  /** Non-source interpretations explicitly tagged as inference. */
  inferences?: Array<{ claim: string; because?: string }>;
}

export interface PolymorphicB3 {
  /** Calibration body: boundaries, variants, failures, closure, or lived outcome. */
  body: string;
  boundaries?: string[];
  variants?: string[];
  failureModes?: string[];
  counterexamples?: string[];
  terminalConditions?: string[];
  sourceSupported?: string[];
  unresolved?: string[];
  epistemicTags?: Array<{ claim: string; status: "observed" | "inferred" | "uncertain" | "conflicted" | "lived" }>;
  spoilComplete?: boolean;
  recovery?: string;
}

export function inferSourceSchema(kind: string, hint?: string): SourceSchema {
  const h = `${kind} ${hint || ""}`.toLowerCase();
  if (/\b(research|citation|web source|docs)\b/.test(h)) return "research";
  if (/\b(story|narrative|book|novel|plot)\b/.test(h) || kind === "experience") {
    return "narrative";
  }
  if (/\b(formula|theorem|proof|exact|math|formal)\b/.test(h)) return "formal";
  if (kind === "skill" || /\b(how to|procedure|steps)\b/.test(h)) return "skill";
  if (kind === "concept" || /\b(definition|concept|idea)\b/.test(h)) return "concept";
  if (/\b(argument|claim|warrant)\b/.test(h)) return "argument";
  if (/\b(because|cause|effect)\b/.test(h)) return "causal";
  return "procedure";
}

export function shapeForSchema(schema: SourceSchema): B2Shape {
  switch (schema) {
    case "skill":
    case "research":
    case "procedure":
      return "procedure";
    case "concept":
      return "causal";
    case "narrative":
      return "narrative";
    case "formal":
      return "formal";
    case "argument":
      return "argument";
    case "causal":
      return "causal";
    default:
      return "procedure";
  }
}

/** True when a step is numeric padding (model emitted 2.7 / 3.4 as array numbers). */
export function isPaddingStep(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return true;
  if (/^\d+(\.\d+)?$/.test(t)) return true;
  // Bare numerals after strip, or tiny non-verbal stubs.
  if (t.length < 8 && !/[a-zA-ZÀ-ÿ]{3,}/.test(t)) return true;
  return false;
}

/**
 * Coerce a model-emitted step/beat cell into real text.
 * `String({text:"…"})` → "[object Object]" — that must never land in Enact.
 */
export function coerceStepText(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw === "string") return raw.trim();
  // Bare numbers become padding ("2.7") — rejected in coerceStepList.
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw).trim();
  if (typeof raw !== "object") return "";
  const o = raw as Record<string, unknown>;
  for (const key of [
    "text",
    "step",
    "action",
    "do",
    "what",
    "body",
    "content",
    "instruction",
    "description",
    "value",
  ]) {
    const v = o[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  if (typeof o.name === "string" && typeof o.what === "string") {
    const n = o.name.trim();
    const w = o.what.trim();
    if (n && w) return `${n}: ${w}`;
    if (w) return w;
  }
  // Last resort: join stringy leaf values (never rely on Object.prototype.toString).
  const parts: string[] = [];
  for (const v of Object.values(o)) {
    if (typeof v === "string" && v.trim()) parts.push(v.trim());
  }
  return parts.join(" — ").trim();
}

/** True when Enact / step text was destroyed by object→string coercion. */
export function isCorruptEnactText(text: string): boolean {
  const t = String(text ?? "");
  if (!t.trim()) return false;
  if (/\[object Object\]/i.test(t)) return true;
  if (/^\s*\d+\.\s*\[object Object\]/im.test(t)) return true;
  return false;
}

function coerceStepList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps = raw
    // Drop bare numbers/bools before stringifying (2.7 → padding).
    .filter((x) => typeof x !== "number" && typeof x !== "boolean")
    .map(coerceStepText)
    .map((s) => s.replace(/^(?:\d+[.)]\s*)+/, "").trim())
    .filter((s) => s.length > 0 && !isCorruptEnactText(s) && !isPaddingStep(s));
  return steps.length ? steps : undefined;
}

/** Compile a typed B2 body into flat Enact text (storage compat). */
export function flattenB2(b2: PolymorphicB2): string {
  const parts: string[] = [];
  if (b2.body?.trim() && !isCorruptEnactText(b2.body)) {
    parts.push(b2.body.trim());
  } else if (b2.steps?.length) {
    const steps = b2.steps.filter((s) => s && !isCorruptEnactText(s));
    if (steps.length) parts.push(steps.map((s, i) => `${i + 1}. ${s}`).join("\n"));
  } else if (b2.beats?.length) {
    parts.push(
      b2.beats
        .filter((b) => b.what && !isCorruptEnactText(b.what))
        .map((b) => `${b.name}: ${b.what}`)
        .join("\n"),
    );
  } else if (b2.causalLinks?.length) {
    parts.push(
      b2.causalLinks
        .map((c) => `${c.from} → ${c.to}${c.because ? ` because ${c.because}` : ""}`)
        .join("\n"),
    );
  } else if (b2.claims?.length) {
    parts.push(
      b2.claims
        .map((c) => `${c.claim}${c.warrant ? ` (warrant: ${c.warrant})` : ""}`)
        .join("\n"),
    );
  } else if (b2.formalSteps?.length) {
    const steps = b2.formalSteps.filter((s) => s && !isCorruptEnactText(s));
    if (steps.length) parts.push(steps.join("\n"));
  }

  const cal = b2.calibration;
  if (cal && ((cal.source_supported?.length ?? 0) > 0 || (cal.unresolved?.length ?? 0) > 0)) {
    const block = ["calibration:"];
    if (cal.source_supported?.length) {
      block.push("  source_supported:");
      for (const s of cal.source_supported.slice(0, 24)) block.push(`    - ${s}`);
    }
    if (cal.unresolved?.length) {
      block.push("  unresolved:");
      for (const s of cal.unresolved.slice(0, 24)) block.push(`    - ${s}`);
    }
    parts.push(block.join("\n"));
  }
  if (b2.uncertainty?.length) {
    parts.push(
      ["uncertainty:", ...b2.uncertainty.slice(0, 16).map((u) => `  - ${u}`)].join("\n"),
    );
  }
  if (b2.inferences?.length) {
    parts.push(
      [
        "inferences:",
        ...b2.inferences
          .slice(0, 16)
          .map((inf) => `  - ${inf.claim}${inf.because ? ` (because: ${inf.because})` : ""}`),
      ].join("\n"),
    );
  }
  return parts.filter(Boolean).join("\n\n");
}

export function flattenB3(b3: PolymorphicB3): string {
  const parts = [b3.body?.trim()].filter(Boolean) as string[];
  const add = (label: string, values?: string[]): void => {
    if (!values?.length) return;
    parts.push(`${label}:\n${values.map((value) => `- ${value}`).join("\n")}`);
  };
  add("boundaries", b3.boundaries);
  add("variants", b3.variants);
  add("failure_modes", b3.failureModes);
  add("counterexamples", b3.counterexamples);
  add("terminal_conditions", b3.terminalConditions);
  add("source_supported", b3.sourceSupported);
  add("unresolved", b3.unresolved);
  if (b3.epistemicTags?.length) {
    parts.push(
      `epistemic_tags:\n${b3.epistemicTags
        .map((entry) => `- [${entry.status}] ${entry.claim}`)
        .join("\n")}`,
    );
  }
  if (b3.recovery) parts.push(`recovery: ${b3.recovery}`);
  if (b3.spoilComplete) parts.push("closure: spoil-complete");
  return parts.join("\n\n");
}

export function normalizeB2(raw: unknown): PolymorphicB2 | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const shape = String(o.shape ?? "procedure") as B2Shape;
  let body = String(o.body ?? "").trim();
  if (isCorruptEnactText(body)) body = "";
  const b2: PolymorphicB2 = {
    shape: (["procedure", "causal", "narrative", "argument", "formal"] as B2Shape[]).includes(
      shape,
    )
      ? shape
      : "procedure",
    body,
    embodimentRequired: o.embodimentRequired === true,
  };
  const fromSteps = coerceStepList(o.steps);
  // Models / ingest often emit { procedure: string[] } or [{text|action|what}] instead of { steps }.
  const fromProcedureArr = !fromSteps ? coerceStepList(o.procedure) : undefined;
  if (fromSteps) b2.steps = fromSteps;
  else if (fromProcedureArr) b2.steps = fromProcedureArr;
  else if (typeof o.procedure === "string" && o.procedure.trim() && !body) {
    const p = o.procedure.trim();
    if (!isCorruptEnactText(p)) b2.body = p;
  }
  if (isCorruptEnactText(b2.body)) b2.body = "";
  // Also accept { steps: ... } already handled; keep beats/etc.
  if (Array.isArray(o.beats)) {
    b2.beats = o.beats
      .map((x) => {
        if (typeof x === "string") {
          const what = coerceStepText(x);
          return what ? { name: "Beat", what } : null;
        }
        if (!x || typeof x !== "object") return null;
        const rec = x as Record<string, unknown>;
        const name = coerceStepText(rec.name) || "Beat";
        const what =
          coerceStepText(rec.what) ||
          coerceStepText(rec.text) ||
          coerceStepText(rec.body) ||
          coerceStepText(rec);
        if (!what || isCorruptEnactText(what)) return null;
        return { name, what };
      })
      .filter((x): x is { name: string; what: string } => !!x);
    if (!b2.beats.length) delete b2.beats;
  }
  if (Array.isArray(o.causalLinks)) {
    b2.causalLinks = o.causalLinks
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      .map((x) => ({
        from: coerceStepText(x.from),
        to: coerceStepText(x.to),
        because: x.because != null ? coerceStepText(x.because) : undefined,
      }))
      .filter((x) => x.from && x.to);
    if (!b2.causalLinks.length) delete b2.causalLinks;
  }
  if (Array.isArray(o.claims)) {
    b2.claims = o.claims
      .map((x) => {
        if (typeof x === "string") {
          const claim = coerceStepText(x);
          return claim ? { claim } : null;
        }
        if (!x || typeof x !== "object") return null;
        const rec = x as Record<string, unknown>;
        const claim =
          coerceStepText(rec.claim) ||
          coerceStepText(rec.text) ||
          coerceStepText(rec);
        if (!claim || isCorruptEnactText(claim)) return null;
        const warrant =
          rec.warrant != null ? coerceStepText(rec.warrant) : undefined;
        return { claim, warrant: warrant || undefined };
      })
      .filter((x): x is { claim: string; warrant?: string } => !!x);
    if (!b2.claims.length) delete b2.claims;
  }
  const formal = coerceStepList(o.formalSteps);
  if (formal) b2.formalSteps = formal;

  if (o.calibration && typeof o.calibration === "object") {
    const c = o.calibration as Record<string, unknown>;
    const source_supported = Array.isArray(c.source_supported)
      ? c.source_supported.map((x) => coerceStepText(x)).filter(Boolean)
      : undefined;
    const unresolved = Array.isArray(c.unresolved)
      ? c.unresolved.map((x) => coerceStepText(x)).filter(Boolean)
      : undefined;
    if ((source_supported?.length ?? 0) > 0 || (unresolved?.length ?? 0) > 0) {
      b2.calibration = {
        ...(source_supported?.length ? { source_supported } : {}),
        ...(unresolved?.length ? { unresolved } : {}),
      };
    }
  }
  if (Array.isArray(o.uncertainty)) {
    const u = o.uncertainty.map((x) => coerceStepText(x)).filter(Boolean);
    if (u.length) b2.uncertainty = u;
  }
  if (Array.isArray(o.inferences)) {
    const inf = o.inferences
      .map((x) => {
        if (typeof x === "string") {
          const claim = coerceStepText(x);
          return claim ? { claim } : null;
        }
        if (!x || typeof x !== "object") return null;
        const rec = x as Record<string, unknown>;
        const claim = coerceStepText(rec.claim) || coerceStepText(rec.text);
        if (!claim) return null;
        const because = rec.because != null ? coerceStepText(rec.because) : undefined;
        return { claim, ...(because ? { because } : {}) };
      })
      .filter((x): x is { claim: string; because?: string } => !!x);
    if (inf.length) b2.inferences = inf;
  }

  if (!flattenB2(b2)) return undefined;
  return b2;
}

export function normalizeB3(raw: unknown): PolymorphicB3 | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const body = String(o.body ?? "").trim();
  const list = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const normalized = value.map(String).map((item) => item.trim()).filter(Boolean);
    return normalized.length ? normalized : undefined;
  };
  const tags = Array.isArray(o.epistemicTags)
    ? o.epistemicTags
        .map((rawTag) => {
          if (!rawTag || typeof rawTag !== "object") return null;
          const tag = rawTag as Record<string, unknown>;
          const claim = String(tag.claim || "").trim();
          const status = String(tag.status || "uncertain").toLowerCase();
          if (!claim || !["observed", "inferred", "uncertain", "conflicted", "lived"].includes(status)) return null;
          return { claim, status: status as "observed" | "inferred" | "uncertain" | "conflicted" | "lived" };
        })
        .filter((entry): entry is NonNullable<typeof entry> => !!entry)
    : undefined;
  const normalized: PolymorphicB3 = {
    body,
    boundaries: list(o.boundaries),
    variants: list(o.variants),
    failureModes: list(o.failureModes ?? o.failure_modes),
    counterexamples: list(o.counterexamples),
    terminalConditions: list(o.terminalConditions ?? o.terminal_conditions),
    sourceSupported: list(o.sourceSupported ?? o.source_supported),
    unresolved: list(o.unresolved),
    epistemicTags: tags?.length ? tags : undefined,
    spoilComplete: o.spoilComplete === true,
    recovery: typeof o.recovery === "string" ? o.recovery : undefined,
  };
  if (!flattenB3(normalized)) return undefined;
  return {
    ...normalized,
  };
}

/**
 * When a body was stored with literal "\n" escapes and no real newlines
 * (common when models JSON-stringify procedure), convert so step markers work.
 */
function unescapeLiteralNewlines(prose: string): string {
  const raw = String(prose || "");
  if (!raw.includes("\\n")) return raw;
  if (/\r?\n/.test(raw)) return raw;
  return raw.replace(/\\n/g, "\n");
}

/** Split numbered / bulleted lines into step strings. */
function splitStepLines(prose: string): string[] {
  const raw = unescapeLiteralNewlines(String(prose || "")).trim();
  if (!raw) return [];
  // Line-anchored markers (1. / 1) / 2.) — never mid-token like brightness(1.1).
  const numbered = raw
    .split(/(?:^|\n)\s*(?=\d+[.)]\s+)/)
    .map((s) => s.replace(/^\s*\d+[.)]\s*/, "").trim())
    .filter(Boolean);
  if (numbered.length >= 2) return numbered;
  // Inline "1. … 2. …" — period form only (")" would shred brightness(1.1)).
  const inline = raw
    .split(/(?<=(?:^|[\s;]))(?<![0-9.])(?=\d+\.\s+)/)
    .map((s) => s.replace(/^\s*\d+\.\s*/, "").trim())
    .filter(Boolean);
  if (inline.length >= 2) return inline;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:\d+[.)]\s*|[-*•]\s+)/, "").trim())
    .filter(Boolean);
  if (lines.length >= 2) return lines;
  // No real step markers — keep the body intact (do not shred code at ". ").
  return [raw];
}

/** Parse "Act I: …" / "Beat — …" style narrative lines into beats. */
function splitBeats(prose: string): Array<{ name: string; what: string }> {
  const beats: Array<{ name: string; what: string }> = [];
  for (const line of String(prose || "").split(/\r?\n/)) {
    const m = line.trim().match(/^([^:—\-]{1,40})\s*[:—\-]\s*(.+)$/);
    if (m) {
      beats.push({ name: m[1].trim(), what: m[2].trim() });
      continue;
    }
  }
  if (beats.length >= 2) return beats;
  const steps = splitStepLines(prose);
  if (steps.length >= 2) {
    return steps.map((s, i) => ({ name: `Beat ${i + 1}`, what: s }));
  }
  return prose.trim() ? [{ name: "Arc", what: prose.trim() }] : [];
}

/**
 * Compile flat Enact prose up into typed B2 (default write path when model
 * only sent procedure string). Flat procedure remains the compat mirror.
 */
export function compileB2FromProse(
  procedure: string,
  schema: SourceSchema,
  opts: { embodimentRequired?: boolean } = {},
): PolymorphicB2 | undefined {
  const prose = unescapeLiteralNewlines(String(procedure || "")).trim();
  if (!prose) return undefined;
  const shape = shapeForSchema(schema);
  const b2: PolymorphicB2 = {
    shape,
    body: prose,
    embodimentRequired: opts.embodimentRequired === true || undefined,
  };
  if (shape === "narrative") {
    b2.beats = splitBeats(prose);
  } else if (shape === "formal") {
    b2.formalSteps = splitStepLines(prose);
  } else if (shape === "argument") {
    b2.claims = splitStepLines(prose).map((c) => ({ claim: c }));
  } else if (shape === "causal") {
    const links = prose
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const m = l.match(/^(.+?)\s*→\s*(.+?)(?:\s+because\s+(.+))?$/i);
        if (!m) return null;
        return {
          from: m[1].trim(),
          to: m[2].trim(),
          ...(m[3]?.trim() ? { because: m[3].trim() } : {}),
        };
      })
      .filter((x): x is { from: string; to: string; because?: string } => !!x);
    if (links.length) b2.causalLinks = links;
    else b2.steps = splitStepLines(prose);
  } else {
    b2.steps = splitStepLines(prose);
  }
  return normalizeB2(b2);
}

/** Compile legacy flat calibration/experience prose into typed B3. */
export function compileB3FromProse(
  experience: string,
  opts: { spoilComplete?: boolean } = {},
): PolymorphicB3 | undefined {
  const body = String(experience || "").trim();
  if (!body) return undefined;
  const recoveryMatch = body.match(/\bRecovery:\s*(.+)$/im);
  return normalizeB3({
    body: recoveryMatch ? body.replace(/\bRecovery:\s*.+$/im, "").trim() : body,
    recovery: recoveryMatch?.[1]?.trim(),
    spoilComplete: opts.spoilComplete === true,
  });
}

/** True when B2 carries structured shape payload (not body-only blob). */
export function b2HasStructuredPayload(b2: PolymorphicB2 | undefined): boolean {
  if (!b2) return false;
  if (b2.steps && b2.steps.length >= 2) return true;
  if (b2.beats && b2.beats.length >= 2) return true;
  if (b2.formalSteps && b2.formalSteps.length >= 2) return true;
  if (b2.claims && b2.claims.length >= 1) return true;
  if (b2.causalLinks && b2.causalLinks.length >= 1) return true;
  if (
    (b2.calibration?.source_supported?.length ?? 0) +
      (b2.calibration?.unresolved?.length ?? 0) >=
    2
  ) {
    return true;
  }
  return false;
}

export function b2HasCalibration(b2: PolymorphicB2 | undefined): boolean {
  if (!b2) return false;
  return (
    (b2.calibration?.source_supported?.length ?? 0) > 0 ||
    (b2.calibration?.unresolved?.length ?? 0) > 0 ||
    (b2.uncertainty?.length ?? 0) > 0
  );
}
