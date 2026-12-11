import * as fs from "fs";
import * as path from "path";
import { integrationManager } from "../manager";
import { adminUrl, instaticDir } from "./paths";
import { normalizeInstaticConfig, type InstaticConfig } from "./types";

/** Compatibility adapter for the former project-local Instatic/Bun installer. */
export const BUN_INSTALL_SCRIPT = "managed-component-catalog-only";

export function managedBunRoot(): string {
  return path.join(integrationManager.installDir("instatic"), "runtime");
}

export function managedBunPath(): string {
  return path.join(managedBunRoot(), process.platform === "win32" ? "bun.exe" : "bun");
}

export interface InstaticRuntimeState {
  pid: number;
  port: number;
  url: string;
  dir: string;
  startedAt: string;
}

export async function whichBun(): Promise<string | null> {
  const candidate = managedBunPath();
  return fs.existsSync(candidate) ? candidate : null;
}

export async function installManagedBun(): Promise<{ ok: boolean; message: string; path?: string }> {
  const status = integrationManager.status("instatic");
  return {
    ok: false,
    message: status.repair || "Bun is installed only as part of the pinned, checksummed Instatic managed component.",
  };
}

/** Retained for source compatibility; injection may not bypass the managed catalog. */
export interface InstaticInstallDeps {
  findBun?: () => Promise<string | null>;
  installBun?: () => Promise<{ ok: boolean; message: string; path?: string }>;
}

export async function installInstatic(
  projectRoot: string,
  cfg?: InstaticConfig,
  _deps: InstaticInstallDeps = {},
): Promise<{ ok: boolean; message: string; dir: string; bunInstalled?: boolean; bun?: string }> {
  const dir = instaticDir(projectRoot, cfg);
  try {
    const status = await integrationManager.install("instatic");
    return {
      ok: status.installed,
      message: status.installed
        ? `Installed pinned Instatic ${status.version} under the CLASP-managed integration store.`
        : status.repair || "Instatic installation did not complete.",
      dir,
      bunInstalled: status.installed,
      bun: status.installed ? managedBunPath() : undefined,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), dir };
  }
}

function runtimeState(projectRoot: string, cfg?: InstaticConfig): InstaticRuntimeState | undefined {
  const status = integrationManager.status("instatic");
  if (!status.running || !status.endpoint) return undefined;
  const parsed = new URL(status.endpoint);
  return {
    pid: status.pid || 0,
    port: Number(parsed.port),
    url: status.endpoint,
    dir: instaticDir(projectRoot, cfg),
    startedAt: new Date().toISOString(),
  };
}

export async function startInstatic(
  projectRoot: string,
  cfg?: InstaticConfig,
): Promise<{ ok: boolean; message: string; state?: InstaticRuntimeState; portChanged?: boolean }> {
  const requested = normalizeInstaticConfig(cfg).port;
  try {
    await integrationManager.start("instatic");
    const state = runtimeState(projectRoot, cfg);
    if (!state) return { ok: false, message: "Instatic started without a healthy managed endpoint." };
    return {
      ok: true,
      message: `Instatic is healthy at ${state.url}; its managed lease will idle-stop after five minutes.`,
      state,
      portChanged: state.port !== requested,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function stopInstatic(_projectRoot: string): Promise<{ ok: boolean; message: string }> {
  try {
    await integrationManager.stop("instatic");
    return { ok: true, message: "Stopped the CLASP-owned Instatic process." };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function statusInstatic(
  projectRoot: string,
  cfg?: InstaticConfig,
): Promise<{
  ok: boolean; enabled: boolean; installed: boolean; dependenciesReady: boolean;
  running: boolean; reachable: boolean; bun: string | null; bunManaged: boolean;
  dir: string; url: string; port: number; message: string; runtime: InstaticRuntimeState | null;
}> {
  const normalized = normalizeInstaticConfig(cfg);
  const status = integrationManager.status("instatic");
  const runtime = runtimeState(projectRoot, cfg) || null;
  const url = runtime?.url || adminUrl(normalized.port);
  return {
    ok: true,
    enabled: normalized.enabled,
    installed: status.installed,
    dependenciesReady: status.installed,
    running: status.running,
    reachable: status.healthy && status.running,
    bun: status.installed ? managedBunPath() : null,
    bunManaged: true,
    dir: instaticDir(projectRoot, cfg),
    url,
    port: runtime?.port || normalized.port,
    message: [
      `Instatic ${status.installed ? `installed (${status.version})` : "not installed"}`,
      `service ${status.running ? "running" : "stopped"}`,
      status.repair || "managed component catalog ready",
    ].join(" · "),
    runtime,
  };
}
