import { ManagedIntegrationManifestSchema, type ManagedIntegrationManifest } from "../kernel/contracts";

const raw: ManagedIntegrationManifest[] = [
  {
    schemaVersion: 1, id: "qwen3-embedding-0.6b-q8", displayName: "Qwen3 Embedding 0.6B Q8", version: "2025-07-14", optional: true, recommended: true,
    license: "Apache-2.0", licenseUrl: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF", sizeBytes: 639_150_592,
    dependencies: ["llama.cpp"],
    expectedFiles: ["model/qwen3-embedding-0.6b-q8.gguf"],
    artifacts: [
      { platform: "win32", arch: "x64", url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf", sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439", format: "file", destination: "model/qwen3-embedding-0.6b-q8.gguf" },
      { platform: "win32", arch: "arm64", url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf", sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439", format: "file", destination: "model/qwen3-embedding-0.6b-q8.gguf" },
      { platform: "linux", arch: "x64", url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf", sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439", format: "file", destination: "model/qwen3-embedding-0.6b-q8.gguf" },
      { platform: "linux", arch: "arm64", url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf", sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439", format: "file", destination: "model/qwen3-embedding-0.6b-q8.gguf" },
      { platform: "darwin", arch: "x64", url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf", sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439", format: "file", destination: "model/qwen3-embedding-0.6b-q8.gguf" },
      { platform: "darwin", arch: "arm64", url: "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf", sha256: "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439", format: "file", destination: "model/qwen3-embedding-0.6b-q8.gguf" },
    ],
    service: { command: "{integration:llama.cpp}/llama-server{exe}", args: ["--embedding", "--pooling", "last", "-m", "{installDir}/model/qwen3-embedding-0.6b-q8.gguf", "--host", "127.0.0.1", "--port", "{port}", "--api-key", "{token}"], healthUrl: "http://127.0.0.1:{port}/health", idleTimeoutMs: 300_000, shutdownTimeoutMs: 5_000 },
    capabilityExports: ["local-embeddings"], resourceLimits: { memoryMb: 1_536 },
  },
  {
    schemaVersion: 1, id: "nomic-embed-text-v1.5", displayName: "Nomic Embed Text v1.5 (lighter)", version: "1.5", optional: true, recommended: false,
    license: "Apache-2.0", licenseUrl: "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF", sizeBytes: 84_106_624, dependencies: ["llama.cpp"],
    expectedFiles: ["model/nomic-embed-text-v1.5.gguf"],
    artifacts: [
      ...["win32", "linux", "darwin"].flatMap((platform) => ["x64", "arm64"].map((arch) => ({ platform, arch, url: "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/main/nomic-embed-text-v1.5.Q4_K_M.gguf", sha256: "d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac", format: "file" as const, destination: "model/nomic-embed-text-v1.5.gguf" }))),
    ],
    service: { command: "{integration:llama.cpp}/llama-server{exe}", args: ["--embedding", "--pooling", "mean", "-m", "{installDir}/model/nomic-embed-text-v1.5.gguf", "--host", "127.0.0.1", "--port", "{port}", "--api-key", "{token}"], healthUrl: "http://127.0.0.1:{port}/health", idleTimeoutMs: 300_000, shutdownTimeoutMs: 5_000 },
    capabilityExports: ["local-embeddings"], resourceLimits: { memoryMb: 768 },
  },
  {
    schemaVersion: 1, id: "qwen3-embedding-graphql", displayName: "Qwen3 Embedding GraphQL (specialist)", version: "2026-07", optional: true, recommended: false,
    license: "Apache-2.0", licenseUrl: "https://huggingface.co/xthor/Qwen3-Embedding-0.6B-GraphQL", dependencies: [], artifacts: [], expectedFiles: [], capabilityExports: ["graphql-embeddings"], resourceLimits: { memoryMb: 1_536 },
  },
  {
    schemaVersion: 1, id: "tesseract", displayName: "Tesseract OCR + OSD/English fast data", version: "5.5.3", optional: true, recommended: true,
    license: "Apache-2.0", licenseUrl: "https://github.com/tesseract-ocr/tesseract", sizeBytes: 26_573_224, dependencies: [], artifacts: [
      { platform: "win32", arch: "x64", url: "https://github.com/tesseract-ocr/tesseract/releases/download/5.5.3/tesseract-ocr-w64-setup-5.5.3.20260724.exe", sha256: "bee9e3434bd94fd65387d9be28cd467a41f61b1275383b55b0f59a1331270ae4", format: "nsis", executable: "tesseract.exe" },
    ], expectedFiles: ["tesseract.exe", "tessdata/eng.traineddata", "tessdata/osd.traineddata"], capabilityExports: ["ocr"], resourceLimits: { memoryMb: 512 },
  },
  {
    schemaVersion: 1, id: "libretranslate", displayName: "LibreTranslate", version: "pinned-managed-env-v1", optional: true, recommended: false,
    license: "AGPL-3.0", licenseUrl: "https://github.com/LibreTranslate/LibreTranslate", dependencies: [], artifacts: [],
    expectedFiles: [],
    service: { command: "{venvBin}/libretranslate{exe}", args: ["--host", "127.0.0.1", "--port", "{port}"], healthUrl: "http://127.0.0.1:{port}/languages", idleTimeoutMs: 300_000, shutdownTimeoutMs: 5_000 },
    capabilityExports: ["translation"], resourceLimits: { memoryMb: 2_048, cpuPercent: 75 },
  },
  {
    schemaVersion: 1, id: "media-helpers", displayName: "Media helpers (ffmpeg, ffprobe, yt-dlp, Whisper)", version: "managed-v1", optional: true, recommended: false,
    license: "Mixed; shown per packaged artifact", dependencies: [], artifacts: [], expectedFiles: [], capabilityExports: ["media", "transcription"], resourceLimits: { memoryMb: 2_048 },
  },
  {
    schemaVersion: 1, id: "llama.cpp", displayName: "llama.cpp runtime", version: "b10514", optional: true, recommended: false,
    license: "MIT", licenseUrl: "https://github.com/ggml-org/llama.cpp", dependencies: [], artifacts: [
      { platform: "win32", arch: "x64", url: "https://github.com/ggml-org/llama.cpp/releases/download/b10514/llama-b10514-bin-win-cpu-x64.zip", sha256: "8fe85957a2fcf783a9ded10699515632099b4648b419fa6f145c0cd7fb80f1e6", format: "zip", executable: "llama-server.exe" },
      { platform: "win32", arch: "arm64", url: "https://github.com/ggml-org/llama.cpp/releases/download/b10514/llama-b10514-bin-win-cpu-arm64.zip", sha256: "151224f903b59c19490654e40db09381271818cdc532d2eafdfe61980611467d", format: "zip", executable: "llama-server.exe" },
      { platform: "linux", arch: "x64", url: "https://github.com/ggml-org/llama.cpp/releases/download/b10514/llama-b10514-bin-ubuntu-x64.tar.gz", sha256: "17b0be601220b7014180e145292573a23db97128b55ba945b1419b3c1d05954c", format: "tar.gz", executable: "llama-server" },
      { platform: "linux", arch: "arm64", url: "https://github.com/ggml-org/llama.cpp/releases/download/b10514/llama-b10514-bin-ubuntu-arm64.tar.gz", sha256: "db19b0c2284d61246e76079522e954e5d8e7492c8ccf349c8aa1efee2e777252", format: "tar.gz", executable: "llama-server" },
      { platform: "darwin", arch: "x64", url: "https://github.com/ggml-org/llama.cpp/releases/download/b10514/llama-b10514-bin-macos-x64.tar.gz", sha256: "b581a4b255b859524588e8ee2e5c0b4a0fb6cb181a2a3c9708cedb97c4a2a453", format: "tar.gz", executable: "llama-server" },
      { platform: "darwin", arch: "arm64", url: "https://github.com/ggml-org/llama.cpp/releases/download/b10514/llama-b10514-bin-macos-arm64.tar.gz", sha256: "ee56771d48bab5cd3a5cc19c074b903661aec3627d81ccf0a5518215c3e10980", format: "tar.gz", executable: "llama-server" },
    ], expectedFiles: ["llama-server{exe}"], capabilityExports: ["local-models", "local-embeddings"], resourceLimits: { memoryMb: 4_096 },
  },
  {
    schemaVersion: 1, id: "instatic", displayName: "Instatic", version: "pinned-managed-v1", optional: true, recommended: false,
    license: "See packaged integration notice", dependencies: [], artifacts: [],
    expectedFiles: [],
    service: {
      command: "{installDir}/runtime/bun{exe}",
      args: ["run", "--cwd", "{installDir}/app", "dev", "--", "--host", "127.0.0.1", "--port", "{port}", "--strictPort"],
      healthUrl: "http://127.0.0.1:{port}", idleTimeoutMs: 300_000, shutdownTimeoutMs: 5_000,
    },
    capabilityExports: ["cms"], resourceLimits: { memoryMb: 1_024 },
  },
];

export const MANAGED_INTEGRATIONS = raw.map((manifest) => ManagedIntegrationManifestSchema.parse(manifest));

export const REVIEWED_NOT_INTEGRATED = [
  { id: "scriberr", decision: "overlaps Whisper and upstream is paused" },
  { id: "searxng", decision: "future JSON search provider seam; not a reliable cross-platform managed service in this pass" },
  { id: "vane", decision: "competing answer-engine application" },
  { id: "khoj", decision: "competing agent/search/memory core" },
  { id: "activepieces", decision: "generic explicit MCP connector only; no bundled service" },
  { id: "openhands", decision: "competing agent harness" },
  { id: "deepseek-harness", decision: "architecture reference only; no runtime/package/profile dependency" },
] as const;

export function managedIntegration(id: string): ManagedIntegrationManifest | undefined {
  return MANAGED_INTEGRATIONS.find((manifest) => manifest.id === id);
}
