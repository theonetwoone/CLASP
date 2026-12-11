/**
 * CLASP headless sidecar.
 *
 * Runs the real desktop EngineSession (same tools, contracts, evidence and
 * finish gates) without Electron, and exposes it on localhost so a native
 * client — the Android app — can operate the actual engine instead of a
 * reduced reimplementation.
 *
 * Security posture: bind loopback only by default. The process can execute
 * arbitrary tools in the project, so `--trusted` is an explicit local grant;
 * without it every approval request is queued for the client to answer.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { URL } from "node:url";
import { EngineSession } from "../main/engine-session";
import { loadConfig, saveGlobalConfig, type ProviderConfig, type ProviderName } from "../core/config";
import { isRealProviderName } from "../core/providers";
import type { EngineEvent } from "../core/events";
import type { ApprovalDecision, ApprovalRequest } from "../core/tools/registry";

interface PendingApproval {
  id: string;
  request: ApprovalRequest;
  createdAt: number;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

interface RecordedEvent {
  seq: number;
  event: EngineEvent;
}

interface ServerOptions {
  root: string;
  host: string;
  port: number;
  trusted: boolean;
  provider?: string;
  model?: string;
  baseUrl?: string;
}

function parseArgs(argv: string[]): ServerOptions {
  const options: ServerOptions = {
    root: process.cwd(),
    host: "127.0.0.1",
    port: 8765,
    trusted: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") options.root = path.resolve(String(argv[++i] || ""));
    else if (arg === "--port") options.port = Number(argv[++i] || 8765);
    else if (arg === "--host") options.host = String(argv[++i] || "127.0.0.1");
    else if (arg === "--trusted") options.trusted = true;
    else if (arg === "--provider") options.provider = String(argv[++i] || "");
    else if (arg === "--model") options.model = String(argv[++i] || "");
    else if (arg === "--base-url") options.baseUrl = String(argv[++i] || "");
  }
  if (!Number.isFinite(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error("--port must be a valid TCP port");
  }
  if (!fs.existsSync(options.root) || !fs.statSync(options.root).isDirectory()) {
    throw new Error(`project root is not a directory: ${options.root}`);
  }
  return options;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(data.length),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  res.end(data);
}

async function readJson(req: http.IncomingMessage, limit = 2_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(part);
  }
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON object required");
  }
  return parsed as Record<string, unknown>;
}

function createRuntime(options: ServerOptions) {
  let session: EngineSession;
  let seq = 0;
  let starting = false;
  const events: RecordedEvent[] = [];
  const approvals = new Map<string, PendingApproval>();
  let approvalSeq = 0;

  function broadcast(event: EngineEvent): void {
    seq += 1;
    events.push({ seq, event });
    if (events.length > 4000) events.splice(0, events.length - 4000);
  }

  function askPermission(request: ApprovalRequest): Promise<ApprovalDecision> {
    if (options.trusted) return Promise.resolve("allow");
    const id = `approval_${++approvalSeq}`;
    const createdAt = Date.now();
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        if (!approvals.delete(id)) return;
        resolve("deny");
      }, 120_000);
      timer.unref?.();
      approvals.set(id, { id, request, createdAt, resolve, timer });
    });
  }

  function createSession(): EngineSession {
    return new EngineSession({
      projectRoot: options.root,
      emit: broadcast,
      askPermission,
    });
  }

  session = createSession();

  function configure(body: Record<string, unknown>): void {
    const provider = String(body.provider || "").trim();
    const model = String(body.model || "").trim();
    if (!isRealProviderName(provider)) throw new Error(`unsupported provider: ${provider}`);
    if (!model) throw new Error("model is required");
    const next: ProviderConfig = {
      provider: provider as ProviderName,
      model,
      ...(String(body.baseUrl || "").trim() ? { baseUrl: String(body.baseUrl).trim() } : {}),
      ...(String(body.apiKey || "").trim() ? { apiKey: String(body.apiKey).trim() } : {}),
      toolMode: "auto",
    };
    saveGlobalConfig({ provider: next });
    session = createSession();
    broadcast({
      type: "status",
      timestamp: Date.now(),
      data: { message: `provider configured: ${provider} / ${model}` },
      mascotActivity: "idle" as never,
      mascotStickyMs: 0,
      mascotStatus: "provider configured",
    } as EngineEvent);
  }

  return {
    get session() { return session; },
    get root() { return options.root; },
    get trusted() { return options.trusted; },
    eventsAfter(after: number): { events: RecordedEvent[]; next: number } {
      const filtered = events.filter((entry) => entry.seq > after);
      return { events: filtered, next: seq };
    },
    approvals(): Array<{ id: string; request: ApprovalRequest; createdAt: number }> {
      return [...approvals.values()].map(({ id, request, createdAt }) => ({ id, request, createdAt }));
    },
    resolveApproval(id: string, decision: string): boolean {
      const pending = approvals.get(id);
      if (!pending) return false;
      approvals.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(decision as ApprovalDecision);
      return true;
    },
    configure,
    setProject(root: string): { ok: true; root: string } {
      const target = path.resolve(String(root || "").trim());
      if (!target || !fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        throw new Error(`project root is not a directory: ${root}`);
      }
      options.root = target;
      session.setProjectRoot(target);
      broadcast({
        type: "status",
        timestamp: Date.now(),
        data: { message: `project root: ${target}` },
        mascotActivity: "idle" as never,
        mascotStickyMs: 0,
        mascotStatus: "project root changed",
      } as EngineEvent);
      return { ok: true, root: target };
    },
    reset(): void {
      for (const pending of approvals.values()) {
        clearTimeout(pending.timer);
        pending.resolve("deny");
      }
      approvals.clear();
      session.cancel();
      session = createSession();
    },
    async run(body: Record<string, unknown>): Promise<{ started: boolean }> {
      const task = String(body.task || "").trim();
      if (!task) throw new Error("task is required");
      if (starting || session.getState().running) {
        throw new Error("a run is already active — cancel it first");
      }
      starting = true;
      // `runTask` does real preparation (clarify/contract/context) before it
      // returns a run id. Do not hold the HTTP request open for that work: start
      // it, answer immediately, and let the event stream carry progress. A
      // rejected preparation is emitted as an error event, never swallowed.
      void session
        .runTask(task, [], {
          effort: "standard",
          researchStance: "auto",
          goalMode: body.goalMode === true,
          planMode: false,
          fullAccessForRun: options.trusted,
          allowHistoryImport: body.allowHistoryImport === true,
        })
        .catch((error: unknown) => {
          broadcast({
            type: "error",
            timestamp: Date.now(),
            data: { error: error instanceof Error ? error.message : String(error) },
            mascotActivity: "error" as never,
            mascotStickyMs: 2500,
            mascotStatus: "the task could not start",
          } as EngineEvent);
        })
        .finally(() => {
          starting = false;
        });
      return { started: true };
    },
  };
}

const options = parseArgs(process.argv.slice(2));
// Keep the global config path inside the user's normal CLASP home; the sidecar
// does not invent a second credential store.
if (!process.env.CLASP_HOME) {
  process.env.CLASP_HOME = path.join(require("node:os").homedir(), ".clasp");
}
const runtime = createRuntime(options);
if (options.provider || options.model) {
  const provider = options.provider || "";
  const model = options.model || "";
  if (!provider || !model) {
    console.error("[clasp-sidecar] --provider and --model must be supplied together");
    process.exit(2);
  }
  try {
    runtime.configure({
      provider,
      model,
      baseUrl: options.baseUrl || "",
      apiKey: process.env.CLASP_SIDECAR_API_KEY || "",
    });
    console.log(`[clasp-sidecar] configured ${provider} / ${model}`);
  } catch (error) {
    console.error(`[clasp-sidecar] configuration failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    });
    res.end();
    return;
  }
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname;
    if (req.method === "GET" && pathname === "/health") {
      json(res, 200, {
        ok: true,
        service: "clasp-sidecar",
        root: runtime.root,
        trusted: runtime.trusted,
        pid: process.pid,
        running: runtime.session.getState().running,
      });
      return;
    }
    if (req.method === "GET" && pathname === "/state") {
      json(res, 200, { ok: true, state: runtime.session.getState() });
      return;
    }
    if (req.method === "GET" && pathname === "/config") {
      const config = loadConfig(runtime.root);
      json(res, 200, {
        ok: true,
        provider: {
          provider: config.provider.provider,
          model: config.provider.model,
          baseUrl: config.provider.baseUrl || "",
          hasApiKey: Boolean(config.provider.apiKey),
        },
      });
      return;
    }
    if (req.method === "POST" && pathname === "/config") {
      runtime.configure(await readJson(req));
      json(res, 200, { ok: true, configured: true });
      return;
    }
    if (req.method === "POST" && pathname === "/project") {
      const body = await readJson(req);
      json(res, 200, runtime.setProject(String(body.root || "")));
      return;
    }
    if (req.method === "GET" && pathname === "/events") {
      const after = Number(url.searchParams.get("after") || 0);
      json(res, 200, { ok: true, ...runtime.eventsAfter(Number.isFinite(after) ? after : 0) });
      return;
    }
    if (req.method === "GET" && pathname === "/approvals") {
      json(res, 200, { ok: true, approvals: runtime.approvals() });
      return;
    }
    if (req.method === "POST" && pathname.startsWith("/approvals/")) {
      const id = decodeURIComponent(pathname.slice("/approvals/".length));
      const body = await readJson(req);
      const decision = String(body.decision || "deny");
      const resolved = runtime.resolveApproval(id, decision);
      json(res, resolved ? 200 : 404, { ok: resolved });
      return;
    }
    if (req.method === "POST" && pathname === "/run") {
      const body = await readJson(req);
      const result = await runtime.run(body);
      json(res, 200, { ok: true, ...result });
      return;
    }
    if (req.method === "POST" && pathname === "/steer") {
      const body = await readJson(req);
      json(res, 200, runtime.session.steer(String(body.text || "")));
      return;
    }
    if (req.method === "POST" && pathname === "/cancel") {
      json(res, 200, runtime.session.cancel());
      return;
    }
    if (req.method === "POST" && pathname === "/shutdown") {
      json(res, 200, { ok: true, pid: process.pid });
      setTimeout(() => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
      }, 100).unref();
      return;
    }
    if (req.method === "POST" && pathname === "/reset") {
      runtime.reset();
      json(res, 200, { ok: true });
      return;
    }
    json(res, 404, { ok: false, error: `not found: ${req.method} ${pathname}` });
  } catch (error) {
    json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(options.port, options.host, () => {
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : options.port;
  console.log(`[clasp-sidecar] root=${options.root}`);
  console.log(`[clasp-sidecar] listening on http://${options.host}:${port}`);
  console.log(`[clasp-sidecar] trusted=${options.trusted}${options.trusted ? " (tools auto-approved)" : " (approvals queued)"}`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
