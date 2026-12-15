/** Offline, opt-in paired review. Share only review.html. The pairing key stays with the operator. */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomInt } from "node:crypto";
import { crc32, inflateSync, deflateSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { loadPreparedBenchmarkRun } from "../main/mcp-benchmark";

function ensure(value: unknown, why: string): asserts value {
  if (!value) throw new Error(why);
}
function local(file: string): string {
  ensure(file && !/^[\\/]{2}|[\x00-\x1f]|:(?![\\/])/.test(file), "Use local filesystem paths");
  return path.resolve(file);
}
function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !!relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
function bounded(root: string, file: string, max: number): Buffer {
  ensure(inside(root, file), "File outside the trial workspace");
  let current = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    current = path.join(current, part);
    ensure(!part.includes(":") && !fs.lstatSync(current).isSymbolicLink(), "Linked paths are not review inputs");
  }
  const stat = fs.statSync(file);
  ensure(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= max && inside(root, fs.realpathSync(file)),
    "Non-local, empty or oversized review input");
  return fs.readFileSync(file);
}

// The benchmark collector emits PNGs. Rebuild only the pixel payload, dropping source metadata,
// trailing data and ancillary chunks. Cap inflated size before allocating any pixel buffers.
const signature = Buffer.from("89504e470d0a1a0a", "hex");
function chunk(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(payload.length + 12);
  out.writeUInt32BE(payload.length);
  out.write(type, 4, "ascii");
  payload.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}
function raster(raw: Buffer): string {
  ensure(raw.subarray(0, 8).equals(signature), "Expected a PNG capture");
  const parts: Buffer[] = [];
  let header: Buffer | undefined;
  let end = false, chunks = 0;
  for (let i = 8; i + 12 <= raw.length;) {
    const n = raw.readUInt32BE(i), next = i + n + 12;
    ensure(++chunks <= 2048 && next <= raw.length &&
      crc32(raw.subarray(i + 4, next - 4)) === raw.readUInt32BE(next - 4), "Invalid PNG chunk");
    const type = raw.toString("latin1", i + 4, i + 8);
    const data = raw.subarray(i + 8, next - 4);
    if (type === "IHDR") {
      ensure(i === 8 && n === 13, "Invalid PNG header");
      header = data;
    } else if (type === "IDAT") parts.push(data);
    else if (type === "IEND") { end = n === 0 && next === raw.length; break; }
    else ensure(/^[a-z]/.test(type) && !["acTL", "tRNS"].includes(type), "Unsupported PNG format");
    i = next;
  }
  ensure(end && header && parts.length && header[8] === 8 && !header[10] && !header[11] && !header[12],
    "Only non-interlaced 8-bit PNG screenshots are supported");
  const w = header.readUInt32BE(0), h = header.readUInt32BE(4);
  const channels = [1, 0, 3, 0, 2, 0, 4][header[9]];
  ensure(channels && w && h && w <= 8192 && h <= 8192 && w * h <= 12_000_000, "Unsupported PNG dimensions or channels");
  const stride = 1 + w * channels;
  const pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: stride * h });
  ensure(pixels.length === stride * h, "Truncated PNG");
  for (let i = 0; i < pixels.length; i += stride) ensure(pixels[i] <= 4, "Invalid PNG filter");
  const safe = Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
  ensure(safe.length <= 5_000_000, "Re-encoded frame exceeds size budget");
  return safe.toString("base64");
}

function readTrial(dir: string) {
  const root = fs.realpathSync(local(dir));
  const read = (file: string) => JSON.parse(bounded(root, path.join(root, file), 4_000_000).toString("utf8"));
  const result = read("RESULT.json"), marker = read(".clasp/benchmark-runtime.json"), cfg = read(".clasp/config.json");
  const control = read("RUN.json");
  bounded(root, path.join(root, "PROMPT.md"), 32_000);
  const memory = ["benchmark-memory.json", "memory.json", "memory.json.bak"]
    .map(name => path.join(root, ".clasp", name)).find(file => fs.existsSync(file));
  ensure(memory, "Missing prepared memory assignment");
  bounded(root, memory, 4_000_000);
  const prepared = loadPreparedBenchmarkRun(root);
  const { run } = prepared;
  ensure(result.version === 2 && result.controlled === true && Array.isArray(result.blockers) && !result.blockers.length,
    "Only controlled benchmark results are eligible");
  ensure(result.run_id === run.run_id && result.case_id === run.case_id && result.blind_id === run.blind_id &&
    Number.isInteger(run.trial) && run.trial > 0 && run.trial <= prepared.manifest.trials && result.trial === run.trial,
    "Result does not match the prepared trial");
  ensure(typeof result.clasp_run_id === "string" && /^[a-z0-9_-]{1,128}$/i.test(result.clasp_run_id), "Invalid capture identity");
  ensure(typeof result.runtime_fingerprint === "string" && /^(?:[a-f0-9]{16}|[a-f0-9]{64})$/i.test(result.runtime_fingerprint),
    "A measured receiver fingerprint is required; provider/model fallback is insufficient");
  ensure(marker.provider && marker.model && cfg.provider?.provider === marker.provider && cfg.provider?.model === marker.model,
    "Runtime setup and marker disagree");
  const settings = { provider: cfg.provider, reasoning: cfg.reasoning, llama: cfg.llama, ninfer: cfg.ninfer,
    receiverPeelMode: cfg.receiverPeelMode, runtime: marker.runtime, research: run.condition.research,
    runtimeFingerprint: result.runtime_fingerprint };
  const frames = result.visual_evidence?.after;
  ensure(Array.isArray(frames) && frames.length <= 128 &&
    result.visual_evidence.current_render_available === (frames.length > 0), "Invalid capture inventory");
  const allowed = [path.join(root, ".clasp", "shots", result.clasp_run_id),
    path.join(root, ".clasp", "runs", result.clasp_run_id, "verify-vision")];
  const files = frames.map((item: unknown) => {
    ensure(typeof item === "string" && item.length <= 2048 && /\.png$/i.test(item) &&
      !/(^|[\\/])\.\.(?:[\\/]|$)/.test(item) && !/^[\\/]{2}/.test(item), "Invalid current PNG path");
    const file = local(path.resolve(root, item));
    const base = allowed.find(candidate => inside(candidate, file));
    ensure(base && !path.relative(base, file).split(path.sep).some(part => part.toLowerCase() === "before"),
      "Frame outside this trial's current capture tree");
    return file;
  });
  const key = { trialDirectory: root, run: run.run_id, session: result.clasp_run_id, condition: run.condition.id,
    fingerprint: result.runtime_fingerprint, build: result.build_hash ?? control.build_hash ?? null,
    outcomeFailures: result.outcome_failures, totalFrames: files.length };
  return { prepared, settings, files, key };
}

function escapeBrief(prompt: string): string {
  return prompt.replace(/(?:https?:\/\/|[a-z]:[\\/]|(?:\.\.?|^|\s)[\\/])[^\s]+/gi, " [resource]")
    .replace(/\b[\w.-]+\.(?:html?|js|css|json|md|tsx?|png|pdf)\b/gi, "[file]")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const script = 'document.querySelector("button").onclick=()=>{const form=new FormData(document.querySelector("form"));const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify(Object.fromEntries(form),null,2)],{type:"application/json"}));a.download="ratings.json";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}';
function page(brief: string, panels: string[][]): string {
  const panel = (label: string, frames: string[]) => {
    const score = (name: string, question: string) => '<label>' + question + '<select name="' + label + '-' + name +
      '"><option>Unverified</option><option>1</option><option>2</option><option>3</option><option>4</option><option>5</option></select></label>';
    return '<section><h2>' + label + '</h2>' +
      (frames.map((data, i) => '<img alt="Capture ' + (i + 1) + '" src="data:image/png;base64,' + data + '">').join("") ||
        '<p>No current capture was recorded. Leave visual judgments unverified.</p>') +
      score("design", "Visual hierarchy and craft") + score("fit", "Fit to the brief") +
      score("function", "Functionality · separate live test only") +
      '<textarea name="' + label + '-notes" placeholder="Visible details and any separate behavior evidence"></textarea></section>';
  };
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; img-src data:; style-src &#39;unsafe-inline&#39;; form-action &#39;none&#39;; script-src &#39;sha256-' +
    createHash("sha256").update(script).digest("base64") + '&#39;"><title>Visual review</title>' +
    '<style>body{font:16px/1.5 system-ui;color:#172921;background:#f4f4ed;margin:3vw auto;width:94%;max-width:1800px}h1{font-size:36px;margin:0}p{max-width:92ch}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,450px),1fr));gap:20px}section{background:white;padding:2vw;border-top:4px solid #206349}h2{margin-top:0}img{display:block;width:100%;margin-bottom:20px}label{display:flex;justify-content:space-between;align-items:center;margin:15px 0;gap:12px}select,button,textarea{font:inherit;padding:9px;border:1px solid #abc0b3;border-radius:4px}textarea{width:100%;box-sizing:border-box;min-height:110px}button{background:#18553d;color:white;cursor:pointer}</style>' +
    '<h1>Visual review</h1><p>' + escapeBrief(brief) + '</p><p>Rate each version from 1 (poor) to 5 (excellent). Compare layout, legibility, visual focus and fit. Up to four recorded views are shown per version. Stills cannot prove interaction, accessibility or working controls. Leave functionality unverified unless independently tested.</p>' +
    '<form><main>' + panel("A", panels[0]) + panel("B", panels[1]) +
    '</main><label>Visual preference<select name="preference"><option>Insufficient evidence</option><option>A</option><option>B</option><option>Tie</option></select></label>' +
    '<button type="button">Save ratings locally</button></form><script>' + script + '</script></html>';
}

export function exportBlindReview(left: string, right: string, out: string): void {
  const trials = [readTrial(left), readTrial(right)];
  const [a, b] = trials;
  ensure(a.prepared.runDir !== b.prepared.runDir && a.key.session !== b.key.session, "Provide two distinct trials");
  ensure(a.prepared.run.case_id === b.prepared.run.case_id && a.prepared.run.trial === b.prepared.run.trial &&
    a.prepared.prompt === b.prepared.prompt && a.prepared.run.pack_sha256 === b.prepared.run.pack_sha256 &&
    isDeepStrictEqual(a.prepared.immutableFixtures, b.prepared.immutableFixtures), "Case, trial, prompt or fixtures differ");
  ensure(isDeepStrictEqual(a.settings, b.settings), "Receiver or runtime settings differ");
  if (randomInt(2)) trials.reverse();
  const reviewed = trials.map(t => {
    const selected = [...new Set(t.files)].slice(0, 4);
    const images = selected.map(file => raster(bounded(t.prepared.runDir, file, 5_000_000)));
    return { images, key: { ...t.key, selected } };
  });
  const html = page(a.prepared.prompt, reviewed.map(r => r.images));
  const key = { case: a.prepared.run.case_id, pack: a.prepared.run.pack_sha256,
    reviewSha256: createHash("sha256").update(html).digest("hex"), A: reviewed[0].key, B: reviewed[1].key };
  const dest = local(out);
  const target = path.join(fs.realpathSync(path.dirname(dest)), path.basename(dest));
  ensure(!trials.some(t => inside(t.prepared.runDir, target)), "Export outside both trials");
  fs.mkdirSync(dest, { mode: 0o700 });
  fs.mkdirSync(path.join(dest, "private"), { mode: 0o700 });
  fs.writeFileSync(path.join(dest, "private", "key.json"), JSON.stringify(key, null, 2), { flag: "wx", mode: 0o600 });
  fs.writeFileSync(path.join(dest, "review.html"), html, { flag: "wx" });
}

if (require.main === module) {
  try {
    const arg = (flag: string) => process.argv[process.argv.indexOf(flag) + 1];
    ensure(["--left", "--right", "--out"].every(flag => process.argv.includes(flag) && arg(flag)),
      "Usage: node dist/scripts/blind-review.js --left <trial> --right <trial> --out <new-folder>");
    exportBlindReview(arg("--left"), arg("--right"), arg("--out"));
    console.log("Review created. Check visible pixels for sensitive content before sharing only review.html. Keep private/key.json separate.");
  } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
