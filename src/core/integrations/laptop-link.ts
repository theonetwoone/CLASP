// Laptop-side transport for CLASP Link. Pairing is main-process only. No
// caller-provided URL, headers or host tools can cross this boundary.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual,
  X509Certificate, type KeyObject,
} from "node:crypto";
import * as fs from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { connect } from "node:tls";

type Endpoint = { address: string; port: number; pin: string };
type Model = { model: string; binding: string; vision: boolean; contextTokens: number; maxOutputTokens: number };
type Session = { host: Endpoint; token: string; name: string; model: Model; busy: boolean };
type Json = Record<string, unknown>;
export type LaptopStatus = Partial<Model> & {
  connected: boolean; remembered: boolean; name?: string; address?: string; busy?: boolean;
};
export type LaptopStorage = {
  path: string;
  encode: (plain: string) => Buffer;
  decode: (encrypted: Buffer) => string;
  /** Only accepted in a standalone Node test process. Never set in Electron. */
  testLoopback?: boolean;
};

class LinkError extends Error {
  constructor(message: string, readonly invalidate = false) { super(message); }
}
const malformed = () => new LinkError("Invalid CLASP Link response. Enable laptop model sharing on the PC.", true);
const disconnected = () => new LinkError("Connect to the sharing PC first.");
const failed = () => new LinkError("Cannot reach the sharing PC. Check the connection and CLASP Link.");
const changed = () => new LinkError("The PC model changed. Review the selected model and start a new run.");
const invalidCode = () => new LinkError("Paste a complete CLASP2 pairing code from the sharing PC.");
const secret = (value: unknown): value is string => typeof value === "string" && value.length === 43 && /^[A-Za-z0-9_-]+$/.test(value);
const object = (value: unknown): value is Json => typeof value === "object" && !!value && !Array.isArray(value);
const tailnet = (ip: string) => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);

const tailnetRequired = () => new LinkError("Connect this laptop to Tailscale before using this address.");
const query = promisify(execFile);
// Match the exact checks in LinkServer.Tailscale, including on renamed adapters.
// The command is constant. No user or network content is passed to the process.
const inspectTunnel = [
  "$ErrorActionPreference='Stop'",
  "$svc=[Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\Tailscale','ImagePath','')",
  "if ($svc -notmatch '\\\\tailscaled\\.exe(?=[\"\\s]|$)') {exit 1}",
  "foreach ($nic in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {",
  "if ($nic.OperationalStatus -eq 'Up' -and $nic.Description -match '^Tailscale Tunnel(?: #\\d+)?$') {",
  "foreach ($entry in $nic.GetIPProperties().UnicastAddresses) { $entry.Address.ToString() }",
  "}}",
].join("\n");
let tunnel: { address: string; fingerprint: string; expires: number } | undefined;

function localTailnet() {
  return Object.entries(networkInterfaces()).flatMap(([name, items]) =>
    (items || []).filter(x => !x.internal && x.family === "IPv4" && tailnet(x.address))
      .map(x => ({name, address:x.address, mac:x.mac})));
}

function checkDestination(address: string, testLoopback = false): void {
  if (!isIPv4(address)) throw invalidCode();
  if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)) return;
  if (testLoopback && !process.versions.electron && address === "127.0.0.1") return;
  if (tailnet(address)) {
    if (process.platform !== "win32" || !localTailnet().length) throw tailnetRequired();
    return;
  }
  throw new LinkError("Use a private IPv4 LAN or Tailscale address from CLASP Link.");
}

// Never infer a private connection from the carrier NAT range alone. Check
// local addresses before every socket, cache only the OS identity check.
async function sourceAddress(address: string, testLoopback: boolean, signal: AbortSignal) {
  checkDestination(address,testLoopback);
  if (!tailnet(address)) return address === "127.0.0.1" ? address : undefined;
  const root = process.env.SystemRoot;
  if (!root) throw tailnetRequired();
  const candidates = localTailnet();
  const fingerprint = JSON.stringify(candidates);
  if (tunnel && tunnel.fingerprint === fingerprint && tunnel.expires > Date.now()) return tunnel.address;
  tunnel = undefined;
  try {
    const { stdout } = await query(join(root,"System32","WindowsPowerShell","v1.0","powershell.exe"),
      ["-NoLogo","-NoProfile","-NonInteractive","-Command",inspectTunnel],
      {windowsHide:true, signal, encoding:"utf8", timeout:3500, maxBuffer:8192});
    const addresses = stdout.trim().split(/\s+/);
    const matches = candidates.filter(x => addresses.includes(x.address));
    if (matches.length === 1 && JSON.stringify(localTailnet()) === fingerprint) {
      tunnel = {address:matches[0].address, fingerprint, expires:Date.now()+15000};
      return tunnel.address;
    }
  } catch { /* An unverifiable tunnel is not a private LAN. */ }
  throw tailnetRequired();
}

function parse(code: string, loopback = false) {
  if (typeof code !== "string" || code.length > 256) throw invalidCode();
  const parts = code.trim().split("|");
  const [version, address, raw, pin, pass] = parts;
  const port = Number(raw);
  if (parts.length !== 5 || version !== "CLASP2" || !secret(pin) || !secret(pass) ||
      !/^[1-9]\d{0,4}$/.test(raw) || port > 65535) throw invalidCode();
  checkDestination(address, loopback);
  return { host: { address, port, pin }, pass };
}

export function laptopAddress(code: string): string { return parse(code).host.address; }

function proof(key: KeyObject, purpose: "pair" | "resume", host: Endpoint, nonce: string): string {
  const challenge = ["CLASP2", purpose, host.pin, nonce].join("\n");
  return sign("sha256", Buffer.from(challenge), { key, dsaEncoding: "der" }).toString("base64");
}

function capabilities(value: Json): Model {
  const info = value.inference;
  if (value.laptop !== true || typeof value.remembered !== "boolean" ||
      (value.tools !== undefined && (!Array.isArray(value.tools) || value.tools.length)) ||
      (value.workspace !== undefined && value.workspace !== "Model only") || !object(info)) throw malformed();
  const { model, binding, vision, contextTokens, maxOutputTokens } = info;
  if (typeof model !== "string" || !/^qwen4-[a-z0-9-]{1,60}$/.test(model) ||
      typeof binding !== "string" || !/^[a-f0-9]{32}$/.test(binding) || typeof vision !== "boolean" ||
      typeof contextTokens !== "number" || !Number.isInteger(contextTokens) || contextTokens < 4096 || contextTokens > 1048576 ||
      typeof maxOutputTokens !== "number" || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 ||
      maxOutputTokens >= contextTokens) throw malformed();
  return { model, binding, vision, contextTokens, maxOutputTokens };
}

type Operation = "pair" | "challenge" | "reconnect" | "model" | "infer" | "disconnect";

// Self-signed host. Complete TLS first and compare the exact leaf certificate
// against the out-of-band pin. The HTTP parser receives only this verified
// socket. It cannot resolve a hostname, pool a connection or follow redirects.
async function post(host: Endpoint, op: Operation, data: string, token: string | undefined,
              signal: AbortSignal, loopback: boolean): Promise<IncomingMessage> {
  const localAddress = await sourceAddress(host.address, loopback, signal);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const fail = (error: LinkError) => { socket.destroy(); reject(error); };
    const options = { host: host.address, port: host.port, family: 4, localAddress,
      minVersion: "TLSv1.2" as const, rejectUnauthorized: false, signal };
    const socket = connect(options);
    const abort = () => fail(new LinkError("Connection cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => signal.removeEventListener("abort", abort));
    socket.once("error", () => fail(failed()));
    socket.setTimeout(10000, () => fail(failed()));
    socket.once("secureConnect", () => {
      try {
        const cert = new X509Certificate(socket.getPeerCertificate().raw);
        const digest = createHash("sha256").update(cert.raw).digest();
        if ((localAddress && socket.localAddress !== localAddress) ||
            !timingSafeEqual(digest, Buffer.from(host.pin, "base64url")) ||
            cert.checkIP(host.address) !== host.address ||
            !(Date.parse(cert.validFrom) <= Date.now() && Date.now() <= Date.parse(cert.validTo))) {
          fail(new LinkError("Sharing certificate does not match or expired. Verify the PC and pair again.", true));
          return;
        }
      } catch { fail(malformed()); return; }
      if (signal.aborted || socket.destroyed) { abort(); return; }
      socket.setTimeout(op === "infer" ? 0 : op === "pair" ? 300000 : 30000);
      const req = request({
        method: "POST", hostname: host.address, port: host.port, path: "/v1/" + op,
        createConnection: () => socket, signal, maxHeaderSize: 16384,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data),
          Connection: "close", ...(token ? { Authorization: "Bearer " + token } : {}) },
      }, res => {
        if (res.statusCode === 401 || res.statusCode === 410) {
          fail(new LinkError("The PC rejected this connection. Reconnect or pair again.", true)); return;
        }
        if (res.statusCode !== 200 && !(op === "disconnect" && res.statusCode === 204)) {
          fail(new LinkError("CLASP Link rejected the request. Check the sharing mode and app versions.")); return;
        }
        resolve(res);
      });
      req.once("error", () => fail(failed()));
      req.end(data);
    });
  });
}

async function json(res: IncomingMessage): Promise<Json> {
  if (!/^application\/json(?:;|$)/i.test(res.headers["content-type"] || "")) {
    res.destroy(); throw malformed();
  }
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of res) {
    size += chunk.length;
    if (size > 65536) throw malformed();
    parts.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (!object(value)) throw malformed();
  if (value.ok !== true) throw new LinkError("The PC declined or could not complete the request. Check sharing and the loaded model.");
  return value;
}

function payload(model: Model, body: Json): string {
  if (body.model !== model.model) throw changed();
  const { max_tokens, messages } = body;
  if (body.stream !== true || !Array.isArray(messages) || !messages.length ||
      typeof max_tokens !== "number" || !Number.isInteger(max_tokens) || max_tokens < 1 ||
      max_tokens > model.maxOutputTokens) throw new LinkError("Invalid Clasped stream or output budget.");
  for (const msg of messages) {
    if (!object(msg)) throw malformed();
    if (Array.isArray(msg.content)) for (const part of msg.content) {
      if (part?.type === "text") continue;
      if (!model.vision || part?.type !== "image_url" || typeof part.image_url?.url !== "string" ||
          !/^data:image\/(?:jpeg|png|webp);base64,/i.test(part.image_url.url)) {
        throw new LinkError("This connection requires a vision model and embedded images.");
      }
    }
  }
  // Old sessions can contain provider-specific metadata and raw finish details.
  // Send only chat fields accepted by the model-only worker.
  const history=messages.map(({role,content,tool_calls,reasoning_content,tool_call_id,name})=>({
    role, content,
    ...(role==="assistant" ? {tool_calls,reasoning_content} : {}),
    ...(role==="tool" ? {tool_call_id,name} : {})
  }));
  const input: Json = { model: model.model, binding: model.binding, messages:history, max_tokens, stream: true };
  for (const k of ["temperature","top_p","top_k","min_p","presence_penalty","repeat_penalty"])
    if (Number.isFinite(body[k])) input[k] = body[k];
  if (Array.isArray(body.tools)) input.tools = body.tools;
  for (const [k, opts] of [["tool_choice",["auto","none","required"]],["reasoning_effort",["off","low","high","xhigh"]]] as const) {
    const v = body[k];
    if (v !== undefined && v !== null) {
      if (!opts.some(x => v === x)) throw new LinkError("Unsupported laptop inference option.");
      input[k] = v;
    }
  }
  if (object(body.stream_options) && body.stream_options.include_usage === true) input.stream_options = { include_usage: true };
  const wire = JSON.stringify(input);
  if (Buffer.byteLength(wire) > 16 * 1024 * 1024) throw new LinkError("The request exceeds CLASP Link's 16 MiB limit.");
  return wire;
}

export class LaptopLink {
  private session?: Session;
  private pending?: AbortController;
  private rememberedAddress?: string;
  private readonly loopback: boolean;

  constructor(private readonly storage: LaptopStorage) {
    this.loopback = storage.testLoopback === true && !process.versions.electron;
  }

  status(): LaptopStatus {
    const s = this.session;
    const remembered = fs.existsSync(this.storage.path);
    if (!s && remembered && !this.rememberedAddress) {
      // Cold-start confirmation needs the destination before any connection.
      // Only the address is retained. The private key is imported on reconnect.
      try { this.rememberedAddress = this.record().address; }
      catch { /* Leave Forget accessible if protected storage is unavailable. */ }
    }
    return s ? { connected: true, remembered, name: s.name, address: s.host.address, busy: s.busy, ...s.model }
      : { connected: false, remembered, ...(remembered && this.rememberedAddress ? { address: this.rememberedAddress } : {}) };
  }

  cancelPending(): void {
    this.pending?.abort();
    this.pending = undefined;
  }

  private async exclusive<T>(caller: AbortSignal | undefined,
    work: (signal: AbortSignal, release: () => void) => Promise<T>): Promise<T> {
    if (this.pending) throw new LinkError("A laptop request is already in progress.");
    const operation = this.pending = new AbortController();
    const signal = caller ? AbortSignal.any([operation.signal, caller]) : operation.signal;
    const release = () => { if (this.pending === operation) this.pending = undefined; };
    try {
      signal.throwIfAborted();
      const result = await work(signal, release);
      if (!(result instanceof Response)) release();
      return result;
    } catch (e) {
      if (this.pending === operation && e instanceof LinkError && e.invalidate) this.session = undefined;
      release();
      if (signal.aborted) throw new DOMException("Connection cancelled.", "AbortError");
      throw e instanceof LinkError ? e : failed();
    }
  }

  private persist(host: Endpoint, key: KeyObject) {
    const der = key.export({ type: "pkcs8", format: "der" });
    try {
      const sealed = this.storage.encode(JSON.stringify({
        version: 1, address: host.address, port: host.port, pin: host.pin, privateKey: der.toString("base64"),
      }));
      if (!Buffer.isBuffer(sealed) || !sealed.length) throw Error();
      fs.mkdirSync(dirname(this.storage.path), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.storage.path, sealed, { mode: 0o600, flag: "wx" });
      this.rememberedAddress = host.address;
    } catch {
      throw new LinkError("Could not save this pairing securely. Forget the pairing on the PC and try again.");
    } finally { der.fill(0); }
  }

  private record(): Endpoint & { privateKey: string } {
    try {
      const path = this.storage.path;
      const stat = fs.lstatSync(path);
      if (!stat.isFile() || stat.size > 16384) throw Error();
      const data = JSON.parse(this.storage.decode(fs.readFileSync(path)));
      const { address, port, pin, privateKey } = data;
      if (data.version !== 1 || typeof address !== "string" || !isIPv4(address) || !Number.isInteger(port) ||
          port < 1 || port > 65535 || !secret(pin) || typeof privateKey !== "string") throw Error();
      return { address, port, pin, privateKey };
    } catch { throw new LinkError("Cannot open the saved connection. Forget it and pair again."); }
  }

  private saved(): { host: Endpoint; key: KeyObject } {
    try {
      const { address, port, pin, privateKey } = this.record();
      if (this.rememberedAddress && this.rememberedAddress !== address) throw Error();
      const der = Buffer.from(privateKey, "base64");
      try {
        const key = createPrivateKey({ key: der, type: "pkcs8", format: "der" });
        if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw Error();
        return { host: { address, port, pin }, key };
      } finally { der.fill(0); }
    } catch { throw new LinkError("Cannot open the saved connection. Forget it and pair again."); }
  }

  private async grant(host: Endpoint, key: KeyObject, pass: string | undefined, remember: boolean, signal: AbortSignal) {
    let details: Json = { laptop: true, untilStopped: true };
    if (pass) {
      details.remember = remember;
      details.key = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
      details.proof = proof(key, "pair", host, pass);
    } else {
      const { challenge } = await json(await post(host, "challenge", "{}", undefined, signal, this.loopback));
      if (!secret(challenge)) throw malformed();
      details.proof = proof(key, "resume", host, challenge);
    }
    const result = await json(await post(host, pass ? "pair" : "reconnect", JSON.stringify(details), pass, signal, this.loopback));
    signal.throwIfAborted();
    if (!secret(result.token) || result.untilStopped !== true || typeof result.name !== "string" ||
        !result.name || result.name.length > 255 || /[\u0000-\u001f\u007f]/.test(result.name)) throw malformed();
    const model = capabilities(result);
    if (!pass && !result.remembered) throw malformed();
    const session = { host, name: result.name, token: result.token, model, busy: false };
    if (pass && remember && result.remembered) {
      try { this.persist(host, key); }
      catch (e) { await this.revoke(session); throw e; }
    }
    this.session = session;
    if (result.remembered && remember) this.rememberedAddress = host.address;
    return this.status();
  }

  pair(code: string, remember: boolean, signal?: AbortSignal): Promise<LaptopStatus> {
    return this.exclusive(signal, async s => {
      if (this.session || fs.existsSync(this.storage.path)) throw new LinkError("Disconnect and forget the existing PC before pairing again.");
      const { host, pass } = parse(code, this.loopback);
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      return this.grant(host, privateKey, pass, remember === true, s);
    });
  }

  reconnect(signal?: AbortSignal): Promise<LaptopStatus> {
    return this.exclusive(signal, async s => {
      if (this.session) throw new LinkError("Already connected. Disconnect before reconnecting.");
      const { host, key } = this.saved();
      return this.grant(host, key, undefined, true, s);
    });
  }

  private async current(session: Session, signal: AbortSignal) {
    const value = await json(await post(session.host, "model", "{}", session.token, signal, this.loopback));
    signal.throwIfAborted();
    if (this.session !== session) throw disconnected();
    if (typeof value.busy !== "boolean") throw malformed();
    session.model = capabilities(value);
    session.busy = value.busy;
  }

  refresh(signal?: AbortSignal): Promise<LaptopStatus> {
    return this.exclusive(signal, async s => {
      if (!this.session) throw disconnected();
      await this.current(this.session, s);
      return this.status();
    });
  }

  infer(binding: string, body: Json, signal?: AbortSignal): Promise<Response> {
    return this.exclusive(signal, async (s, release) => {
      const session = this.session;
      if (!session) throw disconnected();
      const previous = session.model;
      if (binding !== previous.binding) throw changed();
      const wire = payload(previous, body);
      // Check just before dispatch. The host checks binding again against its
      // current worker, so a change between these two calls cannot switch runs.
      await this.current(session, s);
      if (JSON.stringify(session.model) !== JSON.stringify(previous)) throw changed();
      if (session.busy) throw new LinkError("The sharing PC is busy.");
      const res = await post(session.host, "infer", wire, session.token, s, this.loopback);
      if (!/^text\/event-stream(?:;|$)/i.test(res.headers["content-type"] || "")) {
        await json(res);
        throw malformed();
      }
      session.busy = true;
      const finish = () => { session.busy = false; release(); };
      res.once("end", finish);
      res.once("close", finish);
      return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
      });
    });
  }

  private async revoke(session: Session) {
    try {
      const res = await post(session.host, "disconnect", "{}", session.token, AbortSignal.timeout(3500), this.loopback);
      res.resume();
    } catch { /* Local access is revoked even when the host has stopped. */ }
  }

  async disconnect(): Promise<LaptopStatus> {
    this.cancelPending();
    const session = this.session;
    this.session = undefined;
    if (session) await this.revoke(session);
    return this.status();
  }

  async forget(): Promise<LaptopStatus> {
    const stop = this.disconnect();
    this.rememberedAddress = undefined;
    try {
      if (fs.existsSync(this.storage.path)) fs.unlinkSync(this.storage.path);
    } catch { throw new LinkError("Could not remove the protected laptop pairing."); }
    await stop;
    return this.status();
  }
}
