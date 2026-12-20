/**
 * Portable model profile.
 *
 * A profile is the non-secret description of a local model setup: which models,
 * where they came from on Hugging Face, their mmproj, launch/quick-run settings and
 * relative library paths. It deliberately does NOT contain HF tokens or provider
 * API keys. Importing it on another machine can recreate the same library layout
 * (LM Studio publisher/model folders) and re-download missing files.
 */
import * as fs from "fs";
import * as path from "path";
import { getCatalogModel, LLAMA_CATALOG } from "./catalog";
import { scanLocalGgufModels, type LocalGgufModel } from "./local-models";
import { llamaModelsDir, lmStudioModelsDir } from "./paths";
import { normalizeLlamaConfig, type LlamaCppConfig, type LlamaQuickRun } from "./types";

export const MODEL_PROFILE_KIND = "clasp-model-profile";
export const MODEL_PROFILE_SCHEMA_VERSION = 1;
export const MODEL_PROFILE_FILENAME = "clasp-model-profile.json";

export interface PortableModelEntry {
  id: string;
  label: string;
  catalogId?: string;
  hfRepo?: string;
  filename?: string;
  mmprojFilename?: string;
  sizeBytes?: number;
  quant?: string;
  vision?: boolean;
  /** Relative to modelsDir; present when the source machine had the file. */
  relativePath?: string;
  relativeMmprojPath?: string;
  /** True for a local-only file with no known HF source (cannot auto-download). */
  localOnly?: boolean;
  /** Current model or referenced by a quick pick: downloaded on import by default. */
  selected?: boolean;
}

export interface PortableQuickRun {
  modelId: string;
  label: string;
  createdAt?: number;
  contextSize?: number;
  gpuLayers?: number;
  cpuMoeLayers?: number;
  threads?: number;
  extraArgs?: string;
  skipAutoServerArgs?: boolean;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
  thinking?: boolean;
  sourceCli?: string;
}

export interface PortableModelProfile {
  schemaVersion: typeof MODEL_PROFILE_SCHEMA_VERSION;
  kind: typeof MODEL_PROFILE_KIND;
  generatedAt: string;
  appVersion?: string;
  modelsDir?: string;
  models: PortableModelEntry[];
  quickRuns: PortableQuickRun[];
  currentModelId?: string;
  currentSettings: {
    contextSize?: number;
    gpuLayers?: number;
    cpuMoeLayers?: number;
    threads?: number;
    extraArgs?: string;
    temperature?: number;
    topP?: number;
    topK?: number;
    minP?: number;
    presencePenalty?: number;
    repeatPenalty?: number;
    thinking?: boolean;
  };
  runtime: {
    llamaCpp: boolean;
    embedding: boolean;
  };
}

function relUnder(root: string, target: string): string | undefined {
  try {
    const rel = path.relative(path.resolve(root), path.resolve(target));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep).join("/");
  } catch {
    return undefined;
  }
}

function catalogFor(model: Pick<LocalGgufModel, "filename">) {
  const name = String(model.filename || "").toLowerCase();
  return LLAMA_CATALOG.find((entry) => entry.filename.toLowerCase() === name);
}

function modelEntryFor(local: LocalGgufModel, modelsDir: string): PortableModelEntry {
  const catalog = catalogFor(local);
  /**
   * LM Studio layout is publisher/model/file.gguf; that path is also a very good
   * Hugging Face repo hint for custom models that are not in the curated catalog.
   * Keep the provenance explicit: inferred sources still point at a real repo, but
   * they are not presented as catalog entries.
   */
  const relParts = String(local.relPath || "").split("/").filter(Boolean);
  const inferredRepo = !catalog && relParts.length >= 3 ? relParts.slice(0, 2).join("/") : undefined;
  const mmprojFilename = local.mmprojPath ? path.basename(local.mmprojPath) : undefined;
  return {
    id: catalog?.id || `local:${local.relPath}`,
    label: catalog?.label || local.label || local.filename,
    ...(catalog ? { catalogId: catalog.id, hfRepo: catalog.hfRepo } : {}),
    ...(inferredRepo ? { hfRepo: inferredRepo } : {}),
    ...(catalog ? { filename: catalog.filename } : { filename: local.filename }),
    ...(catalog?.mmprojFilename ? { mmprojFilename: catalog.mmprojFilename } : mmprojFilename ? { mmprojFilename } : {}),
    ...(catalog?.sizeBytes ? { sizeBytes: catalog.sizeBytes } : local.sizeBytes ? { sizeBytes: local.sizeBytes } : {}),
    ...(catalog?.quant ? { quant: catalog.quant } : local.quant ? { quant: local.quant } : {}),
    vision: catalog?.vision ?? local.vision,
    relativePath: local.relPath,
    ...(local.mmprojPath ? { relativeMmprojPath: relUnder(modelsDir, local.mmprojPath) } : {}),
    ...(catalog || inferredRepo ? {} : { localOnly: true }),
  };
}

function quickRunFor(run: LlamaQuickRun, modelId: string): PortableQuickRun {
  return {
    modelId,
    label: run.label,
    ...(run.createdAt ? { createdAt: run.createdAt } : {}),
    ...(run.contextSize ? { contextSize: run.contextSize } : {}),
    ...(run.gpuLayers !== undefined ? { gpuLayers: run.gpuLayers } : {}),
    ...(run.cpuMoeLayers !== undefined ? { cpuMoeLayers: run.cpuMoeLayers } : {}),
    ...(run.threads !== undefined ? { threads: run.threads } : {}),
    ...(run.extraArgs ? { extraArgs: run.extraArgs } : {}),
    ...(run.skipAutoServerArgs !== undefined ? { skipAutoServerArgs: run.skipAutoServerArgs } : {}),
    ...(run.temperature !== undefined ? { temperature: run.temperature } : {}),
    ...(run.topP !== undefined ? { topP: run.topP } : {}),
    ...(run.topK !== undefined ? { topK: run.topK } : {}),
    ...(run.minP !== undefined ? { minP: run.minP } : {}),
    ...(run.presencePenalty !== undefined ? { presencePenalty: run.presencePenalty } : {}),
    ...(run.repeatPenalty !== undefined ? { repeatPenalty: run.repeatPenalty } : {}),
    ...(run.thinking !== undefined ? { thinking: run.thinking } : {}),
    ...(run.sourceCli ? { sourceCli: run.sourceCli.slice(0, 4000) } : {}),
  };
}

export function buildPortableModelProfile(llamaRaw?: LlamaCppConfig | null): PortableModelProfile {
  const llama = normalizeLlamaConfig(llamaRaw);
  const modelsDir = llamaModelsDir(llama);
  const local = scanLocalGgufModels(modelsDir);
  const models = local.map((model) => modelEntryFor(model, modelsDir));
  const byPath = new Map(local.map((model) => [path.resolve(model.path).toLowerCase(), model]));
  const byFilename = new Map(models.map((model) => [String(model.filename || "").toLowerCase(), model]));

  // Include the current configured model even when it sits outside modelsDir.
  if (llama.modelPath) {
    const currentLocal = byPath.get(path.resolve(llama.modelPath).toLowerCase());
    if (currentLocal && !models.some((model) => model.relativePath === currentLocal.relPath)) {
      models.push(modelEntryFor(currentLocal, modelsDir));
    } else if (!currentLocal && !relUnder(modelsDir, llama.modelPath)) {
      const catalog = LLAMA_CATALOG.find((entry) => entry.filename.toLowerCase() === path.basename(llama.modelPath || "").toLowerCase());
      const existing = models.find((model) => model.filename === path.basename(llama.modelPath || ""));
      if (!existing) {
        models.push({
          id: catalog?.id || `external:${path.basename(llama.modelPath)}`,
          label: catalog?.label || path.basename(llama.modelPath),
          ...(catalog ? { catalogId: catalog.id, hfRepo: catalog.hfRepo, filename: catalog.filename } : {}),
          ...(catalog ? { mmprojFilename: catalog.mmprojFilename, sizeBytes: catalog.sizeBytes, quant: catalog.quant, vision: catalog.vision } : {}),
          ...(catalog ? {} : { localOnly: true, filename: path.basename(llama.modelPath) }),
        });
      }
    }
  }

  /** Infer a HF source from LM Studio's publisher/model/file.gguf layout. */
  const inferFromLayout = (modelPath: string | undefined, mmprojPath?: string): string | undefined => {
    if (!modelPath) return undefined;
    const rel = relUnder(modelsDir, modelPath);
    const parts = String(rel || "").split("/").filter(Boolean);
    if (parts.length < 3) return undefined;
    const filename = parts[parts.length - 1];
    const repo = parts.slice(0, 2).join("/");
    const existing = models.find((model) => String(model.filename || "").toLowerCase() === filename.toLowerCase());
    if (existing) {
      if (!existing.hfRepo) existing.hfRepo = repo;
      if (!existing.localOnly) return existing.id;
    }
    const id = `inferred:${repo}/${filename}`;
    if (!models.some((model) => model.id === id)) {
      models.push({
        id,
        label: filename,
        hfRepo: repo,
        filename,
        ...(mmprojPath ? { mmprojFilename: path.basename(mmprojPath) } : {}),
        localOnly: false,
      });
    }
    return id;
  };

  const resolveQuickModel = (modelPath: string | undefined, mmprojPath?: string): string | undefined => {
    if (!modelPath) return undefined;
    const abs = path.resolve(modelPath);
    const localHit = byPath.get(abs.toLowerCase());
    if (localHit) return catalogFor(localHit)?.id || `local:${localHit.relPath}`;
    const filename = path.basename(modelPath).toLowerCase();
    const byName = byFilename.get(filename);
    if (byName) return byName.id;
    return inferFromLayout(modelPath, mmprojPath);
  };

  const currentModelId = resolveQuickModel(llama.modelPath, llama.mmprojPath);
  const quickRuns = (llama.quickRuns || [])
    .map((run) => {
      const modelId = resolveQuickModel(run.modelPath, run.mmprojPath);
      return modelId ? quickRunFor(run, modelId) : null;
    })
    .filter((run): run is PortableQuickRun => !!run);
  const selectedIds = new Set<string>([
    ...(currentModelId ? [currentModelId] : []),
    ...quickRuns.map((run) => run.modelId),
  ]);
  for (const model of models) {
    model.selected = selectedIds.has(model.id);
  }

  return {
    schemaVersion: MODEL_PROFILE_SCHEMA_VERSION,
    kind: MODEL_PROFILE_KIND,
    generatedAt: new Date().toISOString(),
    ...(process.env.npm_package_version ? { appVersion: process.env.npm_package_version } : {}),
    modelsDir: modelsDir === lmStudioModelsDir() ? "~/.lmstudio/models" : modelsDir,
    models,
    quickRuns,
    ...(currentModelId ? { currentModelId } : {}),
    currentSettings: {
      ...(llama.contextSize !== undefined ? { contextSize: llama.contextSize } : {}),
      ...(llama.gpuLayers !== undefined ? { gpuLayers: llama.gpuLayers } : {}),
      ...(llama.cpuMoeLayers !== undefined ? { cpuMoeLayers: llama.cpuMoeLayers } : {}),
      ...(llama.threads !== undefined ? { threads: llama.threads } : {}),
      ...(llama.extraArgs ? { extraArgs: llama.extraArgs } : {}),
      ...(llama.temperature !== undefined ? { temperature: llama.temperature } : {}),
      ...(llama.topP !== undefined ? { topP: llama.topP } : {}),
      ...(llama.topK !== undefined ? { topK: llama.topK } : {}),
      ...(llama.minP !== undefined ? { minP: llama.minP } : {}),
      ...(llama.presencePenalty !== undefined ? { presencePenalty: llama.presencePenalty } : {}),
      ...(llama.repeatPenalty !== undefined ? { repeatPenalty: llama.repeatPenalty } : {}),
      ...(llama.thinking !== undefined ? { thinking: llama.thinking } : {}),
    },
    runtime: {
      llamaCpp: !!llama.serverBinary,
      embedding: false,
    },
  };
}

export function parsePortableModelProfile(raw: unknown): { ok: true; profile: PortableModelProfile } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "model profile must be a JSON object" };
  const profile = raw as Partial<PortableModelProfile>;
  if (profile.kind !== MODEL_PROFILE_KIND) return { ok: false, error: `not a CLASP model profile (kind=${String(profile.kind || "missing")})` };
  if (profile.schemaVersion !== MODEL_PROFILE_SCHEMA_VERSION) return { ok: false, error: `unsupported model-profile schemaVersion ${String(profile.schemaVersion)}` };
  if (!Array.isArray(profile.models)) return { ok: false, error: "model profile has no models array" };
  const models = profile.models.filter((model): model is PortableModelEntry =>
    !!model && typeof model === "object" && typeof (model as PortableModelEntry).id === "string",
  ).map(model=>({...model}));
  const seen=new Set<string>();
  const relative=(value:unknown)=>typeof value==="string" && value.length<=1024 &&
    !/[<>:"|?*\x00-\x1f]/.test(value) && value.split(/[\\/]/).every(segment=>!!segment && !/[. ]$/.test(segment) &&
      !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment));
  if(models.length!==profile.models.length||models.length>1024)return {ok:false,error:"Invalid model profile entries."};
  for(const model of models){
    if(!model.id.trim()||seen.has(model.id))return {ok:false,error:"Model IDs must be unique and nonempty."};
    seen.add(model.id);
    if(model.hfRepo!==undefined){
      if(typeof model.hfRepo!=="string")return {ok:false,error:"Invalid Hugging Face repository."};
      model.hfRepo=model.hfRepo.replace(/^https?:\/\/huggingface\.co\//i,"").replace(/\/$/,"");
      if(!/^[\w][\w.-]*\/[\w][\w.-]*$/.test(model.hfRepo)||!relative(model.hfRepo))return {ok:false,error:"Expected a Hugging Face owner and repository."};
    }
    for(const name of [model.filename,model.mmprojFilename,model.relativePath,model.relativeMmprojPath]){
      if(name!==undefined && (!relative(name)||!/\.gguf$/i.test(name)))return {ok:false,error:"Model and projector paths must be relative GGUF paths."};
    }
  }
  const quickRuns = Array.isArray(profile.quickRuns) ? profile.quickRuns.filter((run): run is PortableQuickRun => !!run && typeof run === "object" && typeof run.modelId === "string") : [];
  const selectedIds = new Set<string>([
    ...(typeof profile.currentModelId === "string" ? [profile.currentModelId] : []),
    ...quickRuns.map((run) => run.modelId),
  ]);
  for (const model of models) {
    if (model.selected === undefined && selectedIds.has(model.id)) model.selected = true;
  }
  return {
    ok: true,
    profile: {
      schemaVersion: MODEL_PROFILE_SCHEMA_VERSION,
      kind: MODEL_PROFILE_KIND,
      generatedAt: String(profile.generatedAt || ""),
      ...(typeof profile.appVersion === "string" ? { appVersion: profile.appVersion } : {}),
      ...(typeof profile.modelsDir === "string" ? { modelsDir: profile.modelsDir } : {}),
      models,
      quickRuns,
      ...(typeof profile.currentModelId === "string" ? { currentModelId: profile.currentModelId } : {}),
      currentSettings: profile.currentSettings && typeof profile.currentSettings === "object" ? profile.currentSettings : {},
      runtime: {
        llamaCpp: profile.runtime?.llamaCpp === true,
        embedding: profile.runtime?.embedding === true,
      },
    },
  };
}

/** LM Studio publisher/model folder for a HF repo. */
export function lmStudioSubdirForRepo(repo: string): string {
  const parts = String(repo || "")
    .replace(/^https?:\/\/huggingface\.co\//i, "")
    .split("/")
    .map((part) => part.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(part=>!!part&&!/^[.]+$/.test(part))
    .slice(0, 2);
  return parts.join("/") || "local/models";
}

export interface ModelImportPlanEntry {
  model: PortableModelEntry;
  destinationDir: string;
  destinationFile: string;
  needsDownload: boolean;
  /** Existing file at the destination or matching filename under modelsDir. */
  existingPath?: string;
  reason?: string;
}

export function planPortableModelImport(profile: PortableModelProfile, opts: { modelsDir: string }): {
  modelsDir: string;
  entries: ModelImportPlanEntry[];
  localOnlyUnavailable: PortableModelEntry[];
} {
  const modelsDir = path.resolve(opts.modelsDir);
  const installed = scanLocalGgufModels(modelsDir);
  const byFilename = new Map(installed.map((model) => [model.filename.toLowerCase(), model]));
  const byRel = new Map(installed.map((model) => [model.relPath.toLowerCase(), model]));
  const entries: ModelImportPlanEntry[] = [];
  const localOnlyUnavailable: PortableModelEntry[] = [];
  for (const model of profile.models) {
    const relative = model.relativePath || (model.hfRepo && model.filename
      ? `${lmStudioSubdirForRepo(model.hfRepo)}/${model.filename}`
      : model.filename || "");
    const destinationDir = path.join(modelsDir, path.dirname(relative));
    const destinationFile = path.join(modelsDir, relative);
    const existing = model.filename
      ? byFilename.get(model.filename.toLowerCase()) || byRel.get(relative.toLowerCase())
      : undefined;
    const canDownload = !!(model.hfRepo && model.filename && !model.localOnly);
    if (!canDownload && !existing) {
      localOnlyUnavailable.push(model);
      continue;
    }
    entries.push({
      model,
      destinationDir,
      destinationFile: existing?.path || destinationFile,
      needsDownload: !existing && canDownload,
      ...(existing ? { existingPath: existing.path } : {}),
      ...(canDownload ? {} : { reason: "local-only file with no Hugging Face source" }),
    });
  }
  return { modelsDir, entries, localOnlyUnavailable };
}

export function quickRunToPortable(run: LlamaQuickRun, modelId: string): PortableQuickRun {
  return quickRunFor(run, modelId);
}

export function portableQuickRunToConfig(
  run: PortableQuickRun,
  model: PortableModelEntry,
  modelPath: string,
  mmprojPath: string | undefined,
  index: number,
): LlamaQuickRun {
  return {
    id: `profile-${model.id}-${index}`.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 100),
    label: run.label || model.label || model.filename || "Model",
    createdAt: run.createdAt || Date.now(),
    modelPath,
    ...(mmprojPath ? { mmprojPath } : {}),
    ...(run.contextSize ? { contextSize: run.contextSize } : {}),
    ...(run.gpuLayers !== undefined ? { gpuLayers: run.gpuLayers } : {}),
    ...(run.cpuMoeLayers !== undefined ? { cpuMoeLayers: run.cpuMoeLayers } : {}),
    ...(run.threads !== undefined ? { threads: run.threads } : {}),
    ...(run.extraArgs ? { extraArgs: run.extraArgs } : {}),
    ...(run.skipAutoServerArgs !== undefined ? { skipAutoServerArgs: run.skipAutoServerArgs } : {}),
    ...(run.temperature !== undefined ? { temperature: run.temperature } : {}),
    ...(run.topP !== undefined ? { topP: run.topP } : {}),
    ...(run.topK !== undefined ? { topK: run.topK } : {}),
    ...(run.minP !== undefined ? { minP: run.minP } : {}),
    ...(run.presencePenalty !== undefined ? { presencePenalty: run.presencePenalty } : {}),
    ...(run.repeatPenalty !== undefined ? { repeatPenalty: run.repeatPenalty } : {}),
    ...(run.thinking !== undefined ? { thinking: run.thinking } : {}),
    ...(run.sourceCli ? { sourceCli: run.sourceCli } : {}),
  };
}

export function catalogOverview(): Array<{
  id: string;
  label: string;
  hfRepo: string;
  filename: string;
  mmprojFilename?: string;
  sizeBytes: number;
  quant: string;
  vision: boolean;
  featured: boolean;
  featuredPriority: number;
}> {
  return LLAMA_CATALOG.map((entry) => ({
    id: entry.id,
    label: entry.label,
    hfRepo: entry.hfRepo,
    filename: entry.filename,
    ...(entry.mmprojFilename ? { mmprojFilename: entry.mmprojFilename } : {}),
    sizeBytes: entry.sizeBytes,
    quant: entry.quant,
    vision: entry.vision,
    featured: entry.featured === true,
    featuredPriority: entry.featuredPriority || 0,
  }));
}

export function catalogEntryFor(id: string) {
  return getCatalogModel(id) || LLAMA_CATALOG.find((entry) => entry.id === id);
}

export function readModelProfileFile(file: string): { ok: true; profile: PortableModelProfile } | { ok: false; error: string } {
  try {
    return parsePortableModelProfile(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
