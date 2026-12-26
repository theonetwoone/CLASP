// Run with node scripts/check-model-manager.cjs. The real renderer talks
// only to this fixture. No models, app settings or workspaces are touched.
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const assert=require("node:assert/strict");
const {pathToFileURL}=require("node:url");
if (!process.versions.electron) {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"clasp-picker-"));
  const env={...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const proc=require("node:child_process").spawnSync(require("electron"),[__filename,temp],{
      env,timeout:60000,windowsHide:true,stdio:"inherit"
    });
    if(proc.error)throw proc.error;
    process.exitCode=proc.status ?? 1;
  } finally{
    if(path.dirname(temp)===path.resolve(os.tmpdir()) && path.basename(temp).startsWith("clasp-picker-"))
      fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
} else {
  const {app,BrowserWindow}=require("electron");
  const temp=process.argv[2];
  app.setPath("userData",temp);
  app.disableHardwareAcceleration();
  app.whenReady().then(test).then(()=>app.exit(0),err=>{console.error(err.stack||err);app.exit(1)});
  async function test(){
    const root=path.resolve(__dirname,"../src/renderer");
    const page=path.join(temp,"picker.html");
    const css=fs.readFileSync(path.join(root,"index.html"),"utf8").match(/<link rel="stylesheet".+?>/g).join("\n");
    assert.match(css,/model-manager\.css/);
    fs.writeFileSync(page,'<!doctype html><meta charset="utf-8"><base href="'+pathToFileURL(root+"/").href+'">'+css+
      '<body class="ide-on"><div class="model-cell"></div><script src="widgets.js"></script>'+
      '<script>('+mock.toString()+')()</script><script src="model-manager.js"></script>');
    const win=new BrowserWindow({show:false,width:1250,height:840,useContentSize:true,
      webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});
    const run=code=>win.webContents.executeJavaScript(code);
    const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const select=sel=>run('document.querySelector('+JSON.stringify(sel)+').click()');
    const capture=async name=>{
      const dir=process.env.CLASP_PICKER_CAPTURE;
      if(!dir)return;
      fs.mkdirSync(dir,{recursive:true});
      await wait(160);
      fs.writeFileSync(path.join(dir,name+".png"),(await win.webContents.capturePage()).toPNG());
    };
    const checkWidths=async()=>{
      await wait(90);
      assert.deepEqual(await run("Array.from(document.querySelectorAll('.mm-body,.mm-content,.mm-panel,.mm-package,.mm-tune-line,.mm-tuner,.mm-tune-control,.mm-profile,.mm-nav,.mm-check,.mm-row,.mm-dl-row')).filter(x=>x.scrollWidth-x.clientWidth>2).map(x=>[x.className,x.scrollWidth,x.clientWidth])"),[]);
      assert(await run("document.querySelector('.mm-panel').getBoundingClientRect().bottom<=innerHeight+1"));
    };
    const calls=name=>run("calls.filter(c=>c[0]==="+JSON.stringify(name)+").map(c=>c[1])");
    const pageText=()=>run("document.querySelector('.mm-panel').innerText");
    const gpuButtons=()=>run("Array.from(document.querySelectorAll('[data-mm-action=clear-gpu],[data-mm-action=clasped-clear-gpu]'),b=>b.hidden?'hidden':b.disabled?'disabled':'ready')");
    await win.loadFile(page);
    await select("#topbarModels"); await wait(80);
    assert.deepEqual(await gpuButtons(),["hidden"]);
    await select("[data-mm-action=clear-gpu]");
    assert.deepEqual(await calls("claspedRelease"),[]);
    assert.equal(await run("document.querySelectorAll('.mm-package').length"),3);
    assert.match(await pageText(),/46\.9 GB/);
    assert.deepEqual(await calls("claspedSetup"),[]);
    assert.deepEqual(await calls("llamaDownloadModel"),[]);
    await checkWidths();await capture("first-run");
    await select('[data-mm-action="clasped-import"][data-key="heretic"]');
    assert.deepEqual(await calls("claspedSetup"),[{key:"heretic",mode:"import"}]);
    assert.match(await pageText(),/Verifying files/);
    await select('[data-mm-action="clasped-cancel"]');
    assert.equal((await calls("claspedSetupCancel")).length,1);
    await select('[data-mm-action="clasped-download"][data-key="abliterated"]');
    assert.deepEqual((await calls("claspedSetup")).at(-1),{key:"abliterated",mode:"download"});
    await select(".mm-close");
    await run("ClaspModelManager.open()");
    await wait(60);
    assert.match(await pageText(),/Downloading/);
    await run("finish('abliterated')");
    await wait(1350);
    assert.equal(await run("document.querySelectorAll('.mm-profile').length"),2);
    assert.equal(await run("document.querySelector('.mm-profile[aria-pressed=true]').dataset.profile"),"qwen4-abliterated-vision");
    assert.deepEqual(await calls("claspedSelect"),[]);
    await checkWidths();await capture("one-model");
    await select('[data-mm-action="clasped-use"]');
    assert(await run("document.querySelector('[data-mm-action=clasped-download]').disabled"));
    await select('[data-mm-action="clasped-release"]');
    await run("finish('heretic');finish('atomic');runtime.setup=null;ClaspModelManager.refresh()");
    const text=await pageText();
    for(const cue of ["TEXT ONLY","TEXT + IMAGES","204,800 CTX","567 tok/s","566 tok/s","TOP WARM JS","left","RECOMMENDED"])assert(text.includes(cue),cue);
    await select('[data-profile="qwen4-abliterated-vision"]');
    await run("onUsage({used:81000,source:'provider'})");
    assert.match(await pageText(),/123,800 left/);
    await select('[data-mm-action="clasped-use"]');
    assert.deepEqual(await calls("claspedSelect"),[{id:"qwen4-abliterated-vision"},{id:"qwen4-abliterated-vision"}]);
    await checkWidths();await capture("installed");
    const {controls}=require("../dist/core/integrations/clasped-tuning");
    const modelRows=await run("runtime.profiles");
    for(const p of modelRows){
      p.backend=p.id.endsWith("heretic")?"ninfer":p.id.endsWith("atomic")?"llama":"qwengine";
      p.placementControls=true;
      p.controls=controls(p,true,true);
      if(p.backend==="ninfer")Object.assign(p.speed.warm,{compact:167,cache:10000,compactCache:2560});
    }
    await run("runtime.profiles="+JSON.stringify(modelRows)+";ClaspModelManager.refresh()");
    const action=name=>select("[data-mm-action="+name+"]");
    const slide=(key,val)=>run("(()=>{const e=document.querySelector('[data-tune="+key+"]');e.value="+val+";e.dispatchEvent(new Event('input'));return +e.value})()");
    const value=key=>run("Number(document.querySelector('[data-tune="+key+"]').value)");
    await action("clasped-config");
    // The original vision worker exposes its fixed window for inspection.
    assert.equal(await run("document.querySelector('[data-tune=expertCacheMiB]')===null"),true);
    assert.equal(await value("context"),204800);
    for(const field of ["tune","exact","reset"]) {
      assert.equal(await run("document.querySelector('[data-"+field+"=context]').disabled"),true);
    }
    assert.match(await pageText(),/requires its full registered context window/);
    assert.equal(await run("document.querySelector('[data-tune=topK]').max"),"20");
    await action("tuning-back");
    const trained=["qwen4-local-a","qwen4-local-b","qwen4-local-c","qwen4-local-d"];
    for(const id of trained){
      const p={id,label:id,context:204800,vision:true,backend:"qwengine",depth:1,draft:"dflash2",installed:true,placementControls:true};
      modelRows.push({...p,controls:controls(p,true,true)});
    }
    await run("runtime.profiles="+JSON.stringify(modelRows)+";ClaspModelManager.refresh()");
    for(const id of trained){
      await select('[data-profile="'+id+'"]');
      await action("clasped-config");
      assert.deepEqual(await run("['min','max','disabled'].map(k=>document.querySelector('[data-tune=context]')[k])"),["65536","204800",false]);
      assert.equal(await value("temperature"),.75);
      assert.equal(await value("presencePenalty"),.25);
      assert.equal(await slide("context",131072),131072);
      assert.equal(await slide("temperature",0),0);
      assert.equal(await value("presencePenalty"),0);
      await action("tuning-defaults");
      assert.equal(await value("context"),204800);
      assert.equal(await value("temperature"),.75);
      await action("tuning-back");
    }
    await select('[data-profile="qwen4-atomic"]');
    await action("clasped-config");
    assert.equal(await slide("cpuMoe",29),29);
    await action("tuning-back");
    await select('[data-profile="qwen4-heretic"]');
    await action("clasped-config");
    assert.equal(await run("document.querySelectorAll('.mm-tuner input[type=range]').length"),8);
    assert.equal(await slide("expertCacheMiB",3584),3584);
    assert.equal(await value("context"),204800);
    assert.equal(await slide("context",152576),152576);
    await slide("temperature",.73);
    await slide("presencePenalty",-.42);
    await slide("topP",.87);
    await slide("topK",36);
    await slide("minP",.02);
    await slide("maxOutputTokens",12544);
    await select("[data-reset=minP]");
    await run("onUsage({used:81001,source:'provider'})");
    assert.equal(await value("temperature"),.73);
    assert.equal(await value("minP"),0);
    await checkWidths();await capture("tuning");
    win.setContentSize(390,830);await checkWidths();await capture("tuning-small");
    win.setContentSize(1250,840);await wait(100);
    await action("tuning-apply");
    assert.deepEqual((await calls("claspedSelect")).at(-1),{id:"qwen4-heretic",tuning:{
      context:152576,expertCacheMiB:3584,temperature:.73,presencePenalty:-.42,topP:.87,topK:36,maxOutputTokens:12544}});
    assert.match(await pageText(),/152,576 CTX/);
    await action("clasped-config");
    assert.equal(await value("presencePenalty"),-.42);
    await action("tuning-defaults");
    assert.equal(await value("context"),204800);
    await action("tuning-apply");
    assert.deepEqual((await calls("claspedSelect")).at(-1),{id:"qwen4-heretic"});
    await run("onRun({running:true})");
    assert.equal(await run("document.querySelector('[data-mm-action=clasped-release]').disabled"),true);
    assert.deepEqual(await gpuButtons(),["disabled","disabled"]);
    await run("onRun({running:false})");
    assert.deepEqual(await gpuButtons(),["ready","ready"]);
    await select('[data-mm-action="clasped-release"]');
    assert.equal((await calls("claspedRelease")).length,2);
    assert.deepEqual(await gpuButtons(),["hidden"]);
    await action("clasped-use");
    await action("clasped-clear-gpu");
    assert.deepEqual(await gpuButtons(),["hidden"]);
    assert.equal((await calls("claspedRelease")).length,3);
    await action("clasped-use");
    await action("clasped-config");
    assert.deepEqual(await gpuButtons(),["ready"]);
    await action("clear-gpu");
    assert.deepEqual(await gpuButtons(),["hidden"]);
    assert.equal((await calls("claspedRelease")).length,4);
    for (const flag of ["external","disconnected","busy"]) {
      await run("runtime.selected='qwen4-heretic'; runtime."+flag+"=true; ClaspModelManager.refresh()");
      assert.deepEqual(await gpuButtons(),flag==="external"?["hidden"]:flag==="busy"?["disabled","disabled"]:["hidden","hidden"]);
      await run("runtime."+flag+"=false; ClaspModelManager.refresh()");
    }
    // The renderer still sees a local selection when another window switches it.
    await run("runtime.remote=true");
    await action("clasped-clear-gpu");
    assert.deepEqual(await gpuButtons(),["hidden"]);
    assert.equal((await calls("claspedRelease")).length,4);
    await run("runtime.remote=false; runtime.selected=''; ClaspModelManager.refresh()");
    await select('[data-group="gguf"]');
    await select('[data-mm-action="download"]');
    assert.deepEqual(await calls("llamaDownloadModel"),[]);
    await run("window.confirm=()=>true;void 0");
    await select('[data-mm-action="download"]');
    assert.equal((await calls("llamaDownloadModel")).length,1);
    await select('[data-group="profiles"]');
    await run("loadFixture()");
    await wait(70);
    assert.equal(await run("document.querySelectorAll('[data-mm-choice]:checked').length"),0);
    assert.deepEqual(await calls("importModelProfile"),[]);
    await select('[data-mm-choice="b"]');
    await select('[data-mm-action="import-selected"]');
    const [request]=await calls("importModelProfile");
    assert.deepEqual(request.profile.models.map(m=>m.id),["b"]);
    assert(request.profile.models[0].selected);
    assert.deepEqual(request.profile.quickRuns.map(q=>q.modelId),["b"]);
    assert.equal(request.profile.currentModelId,undefined);
    assert(!request.installRuntime&&!request.installEmbedding&&!request.downloadAll);
    await select('[data-group="linked"]');
    await checkWidths();
    await capture("linked");
    assert.match(await pageText(),/Tailscale/);
    const press=label=>run("Array.from(document.querySelectorAll('.mm-content button')).find(btn=>btn.textContent==="+JSON.stringify(label)+").click()");
    await run("document.querySelector('[data-mm-action=pc-code]').value='example-secret'");
    await press("Pair & use");await wait(60);
    assert.deepEqual(await gpuButtons(),["hidden"]);
    await action("clear-gpu");
    assert.equal((await calls("claspedRelease")).length,4);
    assert.deepEqual((await calls("claspedLaptop"))[0],{action:"pair",code:"example-secret",remember:true});
    assert.match(await pageText(),/Linked PC.*heretic/);
    assert(!/example-secret|tok\/s/.test(await pageText()));
    assert.equal(await run("document.querySelector('[data-mm-action=pc-code]')"),null);
    await press("Check model");await wait(55);
    await press("Disconnect");await wait(55);
    await press("Reconnect & use");await wait(55);
    await press("Forget");await wait(55);
    assert.deepEqual((await calls("claspedLaptop")).map(c=>c.action),["pair","refresh","disconnect","reconnect","forget"]);
    for(const width of [930,660,390]){
      win.setContentSize(width,690);
      for(const group of ["gguf","profiles","embedding","ninfer","access","linked","clasped"]){
        await select('[data-group="'+group+'"]');
        assert.equal(await run("document.querySelector('.mm-content').dataset.section"),group);
        await checkWidths();
        if(group==="clasped"&&width===390)await capture("small");
      }
    }
    await run("window.ClaspModelManager.close();runtime.bundled=false;runtime.available=false;document.body.className='';ClaspModelManager.open()");
    await wait(100);
    assert.match(await pageText(),/GGUF library/);
    assert.equal(await run("document.querySelector('.mm-content').dataset.section"),"gguf");
    assert.equal((await calls("claspedSetup")).length,2);
    assert.deepEqual(await run("errors"),[]);
    console.log("PASS model manager · explicit single downloads, import, cancellation, progress, context, provider restore, portable selection and responsive layouts");
  }
}
function mock(){
  window.errors=[];
  addEventListener("error",event=>errors.push(event.message));
  addEventListener("unhandledrejection",event=>errors.push(String(event.reason)));
  window.confirm=()=>false;
  window.calls=[];
  const profile=(id,label,vision,context,rate)=>({id:"qwen4-"+id,label,installed:false,vision,context,draft:"dflash2",depth:1,
    speed:{output:249,context,first:2,samples:4,long:3,low:198,high:261,...rate?{warm:{context,output:rate,samples:4}}:{}}});
  const profiles=[profile("abliterated","Abliterated v3 · NVFP4",false,65536,567),
    profile("abliterated-vision","Abliterated v3 · Clasped Vision",true,204800,566),
    profile("heretic","Heretic V2 · IQ4_XS",true,204800,283),
    profile("atomic","AtomicChat · AD Q4_K_M",true,98304)];
  const bundle=(key,label,bytes)=>({key,label,bytes,installed:false,profiles:profiles.filter(p=>p.id.startsWith("qwen4-"+key)).map(p=>p.id),
    sources:[{repo:"source/model",license:"Model license",url:"https://huggingface.co/example"}]});
  window.runtime={laptop:{connected:false,remembered:false},bundled:true,available:true,profiles,usage:{used:40000},selected:"",
    catalog:[bundle("abliterated","Abliterated v3 + DFlash2",46.89e9),bundle("heretic","Heretic V2 + Engram",33.5e9),bundle("atomic","AtomicChat GGUF",39.45e9)]};
  window.finish=key=>{
    runtime.catalog.find(entry=>entry.key===key).installed=true;
    for(const p of profiles)if(p.id.startsWith("qwen4-"+key))p.installed=true;
    runtime.setup={key,phase:"complete",message:"Setup complete"};
  };
  window.loadFixture=()=>{
    const input=document.querySelector("[data-mm-file]");
    const data=new DataTransfer();
    const profile={kind:"clasp-model-profile",schemaVersion:1,models:["a","b"].map(id=>({
      id,filename:id+".gguf",hfRepo:"fixture/"+id,selected:true})),currentModelId:"a",quickRuns:[{modelId:"a"},{modelId:"b"}]};
    data.items.add(new File([JSON.stringify(profile)],"profile.json",{type:"application/json"}));
    input.files=data.files;
    input.dispatchEvent(new Event("change"));
  };
  window.ClaspApp={go(){},refreshChrome(){},run:{onState:cb=>{window.onRun=cb}}};
  window.clasp={platform:"win32",openLaptopLink:async()=>({ok:true}),setupMode:"downloads",onContextUsage:cb=>{window.onUsage=cb},rpc:async(method,params)=>{
    calls.push([method,params]);
    const reply=()=>({ok:true,result:structuredClone(runtime)});
    switch(method){
      case "getState":return {ok:true,result:{provider:{provider:"deepseek",model:"deepseek-v4-pro"}}};
      case "ninferStatus":return {ok:true,result:{installed:false}};
      case "integrationsList":return {ok:true,result:[]};
      case "embeddingModels":return {ok:true,result:{models:[]}};
      case "llamaModelOverview":return {ok:true,result:{currentModel:{},runtime:{},catalog:[{id:"gguf",label:"One GGUF",filename:"one.gguf",hfRepo:"fixture/test",sizeBytes:2e9}],installed:[]}};
      case "llamaDownloadModel":case "importModelProfile":return {ok:true,result:{ok:true}};
      case "claspedStatus":return reply();
      case "claspedLaptop":
        runtime.remote=!["disconnect","forget"].includes(params.action);
        runtime.laptop={connected:runtime.remote,remembered:params.action!=="forget",name:"Desktop",address:"100.81.3.4",contextTokens:204800};
        runtime.selected=runtime.remote?"qwen4-heretic":"";
        return reply();
      case "claspedSetup":runtime.setup={key:params.key,phase:"running",message:params.mode==="import"?"Verifying files":"Downloading"};return reply();
      case "claspedSetupCancel":runtime.setup.phase="cancelled";runtime.setup.message="Stopped";return reply();
      case "claspedSelect":
        runtime.selected=params.id;
        runtime.profiles.find(p=>p.id===params.id).tuning=params.tuning||{};
        return reply();
      case "claspedRelease":runtime.selected="";return reply();
      default:errors.push("unexpected RPC "+method);throw Error(method);
    }
  }};
}
