/**
 * Non-zero command exits that are normal answers, not failed builds/tests.
 * This pins the semantic classification used by run_command.
 */
import { classifyExpectedCommandOutcome } from "../core/tools/shell";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

check("rg no-match exit 1 is an observation", !!classifyExpectedCommandOutcome("rg -n thing src", 1, ""), "");
check("where/dir diagnostic chain exit 1 is an observation", !!classifyExpectedCommandOutcome('where /r "%USERPROFILE%\\.cargo" cargo.exe 2>nul & dir /b x 2>nul', 1, "C:\\cargo.exe"), "");
check("git diff --quiet exit 1 means differences", !!classifyExpectedCommandOutcome("git diff --quiet", 1, ""), "");
check("git diff real failure does not become success", classifyExpectedCommandOutcome("git diff", 128, "") === null, "");
check("curl DNS/connection failures are network observations", !!classifyExpectedCommandOutcome('curl -sI "https://missing.example"', 6, ""), "");
check("diagnostic pipeline with no search hit is an observation", !!classifyExpectedCommandOutcome("cargo --version && dir src & curl -sI url | findstr /i HTTP", 1, "cargo 1.70.0\n Directory of src"), "");
check("pytest exit 5 means no tests collected", !!classifyExpectedCommandOutcome("pytest tests", 5, "no tests ran"), "");
check("pytest exit 1 remains a real failure", classifyExpectedCommandOutcome("pytest tests", 1, "1 failed") === null, "");
check("cargo missing remains a real failure", classifyExpectedCommandOutcome("cargo test", 1, "'cargo' is not recognized as an internal or external command") === null, "");
check("arbitrary command exit 1 remains a failure", classifyExpectedCommandOutcome("custom-tool --check", 1, "error") === null, "");

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
