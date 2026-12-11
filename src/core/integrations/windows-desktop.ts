import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { randomUUID } from "crypto";
import { z } from "zod";
import { integrationManager } from "./manager";

export const DesktopTargetSchema = z.object({ windowId: z.string().min(1), processId: z.number().int().positive(),
  processStartedAt: z.string().min(1), snapshotId: z.string().min(1), elementId: z.string().optional() }).strict();
const point = z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }).strict();
export const DesktopActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("invoke"), target: DesktopTargetSchema }).strict(),
  z.object({ kind: z.literal("focus"), target: DesktopTargetSchema }).strict(),
  z.object({ kind: z.literal("select"), target: DesktopTargetSchema }).strict(),
  z.object({ kind: z.literal("set_text"), target: DesktopTargetSchema, text: z.string() }).strict(),
  z.object({ kind: z.literal("expand"), target: DesktopTargetSchema, expanded: z.boolean() }).strict(),
  z.object({ kind: z.literal("scroll"), target: DesktopTargetSchema, dx: z.number().int().min(-1).max(1), dy: z.number().int().min(-1).max(1) }).strict(),
  z.object({ kind: z.literal("keys"), target: DesktopTargetSchema, keys: z.array(z.string().min(1)).min(1).max(8) }).strict(),
  z.object({ kind: z.literal("pointer"), target: DesktopTargetSchema, screenshotRef: z.string().min(1),
    operation: z.enum(["click", "double_click", "drag"]), from: point, to: point.optional() }).strict(),
]);
export type DesktopTargetRef = z.infer<typeof DesktopTargetSchema>;
const ResponseSchema = z.object({ schemaVersion: z.literal(1), id: z.string(), ok: z.boolean(),
  result: z.record(z.string(), z.unknown()).optional(), error: z.string().optional(), status: z.enum(["failed", "uncertain"]).optional() });

function bundledManifest(): string { return path.resolve(__dirname, "../../native/windows-desktop/manifest.json"); }
export function desktopAvailable(): boolean {
  return process.platform === "win32" && process.arch === "x64" && fs.existsSync(bundledManifest());
}

export class DesktopSession {
  private lease?: Awaited<ReturnType<typeof integrationManager.acquireBundledStdio>>;
  private starting?: Promise<void>;
  private closed = false;
  private buffer = "";
  private pending = new Map<string, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private idle?: NodeJS.Timeout;
  readonly windows = new Map<string, Record<string, unknown>>();
  readonly appGrants = new Set<string>();
  readonly applications = new Map<string, string>();
  constructor(readonly ownerId: string) {}

  private async start(): Promise<void> {
    if (this.closed) throw new Error("desktop session closed; start a new run to renew control");
    if (this.lease) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      if (!desktopAvailable()) throw new Error("Windows desktop helper unavailable; compile CLASP on Windows x64");
      const lease = await integrationManager.acquireBundledStdio(bundledManifest(), this.ownerId);
      if (this.closed) { await lease.release(); throw new Error("desktop session cancelled during startup"); }
      this.lease = lease;
      lease.child.stdout?.setEncoding("utf8");
      lease.child.stdout?.on("data", data => {
        this.buffer += data.toString("utf8");
        if (Buffer.byteLength(this.buffer) > 48 * 1024 * 1024) { void this.close("desktop response exceeded transport limit; action outcome uncertain"); return; }
        let end: number;
        while ((end = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, end).trim(); this.buffer = this.buffer.slice(end + 1);
          if (!line) continue;
          try {
            const response = ResponseSchema.parse(JSON.parse(line));
            const pending = this.pending.get(response.id); if (!pending) continue;
            this.pending.delete(response.id); clearTimeout(pending.timer);
            if (response.ok) pending.resolve(response.result || {});
            else pending.reject(new Error(`${response.status || "failed"}: ${response.error || "desktop action failed"}`));
          } catch { void this.close("invalid helper response; any pending action is uncertain and must not be replayed"); }
        }
      });
      // Drain stderr without allowing helper diagnostics to become instructions.
      lease.child.stderr?.on("data", () => {});
      lease.child.once("error", error => { void this.close(`desktop helper failed: ${error.message}`); });
      lease.child.once("exit", () => { void this.close("desktop helper exited; pending action outcomes are uncertain"); });
      const hello = await this.call("hello", {});
      if (hello.ready !== true || hello.hooksReady !== true) { await this.close("desktop safety hooks unavailable"); throw new Error("desktop helper could not establish takeover detection; capability disabled"); }
    })();
    try { await this.starting; } finally { this.starting = undefined; }
  }

  async call(op: "hello" | "apps" | "open" | "inspect" | "act" | "grant", args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted(); await this.start(); signal?.throwIfAborted();
    if (this.pending.size) throw new Error("desktop worker is busy; await its current action");
    clearTimeout(this.idle);
    const abort = () => { void this.close("desktop cancelled; an in-flight action is uncertain and must not be replayed"); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => { void this.close("desktop operation timed out; action outcome is uncertain; inspect manually before retrying"); }, 15_000);
        this.pending.set(id, { resolve, reject, timer });
        this.lease!.child.stdin!.write(JSON.stringify({ schemaVersion: 1, id, op, args }) + "\n", error => { if (error) void this.close(`desktop channel failed: ${error.message}`); });
      });
      if (result.takenOver === true) throw new Error("user takeover detected; desktop control paused; obtain renewed control in a new run");
      if (Array.isArray(result.windows)) for (const window of result.windows) {
        if (window && typeof window === "object" && typeof window.windowId === "string") this.windows.set(window.windowId, window);
      }
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (!this.closed) this.idle = setTimeout(() => { void this.close("desktop lease idle for five minutes; renew control in a new run"); }, 300_000);
    }
  }

  availableApplications(): Array<{ appId: string; name: string }> {
    const directories = [path.join(process.env.APPDATA || path.join(os.homedir(), "AppData/Roaming"), "Microsoft/Windows/Start Menu/Programs"),
      path.join(process.env.ProgramData || "C:/ProgramData", "Microsoft/Windows/Start Menu/Programs")];
    const items: Array<{ appId: string; name: string }> = [];
    const walk = (directory: string) => {
      let entries: fs.Dirent[]; try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && /\.lnk$/i.test(entry.name)) {
          let id = [...this.applications].find(([, value]) => value === full)?.[0];
          if (!id) { id = randomUUID(); this.applications.set(id, full); }
          items.push({ appId: id, name: entry.name.replace(/\.lnk$/i, "") });
        }
      }
    };
    directories.forEach(walk); return items;
  }

  async close(reason = "desktop session released"): Promise<void> {
    if (this.closed) return; this.closed = true; clearTimeout(this.idle);
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(reason)); }
    this.pending.clear(); this.appGrants.clear(); this.windows.clear(); this.applications.clear();
    await this.lease?.release();
  }
}

const sessions = new Map<string, DesktopSession>();
const stoppedRuns = new Set<string>();
export function desktopSession(runId: string): DesktopSession { if (stoppedRuns.has(runId)) throw new Error("desktop emergency stop is latched for this run; start a new run to renew control"); let session = sessions.get(runId); if (!session) { session = new DesktopSession(runId); sessions.set(runId, session); } return session; }
export async function releaseDesktopSession(runId: string): Promise<void> { const session = sessions.get(runId); sessions.delete(runId); await session?.close(); }
export async function stopDesktopSessions(): Promise<void> { const current = [...sessions.keys()]; current.forEach(id => stoppedRuns.add(id)); await Promise.all(current.map(releaseDesktopSession)); }
