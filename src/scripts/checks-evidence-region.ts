// Real offline registry test. A 1200 px test frame has a blue left half and a red right half.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { EvidenceStore, registerEvidenceTool } from "../core/kernel/evidence-store";
import { Registry, type ToolContext } from "../core/tools/registry";
import { requireBin } from "../core/media/bins";

async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"clasp-detail-"));
  const runId = "test";
  const ffmpeg = requireBin("ffmpeg");
  const registry = new Registry();
  registerEvidenceTool(registry);
  const ctx = {root, runId} as ToolContext;
  const store = new EvidenceStore(root,runId);
  const ff = (args:string[], input?:Buffer) => execFileSync(ffmpeg,["-loglevel","error",...args,"pipe:1"],
    {input, windowsHide:true, maxBuffer:4*1024*1024});
  for (const [mime, codec] of [["image/png","png"],["image/jpeg","mjpeg"],["image/webp","libwebp"],["image/gif","gif"]]) {
    const data = ff(["-f","lavfi","-i","color=blue:s=1200x400,drawbox=x=600:y=0:w=600:h=400:color=red:t=fill",
      "-frames:v","1","-c:v",codec,"-f","image2pipe"]).toString("base64");
    const image = {type:"image" as const, image:{mime,data}};
    const {ref} = store.putContent("attachment",{interpretation:"observation", evidenceRefs:[],
      parts:[{type:"text",text:"SOURCE ONLY"},image]});
    const read = (extra:Record<string,unknown>) => registry.dispatch("evidence_open",{ref,...extra},ctx);
    const out = await read({region:[75,25,100,75]});
    assert.ok(out.ok,out.error);
    assert.ok(out.content && out.content.evidenceRefs.includes(ref));
    assert.match(out.output,/300×200/);
    assert.doesNotMatch(out.output,/SOURCE ONLY/);
    const crop = out.content.parts.find(p=>p.type==="image");
    assert.ok(crop && crop.type==="image");
    const rgb = ff(["-f","image2pipe","-i","pipe:0","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo"],
      Buffer.from(crop.image.data,"base64"));
    assert.equal(rgb.length,300*200*3);
    assert.ok(rgb[0]>180 && rgb[2]<75);
    const all = await read({partIndex:1,region:[0,0,100,100]});
    assert.match(all.output,/512×17[01]/);
    assert.deepEqual(store.readContent(ref,1)?.parts,[image]);
    if (codec==="png") {
      const multi = store.putContent("source",{interpretation:"observation",evidenceRefs:[],parts:[image,image]});
      assert.equal((await read({ref:multi.ref,region:[10,0,20,20]})).ok,false);
      assert.equal((await read({ref:multi.ref,region:[10,0,20,20],partIndex:1})).ok,true);
      assert.equal((await read({partIndex:0,region:[0,0,10,10]})).ok,false);
      for(const region of [[-1,2,3,4],[0,0,101,50],[1,1,1,1],[0,2,5,1],"bad",[1,2,3],["0",0,10,10]]) {
        assert.equal((await read({region})).ok,false);
      }
      const plain = store.put("plain","unchanged");
      assert.match((await read({ref:plain.ref})).output,/^evidence:\/\/test\/plain lines 1-1 of 1\nunchanged(?:\n|$)/);
      assert.equal((await read({ref:plain.ref,region:[0,0,50,50]})).ok,false);
    }
    console.log("PASS",mime,"300×200 right-side crop, 512px full view, source preserved");
  }
}
void check().catch(err=>{console.error(err); process.exitCode=1;});
