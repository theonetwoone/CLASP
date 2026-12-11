import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { Registry, type ToolContext, type ToolResult } from "./registry";
import { resolveArtifactPath } from "./fs";
import { httpUrlForProjectFile } from "./open-preview";
import { validateReportSpec, reportVariables, reportCsv, type ReportSpec } from "../reports/spec";
import { renderReportHtml, type ReportDownload } from "../reports/render";
import { exportOfficeReport } from "../reports/office";

type Format="html"|"json"|"csv"|"pdf"|"docx"|"xlsx"|"pptx";
const FORMATS:Format[]=["html","json","csv","pdf","docx","xlsx","pptx"];
// Bump when native capture/export behavior changes so old proofs are rebuilt.
const REPORT_PIPELINE_VERSION=3;
const hash=(bytes:Buffer|string)=>crypto.createHash("sha256").update(bytes).digest("hex");
const marker='<meta name="clasp-native-report" content="1">';
const stableHtml=(html:string)=>html.replace(/content="default-src 'none'; script-src 'nonce-[A-Za-z0-9+/=]+'/,'content="default-src \'none\'; script-src \'nonce-fixed\'').replace(/<script nonce="[A-Za-z0-9+/=]+">/g,'<script nonce="fixed">');
const relative=(ctx:ToolContext,file:string)=>path.relative(ctx.root,file).split(path.sep).join("/");
function readSpec(ctx:ToolContext,value:string):ReportSpec{const file=resolveArtifactPath(ctx,value);if(fs.statSync(file).size>2*1024*1024)throw new Error("report spec exceeds 2 MB");return validateReportSpec(JSON.parse(fs.readFileSync(file,"utf8")));}
interface Receipt {version:1;pipelineVersion:number;htmlPath:string;specPath:string;htmlSha256:string;specSha256:string;rendered:boolean;issues:string[];sectionShots:Record<string,string>;exports:Array<{format:Format;path:string;sha256:string;bytes:number}>}
function destinations(ctx:ToolContext,htmlPath:string,formats:Format[]){
  if(!/\.report\.html$/i.test(htmlPath))throw new Error("path must end in .report.html (for example reports/overview.report.html)");
  const html=resolveArtifactPath(ctx,htmlPath,true);const base=html.replace(/\.html$/i,"");
  const files=new Map<Format,string>(formats.map(format=>[format,format==="html"?html:base+"."+format]));
  files.set("html",html);files.set("json",base+".json");files.set("csv",base+".csv");
  const receipt=base+".receipt.json";const shots=base+"-render";
  for(const file of [...files.values(),receipt,shots])resolveArtifactPath(ctx,relative(ctx,file),true);
  return{html,files,receipt,shots};
}
function write(ctx:ToolContext,file:string,bytes:Buffer|string){
  resolveArtifactPath(ctx,relative(ctx,file),true);ctx.checkpoints.snapshot(ctx.runId,file);
  fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+".clasp-"+crypto.randomBytes(5).toString("hex")+".tmp";
  try{fs.writeFileSync(tmp,bytes);fs.renameSync(tmp,file);}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
function downloads(files:Map<Format,string>):ReportDownload[]{return [...files].filter(([format])=>format!=="html").map(([format,file])=>({label:format==="json"?"Report data (JSON)":format==="csv"?"Data (CSV)":format.toUpperCase(),file:path.basename(file)}));}
async function produce(ctx:ToolContext,spec:ReportSpec,htmlPath:string,formats:Format[],open:boolean):Promise<ToolResult>{
  spec=validateReportSpec(spec);
  let target=destinations(ctx,htmlPath,formats);
  let oldFormats:Format[]=[];
  try{if(fs.statSync(target.receipt).size<20000){const previous=JSON.parse(fs.readFileSync(target.receipt,"utf8"));oldFormats=(previous.exports||[]).map((item:{format:Format})=>item.format).filter((format:Format)=>FORMATS.includes(format));}}catch{ /* First creation or an absent receipt. */ }
  if(oldFormats.length)target=destinations(ctx,htmlPath,[...new Set([...formats,...oldFormats])]);
  for(const file of ["desktop.png","phone.png",...spec.sections.map((_,i)=>`section-${i}.png`)])resolveArtifactPath(ctx,relative(ctx,path.join(target.shots,file)),true);
  if(fs.existsSync(target.html)&&!fs.readFileSync(target.html,"utf8").includes(marker))throw new Error("destination is not a native report; choose another .report.html path");
  if(!fs.existsSync(target.html)&&[...target.files.values(),target.receipt].some(file=>fs.existsSync(file)))throw new Error("a report destination already exists; choose a new report path");
  const html=renderReportHtml(spec,ctx,downloads(target.files)); // Validate assets before mutating files.
  const previous=validateReportHandover(ctx,relative(ctx,target.html));
  if(previous.ok&&hash(stableHtml(fs.readFileSync(target.html,"utf8")))===hash(stableHtml(html))){
    ctx.trackNativeReport?.(relative(ctx,target.html));let url="";if(open&&ctx.openPath){url=await httpUrlForProjectFile(target.html,ctx.root)||"";if(url)await ctx.openPath(url);}
    return{ok:true,output:`Unchanged native report already verified: ${relative(ctx,target.html)}. No files regenerated; continue with the next useful action or hand over the saved report.`,data:{path:relative(ctx,target.html),url,changed:false,renderVerified:true,reportReceipt:relative(ctx,target.receipt),exports:previous.receipt!.exports.map(item=>({path:item.path,format:item.format,bytes:item.bytes}))}};
  }
  if(target.files.has("pdf")&&!ctx.renderReport)throw new Error("native PDF export needs the desktop report renderer; HTML/JSON/CSV and Office formats are available in this host");
  write(ctx,target.files.get("json")!,JSON.stringify(spec,null,2));write(ctx,target.files.get("csv")!,reportCsv(spec));write(ctx,target.html,html);
  ctx.trackNativeReport?.(relative(ctx,target.html));
  const pdf=target.files.get("pdf");if(pdf)ctx.checkpoints.snapshot(ctx.runId,pdf);
  const rendered=ctx.renderReport?await ctx.renderReport({htmlPath:target.html,outDir:target.shots,...(pdf?{pdfPath:pdf}:{})}):{ok:false,issues:["Native render check unavailable in this host; files generated but not visually verified."],sectionShots:{},viewports:[]};
  if(ctx.renderReport&&!rendered.ok){write(ctx,target.receipt,JSON.stringify({version:1,pipelineVersion:REPORT_PIPELINE_VERSION,htmlPath:relative(ctx,target.html),specPath:relative(ctx,target.files.get("json")!),htmlSha256:hash(html),specSha256:hash(JSON.stringify(spec,null,2)),rendered:false,issues:rendered.issues,sectionShots:rendered.sectionShots,exports:[]},null,2));return{ok:false,output:`Report files retained at ${relative(ctx,target.html)} for repair.`,error:"Native report render failed: "+rendered.issues.join("; "),data:{path:relative(ctx,target.html),changed:true,renderVerified:false}};}
  for(const format of ["docx","xlsx","pptx"] as const){const file=target.files.get(format);if(file)write(ctx,file,await exportOfficeReport(spec,format,rendered.sectionShots));}
  const exports:Receipt["exports"]=[...target.files].map(([format,file])=>{if(!fs.existsSync(file))throw new Error(`Export was not produced: ${format}`);const bytes=fs.readFileSync(file);if(!bytes.length)throw new Error(`Export is empty: ${format}`);if(["docx","xlsx","pptx"].includes(format)&&bytes.subarray(0,2).toString()!=="PK")throw new Error(`Invalid Office export: ${format}`);return{format,path:relative(ctx,file),sha256:hash(bytes),bytes:bytes.length};});
  const receipt:Receipt={version:1,pipelineVersion:REPORT_PIPELINE_VERSION,htmlPath:relative(ctx,target.html),specPath:relative(ctx,target.files.get("json")!),htmlSha256:hash(html),specSha256:hash(fs.readFileSync(target.files.get("json")!)),rendered:rendered.ok,issues:rendered.issues,sectionShots:rendered.sectionShots,exports};
  write(ctx,target.receipt,JSON.stringify(receipt,null,2));
  let url="",openError="";
  if(open&&ctx.openPath){url=await httpUrlForProjectFile(target.html,ctx.root)||"";if(url)openError=await ctx.openPath(url);}
  return{ok:true,output:`Native report saved: ${receipt.htmlPath}\n${receipt.rendered?"Desktop + phone render checks passed.":"Render check unavailable; do not claim visual verification."}\nExports: ${exports.map(e=>e.format.toUpperCase()).join(", ")}\nFinal handover: link ${receipt.htmlPath} and requested exports. Saved file paths reopen after restart; no npm server is required.${openError?"\nLive open failed: "+openError:""}`,data:{path:receipt.htmlPath,specPath:receipt.specPath,url,changed:true,renderVerified:receipt.rendered,reportReceipt:relative(ctx,target.receipt),exports:exports.map(e=>({path:e.path,format:e.format,bytes:e.bytes}))}};
}

export function validateReportHandover(ctx:ToolContext,htmlPath:string):{ok:boolean;error?:string;receipt?:Receipt}{
  try{
    const file=resolveArtifactPath(ctx,htmlPath);const receiptFile=file.replace(/\.html$/i,".receipt.json");
    const receipt=JSON.parse(fs.readFileSync(resolveArtifactPath(ctx,relative(ctx,receiptFile)),"utf8")) as Receipt;
    if(receipt.pipelineVersion!==REPORT_PIPELINE_VERSION)throw new Error("report was verified by an older export pipeline; regenerate it with present_report");
    if(receipt.version!==1||receipt.htmlPath!==relative(ctx,file)||receipt.htmlSha256!==hash(fs.readFileSync(file)))throw new Error("report changed after its render check; regenerate it with present_report");
    const specFile=resolveArtifactPath(ctx,receipt.specPath);readSpec(ctx,receipt.specPath);
    if(receipt.specSha256!==hash(fs.readFileSync(specFile)))throw new Error("report data changed after rendering; regenerate it with present_report");
    if(!receipt.rendered)throw new Error("native report has no successful desktop/phone render receipt");
    if(!Array.isArray(receipt.exports)||!["html","json","csv"].every(format=>receipt.exports.some(item=>item.format===format)))throw new Error("native report receipt is missing required HTML/JSON/CSV outputs; regenerate it with present_report");
    for(const item of receipt.exports){const bytes=fs.readFileSync(resolveArtifactPath(ctx,item.path));if(bytes.length!==item.bytes||hash(bytes)!==item.sha256)throw new Error(`export missing or changed: ${item.path}`);}
    return{ok:true,receipt};
  }catch(error){return{ok:false,error:error instanceof Error?error.message:String(error)};}
}

const SAMPLE:ReportSpec={version:1,title:"Revenue overview",illustrative:true,controls:[{id:"customers",label:"Customers",value:1000,min:100,max:5000,step:100},{id:"price",label:"Monthly price",value:12,min:1,max:50,format:"currency",currency:"EUR"}],sections:[{type:"metrics",title:"Overview",metrics:[{label:"Total revenue",value:24850,format:"currency",currency:"EUR",change:"+18.4%"},{label:"Projected monthly revenue",value:"customers * price",format:"currency",currency:"EUR"}]},{type:"chart",title:"Revenue progression",chartType:"line",labels:["May","Jun","Jul","Aug","Sep","Oct"],series:[{name:"Revenue",values:[11200,14600,14100,18300,20900,24850]}],format:"currency",currency:"EUR"}]};
export function registerReportTools(registry:Registry):void{
  registry.register({name:"report_schema",description:"Get the native report JSON format and a compact example. Native reports support responsive text, metrics, line/bar/area/scatter/donut charts, tables, arithmetic sliders/selectors, diagrams, maps and local images. Save a spec with write_file or pass it to present_report. No npm server or custom JavaScript needed.",parameters:{type:"object",properties:{}},handler:async()=>({ok:true,output:JSON.stringify({example:SAMPLE,sectionFields:{text:"text",metrics:"metrics:[{label,value:number|arithmetic expression,format?:number|currency|percent,currency?:EUR,change?,note?}]",chart:"chartType:line|bar|area|scatter|donut, labels:[], series:[{name,values:[]}], xValues?:[], format?,currency?",table:"columns:[],rows:[[]]",diagram:"nodes:[{id,label,description?}],edges:[{from,to,label?}]",map:"points:[{label,lat,lon,description?}]",image:"imagePath:project-relative image,alt:description"},notes:"version=1; title and sections required; mark illustrative data explicitly. Controls have unique id,label,value,min,max,step? or numeric options[]. Expressions support declared controls and + - * / % parentheses, never JavaScript. Sources:[{title,url?,note?}]. Final exports are a snapshot; HTML stays interactive."},null,2)}),tier:"read",toolsets:["core"]});
  registry.register({name:"present_report",description:"Create and present a native interactive report from report JSON or an existing specPath. Validates data, writes standalone .report.html + JSON/CSV, checks desktop/phone rendering, and opens Live. Optional exports: pdf,docx,xlsx,pptx. Use report_schema for the format. Final handover should link saved report and exports. Model-authored JS is not accepted.",parameters:{type:"object",properties:{specPath:{type:"string"},report:{type:"object",additionalProperties:true},path:{type:"string",description:"destination ending .report.html, for example reports/overview.report.html"},exports:{type:"array",items:{type:"string",enum:FORMATS}},open:{type:"boolean"}},required:["path"],additionalProperties:false},mutates:true,tier:"workspace",semantics:{authority:["read","workspace-write"],evidenceType:["document"],sideEffects:["workspace-mutation"],resultShape:"path, specPath, exports, renderVerified, reportReceipt, url"},toolsets:["core"],handler:async(args,ctx)=>{
    if(!!args.specPath===!!args.report)return{ok:false,output:"",error:"provide exactly one of specPath or report; use report_schema for an example"};
    const spec=args.specPath?readSpec(ctx,String(args.specPath)):validateReportSpec(args.report);const slug=spec.title.normalize("NFKD").replace(/[^a-zA-Z0-9]+/g,"-").replace(/^-|-$/g,"").toLowerCase().slice(0,80)||"overview";
    const formats=(Array.isArray(args.exports)?args.exports:["html","json","csv"]) as Format[];
    return produce(ctx,spec,String(args.path||`reports/${slug}/overview.report.html`),formats,args.open!==false);
  }});
  registry.register({name:"report_export",description:"Export a saved native report as PDF, Word DOCX, Excel XLSX, PowerPoint PPTX, CSV, JSON or HTML. Optional values capture a specified numeric scenario. Preserves the interactive report and refreshes its render/export receipts for final handover.",parameters:{type:"object",properties:{path:{type:"string"},format:{type:"string",enum:FORMATS},values:{type:"object",additionalProperties:{type:"number"}}},required:["path","format"],additionalProperties:false},mutates:true,tier:"workspace",toolsets:["core"],handler:async(args,ctx)=>{
    const target=resolveArtifactPath(ctx,String(args.path));if(!/\.report\.html$/i.test(target)||!fs.readFileSync(target,"utf8").includes(marker))throw new Error("path must name an existing native .report.html");
    const spec=readSpec(ctx,relative(ctx,target.replace(/\.html$/i,".json")));
    const previous=validateReportHandover(ctx,String(args.path));const formats=[...new Set<Format>([...(previous.receipt?.exports.map(e=>e.format)||[]),args.format as Format])];
    const values=reportVariables(spec,args.values as Record<string,number>|undefined);
    return produce(ctx,{...spec,controls:spec.controls?.map(control=>({...control,value:values[control.id]}))},String(args.path),formats,false);
  }});
  registry.register({name:"report_validate",description:"Check that a native report still matches its rendered data and every final export. Returns an explicit failure for missing, stale or changed output. Call before handover after any report changes; successful receipts do not replace source/content judgment.",parameters:{type:"object",properties:{path:{type:"string"}},required:["path"],additionalProperties:false},tier:"read",toolsets:["core"],handler:async(args,ctx)=>{const reportPath=String(args.path);resolveArtifactPath(ctx,reportPath);if(!/\.report\.html$/i.test(reportPath))throw new Error("path must end in .report.html");ctx.trackNativeReport?.(reportPath);const result=validateReportHandover(ctx,reportPath);return{ok:result.ok,output:result.ok?"Native report and final exports match their successful render receipt.":"",error:result.error,data:{path:reportPath,renderVerified:result.ok,changed:false}};}});
}
