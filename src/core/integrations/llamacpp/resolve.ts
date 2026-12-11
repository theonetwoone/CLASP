// Paste-to-find: resolve model names / URLs / org/repo to GGUF candidates.

import { listRepoGgufs, searchHfModels } from "./hf";
import { scoreModelFit, type HardwareProbe, type FitBand } from "./hardware";

export interface ResolvedCandidate {
  hfRepo: string;
  filename: string;
  sizeBytes: number;
  quant: string;
  fitBand: FitBand;
  fitReasons: string[];
  preferred: boolean;
}

export interface ResolveResult {
  ok: boolean;
  message: string;
  queryKind: "url" | "repo" | "repoFile" | "search" | "unknown";
  repo?: string;
  candidates: ResolvedCandidate[];
}

const QUANT_PREF = ["q4_k_m", "q4_k_s", "q5_k_m", "q5_0", "q8_0", "q4_0", "iq4"];

function detectQuant(name: string): string {
  const m = name.toLowerCase().match(/q\d[_a-z0-9]+|iq\d[_a-z0-9]*/i);
  return m ? m[0].toUpperCase() : "unknown";
}

function quantRank(filename: string): number {
  const q = filename.toLowerCase();
  const idx = QUANT_PREF.findIndex((p) => q.includes(p));
  return idx >= 0 ? QUANT_PREF.length - idx : 0;
}

export function parseModelPaste(raw: string): {
  kind: ResolveResult["queryKind"];
  repo?: string;
  filename?: string;
  search?: string;
} {
  const s = String(raw || "").trim();
  if (!s) return { kind: "unknown" };

  const urlMatch = s.match(
    /huggingface\.co\/([^/\s]+)\/([^/\s]+)(?:\/(?:resolve|blob)\/[^/\s]+\/([^?\s]+))?/i,
  );
  if (urlMatch) {
    const repo = `${urlMatch[1]}/${urlMatch[2]}`;
    if (urlMatch[3] && /\.gguf$/i.test(urlMatch[3])) {
      return { kind: "repoFile", repo, filename: decodeURIComponent(urlMatch[3]) };
    }
    return { kind: "repo", repo };
  }

  const repoFile = s.match(/^([\w.-]+\/[\w.-]+)\/(.+\.gguf)$/i);
  if (repoFile) {
    return { kind: "repoFile", repo: repoFile[1], filename: repoFile[2] };
  }

  if (/^[\w.-]+\/[\w.-]+$/.test(s)) {
    return { kind: "repo", repo: s };
  }

  return { kind: "search", search: s };
}

/**
 * Resolve paste → GGUF candidates. Network required for search/repo listing.
 */
export async function resolveModelQuery(
  paste: string,
  opts: { token?: string; hardware?: HardwareProbe } = {},
): Promise<ResolveResult> {
  const parsed = parseModelPaste(paste);
  const hw = opts.hardware;

  const toCandidates = async (
    repo: string,
    files: Array<{ filename: string; sizeBytes: number }>,
  ): Promise<ResolvedCandidate[]> => {
    const instructFirst = [...files].sort((a, b) => {
      const ai = /instruct|it\b|chat/i.test(a.filename) ? 1 : 0;
      const bi = /instruct|it\b|chat/i.test(b.filename) ? 1 : 0;
      if (bi !== ai) return bi - ai;
      return quantRank(b.filename) - quantRank(a.filename);
    });
    return instructFirst.slice(0, 12).map((f, i) => {
      const fit = hw
        ? scoreModelFit(
            {
              sizeBytes: f.sizeBytes || 4_000_000_000,
              minRamGb: Math.max(4, ((f.sizeBytes || 4e9) / 1e9) * 1.2),
              minVramGb: 0,
            },
            hw,
          )
        : { band: "fits" as FitBand, reasons: ["hardware unknown"], rank: 0 };
      return {
        hfRepo: repo,
        filename: f.filename,
        sizeBytes: f.sizeBytes,
        quant: detectQuant(f.filename),
        fitBand: fit.band,
        fitReasons: fit.reasons,
        preferred: i === 0,
      };
    });
  };

  try {
    if (parsed.kind === "repoFile" && parsed.repo && parsed.filename) {
      const files = await listRepoGgufs(parsed.repo, opts.token);
      const hit = files.find(
        (f) => f.filename.toLowerCase() === parsed.filename!.toLowerCase(),
      );
      if (!hit) {
        return {
          ok: false,
          message: `GGUF not found in ${parsed.repo}: ${parsed.filename}`,
          queryKind: "repoFile",
          repo: parsed.repo,
          candidates: [],
        };
      }
      const candidates = await toCandidates(parsed.repo, [hit]);
      return {
        ok: true,
        message: `resolved ${parsed.repo}/${parsed.filename}`,
        queryKind: "repoFile",
        repo: parsed.repo,
        candidates,
      };
    }

    if (parsed.kind === "repo" && parsed.repo) {
      const files = await listRepoGgufs(parsed.repo, opts.token);
      if (!files.length) {
        return {
          ok: false,
          message: `no .gguf files in ${parsed.repo}`,
          queryKind: "repo",
          repo: parsed.repo,
          candidates: [],
        };
      }
      const candidates = await toCandidates(parsed.repo, files);
      return {
        ok: true,
        message: `${files.length} GGUF(s) in ${parsed.repo}`,
        queryKind: "repo",
        repo: parsed.repo,
        candidates,
      };
    }

    if (parsed.kind === "search" && parsed.search) {
      const hits = await searchHfModels(parsed.search, opts.token);
      if (!hits.length) {
        return {
          ok: false,
          message: `no HF GGUF models for “${parsed.search}”`,
          queryKind: "search",
          candidates: [],
        };
      }
      // Expand top hit into files
      const top = hits[0].id;
      const files = await listRepoGgufs(top, opts.token);
      if (!files.length) {
        return {
          ok: false,
          message: `search hit ${top} but no .gguf tree entries`,
          queryKind: "search",
          repo: top,
          candidates: [],
        };
      }
      const candidates = await toCandidates(top, files);
      return {
        ok: true,
        message: `search “${parsed.search}” → ${top} (${hits.length} repo hits)`,
        queryKind: "search",
        repo: top,
        candidates,
      };
    }

    return {
      ok: false,
      message: "paste a model name, org/repo, or huggingface.co URL",
      queryKind: "unknown",
      candidates: [],
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      queryKind: parsed.kind,
      repo: parsed.repo,
      candidates: [],
    };
  }
}
