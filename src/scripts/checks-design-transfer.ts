/** Offline regression for the Windows design assistant. No user project, model or network. */
import { strict as assert } from "node:assert";
import { designMethodHints, lookupDesignMethods } from "../core/research/design-methods";
import { designTimelineRows } from "../core/research/design-observation";
import { buildDesignLanguageRecord, extractDesignFacts, mergeDesignFacts, renderDesignLanguageBlock } from "../core/research/design-language";
import { designReview } from "../core/research/design-study";
import { registerToolHelpTool } from "../core/tools/tool-help";
import { Registry, type ToolContext } from "../core/tools/registry";
import { CheckpointStore } from "../core/tools/checkpoints";
import { transferGuide, adaptations } from "../core/research/design-decisions";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function trace() {
  const url = "https://example.test/one";
  const samples = { times:[0,50,175,320], scroll:[0,0,0,0], hover:[0,1,1,1],
    items:[{name:"a#card",frames:["0","2","4","5"].map(px => ({filter:"blur("+px+"px)",scale:"1."+px}))}] };
  const measure = (viewport: string, lines: string[], evidenceId:string) => extractDesignFacts(url, {
    text:"", designObservation:["Viewport " + viewport,"Type h1 [0,0,150,44] Display 400 20px/24px", ...lines].join("\n"), evidenceId
  });
  const a = designTimelineRows("hover",1,samples,true);
  assert.match(a[1],/filter=blur\(0px\).*scale=/);
  const hover = measure("1366×768 scrollY=0",a,"E4");
  const b = designTimelineRows("scroll",1,{...samples,scroll:[0,20,40,70],
    items:[{name:"nav",frames:[180,160,140,110].map(y => ({box:"[10,"+y+",80,45]"}))}]},true);
  const scroll = measure("390×844 scrollY=70", b, "E5");
  const record = buildDesignLanguageRecord([mergeDesignFacts(hover,scroll)]);
  const result = renderDesignLanguageBlock(record,{task:"Inspect hover and scroll effects",maxChars:1500});
  assert.match(result,/@1366×768 Sample hover #1 \[E4\] t\(ms\)=0→50→175→320 y=0→0→0→0 :hover=0→1→1→1/);
  assert.match(result,/@390×844 y=70 Sample scroll #1 \[E5\].*box follows scroll/);
  assert.match(result,/cause unknown/);
  assert.doesNotMatch(designReview(record),/design:ideas|recipe|design:transfer/);
  const noDelta = designTimelineRows("hover",2,{...samples,items:[],hover:[0,0,0,0]},true);
  assert.match(measure("880×700",noDelta,"E6").relationships!.join("\n"),/:hover=0→0→0→0 · no change sampled/);
  const rejected = [
    designTimelineRows("hover",1,samples,false),
    [a[0].replace("0→50","0→0"),a[1]],
    [a[0].replace("0→50","0→INJECT"),a[1]],
    [a[0].replace(" :hover=0→1→1→1",""),a[1]],
    ["Timeline scroll arbitrary prose"]
  ];
  for (const lines of rejected) assert.doesNotMatch(measure("800×600",lines,"E7").relationships!.join(" "),/Sample |INJECT/);
  const missing = designTimelineRows("scroll",1,{...samples,items:[{name:"svg",frames:[null,null,{box:"[1,2,3,4]",opacity:"1"},{box:"[1,2,3,4]",opacity:"1"}]}]},true);
  assert.doesNotMatch(missing.join(" "),/opacity=/);
  assert.match(measure("820×600",missing,"E8").relationships!.join(" "),/visibility gap/);
  const coMotion = designTimelineRows("hover",1,{...samples,items:[
    {name:"aside",scope:"other",frames:["0","0.3","0.6","1"].map(opacity=>({opacity}))},
    {...samples.items[0],scope:"after"}
  ]},true);
  assert.match(coMotion[1],/a#card.*\(after\)$/);
  assert.match(measure("820×600",coMotion,"E9").relationships!.join(" "),/after filter, after scale, other opacity/);
  const risky = designTimelineRows("hover",1,{...samples,items:[{name:"b",frames:["a","b","c","d"].map(v=>({filter:"url("+v+")"}))}]},true);
  assert.doesNotMatch(risky.join(" "),/url\(/);
  console.log("PASS input samples, passive scroll, incomplete states, separation by receipt, viewport and review");
}

async function check() {
  trace();
  const moduleName = require.resolve("../core/research/recipe-catalog");
  assert(!require.cache[moduleName]);
  for (const task of ["Upgrade the database", "Fix a SQL query", "Build an API for a webshop", "Summarize poster specs"]) {
    assert.equal(designMethodHints(task),"");
  }
  for (const task of ["Make a webshop", "Byg en netbutik", "Make a game studio website", "Design a React Native dashboard","Design a checkout UI", "Create a poster"]) {
    const hint = designMethodHints(task,"open");
    assert.ok(hint.includes("These techniques are optional") && hint.length<=600,task);
    assert.doesNotMatch(hint,/tool_help|design:ideas|design:index/);
    assert.doesNotMatch(designMethodHints(task,"none"),/tool_help|design:ideas|technique search/);
    assert.doesNotMatch(hint,/hero grid|palette for|neon|cinematic|parallax|awwwards\.com/i);
  }
  assert.doesNotMatch(designMethodHints("Recreate this exact reference screenshot","open"),/technique search|These techniques are optional/);
  assert.match(designMethodHints("Design a playful checkout UI"),/direct action/);
  assert.match(designMethodHints("Design a memorable webshop before purchase"),/price and direct action accessible without playing an effect/);
  assert.match(designMethodHints("Design a daily dashboard"),/repeated actions/);
  assert.match(lookupDesignMethods("transfer"),/Drop a conflict/);
  assert.equal(lookupDesignMethods("transfer"),transferGuide);
  assert.match(lookupDesignMethods("adapt React Native"),/^React Native ·/);
  assert.doesNotMatch(lookupDesignMethods("adapt React Native"),/\nReact ·/);
  for (const [q,label] of [["next.js","Next.js"],["swiftui","SwiftUI"],["Jetpack Compose","Jetpack Compose"],["GSAP","GSAP"],["Flutter","Flutter"],["Vue","Vue"],["Svelte","Svelte"],["HTML CSS","HTML / CSS"]]) {
    assert.ok(lookupDesignMethods("adapt "+q).startsWith(label),q);
  }
  assert(!require.cache[moduleName],"automatic prompts and normal help must not load examples");
  console.log("PASS optional, bounded hints, negative controls, transfer and", adaptations.length,"medium notes");
  const {recipes,inspirations,alternatives}: typeof import("../core/research/recipe-catalog") = require(moduleName);
  const set = new Set<string>(), sourceIds = new Set<string>();
  for (const [id,label,link,basis] of inspirations) {
    assert(!sourceIds.has(id) && label && basis.length >= 12,id);
    sourceIds.add(id);
    assert.match(link,/^https:\/\/www\.awwwards\.com\/\S+$/);
  }
  for (const r of recipes) {
    const [slug,label,family,level,tags,body,narrow,wide,caution,ref] = r;
    assert(!set.has(slug),slug);
    set.add(slug);
    assert.match(slug,/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(sourceIds.has(ref),slug);
    assert(tags && body.length >= 32 && narrow && wide && narrow !== wide && caution,slug);
    assert(level>=0 && level<=2 && family,slug);
    const exact = lookupDesignMethods("ideas "+slug);
    assert(exact.startsWith(label+" ·") && exact.includes(body) && exact.includes(narrow) && exact.includes(wide) &&
      exact.includes(caution) && exact.includes("https://www.awwwards.com/") && exact.length < 1700,slug);
  }
  assert.equal(new Set(recipes.map(item=>item[5])).size,recipes.length);
  assert.equal(new Set(recipes.map(item=>item[2])).size,13);
  console.log("PASS",recipes.length,"unique mechanisms and exact lookups,",new Set(inspirations.map(item=>item[2])).size,"distinct Awwwards URLs");
  const variants = new Set<string>();
  for (let i=0;i<32;i++) {
    const run = "fixture"+i;
    const hint = lookupDesignMethods("ideas shop",run);
    assert.equal(hint,lookupDesignMethods("ideas shop",run));
    assert(!hint.includes(run) && hint.length<=2150 && hint.includes("Limits ·"));
    variants.add(hint);
    for (const row of alternatives("quiet shop","quiet shop",run)) assert(row[3]<2);
    const quiet = alternatives("shop without motion","shop",run);
    assert(quiet.length>0 && quiet.every(r=>!["pointer","motion","scroll","spatial"].includes(r[2])));
  }
  assert(variants.size>1);
  assert.match(lookupDesignMethods("ideas alien_X_TEST_PRIVATE_TEXT_qrxyzz"),/No close/);
  assert.doesNotMatch(lookupDesignMethods("ideas mobile checkout"),/Desktop ·/);
  assert.doesNotMatch(lookupDesignMethods("ideas desktop dashboard"),/Phone ·/);
  assert.doesNotMatch(lookupDesignMethods("ideas hover X_TEST_PRIVATE_TEXT"),/X_TEST_PRIVATE_TEXT/);
  console.log("PASS",variants.size,"different shop shortlists in 32 run IDs, stable retries, device focus, constraints and abstention");

  const root=fs.mkdtempSync(path.join(os.tmpdir(),"clasp-transfer-"));
  try {
    const registry = new Registry();
    registerToolHelpTool(registry);
    const ctx:ToolContext={root,runId:"offline",approval:async()=>"deny",checkpoints:new CheckpointStore(root)};
    const names = registry.names();
    const ask=()=>registry.dispatch("tool_help",{name:"design:ideas mobile checkout"},ctx);
    const response=await ask();
    assert(response.ok && response.output.includes("Phone ·"));
    assert.equal(response.data?.kind,"design-methods");
    assert(!response.data?.researchSource && !response.data?.shots && !response.data?.designObservation);
    assert.equal(response.output,(await ask()).output);
    assert.deepEqual(names,registry.names());
    console.log("PASS normal help receipt, no research attribution, render proof or new tools");
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
}
if (require.main === module) void check().catch(err=>{console.error(err);process.exitCode=1;});
