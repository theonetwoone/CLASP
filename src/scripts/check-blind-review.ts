/** Hermetic trial directories with frozen, bundled C05 controls and synthetic frames. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { exportBlindReview } from "./blind-review";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-export-"));
try {
  const bundle = path.resolve("assets/benchmark/v1");
  const raw = fs.readFileSync(path.join(bundle, "benchmark-pack.json"));
  const pack = JSON.parse(raw.toString());
  const pack_sha256 = createHash("sha256").update(raw).digest("hex");
  const item = pack.cases.find((c: any) => c.id === "C05_PARITY_REFACTOR");
  const condition = pack.conditions.find((c: any) => c.id === "L0_LOCAL_EMPTY");
  const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value));
  const setup = (build: string) => {
    const base = path.join(root, build === "private-alpha" ? "before" : "after", build);
    const dir = path.join(base, item.id, condition.id, "trial-1");
    const shots = path.join(dir, ".clasp", "shots", build);
    fs.mkdirSync(shots, { recursive: true });
    fs.cpSync(path.join(bundle, item.fixture_template), dir, { recursive: true });
    write(path.join(base, "MANIFEST.json"), { pack_id: pack.pack_id, pack_version: pack.version, pack_sha256, trials: 1, run_count: 1 });
    const run = { run_id: "shared-run", blind_id: "secret-blind", condition, trial: 1, case_id: item.id,
      pack_sha256, pack_version: pack.version, title: item.title, hard_gates: item.hard_gates, capsule_ids: [],
      check_command: item.check_command, judge_check: item.judge_check, dimensions: item.dimensions, expected: item.expected };
    write(path.join(dir, "RUN.json"), run);
    fs.writeFileSync(path.join(dir, "PROMPT.md"), item.prompt);
    const provider = { provider: "llamacpp", model: "hidden-model" };
    write(path.join(dir, ".clasp", "benchmark-runtime.json"), { ...provider, runtime: "local", generated_by: "clasp-benchmark-v1", pack_sha256 });
    write(path.join(dir, ".clasp", "benchmark-memory.json"), { version: 2, capsules: [] });
    const config = path.join(dir, ".clasp", "config.json");
    write(config, { provider });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPwMPjwHwAElAJogskbBwAAAABJRU5ErkJggg==", "base64");
    const text = Buffer.from("tEXtname\0private-frame-metadata");
    const chunk = Buffer.alloc(text.length + 8);
    chunk.writeUInt32BE(text.length - 4);
    text.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(text), text.length + 4);
    const frame = path.join(shots, "private-view.png");
    fs.writeFileSync(frame, Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]));
    const result = { version: 2, run_id: run.run_id, blind_id: run.blind_id, case_id: item.id, trial: 1, clasp_run_id: build,
      controlled: true, blockers: [], outcome_failures: ["negative-evidence"], summary: "confidential-answer",
      runtime_fingerprint: "0123456789abcdef", visual_evidence: { after: [frame], current_render_available: true } };
    const file = path.join(dir, "RESULT.json");
    write(file, result);
    return { dir, result, file, config, provider, frame };
  };
  const a = setup("private-alpha"), b = setup("private-beta");
  const exportPair = (name = "rejected") => exportBlindReview(a.dir, b.dir, path.join(root, name));
  exportPair("accepted");
  const html = fs.readFileSync(path.join(root, "accepted/review.html"), "utf8");
  const key = JSON.parse(fs.readFileSync(path.join(root, "accepted/private/key.json"), "utf8"));
  assert.deepEqual([key.A.session, key.B.session].sort(), ["private-alpha", "private-beta"]);
  assert.equal(key.reviewSha256, createHash("sha256").update(html).digest("hex"));
  assert.equal((html.match(/<img /g) || []).length, 2);
  assert.match(html, /Stills cannot prove interaction/);
  for (const secret of [item.expected, item.id, condition.id, "hidden-model", "secret-blind", "negative-evidence",
    "private-view", "private-alpha", "private-beta", "shared-run", "confidential-answer", "0123456789abcdef", "index.html"]) {
    assert.ok(!html.includes(secret), secret);
  }
  for (const match of html.matchAll(/base64,([^"]+)/g)) assert.ok(!Buffer.from(match[1], "base64").includes("private-frame-metadata"));
  assert.throws(() => exportPair("accepted"));
  for (const patch of [{ controlled: false }, { blockers: ["invalid"] }, { trial: 2 }, { case_id: "other" },
    { runtime_fingerprint: "0123456789abcdeb" }, { runtime_fingerprint: "llamacpp/hidden-model" },
    { visual_evidence: { after: [a.frame], current_render_available: true } }]) {
    write(b.file, { ...b.result, ...patch });
    assert.throws(() => exportPair());
  }
  write(b.file, { ...b.result, visual_evidence: { after: [], current_render_available: false } });
  exportPair("negative");
  assert.match(fs.readFileSync(path.join(root, "negative/review.html"), "utf8"), /No current capture/);
  write(b.file, b.result);
  const linked = path.join(path.dirname(b.frame), "linked");
  fs.symlinkSync(path.dirname(a.frame), linked, "junction");
  write(b.file, { ...b.result, visual_evidence: { after: [path.join(linked, path.basename(a.frame))], current_render_available: true } });
  assert.throws(() => exportPair(), /Linked paths/);
  write(b.file, b.result);
  write(b.config, { provider: { ...b.provider, temperature: 0.9 } });
  assert.throws(() => exportPair(), /settings differ/);
  write(b.config, { provider: b.provider });
  fs.writeFileSync(b.frame, "<svg onload='alert(1)'/>");
  assert.throws(() => exportPair(), /PNG/);
  fs.appendFileSync(path.join(b.dir, "PROMPT.md"), "<script>");
  assert.throws(() => exportPair(), /prompt/i);
  console.log("PASS controlled paired review, negative results, fixture and receiver checks, image isolation and metadata removal");
} finally { fs.rmSync(root, { force: true, recursive: true }); }
