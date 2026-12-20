// Exercise real desktop selection logic with a private, local-only GGUF library.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "CLASP-model-selection-"));
process.env.CLASP_HOME = path.join(temp, "config");
process.env.USERPROFILE = temp;
process.env.LOCALAPPDATA = temp;
async function test() {
  const { EngineSession } = require("../dist/main/engine-session");
  const { parsePortableModelProfile } = require("../dist/core/integrations/llamacpp/portable-profile");
  const session = Object.create(EngineSession.prototype);
  session.ensureInit = () => {};
  session.guidedDownloadPlan = async () => ({ recommendedOrder: ["runtime"], items: [{ id: "runtime", installed: false }] });
  for (const selection of [undefined, {}, { ids: [] }]) {
    const result = await session.guidedDownloadRun(selection);
    assert(result.ok);
    assert.deepEqual(result.downloaded, []);
    assert.deepEqual(result.failed, []);
  }
  const modelsDir = path.join(temp, "local models");
  fs.mkdirSync(modelsDir);
  fs.writeFileSync(path.join(modelsDir, "chosen.gguf"), "fixture");
  fs.writeFileSync(path.join(modelsDir, "other.gguf"), "fixture");
  const ids = ["chosen", "other", "absent"];
  const profile = {
    kind: "clasp-model-profile", schemaVersion: 1, currentModelId: "other",
    models: ids.map(id => ({ id, label: id, filename: id + ".gguf", localOnly: true, selected: false })),
    quickRuns: ids.map(id => ({ id, name: id, modelId: id }))
  };
  assert(parsePortableModelProfile(profile).ok);
  for (const invalid of [{id: "other"}, {filename:"../out.gguf"}, {mmprojFilename:"C:\\outside.gguf"}]) {
    const bad = structuredClone(profile);
    Object.assign(bad.models[0], invalid);
    assert.equal(parsePortableModelProfile(bad).ok, false);
  }
  const saved = [];
  session.config = { llama: {modelsDir, quickRuns:[{id:"old",name:"Existing",modelPath:path.join(modelsDir,"other.gguf")}] } };
  session.saveLlamaConfig = patch => saved.push(patch);
  const run = () => session.importModelProfile({profile, modelsDir, installRuntime:false, installEmbedding:false});
  assert.equal((await run()).ok, false);
  assert.equal(saved.length, 0);
  profile.models[0].selected = true;
  const one = await run();
  assert(one.ok, JSON.stringify(one));
  assert.deepEqual(one.downloaded, []);
  assert.deepEqual(one.skipped, ["chosen"]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].modelPath, undefined);
  assert.deepEqual(saved[0].quickRuns.map(run => path.basename(run.modelPath)), ["other.gguf", "chosen.gguf"]);
  profile.models[0].selected = false;
  profile.models[2].selected = true;
  const missing = await run();
  assert.equal(missing.ok, false);
  assert.equal(saved.length, 1);
  console.log("PASS empty guided setup, selection-only import, existing quick picks, missing files, duplicate IDs and invalid paths");
}
test().then(() => fs.rmSync(temp,{recursive:true,force:true})).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
