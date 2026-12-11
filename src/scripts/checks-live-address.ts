import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { detectProjectLocalApp, localAddressesFromLog, localLiveAddress, normalizeLiveAddress } from "../core/tools/live-address";

export async function runLiveAddressCheck(check: (name: string, ok: boolean, detail?: string) => void): Promise<void> {
  check("manual localhost address preserves port, route, query and hash", normalizeLiveAddress(" localhost:4323/en?tab=work#contact ") === "http://localhost:4323/en?tab=work#contact");
  check("manual IPv4 and IPv6 shorthand open loopback", normalizeLiveAddress("127.0.0.1:3000") === "http://127.0.0.1:3000/" && normalizeLiveAddress("[::1]:3000") === "http://[::1]:3000/");
  check("wildcard server bind addresses become usable client addresses", normalizeLiveAddress("http://0.0.0.0:4173/") === "http://127.0.0.1:4173/" && normalizeLiveAddress("http://[::]:4173/") === "http://[::1]:4173/");
  check("explicit https web navigation remains available", normalizeLiveAddress("https://example.com/page") === "https://example.com/page");
  for (const value of ["", "javascript:alert(1)", "file:///C:/secret.txt", "data:text/html,test", "localhost:99999", "not an address"]) {
    let refused = false;
    try { normalizeLiveAddress(value); } catch { refused = true; }
    check(`invalid or non-web address refused: ${value || "empty"}`, refused);
  }
  check("automatic local detection rejects remote and lookalike hosts", localLiveAddress("http://localhost.attacker.test:3000") === null && localLiveAddress("https://example.com") === null);
  check("server logs detect local URLs through ANSI and punctuation", JSON.stringify(localAddressesFromLog("\x1b[32mLocal: http://localhost:5173/\x1b[0m\nURL (http://127.0.0.1:4323/)\nDocs: https://example.com")) === JSON.stringify(["http://localhost:5173/", "http://127.0.0.1:4323/"]));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-live-address-"));
  const originalFetch = globalThis.fetch;
  try {
    fs.mkdirSync(path.join(root, ".clasp"));
    fs.writeFileSync(path.join(root, ".clasp", "background-fixture.log"), "Docs: https://example.com\nLocal: http://localhost:4323/\n");
    const probed: string[] = [];
    globalThis.fetch = (async (address: string | URL | Request, opts?: RequestInit) => {
      probed.push(String(address));
      check("automatic readiness does not follow redirects outside the local app", opts?.redirect === "manual");
      return new Response("Application compile error", { status: 500 });
    }) as typeof fetch;
    check("a running server error page still enables inspection", await detectProjectLocalApp(root) === "http://localhost:4323/");
    check("detection probes only printed loopback URLs for this project", probed.length === 1 && probed[0] === "http://localhost:4323/");
    globalThis.fetch = (async () => { throw new Error("not listening"); }) as typeof fetch;
    check("a stopped server does not keep the Local app button enabled", await detectProjectLocalApp(root) === null);
    const emptyRoot = path.join(root, "other-project");
    fs.mkdirSync(emptyRoot);
    check("changing projects cannot discover the old project's server logs", await detectProjectLocalApp(emptyRoot) === null);
    globalThis.fetch = (async () => new Response("ok")) as typeof fetch;
    check("known harness readiness URL works without a printed URL", await detectProjectLocalApp(emptyRoot, "http://127.0.0.1:4323/") === "http://127.0.0.1:4323/");
  } finally {
    globalThis.fetch = originalFetch;
    if (path.dirname(path.resolve(root)).toLowerCase() === path.resolve(os.tmpdir()).toLowerCase() && path.basename(root).startsWith("clasp-live-address-")) fs.rmSync(root, { recursive: true, force: true });
  }
}
