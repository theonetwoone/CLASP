/**
 * Steer persistence: exact user corrections are part of the durable working set
 * and are re-rendered, not left only in a compacted transcript.
 */
import { createRunWorkingSet, renderRunWorkingSet } from "../core/agent/working-set";
import { RunWorkingSetSchema } from "../core/kernel/contracts";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const workingSet = createRunWorkingSet({ runId: "run_steer_check" });
(workingSet.steers as string[]).push("keep the existing three acts but make Act II visibly raymarched", "do not remove the sound toggle");
const rendered = renderRunWorkingSet(workingSet);
check("working set renders exact user steers", rendered.includes("USER STEERS") && rendered.includes("Act II visibly raymarched") && rendered.includes("sound toggle"), rendered);
check("steers are distinct from the model-authored notebook", rendered.indexOf("USER STEERS") < rendered.indexOf("run notebook") || !rendered.includes("run notebook"), rendered);
const capped = createRunWorkingSet({ runId: "run_steer_cap" });
(capped.steers as string[]).push(...Array.from({ length: 20 }, (_, i) => `correction ${i}`));
const parsed = RunWorkingSetSchema.safeParse(capped);
check("working-set schema bounds steer count and text", !parsed.success, JSON.stringify(parsed.success ? parsed.data.steers?.length : parsed.error.issues.slice(0, 3)));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
