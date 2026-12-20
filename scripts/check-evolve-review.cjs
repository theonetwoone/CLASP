// Real store, draft conversion, approval and skill loader. No external model or account.
"use strict";
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),a=require('node:assert/strict');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'clasp-review-'));
process.env.CLASP_HOME=path.join(temp,'private');
const root=path.join(temp,'workspace');
const source=path.join(temp,'examples','photo-contact-sheet');
fs.mkdirSync(root);fs.mkdirSync(source,{recursive:true});
const steps=[
 'Read the image dimensions and orientation metadata before computing a thumbnail rectangle.',
 'Divide the available page width by the number of columns and inset each cell by its gutter.',
 'Scale each image uniformly by the smaller of the two ratios and center it in its own cell.',
 'Compare a portrait and a landscape frame. Confirm both full frames fit without stretching or clipping.'
];
const draft={title:'Photo contact sheet',trigger:'When arranging photographs of mixed orientation on a contact sheet',
 essence:'Use the minimum width and height fit to keep the aspect ratio of every photograph, including rotated portraits.',
 steps,sourceSupported:steps,unresolved:[],exactSnippets:[steps[1]]};
fs.writeFileSync(path.join(source,'SKILL.md'),['---','name: photo-contact-sheet','description: '+draft.trigger,'---','# Photo contact sheet',draft.essence,...steps].join('\n'));
async function main(){
 const {renderEvolveOrientation}=require('../dist/core/agent/evolve-map');
 const packaged=renderEvolveOrientation({workdir:root,installRoot:temp,workdirIsInstall:false,sourcePresent:false,tools:['self_inspect']});
 a.match(packaged,/no desktop source tree/);
 a.match(packaged,/Initial exposed tools: self_inspect/);
 a.doesNotMatch(packaged,/they are on the live schema|DeepSeek-shaped/);
 await require('../dist/core/sqljs').bootSqlJs();
 const {MergedCapsuleStore}=require('../dist/core/memory/store');
 const {EngineSession}=require('../dist/main/engine-session');
 const {registerSkillTools}=require('../dist/core/tools/skills');
 const {makeReconstructionReceipt}=require('../dist/core/memory/reconstruction-receipt');
 const probe=require('../dist/core/memory/live-probe');
 const session=Object.create(EngineSession.prototype);
 const store=new MergedCapsuleStore(root);
 Object.assign(session,{root,store,config:{probeOnPromote:true,provider:{}},provider:{name:'unconfigured'},
   ensureInit(){},queueIncrementalHolography(){return false}});
 const tools={};
 registerSkillTools({register:t=>tools[t.name]=t},{getProvider:()=>({chat:async()=>({text:JSON.stringify(draft)})})});
 const call=(name,args)=>tools[name].handler(args,{root,approval:async()=>'allow'});
 const result=await call('skill_import',{source,asCapsule:true});
 a(result.ok,result.error);a.equal(result.data.capsuleIds.length,1,JSON.stringify(result.data.capsuleFailures));
 const id=result.data.capsuleIds[0],get=()=>store.project.get(id);
 a.equal(get().status,'pending');
 const approve=()=>session.memorySetStatus(id,'approved',{scope:'project'});
 const blocked=await approve();
 a(!blocked.ok);a.match(blocked.probeDetail,/provider/);a.equal(get().status,'pending');
 probe.liveReconstructionProbe=async()=>({ok:true});
 const missing=await approve();a(!missing.ok);a.match(missing.error,/receipt/);
 const receipt=makeReconstructionReceipt({rounds:1,detail:'Test-only consistency receipt',demonstrations:[],sourceBasis:'capsule-consistency-only'});
 probe.liveReconstructionProbe=async()=>{
   store.project.putById({...get(),experience:'Editor changed this draft during review.'});
   return {ok:true,receipt};
 };
 const stale=await approve();a(!stale.ok);a.match(stale.error,/changed/);a.equal(get().status,'pending');
 probe.liveReconstructionProbe=async()=>({ok:true,receipt});
 const good=await approve();a(good.ok,JSON.stringify(good));
 a.equal(get().status,'approved');a.equal(get().reconstructionReceipt.detail,receipt.detail);
 const read=await call('skill_load',{name:result.data.imported[0].name});
 a(read.ok);a(read.output.includes(steps[1]));
 console.log('PASS isolated skill import, no provider, absent receipt, concurrent edit, approved memory and reusable skill. Model responses simulated.');
}
main().then(()=>{if(path.dirname(temp)===os.tmpdir()&&path.basename(temp).startsWith('clasp-review-'))fs.rmSync(temp,{recursive:true,force:true})})
.catch(e=>{console.error(e);process.exitCode=1});
