import * as fs from "fs";
import * as os from "os";
import { execFile } from "child_process";
import { llamaModelsDir } from "./paths";
import type { CatalogModel } from "./catalog";

export type FitBand = "fits" | "tight" | "wontFit";

export interface HardwareProbe {
  totalRamGb: number;
  freeRamGb: number;
  freeDiskGb: number;
  gpuName: string | null;
  vramGb: number | null;
  cpuOnly: boolean;
}

export interface FitScore {
  band: FitBand;
  reasons: string[];
  /** Higher = better pick among fits. */
  rank: number;
}

export function probeHardwareSync(): HardwareProbe {
  const totalRamGb = os.totalmem() / 1024 ** 3;
  const freeRamGb = os.freemem() / 1024 ** 3;
  let freeDiskGb = freeRamGb;
  try {
    const dir = llamaModelsDir();
    fs.mkdirSync(dir, { recursive: true });
    // Node has no portable free-disk; approximate with free RAM floor + assume ample.
    // Electron main can refine later; for scoring use freemem as conservative disk proxy
    // when statfs unavailable — still fail visibly on download if disk full.
    freeDiskGb = Math.max(freeRamGb, 20);
  } catch {
    freeDiskGb = 10;
  }
  return {
    totalRamGb: round1(totalRamGb),
    freeRamGb: round1(freeRamGb),
    freeDiskGb: round1(freeDiskGb),
    gpuName: null,
    vramGb: null,
    cpuOnly: true,
  };
}

/** Async probe — tries nvidia-smi for VRAM. */
export async function probeHardware(): Promise<HardwareProbe> {
  const base = probeHardwareSync();
  const gpu = await probeNvidia();
  if (!gpu) return base;
  return {
    ...base,
    gpuName: gpu.name,
    vramGb: gpu.vramGb,
    cpuOnly: false,
  };
}

function probeNvidia(): Promise<{ name: string; vramGb: number } | null> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
      { windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const line = String(stdout || "")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean);
        if (!line) {
          resolve(null);
          return;
        }
        const parts = line.split(",").map((s) => s.trim());
        const name = parts[0] || "NVIDIA GPU";
        const mem = Number(parts[1]);
        if (!Number.isFinite(mem) || mem <= 0) {
          resolve({ name, vramGb: 0 });
          return;
        }
        resolve({ name, vramGb: round1(mem / 1024) });
      },
    );
  });
}

/** Free VRAM in GB (sum across GPUs when multi-GPU). Null if unknown / no NVIDIA. */
export function probeFreeVramGb(): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=memory.free", "--format=csv,noheader,nounits"],
      { windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        let total = 0;
        let any = false;
        for (const line of String(stdout || "").split(/\r?\n/)) {
          const raw = String(line || "").trim().split(",")[0]?.trim();
          if (!raw) continue;
          const mb = Number(raw);
          if (!Number.isFinite(mb) || mb < 0) continue;
          total += mb / 1024;
          any = true;
        }
        resolve(any ? round1(total) : null);
      },
    );
  });
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export interface FitModelInput {
  sizeBytes: number;
  minRamGb: number;
  minVramGb: number;
  paramsB?: number;
}

export function scoreModelFit(
  model: FitModelInput | CatalogModel,
  hw: HardwareProbe,
): FitScore {
  const sizeGb = model.sizeBytes / 1024 ** 3;
  const ramNeed = Math.max(model.minRamGb, sizeGb * 1.2);
  const reasons: string[] = [];
  let band: FitBand = "fits";

  if (hw.freeDiskGb + 0.5 < sizeGb) {
    reasons.push(
      `needs ~${round1(sizeGb)} GB disk, ~${hw.freeDiskGb} GB free estimated`,
    );
    band = "wontFit";
  }

  if (hw.totalRamGb + 0.01 < ramNeed * 0.75) {
    reasons.push(`needs ~${round1(ramNeed)} GB RAM, machine has ${hw.totalRamGb} GB`);
    band = "wontFit";
  } else if (hw.totalRamGb < ramNeed) {
    reasons.push(
      `tight RAM: wants ~${round1(ramNeed)} GB, machine has ${hw.totalRamGb} GB (may swap)`,
    );
    if (band === "fits") band = "tight";
  }

  if (model.minVramGb > 0) {
    if (hw.vramGb == null) {
      reasons.push(
        `prefers ~${model.minVramGb} GB VRAM; GPU unknown — CPU offload may be slow`,
      );
      if (band === "fits") band = "tight";
    } else if (hw.vramGb + 0.01 < model.minVramGb * 0.75) {
      reasons.push(`needs ~${model.minVramGb} GB VRAM, GPU has ${hw.vramGb} GB`);
      band = "wontFit";
    } else if (hw.vramGb < model.minVramGb) {
      reasons.push(`tight VRAM: wants ${model.minVramGb} GB, has ${hw.vramGb} GB`);
      if (band === "fits") band = "tight";
    }
  }

  if (!reasons.length) {
    reasons.push(
      hw.cpuOnly
        ? `fits in ${hw.totalRamGb} GB RAM (CPU)`
        : `fits (${hw.totalRamGb} GB RAM, ${hw.vramGb} GB VRAM)`,
    );
  }

  const rank =
    band === "fits"
      ? 1000 + (model.paramsB ?? sizeGb) * 10
      : band === "tight"
        ? 500 + (model.paramsB ?? sizeGb)
        : (model.paramsB ?? sizeGb);

  return { band, reasons, rank };
}

export function suggestBestCatalogFit(
  catalog: CatalogModel[],
  hw: HardwareProbe,
): CatalogModel | null {
  const scored = catalog
    .map((m) => ({ m, fit: scoreModelFit(m, hw) }))
    .filter((x) => x.fit.band === "fits")
    .sort((a, b) => {
      // Featured picks lead when they fit; otherwise pure hardware rank.
      const feat = Number(b.m.featured === true) - Number(a.m.featured === true);
      if (feat !== 0) return feat;
      const priority = (b.m.featuredPriority ?? 0) - (a.m.featuredPriority ?? 0);
      if (feat === 0 && a.m.featured && b.m.featured && priority !== 0) return priority;
      return b.fit.rank - a.fit.rank;
    });
  return scored[0]?.m ?? null;
}
