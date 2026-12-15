// Coarse, local render comparison. No preferred palette, target layout, visual
// score, or stored bitmap. A change in pixels is not a verdict on user intent.
import { createHash } from "node:crypto";
import type { NativeImage } from "electron";
type Row=Record<string,unknown>;
type Grid={ width:number; height:number; cells:Uint8Array };
type Frame={revision:number; grid:Grid; id:string};
const samples=new WeakMap<object,Grid>();
const N=24;
const row=(v:unknown):Row=>v && typeof v==="object"?v as Row:{};
const rows=(v:unknown):Row[]=>Array.isArray(v)?v.slice(0,16).map(row):[];

/** Samples follow the real shot object, never JSON, IPC, a cache hit on a path or a model claim. */
export function sampleRender<T extends object>(shot:T,image:NativeImage):T {
  try {
    const {width,height}=image.getSize();
    if (width<8||height<8||width*height>16_000_000) return shot;
    const reduced=image.resize({width:N,height:N,quality:"good"});
    const bytes=reduced.toBitmap({scaleFactor:1});
    if (bytes.length!==4*N*N) return shot;
    const cells=new Uint8Array(N*N*3);
    for(let i=0;i<N*N;i++) for(let c=0;c<3;c++) cells[3*i+c]=bytes[4*i+c];
    samples.set(shot,{width,height,cells});
  } catch { /* Optional evidence never changes whether the capture succeeded. */ }
  return shot;
}

const regions=["upper left","upper center","upper right","middle left","center","middle right","lower left","lower center","lower right"];
function delta(a:Grid,b:Grid):string|undefined {
  if(a.width!==b.width||a.height!==b.height) return;
  const bins=Array<number>(9).fill(0);
  let count=0;
  for(let i=0;i<N*N;i++){
    let diff=0;
    for(let c=0;c<3;c++) diff+=Math.abs(a.cells[3*i+c]-b.cells[3*i+c]);
    if(diff<30)continue; // Ignore small quantization and antialiasing differences.
    bins[Math.floor(i/(N*8))*3+Math.floor((i%N)/8)]+=diff;
    count++;
  }
  if(!count)return "no clear broad change at 24×24; fine detail may still differ";
  const peak=Math.max(...bins);
  const spread=bins.filter(x=>x>=peak*.55).length;
  return count+"/576 cells changed, "+(spread>=6?"widely distributed":"strongest in the "+regions[bins.indexOf(peak)]);
}

function comparisonKey(data:Row,args:Row):string {
  // Use only for equality. Do not retain paths, query strings, entered text or other raw input.
  const target=String(data.path||args.path||args.url||"");
  if(!target||target.length>4096)return "";
  try{
    const token=JSON.stringify([target,args.url,args.path,args.hash,args.search,args.actions,args.focus,args.controlLabel,args.autoReveal,args.settleMs,
      row(data.browserState).finalUrl,!!row(data.session).reused,rows(data.actionTrace).map(a=>[a.type,a.ok])]);
    if(token.length>24000)return "";
    return createHash("sha256").update(token).digest("hex");
  }catch{return ""}
}

/** One bounded history per task. Never pools references with delivery frames. */
export class VisualIteration {
  private cache=new Map<string,Frame>();
  private latest="";
  private latestRevision=-1;
  reset(){this.cache.clear();this.latest="";this.latestRevision=-1}
  observe(dataValue:unknown,argsValue:unknown,revision:number,evidence:string):string {
    const data=row(dataValue),args=row(argsValue);
    const id=/^[a-zA-Z0-9._-]{1,60}$/.test(evidence)?evidence:"capture";
    const key=comparisonKey(data,args);
    const notes:string[]=[];
    const frames=rows(data.shots).map(s=>({s,g:samples.get(s)})).filter(({g})=>!!g);
    const actions=rows(data.actionTrace);
    const submitted=actions.filter(a=>a.ok===true).length;
    const failed=actions.length-submitted+rows(data.refusedActions).length;
    if(failed)notes.push(failed+" action(s) not confirmed. Resolve the relevant failure before judging that path.");
    const seen=new Set<string>();
    for(const {s,g} of frames){
      if(!g||s.truncated===true)continue;
      const label=String(s.viewport||"");
      if(!/^[a-z0-9_.-]{1,64}$/i.test(label))continue;
      const dims=g.width+"×"+g.height;
      const stage=label.match(/-(revealed|later|settled)$/)?.[1];
      if(stage){
        const prefix=label.slice(0,-stage.length-1);
        const base=frames.find(f=>!f.s.truncated && (f.s.viewport===prefix||f.s.viewport===prefix+"-default"))?.g;
        const change=base && delta(base,g);
        if(change && (stage!=="revealed"||submitted)){
          notes.push(dims+" "+(stage==="revealed"?"before / after input":"later sample")+": "+change+".");
        }
      }
      if(!key||row(data.session).reused===true||args.autoReveal===true||args.autoReveal==="true"||failed)continue;
      const k=[key,label,dims,!!s.fullPage].join("|");
      if(seen.has(k))continue;
      seen.add(k);
      const prev=this.cache.get(k);
      if(prev && prev.revision<revision){
        const change=delta(prev.grid,g);
        const state = stage === "revealed" ? "after input" : stage ? "later" :
          label.endsWith("-default") ? "initial" : s.fullPage ? "full page" : "captured";
        if(change)notes.push(dims+" "+state+" edit comparison "+prev.id+" → "+id+": "+change+".");
      }
      this.cache.delete(k);this.cache.set(k,{revision,id,grid:g});
      if(this.cache.size>18)this.cache.delete(this.cache.keys().next().value!);
    }
    this.latestRevision=revision;
    const lines=notes.slice(0,6);
    if(lines.length) lines.push("Check whether the intended outcome is visible and unrelated strengths survived. Timing and other page state can also change pixels. No quality or causality score.");
    else if(submitted)lines.push("Input reached the page. Verify the intended state through the result, not the input count.");
    this.latest=lines.length?"Render comparison ["+id+"] · "+lines.join(" "):"";
    return this.latest;
  }
  current(revision:number):string{return revision===this.latestRevision?this.latest:""}
}
