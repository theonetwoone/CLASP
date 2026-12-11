// Durable MCP client server configs — project (.clasp/) and global (~/.clasp/).
// Enabled servers are connected at runtime and exposed as mcp_<server>_<tool> tools.

import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { createHash, randomUUID } from "crypto";
import { claspHome } from "../paths";
import { getExtraSecret, setEncryptedExtraSecret } from "../secure-secrets";

export type McpClientScope = "project" | "global";
export type McpClientStatus = "pending" | "enabled" | "disabled" | "error";
export type McpClientTransport = "http" | "stdio";

export interface McpRemoteToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  schemaHash?: string;
}

export interface McpClientServer {
  id: string;
  name: string;
  scope: McpClientScope;
  transport: McpClientTransport;
  /** Streamable HTTP / SSE endpoint (http transport). */
  url?: string;
  /** Stdio command (stdio transport). */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  envRefs?: Record<string, string>;
  headers?: Record<string, string>;
  headerRefs?: Record<string, string>;
  /** Managed installation receipt, never an executable recipe. */
  managedInstall?: { id: string; version: string; receiptHash: string };
  status: McpClientStatus;
  tools: McpRemoteToolInfo[];
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  /** Who added it. */
  proposedBy?: "user" | "agent";
}

interface StoreFile {
  schemaVersion?: 2;
  servers: McpClientServer[];
}

const JsonObject = z.record(z.string(), z.unknown());
export const McpRemoteToolSchema = z.object({ name: z.string().min(1), description: z.string(), inputSchema: JsonObject.optional(),
  outputSchema: JsonObject.optional(), annotations: JsonObject.optional(), schemaHash: z.string().optional() }).passthrough();
export const McpClientServerSchema = z.object({ id: z.string().min(1), name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  scope: z.enum(["project", "global"]), transport: z.enum(["http", "stdio"]), url: z.string().optional(), command: z.string().optional(),
  args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(), envRefs: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(), headerRefs: z.record(z.string(), z.string()).optional(),
  status: z.enum(["pending", "enabled", "disabled", "error"]), tools: z.array(McpRemoteToolSchema),
  lastError: z.string().optional(), createdAt: z.number(), updatedAt: z.number(), proposedBy: z.enum(["user", "agent"]).optional(),
  managedInstall: z.object({ id: z.string(), version: z.string(), receiptHash: z.string() }).strict().optional(),
}).passthrough();

export function mcpIdentity(server: Pick<McpClientServer, "id" | "scope" | "url" | "command" | "args">): string {
  return createHash("sha256").update(JSON.stringify([server.id, server.scope, server.url, server.command, server.args])).digest("hex");
}
export function protectMcpEnvironment(server: McpClientServer): McpClientServer {
  const env = { ...server.env }, envRefs = { ...server.envRefs };
  for (const [key, value] of Object.entries(env)) {
    if (!/(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTHORIZATION|CREDENTIAL|PRIVATE_KEY)/i.test(key)) continue;
    if (/\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}/.test(value)) continue;
    const ref = `mcp:${mcpIdentity(server)}:env:${key}`;
    setEncryptedExtraSecret(ref, value); // fail closed before removing the original
    envRefs[key] = ref; delete env[key];
  }
  const headers={...server.headers},headerRefs={...server.headerRefs};
  for(const [key,value] of Object.entries(headers)){
    if(!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)||/[\r\n]/.test(value))throw new Error("Invalid MCP HTTP header");
    if(/\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}/.test(value))continue;
    const ref=`mcp:${mcpIdentity(server)}:header:${key.toLowerCase()}`;
    setEncryptedExtraSecret(ref,value);headerRefs[key]=ref;delete headers[key];
  }
  return { ...server, env, envRefs, headers, headerRefs };
}
function interpolateMcpEnvironment(value:string):string{
  return value.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g,(_match,name:string)=>{
    const resolved=process.env[name];if(!resolved)throw new Error(`MCP environment variable unavailable: ${name}`);return resolved;
  });
}
export function resolveMcpHeaders(server:McpClientServer):Record<string,string>{
  const headers={...server.headers};
  for(const [key,ref] of Object.entries(server.headerRefs||{})){
    if(!ref.startsWith(`mcp:${mcpIdentity(server)}:header:`))throw new Error("MCP header credential belongs to another server");
    const value=getExtraSecret(ref);if(value===undefined)throw new Error(`MCP header credential unavailable: ${key}`);headers[key]=value;
  }
  return Object.fromEntries(Object.entries(headers).map(([key,value])=>{const resolved=interpolateMcpEnvironment(value);if(/[\r\n]/.test(resolved))throw new Error("Invalid MCP header value");return[key,resolved];}));
}
/**
 * Process environment keys a stdio MCP server is allowed to inherit.
 *
 * The transport is given the server's configured env as its WHOLE environment.
 * That is correct for secrets (nothing leaks implicitly) but it broke every
 * aggregator that shells out to `npx` / `uv` / a JDK: the unified MCP started,
 * but its REA/Ghidra/IDA backends could not spawn without PATH/SystemRoot, so
 * it advertised only its 25 local wrapper tools instead of 232 backend tools.
 * Only launch/locale facts are inherited; credentials still require explicit
 * server config or envRefs.
 */
const INHERITED_MCP_ENV_KEYS: readonly string[] = [
  "PATH", "Path", "PATHEXT", "COMSPEC", "ComSpec",
  "SYSTEMROOT", "SystemRoot", "WINDIR",
  "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
  "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "JAVA_HOME", "GHIDRA_INSTALL_DIR",
];

export function resolveMcpEnvironment(server: McpClientServer): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const key of INHERITED_MCP_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.length) inherited[key] = value;
  }
  const env = { ...inherited, ...server.env };
  for (const [key, ref] of Object.entries(server.envRefs || {})) {
    if (!ref.startsWith(`mcp:${mcpIdentity(server)}:env:`)) throw new Error(`MCP credential reference does not belong to ${server.name}`);
    const value = getExtraSecret(ref);
    if (value === undefined) throw new Error(`MCP credential unavailable: ${key}; reconnect in Tools settings`);
    env[key] = value;
  }
  return Object.fromEntries(Object.entries(env).map(([key,value])=>[key,interpolateMcpEnvironment(value)]));
}

function globalStorePath(): string {
  return path.join(claspHome(), "mcp-clients.json");
}

function projectStorePath(root: string): string {
  return path.join(root, ".clasp", "mcp-clients.json");
}

export function readMcpStore(file: string): StoreFile {
  try {
    // A UTF-8 BOM is legal on disk and fatal to JSON.parse, and Windows editors/PowerShell write one
    // by default. Without this strip, a hand-edited or script-saved config became permanently
    // "needs repair" even though it was valid JSON — MEASURED 2026-10-21: a 3 MB store was refused
    // over its first three bytes (ef bb bf) while every other byte parsed.
    const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const raw = z.object({ schemaVersion: z.literal(2).optional(), servers: z.array(McpClientServerSchema) }).passthrough().parse(JSON.parse(text));
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 2, servers: [] };
    // Carry the cause. "needs repair" alone told the run nothing about what was wrong, so it could
    // not even report whether the file was truncated, BOM'd, or schema-mismatched.
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`MCP configuration needs repair; original preserved: ${file} — ${cause}`);
  }
}
const readStore = readMcpStore;

function writeStore(file: string, store: StoreFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...store, schemaVersion: 2 }, null, 2));
  fs.renameSync(tmp, file);
}

export function safeMcpServerName(raw: string): string | null {
  let n = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  if (!n) return null;
  // JSON hostnames like 127_0_0_1 need a letter prefix.
  if (!/^[a-z]/.test(n)) n = `mcp_${n}`.slice(0, 32);
  if (!/^[a-z][a-z0-9_]*$/.test(n)) return null;
  return n;
}

export function safeMcpToolSuffix(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "tool";
}

/** Local registry name for a remote MCP tool. */
export function mcpLocalToolName(serverName: string, remoteTool: string): string {
  return `mcp_${safeMcpServerName(serverName) || "srv"}_${safeMcpToolSuffix(remoteTool)}`;
}

/** Merge global + project; project wins on same name. */
export function listMcpClientServers(projectRoot?: string): McpClientServer[] {
  const byName = new Map<string, McpClientServer>();
  for (const s of readStore(globalStorePath()).servers) byName.set(s.name, { ...s, scope: "global" });
  if (projectRoot) {
    for (const s of readStore(projectStorePath(projectRoot)).servers) {
      byName.set(s.name, { ...s, scope: "project" });
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function storePathFor(scope: McpClientScope, projectRoot: string): string {
  return scope === "global" ? globalStorePath() : projectStorePath(projectRoot);
}

export function getMcpClientServer(
  projectRoot: string,
  idOrName: string,
): McpClientServer | null {
  const key = String(idOrName || "").trim();
  if (!key) return null;
  return (
    listMcpClientServers(projectRoot).find((s) => s.id === key || s.name === key) ||
    null
  );
}

export function upsertMcpClientServer(
  projectRoot: string,
  server: McpClientServer,
): { ok: boolean; server?: McpClientServer; error?: string } {
  const name = safeMcpServerName(server.name);
  if (!name) return { ok: false, error: "invalid server name" };
  const scope = server.scope === "global" ? "global" : "project";
  if (scope === "project" && !projectRoot) {
    return { ok: false, error: "project root required for project scope" };
  }
  const file = storePathFor(scope, projectRoot);
  const store = readStore(file);
  const now = Date.now();
  const next: McpClientServer = protectMcpEnvironment(McpClientServerSchema.parse({
    ...server,
    name,
    scope,
    updatedAt: now,
    createdAt: server.createdAt || now,
  }));
  const idx = store.servers.findIndex((s) => s.id === next.id || s.name === next.name);
  if (idx >= 0) store.servers[idx] = { ...store.servers[idx], ...next };
  else store.servers.push(next);
  writeStore(file, store);
  // A project override must not delete the user's global connection.
  return { ok: true, server: next };
}

export function removeMcpClientServer(
  projectRoot: string,
  idOrName: string,
): { ok: boolean; error?: string } {
  const key = String(idOrName || "").trim();
  if (!key) return { ok: false, error: "missing id" };
  let found = false;
  const selected = getMcpClientServer(projectRoot, key);
  if (!selected) return { ok: false, error: "server not found" };
  for (const file of [storePathFor(selected.scope, projectRoot)]) {
    const store = readStore(file);
    const next = store.servers.filter((s) => s.id !== selected.id);
    if (next.length !== store.servers.length) {
      writeStore(file, { servers: next });
      found = true;
    }
  }
  return found ? { ok: true } : { ok: false, error: "server not found" };
}

export function setMcpClientServerStatus(
  projectRoot: string,
  idOrName: string,
  status: McpClientStatus,
  patch?: Partial<Pick<McpClientServer, "tools" | "lastError">>,
): { ok: boolean; server?: McpClientServer; error?: string } {
  const cur = getMcpClientServer(projectRoot, idOrName);
  if (!cur) return { ok: false, error: "server not found" };
  return upsertMcpClientServer(projectRoot, {
    ...cur,
    status,
    ...(patch?.tools ? { tools: patch.tools } : {}),
    lastError: patch?.lastError,
  });
}

/**
 * Parse a Cursor-style mcpServers snippet or a single server object / URL.
 * Returns one or more draft servers (status pending) without writing disk.
 */
export function parseMcpClientInput(
  raw: string,
  preferredName?: string,
): { ok: boolean; drafts?: Array<Omit<McpClientServer, "id" | "scope" | "createdAt" | "updatedAt">>; error?: string } {
  const text = String(raw || "").trim();
  if (!text) return { ok: false, error: "empty input" };

  // Bare URL
  if (/^https?:\/\//i.test(text) && !text.includes("{")) {
    const name = safeMcpServerName(preferredName || hostNameFromUrl(text) || "remote");
    if (!name) return { ok: false, error: "invalid name" };
    return {
      ok: true,
      drafts: [
        {
          name,
          transport: "http",
          url: text.replace(/\/$/, ""),
          status: "pending",
          tools: [],
          proposedBy: "user",
        },
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "expected a URL or JSON mcpServers snippet" };
  }

  const drafts: Array<Omit<McpClientServer, "id" | "scope" | "createdAt" | "updatedAt">> = [];

  const asServer = (
    nameHint: string,
    cfg: Record<string, unknown>,
  ): Omit<McpClientServer, "id" | "scope" | "createdAt" | "updatedAt"> | null => {
    const name = safeMcpServerName(preferredName || nameHint);
    if (!name) return null;
    const url = String(cfg.url || cfg.serverUrl || "").trim();
    if (url && /^https?:\/\//i.test(url)) {
      return {
        name,
        transport: "http",
        url: url.replace(/\/$/, ""),
        ...(cfg.headers&&typeof cfg.headers==="object"&&!Array.isArray(cfg.headers)?{headers:Object.fromEntries(Object.entries(cfg.headers as Record<string,unknown>).map(([key,value])=>[key,String(value)]))}:{}),
        status: "pending",
        tools: [],
        proposedBy: "user",
      };
    }
    const command = String(cfg.command || "").trim();
    if (command) {
      const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
      const env =
        cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
          ? Object.fromEntries(
              Object.entries(cfg.env as Record<string, unknown>).map(([k, v]) => [
                k,
                String(v ?? ""),
              ]),
            )
          : undefined;
      return {
        name,
        transport: "stdio",
        command,
        args,
        env,
        status: "pending",
        tools: [],
        proposedBy: "user",
      };
    }
    return null;
  };

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const nested =
      obj.mcpServers && typeof obj.mcpServers === "object"
        ? (obj.mcpServers as Record<string, unknown>)
        : null;
    if (nested) {
      for (const [key, val] of Object.entries(nested)) {
        if (!val || typeof val !== "object") continue;
        const d = asServer(key, val as Record<string, unknown>);
        if (d) drafts.push(d);
      }
    } else {
      const d = asServer(preferredName || "remote", obj);
      if (d) drafts.push(d);
    }
  }

  if (!drafts.length) {
    return {
      ok: false,
      error: "no MCP server found — need { url } or { command, args } (Cursor mcpServers JSON ok)",
    };
  }
  return { ok: true, drafts };
}

function hostNameFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/\./g, "_").slice(0, 24);
  } catch {
    return "remote";
  }
}

export function newMcpClientId(): string {
  return `mcs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
