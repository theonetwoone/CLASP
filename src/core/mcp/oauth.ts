import * as http from "http";
import { randomBytes } from "crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthClientInformationSchema, OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { mcpIdentity, type McpClientServer } from "./client-store";
import { getExtraSecret, setEncryptedExtraSecret, clearExtraSecret } from "../secure-secrets";

/** A loopback callback exists only during explicit user-selected authentication. */
export class McpOAuthSession implements OAuthClientProvider {
  private listener?: http.Server;
  private verifier = "";
  private nonce = randomBytes(32).toString("hex");
  private callback = "http://127.0.0.1/callback";
  private code?: string;
  private fail?: Error;
  private waiter?: { resolve(code: string): void; reject(error: Error): void };
  private timer?: NodeJS.Timeout;
  private clientInfo?: OAuthClientInformationMixed;
  pendingAuthorization = false;
  private constructor(private readonly identity: string, private readonly open?: (url: string) => Promise<void>, private readonly signal?: AbortSignal) {}
  private abort = () => { this.fail = new Error("MCP authorization cancelled"); this.waiter?.reject(this.fail); this.close(); };
  static async create(server: McpClientServer, open?: (url: string) => Promise<void>, signal?: AbortSignal): Promise<McpOAuthSession> {
    const session = new McpOAuthSession(mcpIdentity(server), open, signal);
    signal?.throwIfAborted();
    if (open) {
      session.listener = http.createServer((req, res) => {
        const url = new URL(req.url || "/", session.callback);
        if (req.method !== "GET" || url.pathname !== "/callback" || url.searchParams.get("state") !== session.nonce) { res.writeHead(400).end("Invalid authorization callback"); return; }
        const code = url.searchParams.get("code");
        if (!code) { session.fail = new Error("Authorization declined or missing code"); session.waiter?.reject(session.fail); res.writeHead(400).end("Authorization failed. Return to CLASP."); }
        else { session.code = code; session.waiter?.resolve(code); res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("Authorization received. Return to CLASP."); }
      });
      await new Promise<void>((resolve, reject) => { session.listener!.once("error", reject); session.listener!.listen(0, "127.0.0.1", resolve); });
      session.callback = `http://127.0.0.1:${(session.listener.address() as import("net").AddressInfo).port}/callback`;
      signal?.addEventListener("abort", session.abort, { once: true });
    }
    return session;
  }
  get redirectUrl(): string { return this.callback; }
  get clientMetadata() { return { client_name: "CLASP", redirect_uris: [this.callback], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }; }
  state(): string { return this.nonce; }
  private key(suffix: string): string { return `mcp:${this.identity}:oauth:${suffix}`; }
  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.clientInfo) return this.clientInfo;
    // Interactive attempts need a registration for the newly allocated callback port.
    if (this.open) return undefined;
    const value = getExtraSecret(this.key("client")); return value ? OAuthClientInformationSchema.parse(JSON.parse(value)) : undefined;
  }
  saveClientInformation(info: OAuthClientInformationMixed): void { setEncryptedExtraSecret(this.key("client"), JSON.stringify(info)); this.clientInfo = info; }
  tokens(): OAuthTokens | undefined { const value = getExtraSecret(this.key("tokens")); return value ? OAuthTokensSchema.parse(JSON.parse(value)) : undefined; }
  saveTokens(tokens: OAuthTokens): void { setEncryptedExtraSecret(this.key("tokens"), JSON.stringify(tokens)); }
  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.open || !this.listener?.listening) throw new Error("MCP authorization required; choose AUTHORIZE in Tools → External MCP");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) throw new Error("Insecure OAuth authorization URL rejected");
    this.pendingAuthorization = true; await this.open(url.toString());
  }
  saveCodeVerifier(verifier: string): void { this.verifier = verifier; }
  codeVerifier(): string { if (!this.verifier) throw new Error("OAuth PKCE verifier unavailable"); return this.verifier; }
  async waitForCode(): Promise<string> {
    if (this.fail) throw this.fail; if (this.code) return this.code;
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.timer = setTimeout(() => { this.fail = new Error("MCP authorization timed out; select AUTHORIZE to retry"); reject(this.fail); this.close(); }, 120_000);
    });
  }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "tokens") clearExtraSecret(this.key("tokens"));
    if (scope === "all" || scope === "client") { clearExtraSecret(this.key("client")); this.clientInfo = undefined; }
    if (scope === "all" || scope === "verifier") this.verifier = "";
  }
  close(): void { clearTimeout(this.timer); this.listener?.close(); this.signal?.removeEventListener("abort", this.abort); }
}
