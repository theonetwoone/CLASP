/**
 * Toolchain status: reports real executables + project requirements, and only
 * proposes host-generated install commands. Installation itself always requires
 * approval through toolchain_install.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { formatToolchainReport, toolchainReport } from "../core/tools/toolchain";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-toolchain-"));
fs.writeFileSync(path.join(root, "Cargo.toml"), "[package]\nname = 'fixture'\nversion = '0.1.0'\n");
fs.writeFileSync(path.join(root, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.96.1"\n');
fs.writeFileSync(path.join(root, "Dockerfile"), "FROM scratch\n");

const report = toolchainReport(root);
check("status sees the project's Rust requirement and pinned channel",
  report.needs.some((need) => need.id === "rust" && need.requirement === "1.96.1"),
  JSON.stringify(report.needs),
);
check("status sees common runtimes without inventing a version", Array.isArray(report.statuses) && report.statuses.some((row) => row.id === "cargo"), JSON.stringify(report.statuses));
check("status sees Docker requirement", report.needs.some((need) => need.id === "docker"), JSON.stringify(report.needs));
check("formatted report names missing/OK and requirements", /## TOOLCHAINS/.test(formatToolchainReport(report)) && /Project requirements/.test(formatToolchainReport(report)), formatToolchainReport(report).slice(0, 500));
check("install proposals are host-generated exact commands only",
  report.proposals.every((proposal) =>
    /^(?:rustup toolchain install [A-Za-z0-9._-]+ --profile minimal|winget install --id [A-Za-z0-9._-]+ --exact --accept-source-agreements --accept-package-agreements)$/.test(proposal.command),
  ),
  JSON.stringify(report.proposals),
);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
