/* UI is in the host, never in the inspected document. Only a trusted button
 * can start or steer a task. Page messages cannot issue editor commands. */
(() => {
  "use strict";
  const guestKey = "window[Symbol.for('clasp.preview.edit.guest.v1')]";
  const css = [
    ["Spacing & shape", [
      ["padding","Padding",0,2000],["margin","Margin",-2000,2000],
      ["gap","Gap",0,2000],["border-radius","Radius",0,2000],
      ["width","Width",1,10000],["height","Height",1,10000],
      ["x","Move X",-5000,5000],["y","Move Y",-5000,5000],
    ]],
    ["Typography", [
      ["font-size","Size",1,800],["font-weight","Weight",1,1000,50],
      ["line-height","Line height",1,2000],["letter-spacing","Tracking",-40,120,0.1],
      ["text-align","Align",["left","center","right","start","end","justify"]],
    ]],
    ["Layout", [
      ["display","Display",["block","inline","inline-block","flex","grid","inline-flex","none"]],
      ["flex-direction","Direction",["row","column","row-reverse","column-reverse"]],
      ["align-items","Align items",["center","flex-start","flex-end","stretch","baseline"]],
      ["justify-content","Distribute",["center","flex-start","flex-end","space-between","space-around","space-evenly"]],
    ]],
    ["Appearance", [
      ["border-width","Border",0,100],["opacity","Opacity",0,1,.05],
    ]],
  ];
  const clean = (x,n=120) => typeof x === "string" ? x.replace(/[\x00-\x1f\x7f]/g," ").slice(0,n) : "";
  const number = x => Math.round((Number(x)||0)*100)/100;
  const list = x => Array.isArray(x) ? x.slice(0,40).filter(v=>v && typeof v==="object") : [];
  function mount({stage,guest,page,changed}) {
    const dock = document.createElement("aside");
    dock.id="editDock"; dock.hidden=true;
    dock.setAttribute("aria-label","Live editor");
    stage.appendChild(dock);
    const fields = new Map();
    dock.innerHTML = `
      <div class="ed-hd">
        <strong>LIVE EDIT</strong>
        <button data-id="undo" aria-label="Undo" title="Undo">↶</button>
        <button data-id="redo" aria-label="Redo" title="Redo">↷</button>
        <button data-id="close" aria-label="Close editor" title="Close editor">×</button>
      </div>
      <div class="ed-tools">
        <button data-id="pick" title="Toggle selection or interact normally with the page">Pick</button>
        <button data-id="multi" title="Select several elements or hold Shift">Multi</button>
        <button data-id="parent" title="Select the parent container">↑ Parent</button>
        <button data-id="clear" title="Deselect and work on the page">Page</button>
      </div>
      <div class="ed-middle">
        <section>
          <div class="ed-row ed-meta"><span data-id="scope" class="ed-grow"></span><span data-id="measure"></span></div>
          <div data-id="chips" class="ed-badges"></div>
          <p data-id="intro" class="ed-help"></p>
        </section>
        <div data-id="props" hidden>
          <div class="ed-grid">
            <label data-id="textField" class="ed-span">Text<textarea spellcheck="false" maxlength="1200" data-id="text" rows="2"></textarea></label>
            <label class="ed-paint">Text color<input type="color" data-id="color"><small></small></label>
            <label class="ed-paint">Background<input type="color" data-id="background-color"><small></small></label>
          </div>
        </div>
        <details data-id="log"><summary>Preview changes</summary><div data-id="changes"></div></details>
      </div>
      <div class="ed-footer">
        <div class="ed-row ed-status-row"><span data-id="count" class="ed-meta ed-grow">Preview only</span><button data-id="reset">Reset</button></div>
        <textarea data-id="ask" aria-label="Instructions for CLASP" maxlength="12000" rows="3" placeholder="Ask about this page…"></textarea>
        <div data-id="status" role="status" aria-live="polite"></div>
        <div class="ed-row"><button data-id="stage" title="Add prompt to the composer without sending">To draft</button><button class="ed-main" data-id="send">Send to CLASP ↗</button></div>
      </div>`;
    const el = key => dock.querySelector('[data-id="'+key+'"]');
    const on = (key,fn) => el(key).addEventListener("click",fn);
    const status = (s,kind="") => {el("status").textContent=s;el("status").dataset.kind=kind;};
    let epoch=0, seq=Promise.resolve(), booted=false, target=null, waiting=false, busy=false;
    let selected=[], changes=[], undo=[], redo=[], mode=true, multi=false, version=-1;
    let interval, lastGroup="", lastEdit=0, dirtyClose=0, pending, scheduled, lastPage="", dragRevision=0;
    const active = () => !dock.hidden;
    const history = () => changes.map(c=>({id:c.id,selector:c.selector,tag:c.tag,patch:{...c.patch}}));
    const setToggle = (key,value) => el(key).setAttribute("aria-pressed",String(!!value));
    function paintButtons(){
      setToggle("pick",mode);setToggle("multi",multi);
      el("pick").textContent=mode?"Pick":"Browse";
      el("multi").disabled=!mode;
      el("parent").disabled=el("clear").disabled=!selected.length;
      el("undo").disabled=!undo.length;el("redo").disabled=!redo.length;
      el("reset").disabled=!changes.length;
      el("count").textContent=changes.length?changes.length+" edited · preview only":"Preview only";
      for(const id of ["stage","send"])el(id).disabled=busy||!booted||!target||(!changes.length&&!el("ask").value.trim());
      el("send").textContent=busy?"Sending…":target?.running?"Steer run ↗":"Send to CLASP ↗";
    }
    const coords = s => {
      const pair=clean(s?.translate).split(/\s+/);
      return [parseFloat(pair[0])||0,parseFloat(pair[1])||0];
    };
    function prop(node,name){
      if(name==="text") return node.text;
      const v=node.styles||{};
      if(name==="x"||name==="y")return String(coords(v)[name==="x"?0:1]);
      return clean(v[name]);
    }
    function render(full=true){
      paintButtons();
      const n=selected.length, first=selected[0];
      el("scope").textContent=n?(n===1?"Selection":n+" selected"):"Whole page";
      const r=first?.rect||{};
      el("measure").textContent=n===1?Math.round(r.width)+" × "+Math.round(r.height):"";
      el("intro").hidden=!!n;
      el("intro").textContent=mode?"Pick an element to adjust it. Shift-click to group elements, or describe a change to the whole page.":"Interact with the page normally. Switch back to Pick to select elements.";
      el("ask").placeholder=n?"What should change here?":"Describe a page or feature change…";
      el("props").hidden=!n;
      el("log").hidden=!changes.length;
      el("changes").textContent=changes.map(c=>clean(c.selector,180)+"\n"+Object.entries(c.patch||{}).slice(0,32).map(([k,v])=>clean(k,40)+"   "+clean(String(c.before?.[k]??"—"),64)+" → "+clean(String(v),88)).join("\n")).join("\n\n");
      if(!full) return;
      el("chips").replaceChildren();
      for(const item of selected) {
        const b=document.createElement("button");
        b.textContent=(clean(item.tag)||"element")+(item.text?" · "+clean(item.text,22):"")+" ×";
        b.title=clean(item.selector,420)+" · Deselect";
        b.addEventListener("click",()=>void command({type:"remove",ids:[item.id]}));
        el("chips").appendChild(b);
      }
      if(!n)return;
      el("textField").hidden=n!==1||!first.editableText||String(first.text||"").length>1200;
      for(const [key,input] of fields) {
        if(input===document.activeElement)continue;
        const values=selected.map(node=>prop(node,key));
        const same=values.every(x=>x===values[0]), v=same?String(values[0]??""):"";
        if(input.type==="color"){
          const c=v.match(/[\d.]+/g)||[];
          const hex=c.length>=3 ? "#"+c.slice(0,3).map(x=>Math.max(0,Math.min(255,Math.round(Number(x)))).toString(16).padStart(2,"0")).join(""):"#000000";
          input.value=/^#[0-9a-f]{6}$/i.test(v)?v:hex;
          input.nextElementSibling.textContent=!same?"Mixed":c[3]==="0"?"Clear":input.value;
        } else if(input.type==="number"){
          input.value=/^-?[\d.]+(?:px)?$/.test(v)?String(number(parseFloat(v))):"";
          input.placeholder=same?(v||"–"):"Mixed";
        } else input.value=v;
      }
    }
    function accept(out,force=true){
      if(!out||typeof out!=="object")throw Error("Page did not return an editable selection.");
      const next=list(out.selected);
      if(Number.isSafeInteger(out.dragRevision) && out.dragRevision>dragRevision){
        undo.push(history());if(undo.length>48)undo.shift();
        lastGroup="";redo=[];dirtyClose=0;
        status("Drag applied to Preview. Review the values or undo.","ok");
      }
      dragRevision=Number.isSafeInteger(out.dragRevision)?out.dragRevision:0;
      const switched=JSON.stringify(next.map(n=>n.id))!==JSON.stringify(selected.map(n=>n.id));
      selected=next;changes=list(out.changes);mode=out.picking!==false;multi=!!out.multi;version=out.revision;
      if(switched){lastGroup="";dock.querySelector(".ed-middle").scrollTop=0;}
      render(force||switched);
      if(out.error)status(clean(out.error,200),"error");
    }
    function command(cmd,group=""){
      const stamp=epoch;
      const work=async()=>{
        if(stamp!==epoch||!active())return false;
        const wv=guest();
        if(!wv||!wv.executeJavaScript)return false;
        const prev=history();
        const code=cmd.type==="start"?window.ClaspEditGuestSource:guestKey;
        const out=await wv.executeJavaScript(code+"("+JSON.stringify(cmd)+")",false);
        if(stamp!==epoch||wv!==guest())return false;
        accept(out,cmd.type!=="patch");
        if(group && JSON.stringify(prev)!==JSON.stringify(history())){
          const now=performance.now();
          if(lastGroup!==group || now-lastEdit>550){
            undo.push(prev);if(undo.length>48)undo.shift();
          }
          lastEdit=now;lastGroup=group;redo=[];dirtyClose=0;
          paintButtons();
          if(!out.error)status("Changes stay in Preview until CLASP edits the source.");
        }
        return !out.error;
      };
      return seq=seq.then(work).catch(e=>{if(stamp===epoch)status("Preview unavailable. "+clean(e.message,110),"error");return false;});
    }
    function flush(){
      clearTimeout(scheduled);scheduled=0;
      if(!pending)return;
      const task=pending;pending=null;
      void command({type:"patch",ids:task.ids,patch:task.patch},task.group);
    }
    function apply(key,value){
      if(!selected.length||busy)return;
      const ids=selected.map(x=>x.id);
      const group=key+"|"+ids.join(",");
      if(pending&&pending.group!==group)flush();
      const patch={};
      if(key==="x"||key==="y"){
        const [x,y]=["x","y"].map(k=>number(Number(fields.get(k).value)));
        patch.translate=x+"px "+y+"px";
      }else patch[key]=value;
      pending={group,patch,ids};
      if(!scheduled)scheduled=setTimeout(()=>{scheduled=0;flush();},16);
    }
    for (const key of ["text","color","background-color"]) {
      const input=el(key);fields.set(key,input);
      input.addEventListener("input",()=>{
        if(input.type==="color")input.nextElementSibling.textContent=input.value;
        apply(key,input.value);
      });
    }
    for(const [title,items] of css){
      const section=document.createElement("details");
      section.open=title==="Spacing & shape";
      const summary=document.createElement("summary");summary.textContent=title;
      const grid=document.createElement("div");grid.className="ed-grid";
      section.append(summary,grid);el("props").appendChild(section);
      for(const [name,label,min,max,step=1] of items){
        const field=document.createElement("label");
        const handle=document.createElement("span");handle.textContent=label;
        const menu=Array.isArray(min);
        const input=document.createElement(menu?"select":"input");
        input.dataset.key=name;
        if(menu) {
          input.add(new Option("Choose…",""));
          for(const choice of min)input.add(new Option(choice,choice));
        }else{
          input.type="number";input.min=min;input.max=max;input.step=step;
          handle.className="ed-drag";handle.title="Drag left or right to adjust";
          let start;
          handle.addEventListener("pointerdown",e=>{
            if(e.button!==0)return;
            e.preventDefault();handle.setPointerCapture(e.pointerId);
            start=[e.clientX,Number(input.value)||0];
          });
          handle.addEventListener("pointermove",e=>{
            if(!start||!handle.hasPointerCapture(e.pointerId))return;
            const delta=(e.clientX-start[0])*step*(e.shiftKey?5:1);
            input.value=number(Math.max(min,Math.min(max,start[1]+delta)));
            input.dispatchEvent(new Event("input"));
          });
          handle.addEventListener("lostpointercapture",()=>{start=null;});
        }
        input.addEventListener("input",()=>{
          if(input.value==="")return;
          if(menu)return apply(name,input.value);
          const v=Number(input.value);
          if(!Number.isFinite(v)||v<min||v>max)return;
          apply(name,String(number(v))+(["font-weight","opacity"].includes(name)?"":"px"));
        });
        input.addEventListener("blur",()=>{flush();void seq.then(()=>{if(active())render();});});
        fields.set(name,input);field.append(handle,input);grid.appendChild(field);
      }
    }
    function pageKey(){
      try {const u=new URL(guest()?.getURL()||page().url);return u.origin+u.pathname+u.search+u.hash;}
      catch{return "";}
    }
    function pageLabel(){
      try{const u=new URL(guest()?.getURL()||page().url);
        return (u.protocol==="file:"?u.pathname.split("/").pop():u.origin+u.pathname)+(u.hash.startsWith("#/")?u.hash.split("?")[0]:"");}
      catch{return "";}
    }
    function snapshot(){
      const compact = {};
      const encode=(values,keys)=>Object.fromEntries(keys.map(k=>[k,clean(String(values?.[k]??""),k==="text"?1200:140)]).filter(a=>a[1]!==""||a[0]==="text"));
      compact.page=clean(pageLabel(),400);
      compact.file=clean(page().previewPath,350);
      compact.viewport={width:guest()?.clientWidth,height:guest()?.clientHeight};
      compact.scope=selected.length?"selected elements":"page";
      compact.selection=selected.map(item=>({
        tag:clean(item.tag),selector:clean(item.selector,550),visibleText:clean(item.text,200),
        bounds: [item.rect?.x,item.rect?.y,item.rect?.width,item.rect?.height].map(number),
        computed:encode(item.styles,selected.length>5?["display"]:["display","font-size","font-weight","color","background-color","padding","gap","border-radius"])
      }));
      compact.previewEdits=changes.map(item=>{
        const keys=Object.keys(item.patch||{}).filter(k=>/^[a-z-]{1,34}$/.test(k)).slice(0,50);
        return {selector:clean(item.selector,550),tag:clean(item.tag),from:encode(item.before,keys),to:encode(item.patch,keys)};
      });
      return JSON.stringify(compact);
    }
    async function submit(event,action){
      if(!event.isTrusted||busy||!target||!booted)return;
      const stamp=epoch;
      busy=true;paintButtons();flush();
      try{
        await seq;
        if(!active()||stamp!==epoch)return;
        if(!await command({type:"state"}))throw Error("Select the target again after the page loads.");
        if(!el("ask").value.trim()&&!changes.length)throw Error("Add a request or adjust a property first.");
        if(changes.some(item=>item.available===false))throw Error("A changed target disappeared. Check the selection or undo that edit.");
        const instruction=el("ask").value.trim()||"Apply the listed preview edits to the corresponding project source. Preserve existing behavior and verify the resulting page.";
        const context=snapshot();
        if(target.running&&instruction.length+context.length>7600)throw Error("Select fewer elements or shorten the note to fit an active run.");
        if(context.length>48000)throw Error("Select a smaller group or split the request to keep all changes precise.");
        const reply=await window.clasp.previewEditSubmit({mode:action,projectRoot:target.projectRoot,runId:target.runId||"",instruction,context});
        if(!active()||stamp!==epoch)return;
        if(!reply?.ok){
          const newTarget=await window.clasp.previewEditState();
          if(newTarget?.projectRoot===target?.projectRoot)target=newTarget;
          else {close(true);return;}
          throw Error(reply?.error||"CLASP did not accept the request.");
        }
        if(action==="draft"){
          status("Added to your composer. Review and send it there.","ok");
          el("ask").value="";
        }else{
          // Remove temporary overrides so the real source/HMR result is visible.
          el("ask").value="";await command({type:"reset"});
          undo=[];redo=[];
          status(reply.action==="steer"?"Sent to the active run. Showing the actual page.":"Task started. Showing the actual page.","ok");
          const next=await window.clasp.previewEditState();
          if(stamp===epoch && next?.projectRoot===target?.projectRoot)target=next;
        }
      }catch(e){if(stamp===epoch)status(clean(e.message,210),"error");}
      finally{if(stamp===epoch){busy=false;paintButtons();}}
    }
    async function travel(from,to){
      if(busy)return;
      flush();await seq;
      if(!from.length)return;
      const curr=history(),next=from.at(-1);
      if(await command({type:"restore",changes:next})){
        to.push(curr);from.pop();lastGroup="";paintButtons();status("Preview updated. Project files unchanged.");
      }
    }
    async function poll(){
      if(!active()||document.hidden||waiting||!booted||busy)return;
      waiting=true;
      const stamp=epoch;
      try{
        const rev=await guest()?.executeJavaScript("(()=>{const e="+guestKey+";return e&&!e.dragging?e.revision:-1})()",false);
        if(stamp!==epoch||!active()||!booted)return;
        if(typeof rev==="number"&&rev>=0&&rev!==version)await command({type:"state"});
      }catch{ /* navigation may retire the renderer between checks */ }
      finally{if(stamp===epoch)waiting=false;}
    }
    function navigating(){
      if(!active())return;
      dragRevision=0;
      epoch++;waiting=false;booted=false;clearTimeout(scheduled);scheduled=0;pending=null;
      busy=false;seq=Promise.resolve();paintButtons();
    }
    async function loaded(){
      if(!active())return;
      const stamp=epoch, here=pageKey();
      const carry=here===lastPage?history():[];
      if(here!==lastPage){
        selected=[];changes=[];undo=[];redo=[];lastGroup="";
        if(lastPage)el("ask").value="";
      }
      lastPage=here;
      try{
        const next=await window.clasp.previewEditState();
        if(!active()||stamp!==epoch)return;
        if(!next?.projectRoot)throw Error(next?.error||"Open a workspace to edit.");
        if(target&&next.projectRoot!==target.projectRoot){close(true);return;}
        target=next;
        if(!await command({type:"start",picking:mode,multi}))return;
        if(stamp!==epoch)return;
        booted=true;paintButtons();
        if(carry.length){
          if(await command({type:"restore",changes:carry}))status("Restored preview changes after reload.","ok");
          else {
            redo.push(carry);paintButtons();
            status("The page changed. Check the targets before retrying with Redo.","error");
          }
        }
      }catch(e){status(clean(e.message,160),"error");}
    }
    async function open(){
      if(active()||!guest())return;
      epoch++;dock.hidden=false;stage.classList.add("editing");changed();
      status("Adjust the preview or send a request to CLASP.");
      render();interval=setInterval(poll,120);
      await loaded();
    }
    function close(force=false){
      if(!active())return true;
      if(!force && (pending||changes.length||el("ask").value.trim())&&performance.now()>dirtyClose){
        dirtyClose=performance.now()+3600;
        status("Close again to discard unsent preview changes and notes.","error");
        return false;
      }
      epoch++;clearTimeout(scheduled);scheduled=0;pending=null;clearInterval(interval);
      try{guest()?.executeJavaScript(guestKey+"?.({type:'stop'})",false).catch(()=>{});}catch{}
      selected=[];changes=[];redo=[];undo=[];lastGroup="";mode=true;multi=false;dragRevision=0;
      seq=Promise.resolve();target=null;lastPage="";busy=false;waiting=false;booted=false;dirtyClose=0;
      dock.hidden=true;el("ask").value="";stage.classList.remove("editing");changed();
      return true;
    }
    on("close",()=>close());
    on("multi",()=>void command({type:"selectMode",multi:!multi,picking:true}));
    on("pick",()=>void command({type:"selectMode",picking:!mode}));
    on("clear",()=>void command({type:"clear"}));
    on("parent",()=>void command({type:"parent"}));
    on("undo",()=>void travel(undo,redo));on("redo",()=>void travel(redo,undo));
    on("reset",()=>{flush();lastGroup="";void command({type:"reset"},"reset");});
    on("send",e=>void submit(e,"send"));on("stage",e=>void submit(e,"draft"));
    el("ask").addEventListener("input",()=>{dirtyClose=0;paintButtons();});
    el("ask").addEventListener("keydown",e=>{
      if(e.key==="Enter"&&e.ctrlKey&&!e.isComposing){e.preventDefault();void submit(e,"send");}
    });
    window.addEventListener("pagehide",()=>close(true));
    return {active,open,close,loaded,navigating};
  }
  window.ClaspLiveEditor={mount};
})();
