import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { craftVerdictFor } from "../core/agent/craft-judge";
import { ReviewTrail, missingProof } from "../core/agent/review-evidence";
import type { TaskCriterion } from "../core/agent/task-controller";
import { MockProvider } from "../core/providers/mock";

class VisionFixture extends MockProvider {
  override capabilities() { return {streaming:true,nativeTools:true,vision:true}; }
}

const hidden = "HIDDEN_GENERATOR_CLAIM";
const task = "Make the route to booking visible.\n\nSteer: Preserve the icon.";
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const reply = (value:unknown) => ({text:JSON.stringify(value)});
const broadPass = {pass:true,tells:[],rationale:"The booking link is visible",assessmentOk:true,parityOk:true};

async function check() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"clasp-blind-render-"));
  try {
    const make = (name:string) => {
      const file = path.join(root,name+".png");
      fs.writeFileSync(file,Buffer.from(pixel,"base64"));
      return file;
    };
    const current = make("desktop-"+hidden);
    const before = make("desktop-before");
    const phone = make("phone");
    const trail = new ReviewTrail();
    const required:TaskCriterion = {
      id:"C1",kind:"verification",statement:hidden,acceptableEvidence:["render"],
      required:true,status:"unverified",evidenceRequired:[],evidenceIds:[],rationale:"",origin:"user",
    };
    const advisory = trail.snapshot([{...required,origin:"inferred"}],"","","");
    assert(!advisory.visualRequired && !missingProof(advisory,false));
    trail.observe({path:hidden,renderCaptured:true},"E1",[current]);
    const reviewContext = trail.snapshot([required],hidden,hidden,hidden);
    const ev = {
      baselineReads:[hidden],uiWrites:["index.html"],reviewedAfterWrite:true,expectationsServed:true,
      standardServed:true,reviewContext,verifyUiAfterLastWrite:true,verifyUiShotPaths:[current],
    };
    const options = {
      task:task+" "+hidden,blindTask:task,ev,summary:hidden,standardText:hidden,
      assessment:hidden,htmlContents:new Map([["index.html","<h1>"+hidden+"</h1>"]]),
      mode:"on" as const,referenceImages:[{mime:"image/png",data:pixel,name:hidden}],
    };
    const provider = new VisionFixture([{match:()=>true,reply:reply(broadPass),toolBound:"none"}]);
    const rendered = await craftVerdictFor({...options,provider});
    assert.equal(rendered.visualReview?.status,"passed");
    assert.equal(rendered.visualReview.frameCount,1);
    assert.equal(rendered.visualReview.referenceCount,1);
    assert(rendered.pass && rendered.reviewed);
    assert.equal(provider.calls.length,2);
    const [blind, broad] = provider.calls;
    assert(!JSON.stringify(blind).includes(hidden));
    assert(blind.some(m=>m.content.includes(task)));
    assert(blind.some(m=>m.content.startsWith("USER REFERENCES") && m.attachments?.[0].data===pixel));
    assert(blind.some(m=>m.content.startsWith("CURRENT") && m.attachments?.[0].data===pixel));
    assert(JSON.stringify(broad).includes(hidden));

    // A confident completion claim or even a contradictory boolean cannot
    // override a visible defect found in the first inspection.
    const reject = new VisionFixture([
      {match:(_m,all)=>all[0].content.includes("Inspect only the supplied pixels"),
        reply:reply({...broadPass,tells:["Phone: booking control is clipped."]})},
      {match:()=>true,reply:reply(broadPass)},
    ]);
    const failed = await craftVerdictFor({...options,provider:reject});
    assert(failed.reviewed && !failed.pass && failed.visualReview?.status==="failed");
    assert.equal(reject.calls.length,1);
    const malformed = new VisionFixture([{match:()=>true,reply:{text:"Looks fine."}}]);
    const unknown = await craftVerdictFor({...options,provider:malformed});
    assert(!unknown.reviewed && !unknown.pass && unknown.visualReview?.status==="unavailable");
    const absent = await craftVerdictFor({...options,provider,ev:{...ev,verifyUiShotPaths:[path.join(root,"missing.png")]}});
    assert(!absent.reviewed && !absent.pass && absent.visualReview?.status==="unavailable");
    const text = new MockProvider([{match:()=>true,reply:reply(broadPass)}]);
    const sourceOnly = await craftVerdictFor({...options,provider:text});
    assert(!sourceOnly.pass && !sourceOnly.reviewed && sourceOnly.visualReview?.status==="text-only");
    assert(text.calls.flat().every(m=>!m.attachments?.length));

    const paired = new VisionFixture([
      {match:(_m,all)=>all[0].content.includes("focused before/after"),reply:reply({
        pass:true,rationale:"FIRST_CRITIC_NOTE",regressions:[],
        checks:[{criterion:"booking",verdict:"improved",before:"obscured",after:"visible"}],
      })},
      {match:(_m,all)=>all[0].content.includes("adversarial visual-regression"),reply:reply({
        accept:false,counterexamples:["The booking icon disappeared."],rationale:"Icon missing.",
      })},
    ]);
    const veto = await craftVerdictFor({...options,provider:paired,
      ev:{...ev,visualComparisonRequired:true,uiBeforeShotPaths:[before],verifyUiShotPaths:[current,phone]}});
    assert(!veto.pass && veto.visualReview?.status==="failed");
    assert.equal(paired.calls.length,2);
    for (const packet of paired.calls) {
      assert(!JSON.stringify(packet).includes(hidden));
      assert(!JSON.stringify(packet).includes("FIRST_CRITIC_NOTE"));
      assert(packet.some(m=>m.content.startsWith("BEFORE") && m.attachments?.length===1));
      assert(packet.some(m=>m.content.startsWith("AFTER") && m.attachments?.length===1));
      assert(packet.some(m=>m.content.startsWith("USER REFERENCES")));
    }

    trail.reset();
    trail.observe({renderCaptured:false,designPending:true},"E2",[current]);
    trail.observe({},"E3",[current],false);
    assert.deepEqual(trail.snapshot([],"","","").currentFrames,[]);
    trail.reset();
    const action:TaskCriterion = {...required,acceptableEvidence:["browser-action"]};
    const snapshot = () => trail.snapshot([action],"","","");
    const facts = {requested:1,submitted:1};
    trail.observe({interactionEvidence:facts},"E4",[current]);
    assert.match(missingProof(snapshot(),true,[current]) || "",/no resulting state/);
    trail.observe({interactionEvidence:{...facts,pairs:[{beforePath:before,afterPath:current}]}},"E5",[before,current]);
    assert.equal(missingProof(snapshot(),true,[before,current]),undefined);
    assert(missingProof(snapshot(),true,[current]));
    trail.observe({interactionEvidence:facts},"E6",[current]);
    assert(missingProof(snapshot(),true,[before,current]));
    trail.observe({interactionEvidence:{...facts,failed:1}},"E7",[],false);
    assert.match(missingProof(snapshot(),true,[before,current]) || "",/no confirmed submission/);
    trail.observe({interactionEvidence:facts,actionTrace:[{type:"click",ok:true,state:{
      actionSubmitted:true,observation:"unchanged",before:{},after:{},
    }}]},"E8",[]);
    assert.equal(missingProof(snapshot(),false),undefined);
    trail.reset();
    assert(missingProof(snapshot(),true,[before,current]));
    console.log("Blind render, paired challenge, image capability and action evidence checks passed.");
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
}

void check().catch(error=>{console.error(error);process.exitCode=1;});
