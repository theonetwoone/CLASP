import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { requireBin } from "../core/media/bins";
import { downscaleBase64ForVision, downscaleImageFileForVision, imageDimensions, visionBudget } from "../core/media/image-resize";

async function check(){
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),"clasp-pixels-"));
  const provider={name:"local",capabilities:()=>({vision:true,nativeTools:true,streaming:true,contextWindow:32768})};
  const budget=visionBudget(provider);
  assert.equal(budget.maxPixels,1000000);
  assert.equal(visionBudget().maxEdge,512);
  assert.equal(visionBudget({...provider,capabilities:()=>({...provider.capabilities(),vision:false})}).maxEdge,512);
  assert.equal(visionBudget({...provider,capabilities:()=>({...provider.capabilities(),maxImagePixels:360000})}).maxPixels,360000);
  assert.ok(visionBudget(provider,12).maxPixels < budget.maxPixels);
  const binary=requireBin("ffmpeg");
  const checkFrame=async (width:number,height:number,sar="1/1",ratio=width/height)=>{
    const test=path.join(folder,width+"x"+height+"-"+sar.replace("/","_")+".png");
    execFileSync(binary,["-loglevel","error","-f","lavfi","-i","testsrc=s="+width+"x"+height+",setsar="+sar,"-frames:v","1",test],{windowsHide:true});
    const result=await downscaleImageFileForVision(test,folder,budget);
    const dims=imageDimensions(fs.readFileSync(result.path));
    assert.ok(dims);
    const {width:w,height:h}=dims;
    assert.ok(w*h<=1e6 && w<=width && h<=height && Math.max(w,h)<=4096);
    assert.ok(Math.abs(w-h*ratio)<=Math.max(1,ratio)+0.01);
    if(width*height>1e6 && ratio<10 && ratio>.1)assert.ok(w*h>995000);
    if(width*height<=1e6 && Math.max(width,height)<=budget.maxEdge && sar==="1/1")assert.deepEqual(dims,{width,height});
    const grid=await downscaleImageFileForVision(test,folder,visionBudget({...provider,name:"ninfer"}));
    const actual=imageDimensions(fs.readFileSync(grid.path))!;
    assert.ok(Math.ceil(actual.width/32)*Math.ceil(actual.height/32)<=1024);
    assert.ok(Math.abs(actual.width-actual.height*ratio)<=Math.max(1,ratio)+0.01);
    const low=await downscaleImageFileForVision(test,folder);
    assert.notEqual(result.path,low.path);
    const small=imageDimensions(fs.readFileSync(low.path))!;
    assert.ok(Math.max(small.width,small.height)<=512);
    console.log(width+"×"+height+" SAR "+sar+" -> "+w+"×"+h+" ("+(w*h)+" px), fallback "+small.width+"×"+small.height);
    return fs.readFileSync(test).toString("base64");
  };
  for (const [w,h] of [[3840,2160],[2160,3840],[2000,2000],[1080,2400],[5000,180],[181,5000],[390,844],[1000,1000],[1517,795],[2100,700],[350,5000]])await checkFrame(w,h);
  await checkFrame(720,576,"16/15",4/3);
  const first=await downscaleBase64ForVision(await checkFrame(612,391),"image/png",folder,"same.png",budget);
  const second=await downscaleBase64ForVision(await checkFrame(390,633),"image/png",folder,"same.png",budget);
  assert.notEqual(first.dataBase64,second.dataBase64);
  assert.equal(imageDimensions(Buffer.alloc(5)),null);
  console.log("PASS aspect, area, no upscaling, fallback, model and batch limits, duplicate names.");
}
void check().catch(err=>{console.error(err);process.exitCode=1;});
