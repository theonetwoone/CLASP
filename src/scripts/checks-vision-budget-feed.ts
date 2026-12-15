// Offline. Test the actual bytes delivered to the reviewer, including a failed conversion.
import * as assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { requireBin } from "../core/media/bins";
import { imageDimensions, visionBudget } from "../core/media/image-resize";
import { loadVisionAttachments } from "../core/media/vision-feed";
import { MockProvider } from "../core/providers/mock";
import { completionAuditVisionMessages } from "../core/agent/task-controller";
import { judgeArtifact } from "../core/tools/judge-artifact";

async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-feed-"));
  const original = process.env.CLASP_FFMPEG;
  const runId = "synthetic";
  const fixtures = path.join(root, ".clasp", "shots", runId);
  const dest = path.join(root, "review");
  fs.mkdirSync(fixtures, {recursive:true});
  try {
    function png(file: string, w: number, h: number, flat = false) {
      const target = path.join(fixtures, file + ".png");
      execFileSync(requireBin("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
        (flat ? "color=teal:size=" : "testsrc2=size=") + w + "x" + h,
        "-frames:v", "1", "-compression_level", flat ? "8" : "0", target],
        { windowsHide: true, timeout: 12000 });
      return target;
    }
    const landscape = png("desktop", 1600, 1000);
    const portrait = png("phone", 900, 1600);
    const flat = png("tablet", 1200, 1000, true);
    const small = png("wide", 48, 32, true);
    const fits = png("narrow", 720, 880);
    const files = [landscape, portrait, flat, small];
    const provider = new MockProvider();
    const caps = provider.capabilities();
    provider.capabilities = () => ({ ...caps, vision:true, contextWindow:128000 });
    const budget = visionBudget(provider, files.length);
    const loaded = await loadVisionAttachments(files, dest, 6, { withLabels:true, budget });
    const labels = loaded.labels!.map(x => x.path);
    assert.deepEqual(labels, [landscape, flat, portrait, small]);
    const dimensions = loaded.map(attachment => imageDimensions(Buffer.from(attachment.data, "base64"))!);
    for (const [i, dims] of dimensions.entries()) {
      const raw = fs.readFileSync(labels[i]);
      const source = imageDimensions(raw)!;
      assert.ok(dims.width <= source.width && dims.height <= source.height);
      assert.ok(Math.abs((dims.width / dims.height) / (source.width / source.height) - 1) < 0.003);
      if (labels[i] === small) assert.equal(loaded[i].data, raw.toString("base64"));
      else assert.ok(dims.width * dims.height > 980000 && dims.width * dims.height <= 1000000);
    }
    provider.capabilities = () => ({ ...caps, vision:true, contextWindow:8192, maxImageEdge:700 });
    const audit = await completionAuditVisionMessages({provider,evidence:files.map((file,i)=>({
      id:"E"+i, detail:"file"+i+" - captured", ok:true, tool:"inspect_artifact", kind:"render",
      source:"visual", artifactRefs:[{kind:"image", path:file, label:"current"}],
    }))});
    const sent = audit.flatMap(message => message.attachments || []);
    assert.equal(sent.length,files.length);
    const localBudget = visionBudget(provider, sent.length);
    for(const att of sent) {
      const {width,height} = imageDimensions(Buffer.from(att.data,"base64"))!;
      assert.ok(width * height <= localBudget.maxPixels && Math.max(width,height) <= 700);
    }
    // A real, non-executable path makes FFmpeg discovery succeed but spawning fail.
    process.env.CLASP_FFMPEG = root;
    const fallback = await loadVisionAttachments([landscape,flat,fits,small],dest,6,{withLabels:true,budget});
    assert.deepEqual(fallback.labels?.map(x=>x.path), [small,fits]);
    assert.equal(fallback[1].data, fs.readFileSync(fits).toString("base64"));
    // With only oversized sources, the tool must not claim that pixels were sent.
    fs.unlinkSync(small);
    const judge = await judgeArtifact({root,runId,provider,mode:"auto",criteria:["Check the visual layout"]});
    assert.ok(judge.ok && judge.verdict);
    assert.equal(judge.verdict.renderEvidence.supplied,false);
    assert.ok(judge.verdict.uncheckedClaims.some(c=>c.claim==="Check the visual layout"));
    console.log("PASS review dimensions",dimensions,"small-context budget",localBudget,"fallback labels and missing-pixel receipt");
  } finally {
    if (original === undefined) delete process.env.CLASP_FFMPEG;
    else process.env.CLASP_FFMPEG = original;
    fs.rmSync(root,{recursive:true,force:true});
  }
}
if(require.main===module) void check().catch(error=>{console.error(error);process.exitCode=1;});
