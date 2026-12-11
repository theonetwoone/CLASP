import * as fs from "fs";
import * as path from "path";

/** Human address input supports the usual localhost:port shorthand. Only web
 * protocols enter the guest; paths, scripts and operating-system URLs do not. */
export function normalizeLiveAddress(value: string): string {
  let address = String(value || "").trim();
  if (!address) throw new Error("Enter a web address, for example localhost:3000.");
  if (/^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[(?:::1|::)\])(?::\d+)?(?:[/?#]|$)/i.test(address)) address = `http://${address}`;
  let parsed: URL;
  try { parsed = new URL(address); } catch { throw new Error("Enter a valid http:// or https:// address."); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Live preview accepts http:// and https:// addresses.");
  if (parsed.hostname === "0.0.0.0") parsed.hostname = "127.0.0.1";
  if (parsed.hostname === "[::]") parsed.hostname = "[::1]";
  return parsed.toString();
}

export function localLiveAddress(value: string): string | null {
  try {
    const address = normalizeLiveAddress(value);
    const host = new URL(address).hostname.toLowerCase();
    return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host) ? address : null;
  } catch { return null; }
}

export function localAddressesFromLog(text: string): string[] {
  const clean = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  return [...new Set((clean.match(/https?:\/\/[^\s"'<>]+/gi) || []).map(value => localLiveAddress(value.replace(/[),.;]+$/, ""))).filter((value): value is string => !!value))];
}

function backgroundLogAddresses(root: string): string[] {
  const directory = path.join(root, ".clasp");
  try {
    const logs = fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^background-[a-z0-9-]+\.log$/i.test(entry.name))
      .map(entry => ({ file: path.join(directory, entry.name), modified: fs.statSync(path.join(directory, entry.name)).mtimeMs }))
      .sort((a, b) => b.modified - a.modified).slice(0, 3);
    return logs.flatMap(({ file }) => {
      let fd: number | undefined;
      try {
        fd = fs.openSync(file, "r");
        const size = fs.fstatSync(fd).size;
        const bytes = Buffer.alloc(Math.min(8192, size));
        fs.readSync(fd, bytes, 0, bytes.length, Math.max(0, size - bytes.length));
        return localAddressesFromLog(bytes.toString("utf8")).reverse();
      } catch { return []; } finally { if (fd !== undefined) fs.closeSync(fd); }
    });
  } catch { return []; }
}

/** No port guessing or broad scans: only addresses this project's background
 * processes printed, or the URL the harness already observed as serving. */
export async function detectProjectLocalApp(root: string, knownUrl = ""): Promise<string | null> {
  const candidates = [...new Set([...backgroundLogAddresses(root), localLiveAddress(knownUrl)].filter((value): value is string => !!value))].slice(0, 4);
  for (const address of candidates) {
    try {
      const response = await fetch(address, { redirect: "manual", signal: AbortSignal.timeout(700) });
      void response.body?.cancel().catch(() => {});
      return address; // HTTP error pages are still useful, reachable previews.
    } catch { /* Not serving yet; the Live chrome checks again later. */ }
  }
  return null;
}
