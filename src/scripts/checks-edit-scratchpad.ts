/**
 * The edit scratchpad is a bounded exact-source range carried in the run working
 * set, so compaction cannot force a local model to reconstruct oldText from memory.
 * This pins the prompt contract and the schema field.
 */
import { createRunWorkingSet, renderRunWorkingSet } from "../core/agent/working-set";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const scope = createRunWorkingSet({
  runId: "run_scratchpad_check",
  currentArtifact: {
    path: "index.html",
    source: "tool",
    observedAt: new Date().toISOString(),
    sha256: "a".repeat(64),
    bytes: 100,
    lineCount: 12,
    outline: ["L1: <!DOCTYPE html>"],
  },
});
scope.editScratchpad = {
  path: "index.html",
  sha256: "b".repeat(64),
  startLine: 7,
  endLine: 9,
  text: "  .tabs{display:flex}\n  .tabs button{border:0}\n  .hint{opacity:.5}",
  createdAt: new Date().toISOString(),
};
const rendered = renderRunWorkingSet(scope);
check("working set renders the exact-source edit scratchpad", rendered.includes("edit scratchpad") && rendered.includes(".tabs{display:flex}"), rendered);
check("scratchpad carries path/range/hash without dumping the whole file", rendered.includes("index.html L7-L9") && rendered.includes("sha256:bbbbbbbbbbbbbbbb"), rendered);
check("artifact identity/outline still precede the scratchpad", rendered.indexOf("artifact: index.html") < rendered.indexOf("edit scratchpad"), rendered.slice(0, 900));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
