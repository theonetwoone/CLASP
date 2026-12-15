import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { validateReportSpec, evaluateReportExpression, resolvedReport, reportCsv, type ReportSpec } from "../core/reports/spec";
import { Registry, type ToolContext } from "../core/tools/registry";
import { CheckpointStore } from "../core/tools/checkpoints";
import { registerReportTools, validateReportHandover } from "../core/tools/reports";
import { defaultLeaseCapabilityIds, deferredCapabilityIds, createDefaultCapabilityCatalog } from "../core/kernel/capabilities";
import { registerFsTools } from "../core/tools/fs";
import { runAgent } from "../core/agent/loop";
import { DEFAULT_CONFIG } from "../core/config";
import { Emitter } from "../core/events";
import type { Provider } from "../core/providers/types";
import { registerFinishTool } from "../core/agent/finish";
type Check=(name:string,ok:boolean,detail?:string)=>void;
export async function runNativeReportsCheck(check:Check):Promise<void>{
  const sample:ReportSpec={version:1,title:"Checked report",illustrative:true,controls:[{id:"customers",label:"Customers",value:1000,min:0,max:5000,step:100},{id:"price",label:"Price",value:12,min:1,max:50}],sections:[{type:"metrics",title:"Forecast",metrics:[{label:"Monthly revenue",value:"customers * price",format:"currency",currency:"EUR"}]},{type:"chart",title:"Progress",labels:["May","Jun"],series:[{name:"Revenue",values:[10000,12000]}]}]};
  check("numeric controls and metric expressions preserve the reference simulator",resolvedReport(validateReportSpec(sample)).sections[0].metrics![0].value===12000);
  check("one arithmetic parser handles precedence, parentheses and unary minus",evaluateReportExpression("(customers + 2) * -price + 5",{customers:10,price:3})===-31);
  for(const expression of ["process.exit()","price.constructor","price + missing","1 / 0","2 ** 8","(()=>1)()"]){let rejected=false;try{evaluateReportExpression(expression,{price:12});}catch{rejected=true;}check(`non-arithmetic or invalid computation rejected: ${expression}`,rejected);}
  for(const mutate of [(s:ReportSpec)=>{s.sections[1].series![0].values=[1];},(s:ReportSpec)=>{s.controls![0].value=10000;},(s:ReportSpec)=>{s.controls![0].value=1050;},(s:ReportSpec)=>{s.sections[0].metrics![0].value="unknown * 2";},(s:ReportSpec)=>{s.sections.push({type:"map",title:"Map",points:[{label:"bad",lat:100,lon:0}]});}]){const copy=JSON.parse(JSON.stringify(sample));mutate(copy);let refused=false;try{validateReportSpec(copy);}catch{refused=true;}check("invalid schema, range, step, binding or geographic coordinates cannot be presented",refused);}
  const csv=reportCsv({...sample,sections:[{type:"table",title:"Text",columns:["Value"],rows:[["=HYPERLINK(\"https://example.com\")"],[-12]]}]});
  check("CSV cells are escaped and strings cannot become spreadsheet formulas",csv.includes("'=HYPERLINK")&&csv.includes('"-12"'));
  const policy={localProvider:true,ingestIsolated:false,planMode:false,skipWorkspace:false,evolveMode:false,nanoBanana:false,falMedia:false,desktop:false,hasMcp:false,hasCms:false,baselineConfigured:false};
  check("reports are advertised on demand without adding schemas to coding turns",!defaultLeaseCapabilityIds(policy).includes("reports")&&deferredCapabilityIds(policy).includes("reports"));
  check("report capability has a real registration activation",!!createDefaultCapabilityCatalog().definition("reports")?.activate);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"clasp-native-reports-"));const priorHome=process.env.CLASP_HOME;process.env.CLASP_HOME=path.join(root,".host");
  try{
    let renders=0;const tracked=new Set<string>();const ctx:ToolContext={root,runId:"report-check",approval:async()=>"allow",checkpoints:new CheckpointStore(root),renderReport:async options=>{renders++;if(options.pdfPath)fs.writeFileSync(options.pdfPath,"%PDF-1.7 fixture");return{ok:true,issues:[],sectionShots:{},viewports:["desktop","phone"]};},trackNativeReport:p=>tracked.add(p),nativeReportPaths:()=>[...tracked]};
    const registry=new Registry();registerReportTools(registry);const args={report:sample,path:"reports/overview.report.html",open:false};
    const produced=await registry.dispatch("present_report",args,ctx);
    check("structured report produces real HTML, data and integrity receipts",produced.ok&&validateReportHandover(ctx,args.path).ok,produced.error);
    const second=await registry.dispatch("present_report",args,ctx);
    check("identical presentations acknowledge no effect and never re-render",second.ok&&second.data?.changed===false&&renders===1,second.error);
    // Surface the original renderer error (e.g. missing adjacent assets/reports in an isolated
    // build) before downstream reads can obscure it with a missing generated JSON error.
    if(!produced.ok) throw new Error("present_report fixture failed: "+(produced.error||produced.output));
    const scenario=await registry.dispatch("report_export",{path:args.path,format:"csv",values:{customers:1600,price:18}},ctx);const stored=JSON.parse(fs.readFileSync(path.join(root,"reports/overview.report.json"),"utf8"));
    check("scenario export preserves arithmetic bindings and live interactivity",scenario.ok&&stored.sections[0].metrics[0].value==="customers * price"&&resolvedReport(stored).sections[0].metrics![0].value===28800);
    await registry.dispatch("report_export",{path:args.path,format:"pdf"},ctx);
    const updated=await registry.dispatch("present_report",{...args,report:{...sample,title:"Updated report"}},ctx);
    check("a revision refreshes previously requested formats instead of leaving stale downloads",updated.ok&&validateReportHandover(ctx,args.path).receipt?.exports.some(item=>item.format==="pdf")===true);
    tracked.clear();await registry.dispatch("report_validate",{path:args.path},ctx);
    check("validating an existing report activates the final handover guard",tracked.has(args.path));
    const finishRegistry=new Registry();let handover="";registerFinishTool(finishRegistry,args=>{handover=args.summary;});
    const finished=await finishRegistry.dispatch("finish",{summary:"Report ready.",noWorkspaceChange:true},ctx);
    check("successful native handovers always include actual download links and snapshot semantics",finished.ok&&handover.includes("Interactive HTML")&&handover.includes("overview.report.pdf")&&handover.includes("snapshots"));
    const receiptFile=path.join(root,"reports/overview.report.receipt.json");const receiptBytes=fs.readFileSync(receiptFile);const incomplete=JSON.parse(receiptBytes.toString());incomplete.exports=[];fs.writeFileSync(receiptFile,JSON.stringify(incomplete));
    check("an incomplete export receipt cannot pass the final handover gate",!validateReportHandover(ctx,args.path).ok);fs.writeFileSync(receiptFile,receiptBytes);
    const outdated=JSON.parse(receiptBytes.toString());outdated.pipelineVersion=0;fs.writeFileSync(receiptFile,JSON.stringify(outdated));
    check("older capture and export proofs must be regenerated",!validateReportHandover(ctx,args.path).ok);fs.writeFileSync(receiptFile,receiptBytes);
    const bad=await registry.dispatch("present_report",{...args,path:"../escape.report.html"},ctx);check("report output obeys the normal workspace boundary",!bad.ok);
    const immutable=await registry.dispatch("present_report",{...args,path:"locked/overview.report.html"},{...ctx,readOnlyPaths:["locked"]});check("native generator cannot overwrite read-only fixtures",!immutable.ok&&!fs.existsSync(path.join(root,"locked/overview.report.html")));
    const guarded=await registry.dispatch("present_report",{...args,path:"shots/overview.report.html"},{...ctx,readOnlyPaths:["shots/overview.report-render/desktop.png"]});check("render captures are preflighted against immutable paths",!guarded.ok&&!fs.existsSync(path.join(root,"shots/overview.report.html")));
    const noRenderer=await registry.dispatch("present_report",{...args,path:"plain/overview.report.html"},{...ctx,renderReport:undefined});check("hosts without rendering never claim a verified visual handover",noRenderer.ok&&noRenderer.data?.renderVerified===false&&!validateReportHandover(ctx,"plain/overview.report.html").ok);
    const data=path.join(root,"reports/overview.report.json");fs.appendFileSync(data," ");check("changed report data invalidates the final handover",!validateReportHandover(ctx,args.path).ok);

    for(const providerName of ["llamacpp","openai"] as const){
      const projectRoot=path.join(root,providerName);fs.mkdirSync(projectRoot);const registry=new Registry();registerFsTools(registry);
      let step=0;const provider:Provider={name:providerName,capabilities:()=>({streaming:false,vision:false,nativeTools:true,contextWindow:65536,maxOutputTokens:8192}),estimateTokens:s=>Math.ceil(s.length/4),chat:async(_messages,tools)=>{
        if(!tools.length)return{text:JSON.stringify({decision:"finish",rationale:"native report was generated and its handover checked",verified:"native renderer and export receipts"}),toolCalls:[],usage:{prompt:1,completion:1}};
        const calls=[{id:"open-reports",name:"capability_open",arguments:{id:"reports"}},{id:"present-native",name:"present_report",arguments:{report:sample,path:"reports/overview.report.html",open:false}},{id:"finish-native",name:"finish",arguments:{summary:"Interactive report saved with data downloads.",verified:"Native desktop/phone render and file integrity receipts checked.",assessment:"Illustrative figures are labelled; report is responsive and interactive."}}];
        return{text:"",toolCalls:[calls[Math.min(step++,2)]],usage:{prompt:1,completion:1}};
      }};
      const result=await runAgent({task:"Create an interactive report with illustrative revenue figures.",projectRoot,provider,registry,renderReport:ctx.renderReport,config:{...DEFAULT_CONFIG,provider:{...DEFAULT_CONFIG.provider,provider:providerName,model:"offline"},intentClarify:"off",brainJudgment:"off",adaptiveTaskLoop:false},systemPrompt:"",approval:async()=>"allow",emitter:new Emitter(),maxIterations:5,intentClarify:"off",brainJudgment:"off",selfImproveMode:"off"});
      check(`${providerName} real loop opens the capability and hands over the native artifact`,result.stopReason==="finished"&&result.artifacts?.some(a=>a.path==="reports/overview.report.html")===true&&result.summary.includes("Interactive HTML"),JSON.stringify({stop:result.stopReason,summary:result.summary,step,artifacts:result.artifacts}));
    }
  }finally{if(priorHome===undefined)delete process.env.CLASP_HOME;else process.env.CLASP_HOME=priorHome;if(path.dirname(path.resolve(root)).toLowerCase()===path.resolve(os.tmpdir()).toLowerCase()&&path.basename(root).startsWith("clasp-native-reports-"))fs.rmSync(root,{recursive:true,force:true});}
}
