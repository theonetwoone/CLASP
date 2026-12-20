// Run the actual in-page scripts against a simulated hidden viewport, with no browser or network.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), vm = require("node:vm");
const assert = require("node:assert/strict");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(),"clasp-stages-"));
process.env.CLASP_HOME = path.join(sandbox,"home");
const { probeExperience } = require("../dist/main/experience-probe");
const { Registry } = require("../dist/core/tools/registry");
const { registerVerifyUiTool } = require("../dist/core/tools/verify_ui");
const { registerBrowseTools } = require("../dist/core/tools/browse");

async function probe(mode) {
  const dir = path.join(sandbox,mode);
  fs.mkdirSync(dir);
  const html = {scrollHeight:6444};
  let grew = false;
  const window = {
    innerHeight:844,scrollX:8,scrollY:90,
    scrollTo(arg) {
      // Numeric scrollTo inherits smooth scrolling. In this hidden window it only moves a few px.
      if (arg?.behavior!=="instant") {this.scrollY=3; return;}
      this.scrollX = arg.left;
      this.scrollY = mode==="stuck" && arg.top>100 ? 4 : arg.top;
      if (mode==="lazy" && arg.top>100 && !grew) {
        html.scrollHeight += 600;
        grew = true;
      }
    },
  };
  const page = vm.createContext({window,document:{documentElement:html,querySelectorAll:()=>[]},
    getComputedStyle:()=>({scrollBehavior:"smooth"}),matchMedia:()=>({matches:false})});
  const run = script=>vm.runInContext(script,page);
  const webContents = {
    executeJavaScript:async script=>run(script),
    executeJavaScriptInIsolatedWorld:async (_world,[{code}])=>run(code),
    invalidate(){},
    async capturePage() {
      const y = window.scrollY;
      if (mode==="drift" && y===2800) window.scrollY=0;
      return { isEmpty:()=>false, toPNG:()=>Buffer.from(String(y)), getSize:()=>({width:390,height:844}) };
    },
  };
  const result = await probeExperience({webContents},dir);
  assert.deepEqual([window.scrollX,window.scrollY],[8,90],"restore the action-selected position");
  const frames = result.shots.map(s=>Number(fs.readFileSync(s.path,"utf8")));
  const expected = {smooth:[0,2800,5600],lazy:[0,3100,6200],stuck:[0],drift:[0,5600]};
  assert.deepEqual(frames,expected[mode],result.text);
  assert(result.shots.every((s,i)=>s.note.includes("scrollY="+frames[i])));
  if (mode==="stuck" || mode==="drift") {
    assert(!fs.existsSync(path.join(dir,"experience-middle.png")));
    assert.match(result.text,/stage middle: skipped unverified frame/);
  }
  return result;
}

async function receipts(result) {
  const registry = new Registry();
  registerVerifyUiTool(registry);
  registerBrowseTools(registry);
  const url = "https://example.invalid/";
  const ctx = {root:sandbox,runId:"offsets",approval:async()=>"allow",
    browsePage:async()=>({url,finalUrl:url,title:"Synthetic page",text:"Rendered",
      shots:result.shots,experience:result.text})};
  for (const [tool,args] of [["inspect_artifact",{path:url}],["browse_page",{url,mode:"both"}]]) {
    const reply = await registry.dispatch(tool,args,ctx);
    assert(reply.ok,reply.error);
    assert.match(reply.output,/experience-bottom.*scrollY=5600/);
    assert.match(reply.output,/stage middle: skipped unverified frame/);
    assert.doesNotMatch(reply.output,/above the fold only/);
  }
}

Promise.all(["smooth","lazy","stuck","drift"].map(probe))
  .then(async results=>{
    await receipts(results[3]);
    console.log("PASS smooth scroll, resize, stuck or drifting offsets, restored position and tool receipts");
  })
  .finally(()=>fs.rmSync(sandbox,{recursive:true,force:true}))
  .catch(error=>{console.error(error);process.exitCode=1;});
