import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { bootSqlJs } from "../core/sqljs";
import { runBenchmarkReadinessChecks, type CheckFn } from "./smoke4";

interface Result { name: string; ok: boolean; detail?: string }

function runReporterCheck(check: CheckFn): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-benchmark-report-smoke-"));
  try {
    const pack = JSON.parse(fs.readFileSync(path.join(process.cwd(), "assets", "benchmark", "v1", "benchmark-pack.json"), "utf8")) as {
      default_trials: number;
      cases: Array<{ id: string; suite: string; conditions: string[] }>;
    };
    const header = fs.readFileSync(path.join(process.cwd(), "assets", "benchmark", "v1", "rating-sheet.csv"), "utf8").trim();
    const rows: string[] = [];
    for (const item of pack.cases) {
      for (const condition of item.conditions) {
        for (let trial = 1; trial <= pack.default_trials; trial += 1) {
          const base = condition === "L0_LOCAL_EMPTY" ? 1
            : condition === "L3_LOCAL_POISON" ? 0.5
            : condition === "R0_LOCAL_GOLD_AUTO" ? 2
            : condition === "F0_FRONTIER_EMPTY" ? 3 : 4;
          const fingerprint = condition === "F0_FRONTIER_EMPTY" ? `frontier-${item.id}` : `local-${item.id}`;
          rows.push([
            `${item.id}__${condition}__T${trial}`, item.id, condition, trial,
            "judge-smoke", fingerprint, "pass",
            base, base, base, base, base, base,
            0, 0, 100, 100, 1, "",
          ].join(","));
        }
      }
    }
    const ratings = path.join(root, "RATINGS.csv");
    const report = path.join(root, "REPORT.md");
    fs.writeFileSync(ratings, `${header}\n${rows.join("\n")}\n`);
    const run = spawnSync(process.execPath, [path.join(__dirname, "benchmark.js"), "report", ratings, report], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    const body = fs.existsSync(report) ? fs.readFileSync(report, "utf8") : "";
    check(
      "benchmark reporter reaches a controlled supported verdict",
      run.status === 0 && /SUPPORTED on this runtime and pack/.test(body) && body.includes("Complete rated runs: " + rows.length + "/" + rows.length),
      `${run.status}: ${run.stderr || run.stdout}`.slice(0, 500),
    );
    for (const [label, change] of [
      ["duplicated trial", (r: string[]) => { r[1] = r[0]; }],
      ["missing dimensions", (r: string[]) => { const fields=r[0].split(","); fields.fill("",8,13); r[0]=fields.join(","); }],
      ["missing error count", (r: string[]) => { const fields=r[0].split(","); fields[14]=""; r[0]=fields.join(","); }],
    ] as const) {
      const damaged = rows.slice();
      change(damaged);
      fs.writeFileSync(ratings,[header,...damaged].join("\n")+"\n");
      const result = spawnSync(process.execPath,[path.join(__dirname,"benchmark.js"),"report",ratings,report],
        {cwd:process.cwd(),encoding:"utf8"});
      check("benchmark refuses a decision with " + label, result.status === 0 &&
        fs.readFileSync(report,"utf8").includes("NOT READY"));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await bootSqlJs();
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-benchmark-smoke-home-"));
  process.env.CLASP_HOME = isolatedHome;
  const results: Result[] = [];
  const check: CheckFn = (name, ok, detail) => results.push({ name, ok, detail });
  try {
    await runBenchmarkReadinessChecks(check);
    runReporterCheck(check);
  } finally {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
  let failed = 0;
  console.log("\nCLASP benchmark-readiness smoke");
  console.log("-------------------------------");
  for (const result of results) {
    console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.ok || !result.detail ? "" : `  [${result.detail}]`}`);
    if (!result.ok) failed += 1;
  }
  console.log("-------------------------------");
  console.log(`${results.length - failed}/${results.length} passed`);
  if (failed) process.exitCode = 1;
}

void main();
