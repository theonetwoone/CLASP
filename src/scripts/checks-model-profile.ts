/**
 * Portable model profile: export contains sources but no secrets; import plan
 * recreates LM Studio publisher/model paths and only downloads selected picks.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildPortableModelProfile,
  catalogOverview,
  lmStudioSubdirForRepo,
  parsePortableModelProfile,
  planPortableModelImport,
} from "../core/integrations/llamacpp/portable-profile";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-model-profile-"));
const publisherDir = path.join(modelsDir, "AtomicChat", "Qwen4-35B-A3B-Uncensored-GGUF");
fs.mkdirSync(publisherDir, { recursive: true });
fs.writeFileSync(path.join(publisherDir, "Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf"), Buffer.alloc(4096, 1));
fs.writeFileSync(path.join(publisherDir, "mmproj-Qwen4-35B-A3B-F16.gguf"), Buffer.alloc(1024, 1));
const quickPath = path.join(modelsDir, "CustomLab", "Custom-Model-GGUF", "custom-model-q4.gguf");
fs.mkdirSync(path.dirname(quickPath), { recursive: true });
fs.writeFileSync(quickPath, Buffer.alloc(2048, 2));

const profile = buildPortableModelProfile({
  modelsDir,
  modelPath: path.join(publisherDir, "Qwen4-35B-A3B-Uncensored-AD-Q4_K_M.gguf"),
  quickRuns: [{
    id: "qr_test",
    label: "Custom quick pick",
    createdAt: 1,
    modelPath: quickPath,
    contextSize: 98304,
    gpuLayers: 99,
    extraArgs: "-fa on",
    thinking: true,
  }],
});
const qwen = profile.models.find((model) => model.catalogId === "qwen4-35b-a3b-uncensored-ad-q4");
check("profile records the Qwen4 catalog top pick as the current selected model",
  qwen?.selected === true && profile.currentModelId === "qwen4-35b-a3b-uncensored-ad-q4",
  JSON.stringify({ current: profile.currentModelId, qwen }));
check("profile records mmproj and HF source", qwen?.mmprojFilename === "mmproj-Qwen4-35B-A3B-F16.gguf" && qwen?.hfRepo === "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF", JSON.stringify(qwen));
const custom = profile.models.find((model) => model.id.includes("Custom-Model-GGUF"));
check("custom quick pick gets an inferred HF repo and is selected",
  custom?.selected === true && custom?.hfRepo === "CustomLab/Custom-Model-GGUF",
  JSON.stringify(custom));
check("quick run settings survive export", profile.quickRuns.length === 1 && profile.quickRuns[0].contextSize === 98304 && profile.quickRuns[0].extraArgs === "-fa on", JSON.stringify(profile.quickRuns));
check("export contains no HF token or API key", !/hfToken|apiKey|Bearer/i.test(JSON.stringify(profile)), "secret field found");

const parsed = parsePortableModelProfile(JSON.parse(JSON.stringify(profile)));
check("round-trips through JSON parse", parsed.ok && parsed.profile.models.length === profile.models.length, JSON.stringify(parsed));
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-model-import-"));
const plan = planPortableModelImport(profile, { modelsDir: emptyDir });
check("import plan targets LM Studio publisher/model folders", plan.entries.some((entry) => entry.destinationFile.replace(/\\/g, "/").includes(lmStudioSubdirForRepo("CustomLab/Custom-Model-GGUF"))), JSON.stringify(plan.entries.map((entry) => entry.destinationFile)));
check("selected models need download; library-only models are not silently downloaded", plan.entries.filter((entry) => entry.model.selected).every((entry) => entry.needsDownload), JSON.stringify(plan.entries));

const catalog = catalogOverview();
check("Qwen4 is the catalog top pick", catalog[0]?.id === "qwen4-35b-a3b-uncensored-ad-q4" && catalog[0]?.featuredPriority >= 200, JSON.stringify(catalog.slice(0, 2)));
check("every catalog entry has an HF repo and filename for portable pulls", catalog.every((entry) => !!entry.hfRepo && !!entry.filename), "catalog entry missing source");

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
