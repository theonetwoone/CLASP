/* A short-lived view of the actual inspection window. Nothing is sent to the
 * page beneath it. Only connected, visible preview panes subscribe to frames. */
(() => {
  "use strict";
  const labels = {
    click:["Clicking","Click sent"], hover:["Hovering","Pointer moved"],
    scroll:["Scrolling","Scrolled"], type:["Typing","Input sent"],
    select:["Choosing","Selection sent"], press:["Key press","Key sent"],
    waitFor:["Waiting","Condition found"], inspect:["Inspecting","Inspecting"],
    read:["Reading","Reading"],
  };
  function mount(stage, button) {
    if (!stage || !button || !window.clasp?.onPreviewFrame) {
      if (button) button.hidden = true;
      return null;
    }
    const key = "clasp.follow." + (stage.id === "stagePane" ? "viewer" : "ide");
    let follow = true;
    try { follow = localStorage.getItem(key) !== "off"; } catch {}
    const view = document.createElement("section");
    view.className = "cpf";
    view.hidden = true;
    view.setAttribute("aria-label","Model browser activity");
    view.innerHTML = '<div class="cpf-head"><span class="cpf-agent"><i></i>CLASP</span><strong aria-live="polite" class="cpf-action"></strong><span class="cpf-count"></span><span class="cpf-source"></span><button type="button" class="cpf-return" title="Return to your preview and stop following · Escape">My preview</button></div>' +
      '<div class="cpf-stage"><div class="cpf-fit"><img class="cpf-screen" alt="Current model browser viewport" draggable="false"><div class="cpf-target"></div><div class="cpf-pointer" aria-hidden="true"><i></i><svg width="26" height="31" viewBox="0 0 26 31"><path d="M2 2L22 18L13 18L17 27L12 29L8 20L2 26Z" fill="#caff00" stroke="#090a08" stroke-width="2" stroke-linejoin="round"/></svg></div></div><div class="cpf-unavailable" hidden>No frame available</div></div>';
    stage.append(view);
    const get = cls => view.querySelector(".cpf-" + cls);
    const area=get("stage"), fit=get("fit"), screen=get("screen"), pointer=get("pointer"), target=get("target");
    const action=get("action"), source=get("source"), count=get("count"), back=get("return"), missing=get("unavailable");
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let off=null, hideTimer=0, frameTimer=0, flashTimer=0, current=0, aspect=1, latest=null;
    let disposed=false, start=0, previous=null, dismissedId=0;
    function fitFrame() {
      if (view.hidden || !area.clientWidth || !area.clientHeight) return;
      const w=Math.min(area.clientWidth,area.clientHeight*aspect);
      fit.style.width = w+"px"; fit.style.height = (w/aspect)+"px";
    }
    function clear() {
      clearTimeout(hideTimer); clearTimeout(frameTimer); clearTimeout(flashTimer);
      dismissedId=current;
      view.hidden=true; latest=previous=null;
      view.classList.remove("cpf-hit","cpf-focus","cpf-mark");
      screen.removeAttribute("src");
      stage.classList.remove("cpf-watching");
      button.classList.remove("cpf-active");
    }
    function dismiss() {
      const inOverlay=view.contains(document.activeElement);
      setFollow(false);
      if (inOverlay) button.focus({preventScroll:true});
    }
    function paint(data) {
      if (data.id!==current || disposed || !off) return;
      if (!data.frame || !data.frame.startsWith("data:image/jpeg;base64,")) {
        if (!latest || latest.id!==data.id) {
          screen.removeAttribute("src");
          fit.hidden=true;
          missing.hidden=false;
          view.classList.remove("cpf-mark","cpf-focus");
        }
        return;
      }
      const old=latest;
      latest=data;
      aspect=data.width/data.height || 1;
      missing.hidden=true;
      fit.hidden=false;
      fitFrame();
      screen.src=data.frame;
      const p=data.target;
      const compatible=old?.origin===data.origin && old.width===data.width && old.height===data.height;
      if (!p) {
        view.classList.remove("cpf-focus");
        if (!compatible || old?.id!==data.id || data.kind==="scroll" || !data.ok) view.classList.remove("cpf-mark");
        return;
      }
      const pos = (node,x,y) => { node.style.left=(100*x)+"%"; node.style.top=(100*y)+"%"; };
      pos(target,p.x,p.y);
      target.style.width="max(15px, "+(p.w*100)+"%)";
      target.style.height="max(12px, "+(p.h*100)+"%)";
      view.classList.add("cpf-mark","cpf-focus");
      // Travel between measured locations only within the same viewport.
      pointer.style.transition="none";
      pos(pointer,compatible && previous ? previous.x : Math.max(.02,p.x-.055),
                  compatible && previous ? previous.y : Math.min(.98,p.y+.07));
      previous=p;
      void pointer.offsetWidth;
      pointer.style.transition="";
      pos(pointer,p.x,p.y);
    }
    function receive(data) {
      if (!off || disposed || !data || !Object.hasOwn(labels,data.kind) ||
          !Number.isSafeInteger(data.id) || data.id<=dismissedId || data.id<current || document.hidden) return;
      if (data.phase==="motion") {
        if (data.id===current && view.dataset.phase==="before" && data.frame) {
          paint(data);
          view.dataset.sample=String(data.id);
        }
        return;
      }
      if (data.phase==="input") {
        if (data.id===current && view.classList.contains("cpf-mark")) {
          action.textContent=labels.click[1];
          flashTimer=setTimeout(()=>view.classList.add("cpf-hit"),Math.max(0,195-(performance.now()-start)));
        }
        return;
      }
      clearTimeout(hideTimer); clearTimeout(frameTimer); clearTimeout(flashTimer);
      const next = current!==data.id;
      if (next) { current=data.id; start=performance.now(); view.classList.remove("cpf-hit","cpf-focus"); }
      const wasPreviewFocused = view.hidden && stage.contains(document.activeElement) && document.activeElement?.matches("iframe,webview");
      view.hidden=false;
      if (wasPreviewFocused) back.focus({preventScroll:true});
      stage.classList.add("cpf-watching");
      button.classList.add("cpf-active");
      const done=data.phase==="after", failed=done && !data.ok;
      view.classList.toggle("cpf-failed",failed);
      action.textContent = failed ? (data.kind==="waitFor" ? "Not found" : "Action failed") : labels[data.kind][done ? 1 : 0];
      source.textContent=data.origin;
      count.textContent=data.total>1 ? data.step+" / "+data.total : "";
      view.dataset.operation=data.kind;
      view.dataset.phase=data.phase;
      if (done && data.ok && data.kind==="click" && !next && view.classList.contains("cpf-mark")) view.classList.add("cpf-hit");
      // Never retain an unbounded replay queue. An arriving action supersedes
      // any deferred paint immediately. Keep one current and one pending frame.
      const delay=(!next && done && !media.matches) ? Math.max(0,320-(performance.now()-start)) : 0;
      if (delay) frameTimer=setTimeout(()=>paint(data),delay);
      else paint(data);
      hideTimer=setTimeout(clear,done ? (failed ? 2350 : 1550) : 9000);
    }
    function sync() {
      if (disposed) return;
      const visible=follow && !stage.classList.contains("editing") && !document.hidden && stage.isConnected && stage.clientWidth>0 && stage.clientHeight>0;
      button.disabled=stage.classList.contains("editing");
      if (button.disabled) button.title="Following pauses while editing the page";
      else button.title=follow?"Following model actions · turn off to stay on your preview":"Show the model’s browser actions as they happen";
      if (visible && !off) off=window.clasp.onPreviewFrame(receive);
      if (!visible && off) {off();off=null;clear();}
      if (visible) fitFrame();
    }
    function setFollow(value,persist=true) {
      follow=!!value;
      if (persist) {try {localStorage.setItem(key,follow?"on":"off");}catch{}}
      button.setAttribute("aria-pressed",String(follow));
      button.setAttribute("aria-label","Follow model browser actions");
      button.title=follow?"Following model actions · turn off to stay on your preview":"Show the model’s browser actions as they happen";
      button.textContent=follow?"Following":"Follow";
      sync();
    }
    function toggle() {setFollow(!follow);}
    function esc(event) {
      if (event.key==="Escape" && !view.hidden) {event.preventDefault();event.stopPropagation();dismiss();}
    }
    function destroy() {
      if (disposed) return;
      disposed=true;
      if (off) off();
      off=null; clear(); ro.disconnect(); view.remove();
      button.removeEventListener("click",toggle);
      document.removeEventListener("visibilitychange",sync);
      window.removeEventListener("keydown",esc,true);
      window.removeEventListener("pagehide",destroy);
    }
    const ro=new ResizeObserver(sync);
    ro.observe(stage); ro.observe(area);
    button.addEventListener("click",toggle); back.addEventListener("click",dismiss);
    document.addEventListener("visibilitychange",sync);
    window.addEventListener("keydown",esc,true);
    window.addEventListener("pagehide",destroy);
    setFollow(follow,false);
    return {destroy,clear, sync};
  }
  window.ClaspPreviewFollow={mount};
})();
