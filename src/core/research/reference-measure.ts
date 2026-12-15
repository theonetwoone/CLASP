// Coarse measurements only. No classification, reference lookup, model call,
// OCR or retained raster. Never infer a font, interaction or medium from a still.
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { requireBin } from "../media/bins";
import { imageDimensions } from "../media/image-resize";

const decoders: Record<string,string> = {
  "image/jpeg":"mjpeg", "image/jpg":"mjpeg", "image/png":"png", "image/webp":"webp", "image/gif":"gif",
};
const maxBytes=12*1024*1024, side=192;
type RGB=[number,number,number];
type Area={rgb:RGB; count:number; regions:number[]};
export interface ReferenceMeasure {
  width:number;
  height:number;
  colors:{rgb:RGB; percent:number; concentrated?:string}[];
  coverage:number;
  x:number[];
  y:number[];
  busy?:string;
}
type Zone={rgb:RGB; edges:number; count:number; alpha:number};
const zones = new WeakMap<ReferenceMeasure,Zone[]>();
const positions=["top-left","top-center","top-right","middle-left","center","middle-right","bottom-left","bottom-center","bottom-right"];
const hex=(rgb:RGB)=>"#"+rgb.map(v=>Math.round(v).toString(16).padStart(2,"0")).join("");
const distance=(a:RGB,b:RGB)=>Math.max(...a.map((v,i)=>Math.abs(v-b[i])));

// Decode one frame from bounded bytes through a fixed image decoder and pipe.
// PAM carries its own shape, including any EXIF rotation applied by ffmpeg.
async function measure(bytes:Buffer, mime:string, signal?:AbortSignal):Promise<ReferenceMeasure|undefined> {
  const size=imageDimensions(bytes);
  if (!size || !Object.hasOwn(decoders,mime) || signal?.aborted || bytes.length>maxBytes ||
      size.width*size.height>32_000_000 || Math.max(size.width,size.height)>32768) return;
  const pam=await new Promise<Buffer>((resolve,reject)=>{
    const child=execFile(requireBin("ffmpeg"),[
      "-hide_banner","-loglevel","error","-nostdin","-protocol_whitelist","pipe",
      "-f","image2pipe","-c:v",decoders[mime],"-max_pixels","32000000","-threads","1",
      "-i","pipe:0","-frames:v","1","-filter_threads","1","-vf",
      "scale=w='min(iw,192)':h='min(ih,192)':force_original_aspect_ratio=decrease:flags=area,setsar=1",
      "-pix_fmt","rgba","-c:v","pam","-threads","1","-f","image2pipe","pipe:1",
    ],{windowsHide:true,timeout:3500,maxBuffer:side*side*4+1024,encoding:"buffer",signal},
      (err,out)=>err ? reject(err) : resolve(out));
    child.stdin?.on("error",()=>{ /* exit checked above */ });
    child.stdin?.end(bytes);
  });
  const header=/^P7\nWIDTH (\d+)\nHEIGHT (\d+)\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n/.exec(pam.toString("ascii",0,160));
  if(!header || signal?.aborted)return;
  const w=Number(header[1]),h=Number(header[2]), n=w*h;
  const data=pam.subarray(header[0].length);
  if(!n || w>side || h>side || data.length!==4*n)return;
  const swap=(w-h)*(size.width-size.height)<0;
  const width=swap?size.height:size.width, height=swap?size.width:size.height;
  const scale=Math.min(1,side/Math.max(width,height));
  if(Math.abs(w-width*scale)>1 || Math.abs(h-height*scale)>1)return;
  return summarize(data,w,h,width,height);
}

// A peak is a boundary seen across a substantial fraction of an axis.
// Suppress broad noisy bands, gradient ramps and neighboring double edges.
function peaks(axis:Float64Array,span:number):number[] {
  if(span<12 || axis.length<12)return [];
  const mean=axis.reduce((sum,v)=>sum+v,0)/axis.length;
  const selected:number[]=[];
  for(const i of Array.from(axis.keys()).sort((a,b)=>axis[b]-axis[a])){
    if(axis[i]<Math.max(span*.16,mean*2.5))break;
    // Reject a repeated high-frequency texture when there is no isolated line.
    const nearby=Array.from(axis.subarray(Math.max(1,i-4),i+5));
    if(nearby.filter(v=>v>=axis[i]*.75).length>3)continue;
    const percent=Math.round(100*i/axis.length);
    if(selected.every(x=>Math.abs(x-percent)>3))selected.push(percent);
    if(selected.length===3)break;
  }
  return selected.sort((a,b)=>a-b);
}
function summarize(data:Buffer,w:number,h:number,width:number,height:number):ReferenceMeasure {
  const x=new Float64Array(w),y=new Float64Array(h);
  const bins=new Map<number,Area>();
  const cells:Zone[]=Array.from({length:9},()=>({rgb:[0,0,0],count:0,alpha:0,edges:0}));
  let alpha=0;
  // Compare premultiplied samples, so invisible RGB cannot create boundaries.
  function edge(i:number,j:number):boolean {
    if(Math.abs(data[i+3]-data[j+3])>=32)return true;
    for(let c=0;c<3;c++)if(Math.abs(data[i+c]*data[i+3]-data[j+c]*data[j+3])>=32*255)return true;
    return false;
  }
  for(let row=0;row<h;row++)for(let col=0;col<w;col++){
    const i=4*(row*w+col), a=data[i+3]/255;
    const region=Math.floor(row*3/h)*3+Math.floor(col*3/w);
    const cell=cells[region];
    cell.count++;cell.alpha+=a;alpha+=a;
    const ex=col>0 && edge(i,i-4), ey=row>0 && edge(i,i-4*w);
    if(ex)x[col]++;
    if(ey)y[row]++;
    if(ex || ey)cell.edges++;
    if(a===0)continue;
    const key=(data[i]>>5)*64+(data[i+1]>>5)*8+(data[i+2]>>5);
    let bin=bins.get(key);
    if(!bin){bin={count:0,rgb:[0,0,0],regions:Array(9).fill(0)};bins.set(key,bin)}
    bin.count+=a;bin.regions[region]+=a;
    for(let c=0;c<3;c++){bin.rgb[c]+=data[i+c]*a;cell.rgb[c]+=data[i+c]*a}
  }
  // Merge nearby quantization bins before reporting area. Reserve room for
  // a smaller distinct color, so flat backgrounds need not consume every slot.
  const clusters:Area[]=[];
  for(const bin of [...bins.values()].sort((a,b)=>b.count-a.count)){
    const rgb=bin.rgb.map(v=>v/bin.count) as RGB;
    const near=clusters.find(c=>distance(rgb,c.rgb)<38);
    if(!near){clusters.push({...bin,rgb});continue}
    const total=near.count+bin.count;
    for(let i=0;i<3;i++)near.rgb[i]=(near.rgb[i]*near.count+bin.rgb[i])/total;
    for(let i=0;i<9;i++)near.regions[i]+=bin.regions[i];
    near.count=total;
  }
  const colors=clusters.sort((a,b)=>b.count-a.count).map(c=>{
    const peak=Math.max(...c.regions);
    const concentrated=peak>=.55*c.count?positions[c.regions.indexOf(peak)]:undefined;
    return {rgb:c.rgb.map(Math.round) as RGB,percent:Math.round(100*c.count/(w*h)),concentrated};
  }).filter(c=>c.percent>0);
  const extra=colors.splice(2);
  const contrast=(c:typeof colors[number])=>Math.min(...colors.map(k=>distance(k.rgb,c.rgb)));
  const weight=(c:typeof colors[number])=>contrast(c)*Math.sqrt(c.percent);
  for(let i=0;i<2;i++){
    const accent=extra.sort((a,b)=>weight(b)-weight(a)).find(c=>contrast(c)>=(i===0?38:85));
    if(accent)colors.push(accent);
  }
  for(const cell of cells){
    if(cell.alpha)cell.rgb=cell.rgb.map(v=>Math.round(v/cell.alpha)) as RGB;
    cell.edges=cell.count?Math.round(100*cell.edges/cell.count):0;
  }
  const density=cells.map(c=>c.edges);
  const max=Math.max(...density);
  const busy=w>=24 && h>=24 && max>=8 && max>=density.reduce((a,b)=>a+b)/9*1.6 &&
    density.filter(v=>v>=max*.9).length===1 ? positions[density.indexOf(max)] : undefined;
  const result={width,height,colors,coverage:Math.round(100*alpha/(w*h)),x:peaks(x,h),y:peaks(y,w),busy};
  zones.set(result,cells);
  return result;
}

export async function measureAttachment(image:{data:string;mime:string},signal?:AbortSignal):Promise<ReferenceMeasure|undefined> {
  try {
    if(signal?.aborted || !image.data || image.data.length>Math.ceil(maxBytes/3)*4 || !Object.hasOwn(decoders,image.mime))return;
    return await measure(Buffer.from(image.data,"base64"),image.mime,signal);
  } catch {return}
}

/** The caller supplies only verified host captures, never a tool argument or URL. */
export async function measureScreenshot(file:string,signal?:AbortSignal):Promise<ReferenceMeasure|undefined> {
  try {
    if(signal?.aborted || !path.isAbsolute(file) || /^[\\/]{2}/.test(file) || file.slice(2).includes(":"))return;
    const mimes:Record<string,string>={".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp"};
    const mime=mimes[path.extname(file).toLowerCase()];
    if(!mime)return;
    const stat=await fs.lstat(file);
    if(!stat.isFile() || !stat.size || stat.size>maxBytes || signal?.aborted)return;
    const handle=await fs.open(file,"r");
    try {
      const bytes=Buffer.alloc(stat.size);
      const {bytesRead}=await handle.read(bytes,0,stat.size,0);
      if(bytesRead===stat.size)return await measure(bytes,mime,signal);
    } finally {await handle.close()}
  } catch {return}
}

function lines(m:ReferenceMeasure):string {
  return [m.x.length?"x "+m.x.join("/")+"%":"",m.y.length?"y "+m.y.join("/")+"%":""].filter(Boolean).join(" ");
}

export function describeMeasure(m:ReferenceMeasure):string {
  const edges=lines(m);
  return [m.width+"×"+m.height, m.coverage<100?"opacity mean "+m.coverage+"%":"",
    m.colors.length?"sampled "+m.colors.map(c=>hex(c.rgb)+" ~"+c.percent+"%"+(c.concentrated?" "+c.concentrated:"")).join(", "):"",
    edges?"strong edges "+edges:"",m.busy?"dense edges "+m.busy:""].filter(Boolean).join(" · ");
}

/** Compare matched aspect ratios, never quality. Position is a third of the frame. */
export function compareMeasures(reference:ReferenceMeasure,render:ReferenceMeasure):string {
  const ratio=(reference.width*render.height)/(reference.height*render.width);
  if(!Number.isFinite(ratio) || Math.max(ratio,1/ratio)>1.04)return "";
  const a=zones.get(reference),b=zones.get(render);
  if(!a || !b || Math.min(reference.width,reference.height,render.width,render.height)<24)return "";
  const changes:string[]=[];
  const from=lines(reference),to=lines(render);
  if(from!==to)changes.push("strong edges "+(from||"none detected")+" → "+(to||"none detected"));
  let best=0,note="";
  for(let i=0;i<9;i++){
    const left=a[i],right=b[i];
    if(!left.count || !right.count)continue;
    const alphaL=Math.round(100*left.alpha/left.count),alphaR=Math.round(100*right.alpha/right.count);
    const color=Math.min(alphaL,alphaR)>=80?distance(left.rgb,right.rgb):0;
    const opacity=Math.abs(alphaL-alphaR),density=Math.abs(left.edges-right.edges);
    const change=Math.max(color,opacity*2,density*2);
    if(change<28 || change<=best)continue;
    best=change;
    note=positions[i]+" "+(change===color?"mean "+hex(left.rgb)+" → "+hex(right.rgb):
      change===opacity*2?"opacity "+alphaL+"% → "+alphaR+"%":"edge density "+left.edges+"% → "+right.edges+"%");
  }
  if(note)changes.push(note);
  return changes.join(" · ") || "no large difference in the sampled regions, fine details may differ";
}
