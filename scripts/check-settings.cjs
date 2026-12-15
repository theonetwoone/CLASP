// Launch with node_modules/electron/dist/electron.exe scripts/check-settings.cjs [--before].
// Real setup UI, synthetic RPC. Never opens app.js, a real user profile or network connections.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "..");
const before = process.argv.includes("--before");
const source = path.join(root, before ? "tmp/preview-upgrade-1213/before" : "", "src/renderer");
const target = path.join(root, "tmp/preview-upgrade-1213", "settings-" + (before ? "before" : "after"));
fs.mkdirSync(target, {recursive:true});
app.setPath("userData", fs.mkdtempSync(path.join(target, "profile-")));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.disableHardwareAcceleration();
const report = {before, errors:[], views:{}};
async function run() {
  const win = new BrowserWindow({width:1320, height:912, useContentSize:true, show:false,
    webPreferences:{sandbox:true, contextIsolation:true, nodeIntegration:false, backgroundThrottling:false}});
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest((d,done)=>done({cancel:!d.url.startsWith("file:")&&!d.url.startsWith("data:")}));
  wc.on("console-message",(_,level,text)=>{if(level>=3)report.errors.push(text.slice(0,320))});
  const read = name => fs.readFileSync(path.join(source,name),"utf8");
  const index = read("index.html").split("<script")[0];
  const shell = index.replace(/<link[^>]+>/g,"")+"</body></html>";
  const html = path.join(target,"fixture.html"); fs.writeFileSync(html,shell);
  await win.loadFile(html);
  const styles = [...index.matchAll(/<link rel="stylesheet" href="([a-z0-9-]+(?:\/[a-z0-9-]+)?\.css)"/gi)].map(m=>m[1]);
  if(!before)assert.ok(styles.includes("settings.css"),"settings.css must be linked by index.html");
  for(const name of styles)await wc.insertCSS(read(name));
  await wc.insertCSS("*{animation:none!important;transition:none!important}");
  const evaluate = script => wc.executeJavaScript(script);
  await evaluate("(" + (function(){
    window.calls=[];window.hooks=[];window.problems=[];window.events=[];
    const make=window.setInterval, stop=window.clearInterval;
    window.pollers=new Set();
    window.setInterval=(cb,ms,...a)=>{const id=make(cb,ms,...a);if(ms===1500)pollers.add(id);return id;};
    window.clearInterval=id=>{pollers.delete(id);stop(id);};
    window.addEventListener("unhandledrejection",e=>problems.push(String(e.reason)));
    window.addEventListener("error",e=>problems.push(e.message));
    window.provider="openai";
    window.clasp={onEvent:fn=>{events.push(fn);return ()=>events.splice(events.indexOf(fn),1)}, rpc:async(method)=>{
      calls.push(method);
      const config={provider:{provider,model:"demo-model",contextWindow:32768},llama:{modelPath:"local-model.gguf"},ninfer:{},embedding:{},toolPolicy:{}};
      const response={getConfig:config,getState:{projectRoot:"C:\\Projects\\Studio",provider:config.provider},
        getLlamaStatus:{installed:false,config:config.llama},llamaCatalogWithFit:[],llamaListLocalModels:{models:[]},
        getLlamaVisionStatus:{},embeddingModels:{config:{mode:"auto"},models:[]},getDeveloperMode:{enabled:false},
        getGeneratedMediaCredentials:{},integrationList:[],listCustomTools:[],getAssistantPrefs:{},ninferStatus:{config:{}}};
      return {ok:true,result:response[method]??{}};
    }};
    window.host=document.getElementById("screen");document.body.dataset.motion="off";
    document.querySelectorAll("#nav [data-screen]").forEach(b=>b.classList.toggle("active",b.dataset.screen==="setup"));
    const setup=document.querySelector('#nav [data-screen="setup"]');
    document.getElementById("routeIndex").textContent=setup.dataset.index;
    document.getElementById("routeName").textContent=setup.textContent.toUpperCase();
    window.render=async focus=>{
      for(const cb of hooks.splice(0))cb();
      host.replaceChildren();host.scrollTop=0;
      if(focus)sessionStorage.setItem("clasp.setup.focus",focus);
      await window.Screens.setup(host,{onLeave:cb=>hooks.push(cb),refreshChrome:async()=>{}});
    };
    window.visible=e=>!!e&&e.checkVisibility({visibilityProperty:true})&&!e.parentElement.closest("details:not([open])");
    window.inspectSetup=()=>{
      const controls=[...host.querySelectorAll("button,input,textarea,select")].filter(visible);
      const panels=[...host.querySelectorAll("details.panel-fold")];
      return {height:host.scrollHeight,width:host.scrollWidth,clientWidth:host.clientWidth,
        controls:controls.length,buttons:controls.filter(e=>e.tagName==="BUTTON").length,
        fields:controls.filter(e=>e.tagName!=="BUTTON").map(e=>e.getAttribute("aria-label")||e.placeholder),
        nodes:host.querySelectorAll("*").length,rpcs:calls.length,methods:[...new Set(calls)],
        panels:panels.map(el=>el.dataset.foldId),shown:panels.filter(visible).map(el=>el.dataset.foldId),
        text:host.innerText.slice(0,470),problems:[...problems],toasts:document.getElementById("toasts")?.innerText};
    };
  }).toString()+")()");
  for(const name of ["mascot.js","widgets.js","screens.js"])await evaluate(read(name)+"\n;void 0");
  const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const snapshot = async name =>{
    await wc.capturePage();
    await pause(175);
    report.views[name]=await evaluate("inspectSetup()");
    fs.writeFileSync(path.join(target,name+".png"),(await wc.capturePage()).toPNG());
  };
  await evaluate("render()");
  await snapshot("essentials");
  await evaluate('document.querySelector(".setup-mode-btn").click()');
  await snapshot("all");
  await evaluate('document.querySelector(".setup-mode-btn").click()');
  if(!before){
    const main=report.views.essentials;
    assert.deepEqual(main.shown,["project","provider"]);
    assert.equal(main.panels.length,15);
    assert.ok(main.controls<=20);
    assert.equal(main.width,main.clientWidth);
    assert.ok(!main.methods.some(m=>["getLlamaStatus","ninferStatus","getMediaToolchain","getMcpStatus"].includes(m)));
    await evaluate("(" + (function(){
      window.q=s=>host.querySelector(s);
      window.panel=id=>q('details[data-fold-id="'+id+'"]');
      window.mode=()=>q(".setup-mode-btn").click();
      window.go=id=>{
        const jump=q(".setup-jump-select"); jump.value=id; jump.dispatchEvent(new Event("change"));
        return visible(panel(id))&&panel(id).open&&panel(id).contains(document.activeElement);
      };
      window.findSetting=term=>{
        const input=q(".setup-search-input");
        input.value=term; input.dispatchEvent(new Event("input"));
        input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
      };
      window.draft=q('[aria-label="Model"]'); draft.value="unsaved-local-draft";
      window.key=q('[aria-label="API key"]'); key.value="synthetic-key-draft";
    }).toString()+")()");
    assert.equal(await evaluate('findSetting("baseline");visible(panel("baseline"))&&panel("baseline").open'),true);
    await snapshot("baseline");
    assert.equal(await evaluate('mode();go("plan-provider")'),true);
    assert.equal(await evaluate('mode();findSetting("base URL");visible(q(\'[aria-label="Base URL"]\'))'),true);
    assert.equal(await evaluate('findSetting("NInfer executable");document.activeElement===q(\'[aria-label="Provider"]\')'),true);
    assert.equal(await evaluate('findSetting("synthetic-key-draft");!q(".setup-search-result")'),true);
    assert.equal(await evaluate('const base=q(\'[aria-label="Base URL"]\');base.value="https://foo:pass@demo.invalid/v1?key=private";base.dispatchEvent(new Event("input"));q(".setup-endpoint").textContent'),"Custom endpoint · https://demo.invalid");
    for(const id of main.panels)assert.equal(await evaluate("go("+JSON.stringify(id)+")"),true,id);
    assert.equal(await evaluate('mode();draft===q(\'[aria-label="Model"]\')&&draft.value==="unsaved-local-draft"&&key.value==="synthetic-key-draft"'),true);
    assert.equal(await evaluate('go("mcp");go("memory");go("mcp");calls.filter(m=>m==="getMcpStatus").length'),1);
    assert.equal(await evaluate('mode();localStorage.getItem("clasp.setup.essentials")'),"1");
    assert.ok(await evaluate('q(".mascot-preview-card")!==null'));
    for(const [focus,id] of Object.entries({media:"media-tools",baseline:"baseline",vision:"provider",embeddings:"provider",
        tools:"tool-access","tool-access":"tool-access","git-token":"external-skills","external-skills":"external-skills"})){
      await evaluate("render("+JSON.stringify(focus)+")");
      await pause(40);
      assert.equal(await evaluate('visible(document.activeElement)&&document.activeElement.closest("details.panel-fold")?.dataset.foldId'),id,focus);
    }
    for(const kind of ["llamacpp","ninfer"]){
      await evaluate('calls.length=0;provider='+JSON.stringify(kind)+';render()');
      await pause(60);
      const method=kind==="ninfer"?"ninferStatus":"getLlamaStatus";
      assert.equal(await evaluate('pollers.size'),0,"console poller must stop on leave");
      if(kind==="llamacpp") {
        await evaluate('[...q("#setupLlamaPanel").querySelectorAll("button")].find(b=>b.textContent.startsWith("CONSOLE")).click()');
        assert.equal(await evaluate('pollers.size'),1);
      }
      assert.equal(await evaluate('calls.filter(m=>m==='+JSON.stringify(method)+').length'),1,kind);
      assert.equal(await evaluate('findSetting("'+(kind==="ninfer"?"NInfer executable":"llama.cpp server")+'");!!q("#setup'+(kind==="ninfer"?"Ninfer":"Llama")+'Panel").closest("details").open'),true,kind);
    }
    win.setContentSize(740,860);
    await evaluate('provider="openai";render()');
    await snapshot("narrow");
    assert.equal(report.views.narrow.width,report.views.narrow.clientWidth);
    assert.equal(await evaluate('visible(q(".setup-mode-btn"))'),true);
    assert.deepEqual(report.views.narrow.problems,[]);
    assert.deepEqual(report.errors,[]);
    report.checked={allPanels:15,deepLinks:8,localProviders:2,drafts:true,search:true,consoleCleanup:true,endpointRedaction:true};
  }
  win.destroy();
}
runWhenReady();
function runWhenReady(){
  app.whenReady().then(run).catch(e=>{report.errors.push(e.stack||String(e))}).finally(()=>{
    fs.writeFileSync(path.join(target,"report.json"),JSON.stringify(report,null,2));
    app.exit(report.errors.length?1:0);
  });
}
