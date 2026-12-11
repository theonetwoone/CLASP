/**
 * Global dependency/toolchain changes must always ask for their own explicit
 * approval, even when package-install auto-approval is on. Workspace installs stay
 * project-local.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isGlobalDependencyChange, isPackageInstallCommand } from "../core/tools/project-env";
import { Registry } from "../core/tools/registry";
import type { ApprovalRequest } from "../core/tools/registry";
import { registerShellTools } from "../core/tools/shell";
import { CheckpointStore } from "../core/tools/checkpoints";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

for (const command of [
  "npm install -g left-pad",
  "pnpm add -g typescript",
  "yarn global add serve",
  "pip install --user requests",
  "cargo install cargo-watch",
  "rustup default 1.96.1",
  "winget install Git.Git",
  "git config --global core.autocrlf false",
  "setx PATH \"%PATH%\"",
]) {
  check(`global change detected: ${command}`, isGlobalDependencyChange(command), command);
}
for (const command of [
  "npm install left-pad",
  "pip install requests",
  "cargo build --release",
  "cargo add serde",
]) {
  check(`workspace command stays local: ${command}`, !isGlobalDependencyChange(command), command);
}
check("npm -g is still a package install", isPackageInstallCommand("npm install -g left-pad"), "");

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-global-approval-"));
  const registry = new Registry();
  registerShellTools(registry, { getAutoApproveInstalls: () => true });
  const approvals: Array<Record<string, unknown>> = [];
  const result = await registry.dispatch("run_command", { command: "npm install -g left-pad", timeoutSeconds: 10 }, {
    root,
    runId: "probe-global-approval",
    checkpoints: new CheckpointStore(root),
    approval: async (request: ApprovalRequest) => {
      approvals.push(request as unknown as Record<string, unknown>);
      return "deny";
    },
  }, true);
  check("global install asks before execution and denies cleanly", result.ok === false && /denied by user: global/i.test(String(result.error || "")), JSON.stringify({ result, approvals }));
  check("global approval is explicit (Full Access/Always cannot cover it)", approvals.length === 1 && approvals[0].explicit === true && /GLOBAL MACHINE CHANGE/.test(String(approvals[0].title || "")), JSON.stringify(approvals));
  check("approval names the exact global command", /npm install -g left-pad/.test(String(approvals[0]?.summary || "")), JSON.stringify(approvals));

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
