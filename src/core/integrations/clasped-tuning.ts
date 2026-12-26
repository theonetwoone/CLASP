// Model-local overrides. Defaults only replace fields with a specific card value.
// Placement and any other omitted values are negotiated by the worker.
export type Engine = "ninfer" | "llama" | "qwengine";
export type Tuning = Partial<Record<"context" | "cpuMoe" | "expertCacheMiB" |
  "temperature" | "topP" | "topK" | "minP" | "presencePenalty" | "maxOutputTokens", number>>;
type Model = { id:string; context:number; backend:Engine; vision?:boolean };
type Range = { key:keyof Tuning; min:number; max:number; step:number; initial:number; locked?:boolean };

// Keep the values shown after Restore defaults and the actual request together.
// The controller can register additional vision profiles outside the bundled catalog.
// Identify the worker by its local capabilities, independent of user-defined names.
export function customVision(model:Pick<Model,"id"|"backend"|"vision">) {
  return model.backend==="qwengine" && model.vision===true && model.id!=="qwen4-abliterated-vision";
}
function museGlimmer(id:string) {
  return /^qwen4-muse-glimmer(?:$|-)/.test(id);
}
export function localSamplingDefaults(id:string, custom=false):Tuning {
  if (custom) return {temperature:.75, presencePenalty:.25};
  if (museGlimmer(id)) return {temperature:1,topP:.95,topK:64};
  return {};
}
export function controls(model:Model, placement:boolean, thinking:boolean):Range[] {
  const ranges:Range[]=[];
  const add=(key:keyof Tuning,min:number,max:number,step:number,initial:number,locked=false) =>
    ranges.push({key,min,max,step,initial,...(locked?{locked:true}:{})});
  const defaults=localSamplingDefaults(model.id,customVision(model));
  if (placement) {
    if (model.context>8192 && model.context%256===0) {
      const locked=model.id==="qwen4-abliterated-vision";
      const min=!locked && model.backend==="qwengine" && model.vision ? 65536 : 8192;
      if (model.context>=min) add("context",min,model.context,model.context%1024 ? 256 : 1024,model.context,locked);
    }
    if (model.backend==="ninfer" && !museGlimmer(model.id)) add("expertCacheMiB",1024,10240,512,10240);
    if (model.backend==="llama") add("cpuMoe",12,40,1,12);
  }
  add("temperature",0,2,.01,defaults.temperature ?? (thinking?1:.7));
  add("topP",.01,1,.01,defaults.topP ?? (thinking ? .95 : .8));
  add("topK",1,model.backend==="qwengine"?20:model.backend==="ninfer"?64:100,1,defaults.topK ?? 20);
  add("minP",0,1,.01,0);
  add("presencePenalty",-2,2,.01,defaults.presencePenalty ?? (thinking?0:1.5));
  const ceiling = replyCeiling(model.context);
  add("maxOutputTokens",256,ceiling,256,ceiling);
  return ranges;
}
export function replyCeiling(context:number) {
  return Math.min(32768, Math.floor(context/1024)*256);
}

// The renderer never supplies command-line options, paths, or capability bounds.
export function validateTuning(raw:unknown,model:Model,placement:boolean):Tuning {
  if (raw===undefined) return {};
  if (!raw || typeof raw!=="object" || Array.isArray(raw)) throw Error("Invalid Clasped settings.");
  const allowed=controls(model,placement,true);
  const accepted:Tuning={};
  for (const [key,value] of Object.entries(raw)) {
    const range=allowed.find(row=>row.key===key);
    if (!range || typeof value!=="number" || !Number.isFinite(value) ||
        value<range.min || value>range.max ||
        Math.abs((value-range.min)/range.step - Math.round((value-range.min)/range.step))>1e-7)
      throw Error("Unsupported Clasped setting. Refresh the model and check its slider limits.");
    if (range.locked && value!==range.initial) throw Error("The original Clasped vision worker requires its full window.");
    accepted[range.key]=value;
  }
  if ((accepted.maxOutputTokens ?? 0)>replyCeiling(accepted.context ?? model.context))
    throw Error("Reduce the reply limit to fit the selected context.");
  if (accepted.context===model.context) delete accepted.context;
  return accepted;
}

export function launchSettings(values:Tuning) {
  const launch:Tuning={};
  for (const k of ["context","cpuMoe","expertCacheMiB"] as const) {
    if (values[k]!==undefined) launch[k]=values[k];
  }
  return launch;
}

export function applySampling(out:Record<string,unknown>, values:Tuning, callTemperature?:number) {
  // Keep explicit helper calls (e.g. zero-temperature checks) deterministic.
  if (callTemperature==null && values.temperature!==undefined) out.temperature=values.temperature;
  if (values.topP!==undefined) out.top_p=values.topP;
  if (values.topK!==undefined) out.top_k=values.topK;
  if (values.minP!==undefined) out.min_p=values.minP;
  if (values.presencePenalty!==undefined) out.presence_penalty=values.presencePenalty;
  if (values.maxOutputTokens!==undefined)
    out.max_tokens=Math.min(Number(out.max_tokens ?? values.maxOutputTokens),values.maxOutputTokens);
}
