import { spawn, type ChildProcess } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";

import { loadConfig } from "../config";
import { integrationManager } from "../integrations/manager";
import { llamaModelsDir, llamaServerBinary, llamaServerInstalled } from "../integrations/llamacpp/paths";
import type { EmbeddingConfig, EmbeddingModelRef } from "../kernel/contracts";
import { profileFor } from "../provider-profiles";
import { getProviderApiKey } from "../secure-secrets";
import type { EmbeddingProvider, VectorPlane } from "./hybrid";

const MANAGED = [
  { id: "qwen3-embedding-0.6b-q8", label: "Qwen3 Embedding 0.6B Q8" },
  { id: "nomic-embed-text-v1.5", label: "Nomic Embed Text v1.5" },
] as const;

const HOSTED = [
  { provider: "openai", model: "text-embedding-3-small", dimensions: 1536, label: "OpenAI · text-embedding-3-small" },
  { provider: "openai", model: "text-embedding-3-large", dimensions: 3072, label: "OpenAI · text-embedding-3-large" },
  { provider: "gemini", model: "gemini-embedding-2", dimensions: 768, label: "Gemini · gemini-embedding-2" },
] as const;

export interface EmbeddingModelChoice {
  ref: EmbeddingModelRef;
  id: string;
  label: string;
  installed: boolean;
  healthy: boolean;
  recognized: boolean;
  sizeBytes?: number;
  reason?: string;
}

function providerCredential(provider: "openai" | "gemini"): string | undefined {
  const config = loadConfig();
  const environment = provider === "openai" ? process.env.OPENAI_API_KEY : process.env.GEMINI_API_KEY;
  return getProviderApiKey(provider) || environment || (config.provider.provider === provider ? config.provider.apiKey : undefined);
}

function providerBaseUrl(provider: "openai" | "gemini"): string {
  const config = loadConfig();
  const profile = profileFor(config.providerProfiles, provider);
  const configured = config.provider.provider === provider ? config.provider.baseUrl : profile.baseUrl;
  return String(configured || (provider === "openai" ? "https://api.openai.com/v1" : "https://generativelanguage.googleapis.com/v1beta")).replace(/\/+$/, "");
}

function recognizedFamily(file: string): "qwen" | "nomic" | "embeddinggemma" | "bge" | "e5" | "gte" | "other-embed" | null {
  const value = file.toLowerCase();
  if (/qwen[^\\/]*embed|qwen3-embedding/.test(value)) return "qwen";
  if (/nomic[^\\/]*embed/.test(value)) return "nomic";
  if (/embeddinggemma|embed.*gemma/.test(value)) return "embeddinggemma";
  // Common dedicated embedding families people already have in LM Studio.
  if (/(^|[\\/_.-])bge[-_.]?(embed|m3|-)/.test(value) || /bge.*embedding/.test(value)) return "bge";
  if (/(^|[\\/_.-])e5[-_.](base|large|small|multilingual)/.test(value) || /multilingual-e5/.test(value)) return "e5";
  if (/(^|[\\/_.-])gte[-_.]/.test(value) || /gte.*embedding/.test(value)) return "gte";
  if (/mxbai-embed|snowflake-arctic-embed|jina-embed|text-embedding|bce-embedding|stella-embed|ember-embed|jina-embeddings/.test(value)) return "other-embed";
  return null;
}

function poolingFor(file: string): "mean" | "last" | "cls" {
  return recognizedFamily(file) === "qwen" ? "last" : "mean";
}

function scanGgufs(root: string, limit = 2_000): string[] {
  if (!root || !path.isAbsolute(root)) return [];
  const out: string[] = [];
  const queue = [root];
  while (queue.length && out.length < limit) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".gguf") && !/^mmproj-/i.test(entry.name)) out.push(full);
    }
  }
  return out;
}

export function listEmbeddingModels(config = loadConfig()): EmbeddingModelChoice[] {
  const choices: EmbeddingModelChoice[] = MANAGED.map((item) => {
    const status = integrationManager.status(item.id);
    return {
      ref: { source: "managed", integrationId: item.id },
      id: `managed:${item.id}`,
      label: item.label,
      installed: status.installed,
      healthy: status.healthy,
      recognized: true,
      sizeBytes: status.sizeBytes,
      ...(!status.healthy && status.repair ? { reason: status.repair } : {}),
    };
  });
  const root = llamaModelsDir(config.llama);
  for (const file of scanGgufs(root)) {
    const family = recognizedFamily(file);
    let sizeBytes: number | undefined;
    try { sizeBytes = fs.statSync(file).size; } catch { /* raced */ }
    choices.push({
      ref: { source: "local", path: file, label: path.relative(root, file) || path.basename(file), pooling: poolingFor(file) },
      id: `local:${file}`,
      label: path.relative(root, file) || path.basename(file),
      installed: true,
      healthy: llamaServerInstalled(config.llama),
      recognized: !!family,
      sizeBytes,
      ...(!family ? { reason: "Not recognized as a dedicated embedding model; manual selection requires a runtime probe." } : {}),
    });
  }
  for (const item of HOSTED) {
    const keyAvailable = !!providerCredential(item.provider);
    choices.push({
      ref: { source: "provider", provider: item.provider, model: item.model, dimensions: item.dimensions },
      id: `provider:${item.provider}:${item.model}:${item.dimensions}`,
      label: item.label,
      installed: true,
      healthy: keyAvailable,
      recognized: true,
      ...(!keyAvailable ? { reason: `No ${item.provider === "openai" ? "OpenAI" : "Gemini"} API key is configured.` } : {}),
    });
  }
  return choices;
}

function formatInputs(id: string, texts: string[], role: "query" | "document" | "mixed" = "mixed"): string[] {
  const family = recognizedFamily(id);
  if (family === "nomic") {
    return texts.map((text, index) => `${role === "query" || (role === "mixed" && index === 0) ? "search_query" : "search_document"}: ${text}`);
  }
  if (family === "qwen") {
    return texts.map((text, index) => role === "query" || (role === "mixed" && index === 0)
      ? `Instruct: Retrieve CLASP memory relevant to the request.\nQuery: ${text}`
      : text);
  }
  return texts;
}

export function validateEmbeddingBatch(vectors: number[][], expected: number): number {
  if (vectors.length !== expected) throw new Error(`embedding response count ${vectors.length} did not match ${expected}`);
  const dimension = vectors[0]?.length || 0;
  if (!dimension) throw new Error("embedding response contained an empty vector");
  for (const vector of vectors) {
    if (vector.length !== dimension) throw new Error("embedding response dimensions were inconsistent");
    if (vector.some((value) => !Number.isFinite(value))) throw new Error("embedding response contained a non-finite value");
    if (!vector.some((value) => Math.abs(value) > 1e-12)) throw new Error("embedding response contained a zero vector");
  }
  return dimension;
}

async function fetchEmbeddings(endpoint: string, credential: string | undefined, id: string, texts: string[], plane: VectorPlane, role: "query" | "document" | "mixed" = "mixed"): Promise<number[][]> {
  const response = await fetch(`${endpoint.replace(/\/$/, "")}/v1/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(credential ? { authorization: `Bearer ${credential}` } : {}) },
    body: JSON.stringify({ input: formatInputs(id, texts, role), model: id, encoding_format: "float", user: `clasp:${plane}` }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`${id} embeddings HTTP ${response.status}`);
  const payload = await response.json() as { data?: Array<{ index?: number; embedding?: number[] }> };
  const vectors = [...(payload.data || [])]
    .sort((a, b) => Number(a.index || 0) - Number(b.index || 0))
    .map((item) => Array.isArray(item.embedding) ? item.embedding : []);
  validateEmbeddingBatch(vectors, texts.length);
  return vectors;
}

function geminiInputs(texts: string[], role: "query" | "document" | "mixed"): string[] {
  return texts.map((text, index) => {
    const query = role === "query" || (role === "mixed" && index === 0);
    return query ? `task: search result | query: ${text}` : `title: none | text: ${text}`;
  });
}

async function fetchGeminiEmbeddings(ref: Extract<EmbeddingModelRef, { source: "provider" }>, texts: string[], role: "query" | "document" | "mixed"): Promise<number[][]> {
  const credential = providerCredential("gemini");
  if (!credential) throw new Error("Gemini embeddings require a configured Gemini API key");
  const model = ref.model.replace(/^models\//, "");
  const response = await fetch(`${providerBaseUrl("gemini")}/models/${encodeURIComponent(model)}:batchEmbedContents`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": credential },
    body: JSON.stringify({
      requests: geminiInputs(texts, role).map((text) => ({
        model: `models/${model}`,
        content: { parts: [{ text }] },
        outputDimensionality: ref.dimensions,
      })),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`${ref.model} embeddings HTTP ${response.status}`);
  const payload = await response.json() as { embeddings?: Array<{ values?: number[] }> };
  const vectors = (payload.embeddings || []).map((item) => Array.isArray(item.values) ? item.values : []);
  validateEmbeddingBatch(vectors, texts.length);
  return vectors;
}

class HostedEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  constructor(private readonly ref: Extract<EmbeddingModelRef, { source: "provider" }>) {
    this.id = `provider:${ref.provider}:${ref.model}:${ref.dimensions}`;
  }
  get healthy(): boolean { return !!providerCredential(this.ref.provider); }
  async fingerprint(): Promise<string> { return `${this.id}:api-v1`; }
  async embed(texts: string[], plane: VectorPlane, role: "query" | "document" | "mixed" = "mixed"): Promise<number[][]> {
    if (this.ref.provider === "gemini") return fetchGeminiEmbeddings(this.ref, texts, role);
    const credential = providerCredential("openai");
    if (!credential) throw new Error("OpenAI embeddings require a configured OpenAI API key");
    const response = await fetch(`${providerBaseUrl("openai")}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      body: JSON.stringify({ input: texts, model: this.ref.model, dimensions: this.ref.dimensions, encoding_format: "float", user: `clasp:${plane}` }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`${this.ref.model} embeddings HTTP ${response.status}`);
    const payload = await response.json() as { data?: Array<{ index?: number; embedding?: number[] }> };
    const vectors = [...(payload.data || [])]
      .sort((a, b) => Number(a.index || 0) - Number(b.index || 0))
      .map((item) => Array.isArray(item.embedding) ? item.embedding : []);
    validateEmbeddingBatch(vectors, texts.length);
    return vectors;
  }
}

class ManagedLocalEmbeddingProvider implements EmbeddingProvider {
  constructor(readonly id: string, private readonly ownerId?: string) {}
  get healthy(): boolean { return integrationManager.status(this.id).healthy; }
  async fingerprint(): Promise<string> {
    try {
      const receipt = JSON.parse(fs.readFileSync(path.join(integrationManager.status(this.id).installDir, "installed.json"), "utf8")) as { artifact?: { sha256?: string } };
      return `${this.id}:${String(receipt.artifact?.sha256 || "unknown")}:v1`;
    } catch { return `${this.id}:unknown:v1`; }
  }
  async embed(texts: string[], plane: VectorPlane, role: "query" | "document" | "mixed" = "mixed"): Promise<number[][]> {
    const lease = await integrationManager.acquire(this.id, this.ownerId);
    try {
      if (!lease.endpoint) throw new Error(`${this.id} has no managed endpoint`);
      return await fetchEmbeddings(lease.endpoint.replace(/\/health\/?$/, ""), lease.credential, this.id, texts, plane, role);
    } finally {
      await lease.release();
    }
  }
}

interface LocalRuntime { child: ChildProcess; endpoint: string; token: string; refs: number; idle?: NodeJS.Timeout }
const localRuntimes = new Map<string, LocalRuntime>();
const localStarts = new Map<string, Promise<LocalRuntime>>();
const localFingerprints = new Map<string, Promise<string>>();

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitHealthy(endpoint: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error(`local embedding server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch { /* warming */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("local embedding server did not become healthy within 60 seconds");
}

async function startLocalRuntime(model: Extract<EmbeddingModelRef, { source: "local" }>): Promise<LocalRuntime> {
  const key = `${path.resolve(model.path)}|${model.pooling}`;
  const live = localRuntimes.get(key);
  if (live && live.child.exitCode == null) return live;
  const pending = localStarts.get(key);
  if (pending) return pending;
  const start = (async () => {
    const config = loadConfig();
    const binary = llamaServerBinary(config.llama);
    if (!fs.statSync(model.path, { throwIfNoEntry: false })?.isFile()) throw new Error(`embedding model not found: ${model.path}`);
    if (!fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) throw new Error(`llama-server not found: ${binary}`);
    const port = await freePort();
    const token = crypto.randomBytes(24).toString("hex");
    const endpoint = `http://127.0.0.1:${port}`;
    const child = spawn(binary, ["--embedding", "--pooling", model.pooling, "-m", model.path, "--host", "127.0.0.1", "--port", String(port), "--api-key", token, "--no-webui"], {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    const runtime: LocalRuntime = { child, endpoint, token, refs: 0 };
    try {
      await waitHealthy(endpoint, child);
      localRuntimes.set(key, runtime);
      child.once("exit", () => localRuntimes.delete(key));
      return runtime;
    } catch (error) {
      try { child.kill("SIGTERM"); } catch { /* already exited */ }
      throw error;
    } finally {
      localStarts.delete(key);
    }
  })();
  localStarts.set(key, start);
  return start;
}

class LocalFileEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  constructor(private readonly model: Extract<EmbeddingModelRef, { source: "local" }>) { this.id = `local:${path.basename(model.path)}`; }
  get healthy(): boolean {
    const config = loadConfig();
    return !!fs.statSync(this.model.path, { throwIfNoEntry: false })?.isFile() && llamaServerInstalled(config.llama);
  }
  async fingerprint(): Promise<string> {
    const stat = fs.statSync(this.model.path);
    const key = `${path.resolve(this.model.path)}:${stat.size}:${stat.mtimeMs}:${this.model.pooling}`;
    let pending = localFingerprints.get(key);
    if (!pending) {
      pending = (async () => {
        const hash = crypto.createHash("sha256");
        await new Promise<void>((resolve, reject) => {
          const stream = fs.createReadStream(this.model.path);
          stream.on("data", (chunk) => hash.update(chunk));
          stream.once("error", reject);
          stream.once("end", resolve);
        });
        return `${hash.digest("hex")}:${this.model.pooling}:v1`;
      })();
      localFingerprints.set(key, pending);
      // A failed read must not be cached. The promise stayed in the map forever,
      // so one transient IO error permanently broke fingerprinting for that
      // model — every later call re-returned the same rejection. Rejections now
      // evict themselves so the next call retries.
      void pending.catch(() => {
        if (localFingerprints.get(key) === pending) localFingerprints.delete(key);
      });
    }
    return pending;
  }
  async embed(texts: string[], plane: VectorPlane, role: "query" | "document" | "mixed" = "mixed"): Promise<number[][]> {
    const key = `${path.resolve(this.model.path)}|${this.model.pooling}`;
    const runtime = await startLocalRuntime(this.model);
    if (runtime.idle) { clearTimeout(runtime.idle); runtime.idle = undefined; }
    runtime.refs += 1;
    try {
      return await fetchEmbeddings(runtime.endpoint, runtime.token, this.model.path, texts, plane, role);
    } finally {
      runtime.refs = Math.max(0, runtime.refs - 1);
      if (runtime.refs === 0) runtime.idle = setTimeout(() => {
        const current = localRuntimes.get(key);
        if (!current || current.refs > 0) return;
        try { current.child.kill("SIGTERM"); } catch { /* already exited */ }
        localRuntimes.delete(key);
      }, 300_000);
    }
  }
}

function providerForRef(ref: EmbeddingModelRef, ownerId?: string): EmbeddingProvider | undefined {
  if (ref.source === "managed") return integrationManager.status(ref.integrationId).healthy
    ? new ManagedLocalEmbeddingProvider(ref.integrationId, ownerId)
    : undefined;
  if (ref.source === "provider") return new HostedEmbeddingProvider(ref);
  return new LocalFileEmbeddingProvider(ref);
}

function autoRefs(config: EmbeddingConfig): EmbeddingModelRef[] {
  if (config.mode === "selected" && config.selected) return [config.selected];
  const managed = MANAGED
    .filter((item) => integrationManager.status(item.id).healthy)
    .map((item) => ({ source: "managed" as const, integrationId: item.id }));
  const local = listEmbeddingModels(loadConfig())
    .filter((choice) => choice.ref.source === "local" && choice.recognized && choice.healthy)
    .sort((left, right) => {
      const priority = (label: string) => /qwen/i.test(label) ? 0 : /nomic/i.test(label) ? 1 : 2;
      return priority(left.label) - priority(right.label) || left.label.localeCompare(right.label);
    })
    .map((choice) => choice.ref);
  return [...managed, ...local];
}

class AutoEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  private selected?: EmbeddingProvider;
  constructor(private readonly candidates: EmbeddingProvider[]) {
    this.id = `auto:${candidates.map((candidate) => candidate.id).join("|")}`;
  }
  get healthy(): boolean { return this.candidates.some((candidate) => candidate.healthy); }
  async embed(texts: string[], plane: VectorPlane, role: "query" | "document" | "mixed" = "mixed"): Promise<number[][]> {
    if (this.selected) return this.selected.embed(texts, plane, role);
    const failures: string[] = [];
    for (const candidate of this.candidates) {
      if (!candidate.healthy) continue;
      try {
        const vectors = await candidate.embed(texts, plane, role);
        this.selected = candidate;
        return vectors;
      } catch (error) {
        failures.push(`${candidate.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`no compatible auto embedding model passed its vector probe${failures.length ? ` (${failures.join("; ")})` : ""}`);
  }
  async fingerprint(): Promise<string> {
    if (this.selected?.fingerprint) return this.selected.fingerprint();
    return this.selected?.id || this.id;
  }
}

/** One canonical selection for every retrieval entrypoint. */
export function managedEmbeddingProvider(ownerId?: string): EmbeddingProvider | undefined {
  const config = loadConfig();
  if (config.embedding.mode === "off") return undefined;
  const candidates = autoRefs(config.embedding)
    .map((ref) => providerForRef(ref, ownerId))
    .filter((provider): provider is EmbeddingProvider => !!provider);
  if (!candidates.length) return undefined;
  return config.embedding.mode === "auto" && candidates.length > 1
    ? new AutoEmbeddingProvider(candidates)
    : candidates[0];
}

export function resolvedEmbeddingState(): { config: EmbeddingConfig; resolved?: EmbeddingModelChoice; fallback?: string } {
  const config = loadConfig();
  if (config.embedding.mode === "off") return { config: config.embedding, fallback: "semantic embeddings disabled" };
  const ref = autoRefs(config.embedding)[0];
  const id = ref?.source === "managed"
    ? `managed:${ref.integrationId}`
    : ref?.source === "provider"
      ? `provider:${ref.provider}:${ref.model}:${ref.dimensions}`
      : ref ? `local:${ref.path}` : "";
  const resolved = listEmbeddingModels(config).find((choice) => choice.id === id);
  return { config: config.embedding, resolved, ...(!resolved?.healthy ? { fallback: "lexical/structural retrieval active" } : {}) };
}

export async function probeEmbeddingModel(ref: EmbeddingModelRef, ownerId = `embedding-probe-${Date.now()}`): Promise<{ ok: true; provider: string; dimension: number; fingerprint: string }> {
  const provider = providerForRef(ref, ownerId);
  if (!provider?.healthy) throw new Error("selected embedding backend is unavailable; install the local component or configure the provider API key");
  const vectors = await provider.embed(["CLASP embedding health probe", "semantic retrieval integrity"], "metadata", "document");
  const dimension = validateEmbeddingBatch(vectors, 2);
  return { ok: true, provider: provider.id, dimension, fingerprint: provider.fingerprint ? await provider.fingerprint() : provider.id };
}

export async function shutdownLocalEmbeddingRuntimes(): Promise<void> {
  for (const runtime of localRuntimes.values()) {
    if (runtime.idle) clearTimeout(runtime.idle);
    try { runtime.child.kill("SIGTERM"); } catch { /* already exited */ }
  }
  localRuntimes.clear();
}
