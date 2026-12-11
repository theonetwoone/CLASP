import { BrowserWindow } from "electron";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import type { ToolContext } from "../core/tools/registry";

/** Mechanical handover proof for the fixed report renderer. The original HTML
 * is reusable; printing does not replace it with a screenshot-only artifact. */
export const renderNativeReport: NonNullable<ToolContext["renderReport"]> = async options => {
  const issues: string[]=[];const sectionShots:Record<string,string>={};
  const win=new BrowserWindow({show:false,width:1280,height:900,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false,offscreen:true,partition:`clasp-report-${Date.now()}-${Math.random()}`}});
  const url=pathToFileURL(options.htmlPath).toString();
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",event=>event.preventDefault());
  win.webContents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:details.url!==url&&!details.url.startsWith("data:")}));
  win.webContents.on("console-message",(_event,level,message)=>{if(level===3)issues.push(message.slice(0,300));});
  fs.mkdirSync(options.outDir,{recursive:true});
  try{
    await win.loadURL(url);
    await win.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const until=Date.now()+15000;const poll=()=>{if(window.__claspReportReady)return resolve(true);if(Date.now()>until)return reject(new Error('native report did not become ready'));setTimeout(poll,25);};poll();})`);
    for(const [name,width] of [["desktop",1280],["phone",390]] as const){
      win.setSize(width,900);
      await win.webContents.executeJavaScript(`window.dispatchEvent(new Event('resize'));new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      const measured=await win.webContents.executeJavaScript(`(()=>({title:document.querySelector('h1')?.textContent,panels:document.querySelectorAll('[data-section]').length,overflow:document.documentElement.scrollWidth>innerWidth+2,images:Array.from(document.images).filter(i=>!i.complete||!i.naturalWidth).map(i=>i.alt),invalid:Array.from(document.querySelectorAll('[data-valid="false"],.error')).map(i=>i.textContent)}))()`);
      if(!measured.title||!measured.panels)issues.push(`${name}: report title/panels missing`);
      if(measured.overflow)issues.push(`${name}: report overflows the page width`);
      if(measured.images.length)issues.push(`${name}: image failed to render`);
      if(measured.invalid.length)issues.push(`${name}: invalid displayed calculation: ${measured.invalid.join(", ")}`);
      if(name==="desktop"){
        const sections=await win.webContents.executeJavaScript(`Array.from(document.querySelectorAll('[data-section]')).filter(s=>['chart','diagram','map','image','metrics'].includes(s.dataset.type)).map(s=>{const body=s.querySelector('.chart,.diagram,.map,.report-image,.metrics');const r=body.getBoundingClientRect();return{index:s.dataset.section,type:s.dataset.type,x:r.x,y:r.y+scrollY,width:r.width,height:r.height};})`);
        for(const section of sections){
          if(section.height>2200){issues.push(`Section ${Number(section.index)+1} is too tall for a readable figure export; split it into smaller panels.`);continue;}
          const height=Math.min(2200,Math.ceil(section.height));
          if(height<1||section.width<1)continue;
          win.setSize(1280,Math.max(900,height+40));
          await win.webContents.executeJavaScript(`window.scrollTo(0,${Math.max(0,Math.floor(section.y))});new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
          // Office pages are narrower than the screen. Use the print chart's
          // larger labels so the exported figure remains legible when scaled.
          if(section.type==="chart")await win.webContents.executeJavaScript(`document.documentElement.classList.add('report-capture');window.dispatchEvent(new Event('beforeprint'));document.querySelector('[data-section="${section.index}"] .chart').scrollIntoView({block:'start'});new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
          const clip=await win.webContents.executeJavaScript(`(()=>{const host=document.querySelector('[data-section="${section.index}"]');const r=host.querySelector('.chart,.diagram,.map,.report-image,.metrics').getBoundingClientRect();const bottom=host.dataset.type==='chart'?host.querySelector('.legend').getBoundingClientRect().bottom:r.bottom;return{x:Math.max(0,Math.floor(r.x)),y:Math.max(0,Math.floor(r.y)),width:Math.ceil(r.width),height:Math.min(2200,Math.ceil(bottom-r.y))};})()`);
          const file=path.join(options.outDir,`section-${section.index}.png`);
          fs.writeFileSync(file,(await win.webContents.capturePage(clip)).toPNG());sectionShots[section.index]=file;
          if(section.type==="chart")await win.webContents.executeJavaScript("document.documentElement.classList.remove('report-capture');window.dispatchEvent(new Event('afterprint'));new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        }
      }
      await win.webContents.executeJavaScript("window.scrollTo(0,0)");
      fs.writeFileSync(path.join(options.outDir,`${name}.png`),(await win.webContents.capturePage()).toPNG());
    }
    if(options.pdfPath&&issues.length===0){
      win.setSize(1280,900);await win.webContents.executeJavaScript("window.dispatchEvent(new Event('resize'));new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
      const pdf=await win.webContents.printToPDF({printBackground:true,preferCSSPageSize:true,pageSize:"A4"});
      if(!pdf.subarray(0,5).equals(Buffer.from("%PDF-")))throw new Error("native PDF renderer returned an invalid document");
      fs.writeFileSync(options.pdfPath,pdf);
    }
    return{ok:issues.length===0,issues:[...new Set(issues)],sectionShots,viewports:["desktop","phone"]};
  }catch(error){return{ok:false,issues:[...issues,error instanceof Error?error.message:String(error)],sectionShots,viewports:[]};}
  finally{win.destroy();}
};
