/**
 * Render evidence plumbing for inspect_artifact.
 *
 * MEASURED (run_mxdqahzh_2yo4ao, 2026-12-07): the Qwen4 run wrote and rendered
 * index.html, inspected it twice with screenshots and scene actions, and then
 * finish was still refused with "visual outcome changed after the last artifact
 * observation". Root cause: inspect_artifact carried no `semantics` declaration,
 * so the loop recorded its result as source "tool"; the post-mutation evidence
 * gate only counts source "visual". The tool returned real shots but the gate
 * could never see them. This pins the declaration and the gate handoff.
 *
 * Run: node dist/scripts/checks-render-evidence.js
 */
import { Registry } from "../core/tools/registry";
import { registerVerifyUiTool } from "../core/tools/verify_ui";
import { toolDeclaresCaptureKinds } from "../core/tools/tool-classes";
import { enforcePostMutationArtifactEvidence } from "../core/agent/task-controller";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const registry = new Registry();
registerVerifyUiTool(registry, { isAvailable: () => true });
const semantics = registry.toolSemantics("inspect_artifact");
check("inspect_artifact declares capture evidence", toolDeclaresCaptureKinds(semantics));
check(
  "inspect_artifact declares render + browser-state + shots",
  JSON.stringify(semantics?.evidenceType || []) === JSON.stringify(["render", "browser-state"]) &&
    /shots/i.test(String(semantics?.resultShape || "")),
  JSON.stringify(semantics),
);

const contract = {
  version: 2,
  originalTask: "showcase WebGL shader and design skills in an html file",
  criteria: [{
    id: "C1", kind: "deliverable", statement: "render the WebGL page", status: "unverified",
    required: true, origin: "user", evidenceIds: [], rationale: "pending",
  }],
  artifactTargets: ["index.html"],
} as never;
const verdict = {
  pass: true,
  criteria: [{ id: "C1", status: "met" }],
  unsupportedClaims: [],
  nextAction: "",
  rationale: "semantic verdict",
} as never;
const mutation = { tool: "edit_file", ok: true, detail: "index.html - edited", source: "tool" };
const inspection = {
  tool: "inspect_artifact",
  ok: true,
  detail: "index.html - Captured 1 shot",
  source: "visual",
  artifactRefs: [{ kind: "image", path: "C:/shots/current.png", label: "current" }],
};
const withInspection = enforcePostMutationArtifactEvidence(verdict, {
  task: "showcase WebGL shader and design skills in an html file",
  contract,
  evidence: [mutation, inspection] as never,
});
check("a post-mutation screenshot inspection satisfies the visual evidence gate", withInspection.pass === true && withInspection.criteria[0].status === "met", JSON.stringify(withInspection).slice(0, 500));
const withoutInspection = enforcePostMutationArtifactEvidence(verdict, {
  task: "showcase WebGL shader and design skills in an html file",
  contract,
  evidence: [mutation] as never,
});
check("no post-mutation inspection is still refused", withoutInspection.pass === false && /visual outcome changed|no current post-mutation/i.test(String(withoutInspection.rationale || withoutInspection.nextAction)), JSON.stringify(withoutInspection).slice(0, 500));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
