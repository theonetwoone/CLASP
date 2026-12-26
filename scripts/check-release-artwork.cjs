// Run after tsc. Exercises real dispatch on disposable local files, no provider connection.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
const assert=require('node:assert/strict');
const {Registry}=require('../dist/core/tools/registry');
const {registerFsTools}=require('../dist/core/tools/fs');
const {registerToolHelpTool}=require('../dist/core/tools/tool-help');
const {CheckpointStore}=require('../dist/core/tools/checkpoints');
const {compileImprint}=require('../dist/core/tools/imprint');
const {clarifyIntentHeuristic,enforceStructuralComposeHonesty}=require('../dist/core/agent/intent-clarify');
const {independentBrief}=require('../dist/core/agent/delivery-gate');
const {cloneFromProvidedSource}=require('../dist/core/research/design-research-brain');
const {lookupDesignMethods}=require('../dist/core/research/design-methods');
const {probeEnvironment}=require('../dist/core/context/environment');
const {upsertSessionMeta,sessionModeNotice}=require('../dist/core/sessions');
async function exercise(root) {
 const check=(q,a,b)=>{
   const flags=clarifyIntentHeuristic(q,1).flags;
   assert.deepEqual([flags.cloneFromReference,flags.attachmentCompose],[a,b],q);
 };
 for(const q of ["Use this image as a visual reference only", "Match the screenshot's typography", "Invent a new page rather than reproduce this screenshot", 'Create a website about trees in this artstyle','Make a website inspired by this image','Use the typography of the screenshot but do not copy the layout','Do not clone the attached image. Match the palette only.','Build a separate website. Match the style of the screenshot.']){
   check(q,false,false);
   const v=enforceStructuralComposeHonesty({openUi:true,attachmentCompose:true,cloneFromReference:true},q,1);
   assert(!v.attachmentCompose && !v.cloneFromReference,q);
   assert(!cloneFromProvidedSource(q));
 }
 check("Build an interactive webgl website showcasing this image",false,true);
 check("what do you see in this image?",false,false);
 check("Clone the provided website design based on the attached images.",true,true);
 check("Recreate this screenshot",true,true);
 assert(cloneFromProvidedSource('Recreate the attached screenshot'));
 assert(independentBrief('Create a completely new separate website in this artstyle.'));
 assert(!independentBrief('Make a new file based on the previous website'));
 assert(!independentBrief('Fix this page'));
 for(let i=0;i<100;i++) for (const q of ["composition without brutalism","composition but no brutalist style","composition avoid neo-brutalism"]){
    const res=lookupDesignMethods('ideas '+q,'case-'+i);
    assert.doesNotMatch(res,/exposed-index|banner-weight|stock-and-flash/);
    assert.match(res,/Suggestions only/);
 }
 assert.match(lookupDesignMethods("ideas brutalist composition"),/exposed-index/);
 fs.writeFileSync(path.join(root,"index.html"),"previous site");
 assert.match(probeEnvironment(root),/index\.html/);
 fs.unlinkSync(path.join(root,"index.html"));
 assert.doesNotMatch(probeEnvironment(root),/index\.html/);
 upsertSessionMeta(root,{runId:"prior",task:"tree-study-previous-task",summary:"tree-study-summary-"+'A'.repeat(8000),stopReason:'complete',startedAt:1});
 const fresh=sessionModeNotice(root,'Make a new page',{hostMode:'new'});
 assert(fresh.hasPriorRuns);
 assert.doesNotMatch(fresh.text,/tree-study|workspace already contains/);
 assert.match(sessionModeNotice(root,"revise it",{hostMode:"continue"}).text,/tree-study-previous-task/);
 const reg=new Registry(); registerFsTools(reg); registerToolHelpTool(reg);
 const ctx={root,runId:"art-test",checkpoints:new CheckpointStore(root),approval:async()=>"allow"};
 const tool=(args)=>reg.dispatch('write_file',args,ctx);
 const help=await reg.dispatch('tool_help',{name:'design:imprint'},ctx);
 assert(help.ok && help.output.includes('profile') && help.output.includes('write_file'));
 const scene={title:'</title><script>window.oops=1</script>',width:200,height:200,layers:[{type:'text',x:10,y:15,w:180,h:148,fill:'#afd100',text:'</script><script>window.oops=2</script>'}]};
 const content=JSON.stringify(scene);
 const args={mode:'create',format:'imprint',path:'image.html',content};
 const result=await tool(args);assert(result.ok,result.error);
 const dest=path.join(root,args.path);
 const source=fs.readFileSync(dest,"utf8");
 assert.equal(source.match(/<script>/g).length,1);
 new vm.Script(source.split('<script>')[1].split('</script>')[0]);
 assert(!source.includes('http://') && !source.includes('https://'));
 assert(!(await tool(args)).ok);
 assert(!(await tool({...args,mode:'replace',content:'{}'})).ok);
 assert(!(await tool({...args,mode:'append'})).ok);
 assert(!(await tool({...args,path:'../image.html'})).ok);
 assert.equal(fs.readFileSync(dest,"utf8"),source);
 assert.throws(()=>compileImprint(content,"image.css"));
 for(const patch of [{width:1e6},{layers:[]},{layers:[{...scene.layers[0],x:null}]},{background:'url(file:)'}]){
   assert.throws(()=>compileImprint(JSON.stringify({...scene,...patch}),"image.mjs"));
 }
 const m=await import("data:text/javascript;base64,"+Buffer.from(compileImprint(content,'image.mjs')).toString("base64"));
 assert.deepEqual(m.scene,scene);assert.equal(typeof m.mount,'function');
 assert((await tool({path:'test.txt',content})).ok);
 assert.equal(fs.readFileSync(path.join(root,'test.txt'),'utf8'),content);
 console.log('PASS reference roles, fresh vs follow-up, excluded tags across 100 run IDs, live disk facts, native tool help + guarded writes, HTML escaping, JS module round-trip');
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),"clasp-art-"));
exercise(root).catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
