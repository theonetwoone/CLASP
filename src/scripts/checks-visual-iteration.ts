// Run offline under Node. No Electron dependency outside the native-image adapter.
import * as assert from "node:assert/strict";
import type { NativeImage } from "electron";
import { sampleRender, VisualIteration } from "../core/research/visual-iteration";
import { extractDesignFacts, buildDesignLanguageRecord } from "../core/research/design-language";
import { contrastReferences, DesignStudy } from "../core/research/design-study";
import { buildDesignResearchPlan } from "../core/research/design-research-brain";

function shot(viewport: string, light = 0, width = 512) {
  const img = {
    getSize: () => ({width, height: 384}),
    resize: () => ({toBitmap: () => Buffer.alloc(24*24*4,light)}),
  } as unknown as NativeImage;
  return sampleRender({viewport},img);
}
const file = "private-file.html";
const run = new VisualIteration();
const entry = (light=0, path=file) => ({path,shots:[shot("wide",light)]});
const data = entry();
assert.equal(JSON.stringify(data.shots), '[{"viewport":"wide"}]');
assert.equal(run.observe(data,{},0,"E1"),"");
assert.equal(run.observe(entry(150),{},0,"E2"),"");
assert.match(run.observe(entry(152),{},1,"E3"),/no clear broad change/);
assert.match(run.observe(entry(0),{},2,"E4"),/edit comparison E3 → E4: 576\/576/);
assert.doesNotMatch(run.current(2),/private-file/);
assert.equal(run.current(3),"");
assert.equal(run.observe(entry(100,"different"),{},3,"E5"),"");
assert.equal(run.observe({...entry(100),session:{reused:true}},{},3,"E6"),"");
assert.equal(run.observe({...entry(100),shots:[shot("wide",100,800)]},{},3,"E7"),"");
assert.equal(run.observe(JSON.parse(JSON.stringify(entry(255))),{},3,"E8"),"");
assert.equal(run.observe(entry(255),{hash:"#other"},3,"E9"),"");
assert.equal(run.observe(entry(255),{settleMs:500},3,"E10"),"");
assert.equal(run.observe({...entry(255),shots:[shot("narrow",255)]},{},3,"E11"),"");
assert.equal(run.observe({...entry(255),shots:[{...shot("wide",255),truncated:true}]},{},3,"E12"),"");
assert.equal(run.observe({path:file,shots:[sampleRender({viewport:"wide"},{} as NativeImage)]},{},3,"E13"),"");
const input={path:file,shots:[shot("wide-default"),shot("wide-revealed",200)],actionTrace:[{type:"click",ok:true}]};
const compare = run.observe(input,{actions:[{text:"PRIVATE"}]},4,"UNSAFE ID input");
assert.match(compare,/before \/ after input: 576\/576/);
assert.doesNotMatch(compare,/PRIVATE|UNSAFE/);
assert.match(run.observe({...input,actionTrace:[{ok:false}]},{},4,"E14"),/not confirmed/);
run.reset();
assert.equal(run.current(4),"");
assert.equal(run.observe(entry(255),{},5,"E15"),"");
for(let i=0;i<20;i++)run.observe(entry(255,"new"+i),{},5,"E16");
assert.equal(run.observe(entry(0),{},6,"E17"),""); // bounded history

function facts(n:number,view="1280×800"){
  const row = n ? "Change h1 during hover #2 in 300ms transform=none→matrix(1)" : "Change h1 during hover #1 in 240ms opacity=1→0.5";
  return extractDesignFacts("https://source"+n+".example/",{
    text:"",designProbe:"body { font-size: 16px; } h1 { font-size: "+(n?64:24)+"px; }",
    designObservation:"Viewport "+view+" scrollY=0\nMedia img [0,0,"+(n?1280:320)+",800] intrinsic=1280×800\n"+row,
    evidenceId:"E"+n
  });
}
const pair=buildDesignLanguageRecord([facts(0),facts(1)]);
assert.match(contrastReferences(pair,"typography"),/heading\/body size differs \(source 1 1.5×, source 2 4×/);
assert.match(contrastReferences(pair,"media"),/media box in view differs \(source 1 25%, source 2 100%/);
assert.match(contrastReferences(pair,"motion"),/during hover.*opacity.*transform/);
const advice = new DesignStudy().guidance(pair,"motion",false);
assert.doesNotMatch(advice,/Motion is unresolved|polymer|concrete|neon|glass|brutalis|industrial/i);
assert.equal(contrastReferences(buildDesignLanguageRecord([facts(0),facts(1,"390×844")]),"media"),"");
assert.equal(contrastReferences(buildDesignLanguageRecord([facts(0)]),"motion"),"");
assert.equal(buildDesignResearchPlan("Fix the TypeScript compiler error in a worker").active,false);
assert.equal(buildDesignResearchPlan("Build a portfolio website without web research").active,false);
console.log("PASS. Matched frames, revision, size, state, failures, retention and privacy. Neutral reference contrasts across type, media and motion.");
