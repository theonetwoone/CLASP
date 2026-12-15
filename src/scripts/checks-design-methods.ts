// Standalone offline checks of the short hint, detailed lookup and existing tool dispatch.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { designMethodHints, lookupDesignMethods } from "../core/research/design-methods";
import { CheckpointStore } from "../core/tools/checkpoints";
import { Registry, type ToolContext } from "../core/tools/registry";
import { registerToolHelpTool } from "../core/tools/tool-help";

async function check() {
  const examples: [string, string[], string[]?][] = [
    ["No animation, no 3D, just typography and a brochure",["type","print"],["motion","scene"]],
    ["Lav en plakat med typografi uden animation",["type","print"],["motion"]],
    ["Brug ikke animation, men lav et responsivt website",["responsive","interface"],["motion"]],
    ["No web. Render a 3D material in Blender",["scene","surface"],["interface"]],
    ["Design an SVG logo, not a 3D scene",["vector"],["scene"]],
    ["No motion, static poster only",["print"],["motion"]],
    ["Build a SwiftUI interface with keyboard navigation",["native","access"]],
    ["Create a short audio-reactive WebGL film",["sound","shader","edit"]],
    ["Create UI from a screenshot",["reference","interface"]],
    ["Design an animated 2D game sprite",["draw","motion"]],
    ["Build a React component using Tailwind CSS",["components"]],
    ["Design a 3D game scene in Godot",["realtime","scene"]],
    ["Lav en video med musik",["edit","sound"]],
    ["Visualize the data in D3.js",["data"]],
    ["Make an interactive PowerPoint deck",["interaction","slides"]],
    ["Use not just motion but accessible gestures in the design",["motion","interaction","access"]],
    ["Diseña una infografía sin animación",["data"],["motion"]],
    ["Create a responsive interface with typography, 3D, motion, audio-reactive particles and a chart",[]],
  ];
  for (const [task, wanted, banned=[]] of examples) {
    const hint = designMethodHints(task);
    assert.ok(hint.length > 0 && hint.length <= 600 && hint.includes("design:index"), task);
    assert.equal(hint,designMethodHints(task));
    for (const id of wanted) assert.ok(hint.includes("- "+id+" ·"),task+" missing "+id);
    for (const id of banned) assert.ok(!hint.includes("- "+id+" ·"),task+" excluded "+id);
  }
  const unrelated = ["","Build API for a dashboard","Refactor PostgreSQL migrations","Debug the audio driver",
    "Update Android authentication","No UI or motion","Undgå animation og typografi","Translate the poster",
    "Design a database schema","Improve logging in the UI","Summarize the attachment"];
  for (const task of unrelated) assert.equal(designMethodHints(task),"",task);
  assert.ok(!designMethodHints("Design a poster X_TEST_PRIVATE_TEXT").includes("X_TEST_PRIVATE_TEXT"));
  const index = lookupDesignMethods("index").split("\n").slice(1);
  assert.equal(new Set(index).size,index.length);
  for (const row of index) {
    const id = row.split(" · ")[0];
    const resource = lookupDesignMethods(id);
    assert.ok(resource.startsWith(row) && resource.length>200 && resource.length<1000);
    const skill = resource.match(/Related bundled skill · ([\w-]+)/)?.[1];
    if(skill) assert.ok(fs.existsSync(path.resolve("assets/skills",skill,"SKILL.md")),skill);
  }
  assert.match(lookupDesignMethods("framebuffer"),/shader ·/);
  assert.match(lookupDesignMethods("PBR roughness"),/surface ·/);
  assert.match(lookupDesignMethods("prose_xqz_90234"),/No matching/);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"clasp-methods-"));
  try {
    const registry = new Registry();
    registerToolHelpTool(registry);
    const ctx: ToolContext={root,runId:"offline",approval:async()=>"deny",checkpoints:new CheckpointStore(root)};
    const ask=(name:string)=>registry.dispatch("tool_help",{name},ctx);
    const response=await ask("design:shader");
    assert.ok(response.ok && response.output.includes("framebuffer"));
    assert.equal((await ask("design:index")).output,lookupDesignMethods("index"));
    assert.match((await ask("tool_help")).output,/FULL PURPOSE/);
    assert.equal((await ask("system_elevated_unknown")).ok,false);
    assert.deepEqual(registry.names(),["tool_help"]);
    console.log("PASS",examples.length,"briefs,",unrelated.length,"exclusions,",index.length,"methods and existing tool_help.");
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
}
if(require.main===module)void check().catch(error=>{console.error(error);process.exitCode=1;});
