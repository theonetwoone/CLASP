// Soft process budget for Electron — higher ceilings only.
// Does NOT pre-reserve RAM; V8/OS grow as needed up to the limit.

import * as os from "os";

/** Electron V8 (pointer compression) cannot usefully exceed ~4 GiB per isolate. */
export const ELECTRON_V8_HEAP_CAP_MB = 4096;
/** Floor so weak defaults (~1.5 GiB) are not left in place on real machines. */
export const ELECTRON_V8_HEAP_FLOOR_MB = 2048;

/**
 * Soft max-old-space-size (MiB): ~1/4 of system RAM, clamped to [2048, 4096].
 * Override with CLASP_MAX_OLD_SPACE_MB (still clamped to the Electron V8 cap).
 */
export function softMaxOldSpaceMb(): number {
  const env = Number(process.env.CLASP_MAX_OLD_SPACE_MB);
  if (Number.isFinite(env) && env > 0) {
    return Math.max(
      512,
      Math.min(ELECTRON_V8_HEAP_CAP_MB, Math.floor(env)),
    );
  }
  const totalMb = Math.max(1, Math.floor(os.totalmem() / (1024 * 1024)));
  const quarter = Math.floor(totalMb / 4);
  return Math.max(
    ELECTRON_V8_HEAP_FLOOR_MB,
    Math.min(ELECTRON_V8_HEAP_CAP_MB, quarter),
  );
}

/** Extra libuv thread-pool slots for FS/network (soft; tiny overhead). */
export function softUvThreadpoolSize(): number {
  const env = Number(process.env.CLASP_UV_THREADPOOL_SIZE);
  if (Number.isFinite(env) && env >= 4) {
    return Math.min(64, Math.floor(env));
  }
  const cpus = Math.max(1, os.cpus()?.length || 4);
  return Math.min(32, Math.max(8, cpus * 2));
}

/** CLI / env fragments for launchers (Electron binary args). */
export function electronLaunchJsFlags(heapMb = softMaxOldSpaceMb()): string {
  return `--max-old-space-size=${heapMb}`;
}

export function applySoftProcessBudgetEnv(): void {
  if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = String(softUvThreadpoolSize());
  }
}
