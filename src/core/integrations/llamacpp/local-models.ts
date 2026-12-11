// Scan LM Studio / flat GGUF trees: publisher/model/*.gguf with optional mmproj.

import * as fs from "fs";
import * as path from "path";

export interface LocalGgufModel {
  /** Absolute path to weight GGUF (not mmproj). */
  path: string;
  /** Path relative to modelsDir (portable display). */
  relPath: string;
  filename: string;
  sizeBytes: number;
  /** Sibling multimodal projector, if present. */
  mmprojPath?: string;
  vision: boolean;
  /** Filename looks VL but no sibling mmproj — incompatible for images until fixed. */
  visionNeedsMmproj?: boolean;
  /** Total params from filename (e.g. 35 for 35B-A3B). */
  paramsB: number;
  /** Active params for MoE when detectable (e.g. 3 for A3B). */
  activeParamsB?: number;
  moe: boolean;
  quant: string;
  /** Folder label: publisher/model or filename. */
  label: string;
}

function isMmprojName(name: string): boolean {
  return /^mmproj[-_]/i.test(name) || /\bmmproj\b/i.test(name);
}

/**
 * Generic projector names carry no model identity: mmproj-F16.gguf,
 * mmproj-BF16.gguf, mmproj_f32.gguf … (DavidAU/Qwen GGUF repos ship these).
 * A generic mmproj sitting in a model folder belongs to that folder's model.
 */
function isGenericMmprojName(name: string): boolean {
  const tokens = name
    .replace(/\.gguf$/i, "")
    .toLowerCase()
    .split(/[-_.]/)
    .filter(Boolean);
  const meaningful = tokens.filter(
    (t) => t !== "mmproj" && !/^(f16|f32|bf16|q8_0|q8|8bit|16bit|32bit)$/.test(t),
  );
  return meaningful.length === 0;
}

function isWeightGguf(name: string): boolean {
  if (!/\.gguf$/i.test(name)) return false;
  if (isMmprojName(name)) return false;
  return true;
}

/**
 * Parse MoE / size from GGUF names like Qwen3.6-35B-A3B-…-IQ4_NL.gguf
 * Prefer A#B active experts over the total #B when both appear.
 */
export function parseGgufArchitecture(filename: string, sizeBytes = 0): {
  paramsB: number;
  activeParamsB?: number;
  moe: boolean;
  quant: string;
} {
  const name = String(filename || "");
  const lower = name.toLowerCase();
  const duoQwen36A3B = /qwen36[_-]35b/.test(lower);

  const quantMatch = lower.match(/(iq\d[_a-z0-9]*|q\d[_a-z0-9]*|f16|f32|bf16)/i);
  const quant = quantMatch ? quantMatch[1].toUpperCase() : "Q4_K_M";

  // Explicit MoE: 35B-A3B, 8x7B, mixtral, moe
  const aActive = lower.match(/(\d+(?:\.\d+)?)\s*b\s*[-_]?a\s*(\d+(?:\.\d+)?)\s*b\b/i);
  const xExperts = lower.match(/(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*b\b/i);
  const isMoeName = /\bmoe\b|mixtral|a\d+(?:\.\d+)?b\b/i.test(lower);

  let paramsB = 0;
  let activeParamsB: number | undefined;
  let moe = false;

  if (duoQwen36A3B) {
    // DuoNeural's official filename omits the A3B suffix even though the base
    // architecture is the 35B-total / 3B-active Qwen3.6 MoE.
    paramsB = 35;
    activeParamsB = 3;
    moe = true;
  } else if (aActive) {
    paramsB = Number(aActive[1]);
    activeParamsB = Number(aActive[2]);
    moe = true;
  } else if (xExperts) {
    const n = Number(xExperts[1]);
    const each = Number(xExperts[2]);
    paramsB = n * each;
    activeParamsB = each;
    moe = true;
  } else {
    const paramsMatch = lower.match(/(\d+(?:\.\d+)?)\s*b(?:-|_|$|\.)/i);
    paramsB = paramsMatch ? Number(paramsMatch[1]) : 0;
    moe = isMoeName;
  }

  if (!paramsB && sizeBytes > 0) {
    paramsB = Math.max(0.5, Math.round((sizeBytes / 1024 ** 3 / 0.6) * 10) / 10);
  }
  if (!paramsB) paramsB = 7;

  return { paramsB, activeParamsB, moe, quant };
}

function weightNameTokens(weightFile: string): string[] {
  return weightFile
    .replace(/\.gguf$/i, "")
    .toLowerCase()
    .split(/[-_.]/)
    .filter((t) => t.length > 2);
}

function scoreMmprojAgainstWeight(mmprojName: string, tokens: string[]): number {
  const ml = mmprojName.toLowerCase();
  let score = 0;
  for (const t of tokens) {
    if (ml.includes(t)) score += 1;
  }
  return score;
}

function findSiblingMmproj(dir: string, weightFile: string): string | undefined {
  let ents: string[] = [];
  try {
    ents = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const mmprojs = ents.filter((n) => /\.gguf$/i.test(n) && isMmprojName(n));
  if (!mmprojs.length) return undefined;
  const tokens = weightNameTokens(weightFile);
  let best = mmprojs[0];
  let bestScore = -1;
  for (const m of mmprojs) {
    const score = scoreMmprojAgainstWeight(m, tokens);
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  if (bestScore > 0) return path.join(dir, best);
  // Lone pair in the folder (LM Studio layout) — accept the only mmproj.
  const weights = ents.filter((n) => isWeightGguf(n));
  if (weights.length === 1 && mmprojs.length === 1) {
    return path.join(dir, mmprojs[0]);
  }
  // Generic projector (mmproj-F16.gguf style) in the weight's own folder —
  // it was put there for this model even when several quants share the folder.
  const generic = mmprojs.find((m) => isGenericMmprojName(m));
  if (generic) return path.join(dir, generic);
  // Multiple named projectors / no name overlap — do not invent a mismatched projector.
  return undefined;
}

/**
 * Recursively find mmproj-*.gguf under modelsDir with the best name overlap
 * vs the weight filename. Matching scores against the path relative to
 * modelsDir too, so LM Studio folders (publisher/model/mmproj-F16.gguf)
 * identify the projector even when the file name itself is generic.
 * Requires score > 0 (shared tokens) — never a random named projector.
 * Generic-named projectors (mmproj-F16.gguf style) only match via their
 * folder path; unrelated generic projectors are never attached blindly.
 */
export function findMmprojInModelsDir(
  modelsDir: string,
  weightFile: string,
  opts?: { maxDepth?: number; maxFiles?: number },
): string | undefined {
  const root = String(modelsDir || "").trim();
  if (!root || !path.isAbsolute(root)) return undefined;
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(root);
  } catch {
    return undefined;
  }
  if (!rootStat.isDirectory()) return undefined;

  const tokens = weightNameTokens(weightFile);
  if (!tokens.length) return undefined;

  const maxDepth = opts?.maxDepth ?? 5;
  const maxFiles = opts?.maxFiles ?? 800;
  let bestPath: string | undefined;
  let bestScore = 0;
  let seen = 0;

  const walk = (dir: string, depth: number) => {
    if (seen >= maxFiles || depth > maxDepth) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (seen >= maxFiles) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".")) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile() || !/\.gguf$/i.test(ent.name) || !isMmprojName(ent.name)) continue;
      seen += 1;
      // Folder names carry the model identity in publisher/model layouts.
      const rel = path.relative(root, full).split(path.sep).join("/");
      const score = scoreMmprojAgainstWeight(rel, tokens);
      if (score > bestScore) {
        bestScore = score;
        bestPath = full;
      }
    }
  };

  walk(root, 0);
  return bestScore > 0 ? bestPath : undefined;
}

/**
 * List every mmproj-*.gguf under modelsDir (recursive). The SETUP page uses
 * this so the user can always see which projectors exist, even when none of
 * them name-matches the selected weight.
 */
export function listMmprojFiles(
  modelsDir: string,
  opts?: { maxDepth?: number; maxFiles?: number },
): string[] {
  const root = String(modelsDir || "").trim();
  if (!root || !path.isAbsolute(root)) return [];
  try {
    if (!fs.statSync(root).isDirectory()) return [];
  } catch {
    return [];
  }
  const maxDepth = opts?.maxDepth ?? 5;
  const maxFiles = opts?.maxFiles ?? 800;
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (seen >= maxFiles || depth > maxDepth) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (seen >= maxFiles) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".")) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile() || !/\.gguf$/i.test(ent.name) || !isMmprojName(ent.name)) continue;
      seen += 1;
      out.push(full);
    }
  };
  walk(root, 0);
  out.sort();
  return out;
}

/**
 * Recursively list weight GGUFs under modelsDir (LM Studio: publisher/model/*.gguf).
 * Skips mmproj files as primary models; attaches sibling mmproj when present,
 * else best name-matched mmproj elsewhere under modelsDir.
 */
export function scanLocalGgufModels(
  modelsDir: string,
  opts?: { maxDepth?: number; maxFiles?: number },
): LocalGgufModel[] {
  const root = String(modelsDir || "").trim();
  if (!root || !path.isAbsolute(root)) return [];
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(root);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];

  const maxDepth = opts?.maxDepth ?? 4;
  const maxFiles = opts?.maxFiles ?? 400;
  const out: LocalGgufModel[] = [];

  const walk = (dir: string, depth: number) => {
    if (out.length >= maxFiles || depth > maxDepth) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (out.length >= maxFiles) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".")) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile() || !isWeightGguf(ent.name)) continue;
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(full).size;
      } catch {
        continue;
      }
      const arch = parseGgufArchitecture(ent.name, sizeBytes);
      const mmprojPath =
        findSiblingMmproj(dir, ent.name) ||
        findMmprojInModelsDir(root, ent.name, { maxDepth: maxDepth + 1 });
      const looksVl = filenameSuggestsExternalVision(ent.name);
      const relPath = path.relative(root, full);
      const parent = path.basename(path.dirname(full));
      const grand = path.basename(path.dirname(path.dirname(full)));
      const label =
        depth >= 2
          ? `${grand}/${parent}`
          : depth === 1
            ? parent
            : ent.name.replace(/\.gguf$/i, "");
      out.push({
        path: full,
        relPath: relPath.split(path.sep).join("/"),
        filename: ent.name,
        sizeBytes,
        mmprojPath,
        vision: !!mmprojPath,
        /** Name looks VL but projector missing — UI should warn. */
        visionNeedsMmproj: looksVl && !mmprojPath,
        paramsB: arch.paramsB,
        activeParamsB: arch.activeParamsB,
        moe: arch.moe,
        quant: arch.quant,
        label,
      });
    }
  };

  walk(root, 0);
  out.sort((a, b) => a.label.localeCompare(b.label) || a.filename.localeCompare(b.filename));
  return out;
}

export interface ResolveMmprojOptions {
  /** Explicit projector path (wins when it exists). */
  configuredMmproj?: string;
  /** User's configured models folder — searched recursively if sibling missing. */
  modelsDir?: string;
}

/**
 * Resolve mmproj for a weight:
 * 1) configured absolute path
 * 2) sibling in the weight's folder
 * 3) best name match under modelsDir (configured model library)
 */
export function resolveMmprojForModel(
  modelPath: string,
  configuredMmprojOrOpts?: string | ResolveMmprojOptions,
  maybeModelsDir?: string,
): string | undefined {
  let configuredMmproj: string | undefined;
  let modelsDir: string | undefined;
  if (configuredMmprojOrOpts && typeof configuredMmprojOrOpts === "object") {
    configuredMmproj = configuredMmprojOrOpts.configuredMmproj;
    modelsDir = configuredMmprojOrOpts.modelsDir;
  } else {
    configuredMmproj = configuredMmprojOrOpts;
    modelsDir = maybeModelsDir;
  }

  const cfg = String(configuredMmproj || "").trim();
  if (cfg && path.isAbsolute(cfg) && fs.existsSync(cfg)) return cfg;
  const abs = String(modelPath || "").trim();
  if (!abs || !fs.existsSync(abs)) return undefined;
  const sibling = findSiblingMmproj(path.dirname(abs), path.basename(abs));
  if (sibling) return sibling;
  const lib = String(modelsDir || "").trim();
  if (lib && path.isAbsolute(lib)) {
    return findMmprojInModelsDir(lib, path.basename(abs));
  }
  return undefined;
}

/**
 * Filename hints that this GGUF is a vision-language weight that normally
 * needs an external llama.cpp --mmproj projector (not baked into the weight).
 */
export function filenameSuggestsExternalVision(filename: string): boolean {
  const n = String(filename || "").toLowerCase();
  if (!n) return false;
  if (isMmprojName(n)) return false;
  return (
    /\b(llava|bakllava|moondream|internvl|minicpm[-_.]?v|pixtral|idefics)\b/.test(n) ||
    /qwen2\.5?\s*[-_.]?\s*vl|qwen[-_.]?vl|\bvl[-_.]|[-_.]vl[-_.]|[-_.]vl\d|\bvision\b|\bmultimodal\b/.test(
      n,
    )
  );
}

export type LlamaVisionKind =
  /** Sibling / configured mmproj — standard llama.cpp VL path. */
  | "external_mmproj"
  /** No VL hints and no projector — text-only. */
  | "text_only"
  /** Name looks VL but no projector found — incompatible until mmproj is added. */
  | "needs_mmproj"
  /** User disabled visionMmproj while a projector exists. */
  | "disabled";

export type LlamaVisionStatusCode =
  | "ready"
  | "missing_mmproj"
  | "disabled"
  | "text_only"
  | "no_model";

export interface LlamaVisionCapability {
  status: LlamaVisionStatusCode;
  kind: LlamaVisionKind;
  /** True when the agent may attach images (server will get --mmproj). */
  usable: boolean;
  mmprojPath?: string;
  modelPath?: string;
  filename?: string;
  /** Short SETUP / status line. */
  summary: string;
  /** Longer guidance when not ready. */
  detail: string;
}

/**
 * Assess whether the current local GGUF can do vision under llama.cpp.
 * Local VL is almost always an external mmproj (sibling or elsewhere under modelsDir).
 */
export function assessLlamaVisionCapability(opts: {
  modelPath?: string;
  mmprojPath?: string;
  modelsDir?: string;
  /** When false, do not pass --mmproj even if present. */
  visionMmproj?: boolean;
}): LlamaVisionCapability {
  const modelPath = String(opts.modelPath || "").trim();
  if (!modelPath) {
    return {
      status: "no_model",
      kind: "text_only",
      usable: false,
      summary: "No local GGUF selected",
      detail: "Pick a weight GGUF in SETUP → LOCAL MODELS. Vision needs a VL model plus mmproj.",
    };
  }
  const filename = path.basename(modelPath);
  const wantsVl = filenameSuggestsExternalVision(filename);
  const mmproj = resolveMmprojForModel(modelPath, {
    configuredMmproj: opts.mmprojPath,
    modelsDir: opts.modelsDir,
  });
  const disabled = opts.visionMmproj === false;
  const beside =
    !!mmproj &&
    path.dirname(path.resolve(mmproj)).toLowerCase() ===
      path.dirname(path.resolve(modelPath)).toLowerCase();

  if (mmproj && disabled) {
    return {
      status: "disabled",
      kind: "disabled",
      usable: false,
      mmprojPath: mmproj,
      modelPath,
      filename,
      summary: "Vision projector found but disabled",
      detail:
        `mmproj at ${mmproj} — turn on vision / visionMmproj in SETUP to load --mmproj with the server.`,
    };
  }
  if (mmproj) {
    return {
      status: "ready",
      kind: "external_mmproj",
      usable: true,
      mmprojPath: mmproj,
      modelPath,
      filename,
      summary: beside
        ? "Vision ready (mmproj beside weight)"
        : "Vision ready (mmproj found in models folder)",
      detail: beside
        ? `llama-server will use --mmproj ${path.basename(mmproj)} next to the weight.`
        : `llama-server will use --mmproj ${path.basename(mmproj)} located under your models directory (not in the weight folder).`,
    };
  }
  if (wantsVl) {
    const available = listMmprojFiles(String(opts.modelsDir || ""));
    const inventory = available.length
      ? ` Projector file(s) present under models folder: ${available
          .slice(0, 4)
          .map((p) => path.basename(p))
          .join(", ")}${available.length > 4 ? ` (+${available.length - 4} more)` : ""} — none name-matches this weight; use BROWSE MMPROJ to pin one.`
      : " No mmproj-*.gguf exists anywhere under your models folder yet.";
    return {
      status: "missing_mmproj",
      kind: "needs_mmproj",
      usable: false,
      modelPath,
      filename,
      summary: "VL model — mmproj missing",
      detail:
        `"${filename}" looks like a vision-language weight. Place a matching mmproj-*.gguf ` +
        `beside the weight or anywhere under your configured models folder (name must overlap), ` +
        `or use LOCATE / BROWSE MMPROJ in SETUP.` +
        inventory,
    };
  }
  return {
    status: "text_only",
    kind: "text_only",
    usable: false,
    modelPath,
    filename,
    summary: "Text-only GGUF (no mmproj)",
    detail:
      "No matching mmproj found beside the weight or under your models folder. " +
      "For vision, use a VL weight + projector, or BROWSE MMPROJ in SETUP.",
  };
}

