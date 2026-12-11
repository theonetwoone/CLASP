#!/usr/bin/env node
/*
 * verify-harness — the verifiability ratchet (final-push program, Phase 0).
 *
 * One command re-runs every instrument that certifies this harness and diffs the
 * result against a committed baseline:
 *
 *   1. census  `dist/scripts/check-quality-census.js --json --selftest --report=…`
 *              must exit 0 and its `buckets`, `lanes` and `files.length` must equal
 *              the baseline exactly. The census is the authority on whether an
 *              assertion can fail at all.
 *   2. groups  every `run*Check` exported by `dist/scripts/smoke4.js` is run on its
 *              own through `prototype/run-single-group.cjs`. A group must assert
 *              something (`total > 0` — a group that reports `total: 0, reds: 0`
 *              is dormant, which is the bug this ratchet exists for) and its red
 *              set must equal the baseline's.
 *   3. smoke   `dist/scripts/smoke.js` must produce the baseline's pass/total pair.
 *
 * Why a child report FILE and never a pipe: `spawnSync(..., { stdio: "pipe" })`
 * needs a named pipe, which some sandboxes refuse with EPERM — and a verifier that
 * cannot read the thing it verifies is worse than none. Each child is spawned with
 * `stdio: "ignore"` and asked to write its verdict to `--report=<file>`; the parent
 * only ever reads that file. This works identically everywhere.
 *
 * Usage
 *   node scripts/verify-harness.js                      # check against the baseline
 *   node scripts/verify-harness.js --only=census        # one lane (repeatable / csv)
 *   node scripts/verify-harness.js --group=runXCheck    # one group (repeatable)
 *   node scripts/verify-harness.js --update --reason="…"  # re-freeze the baseline
 *   node scripts/verify-harness.js --json [--report=<file>]
 *   node scripts/verify-harness.js --list               # what the baseline covers
 *
 * Exit codes
 *   0  every lane matches the frozen baseline
 *   1  the ratchet failed — something moved (see the report; `--update` needs a reason)
 *   2  usage / build / IO problem — no verdict about the harness was produced
 *
 * `--update` requires `--reason=<text>`: a baseline that can be moved silently is
 * prose, not a guarantee. Known-nondeterministic groups live in the baseline's
 * `flaky` map with a recorded reason and are still checked — never excluded.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const BASELINE_PATH = path.join(ROOT, "prototype", "harness-baseline.json");
const CENSUS = path.join(ROOT, "dist", "scripts", "check-quality-census.js");
const SMOKE = path.join(ROOT, "dist", "scripts", "smoke.js");
const SMOKE4 = path.join(ROOT, "dist", "scripts", "smoke4.js");
const RUNNER = path.join(ROOT, "prototype", "run-single-group.cjs");
const ENVIRONMENT_PATH = path.join(ROOT, "prototype", "harness-environment.json");

const argv = process.argv.slice(2);
const argOf = (name) => {
  const hit = argv.find((argument) => argument.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : "";
};
const argAll = (name) =>
  argv
    .filter((argument) => argument.startsWith(`--${name}=`))
    .flatMap((argument) => argument.slice(name.length + 3).split(","))
    .map((value) => value.trim())
    .filter(Boolean);

const wantsJson = argv.includes("--json");
const wantsList = argv.includes("--list");
const wantsUpdate = argv.includes("--update");
const reason = argOf("reason");
const only = new Set(argAll("only"));
const onlyGroups = new Set(argAll("group"));
const groupTimeoutMs = Number(argOf("timeout-group") || 900_000);
const smokeTimeoutMs = Number(argOf("timeout-smoke") || 1_800_000);
const reportPath = argOf("report") ? path.resolve(argOf("report")) : "";

const out = (line) => process.stdout.write(`${line}\n`);
const note = (line) => {
  if (!wantsJson) out(line);
};

if (argv.includes("--help")) {
  out("usage: node scripts/verify-harness.js [--only=census,groups,smoke] [--group=<export>] [--update --reason=<text>] [--json] [--report=<file>] [--list]");
  process.exit(0);
}
if (wantsUpdate && !reason.trim()) {
  process.stderr.write("--update requires --reason=\"why the baseline is moving\" — a baseline that can be moved silently is not a guarantee\n");
  process.exit(2);
}
for (const value of [...only]) {
  if (!["census", "groups", "smoke"].includes(value)) {
    process.stderr.write(`unknown --only value: ${value} (expected census, groups, smoke)\n`);
    process.exit(2);
  }
}
const laneWanted = (lane) => (only.size === 0 ? true : only.has(lane));

for (const [label, file] of [
  ["the compiled census", CENSUS],
  ["the compiled smoke suite", SMOKE],
  ["the compiled check groups", SMOKE4],
]) {
  if (!fs.existsSync(file)) {
    process.stderr.write(`${path.relative(ROOT, file)} is missing (${label}) — run \`npm run build\` first\n`);
    process.exit(2);
  }
}

// ── the harness's own vocabulary: one finding per thing that moved ────────────
const failures = [];
const warnings = [];
const environmentNotes = [];
const results = { census: null, groups: {}, smoke: null };
/** Checks this environment cannot run, with the denial named (prototype/harness-environment.json). */
const environment = { smoke: [], groups: {}, reasons: [], knownReds: {} };

const short = (value) => {
  const clean = String(value === undefined || value === null ? "" : value).replace(/\s+/g, " ").trim();
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
};

function equalJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Every key whose value differs, as `key: baseline → now` lines. */
function diffMap(label, expected, actual) {
  const lines = [];
  const keys = [...new Set([...Object.keys(expected || {}), ...Object.keys(actual || {})])].sort();
  for (const key of keys) {
    const was = expected ? expected[key] : undefined;
    const now = actual ? actual[key] : undefined;
    if (was !== now) lines.push(`${label}.${key}: ${JSON.stringify(was)} → ${JSON.stringify(now)}`);
  }
  return lines;
}

function runChild(args, timeout, timeoutNote) {
  const started = Date.now();
  const run = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: "ignore", // never a pipe: some sandboxes refuse named pipes (EPERM)
    timeout,
    windowsHide: true,
  });
  const ms = Date.now() - started;
  if (run.error) return { ok: false, ms, error: `${run.error.code || ""} ${run.error.message}`.trim() };
  if (run.signal) return { ok: false, ms, error: `killed by ${run.signal} after ${ms}ms (${timeoutNote})` };
  return { ok: true, ms, status: run.status };
}

function freshReportPath(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-verify-harness-"));
  return path.join(dir, `${tag}.json`);
}

function readReport(file) {
  if (!fs.existsSync(file)) return { missing: true };
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) };
  }
}

// ── lane 1: the census ────────────────────────────────────────────────────────
function censusLane(baseline) {
  const report = freshReportPath("census");
  const run = runChild(
    [CENSUS, "--json", "--selftest", `--report=${report}`],
    smokeTimeoutMs,
    "census timeout",
  );
  if (!run.ok) {
    failures.push({ lane: "census", detail: `could not run the census: ${short(run.error)}` });
    return null;
  }
  const parsed = readReport(report);
  if (parsed.missing || parsed.unreadable) {
    failures.push({
      lane: "census",
      detail: `the census wrote no readable report (${parsed.unreadable || "file absent"}) — is --report= supported?`,
    });
    return null;
  }
  const summary = {
    exit: run.status,
    buckets: parsed.buckets,
    lanes: parsed.lanes,
    files: Array.isArray(parsed.files) ? parsed.files.length : null,
    siteCount: parsed.siteCount,
    selfTestPassed: Boolean(parsed.selfTest && parsed.selfTest.ran && parsed.selfTest.passed),
    violations: (parsed.violations || []).map((site) => `${site.file}:${site.line} ${site.bucket}/${site.subkind}`),
  };
  results.census = { ...summary, ms: run.ms };
  // These two hold whether or not a baseline exists: the census must be able to
  // fail and must classify its own fixtures correctly, always.
  if (summary.exit !== 0) {
    failures.push({
      lane: "census",
      detail: `the census exits ${summary.exit} (must be 0): ${summary.violations.length ? summary.violations.join(", ") : "no violations listed"}`,
    });
  }
  if (!summary.selfTestPassed) {
    failures.push({ lane: "census", detail: "the census self-test did not run or did not pass" });
  }
  if (!baseline) return summary;

  failures.push(
    ...diffMap("census", baseline.census.buckets, summary.buckets).map((detail) => ({ lane: "census", detail })),
    ...diffMap("census", baseline.census.lanes, summary.lanes).map((detail) => ({ lane: "census", detail })),
  );
  if (baseline.census.files !== summary.files) {
    failures.push({
      lane: "census",
      detail: `census.files.length: ${baseline.census.files} → ${summary.files} (a check file appeared or vanished)`,
    });
  }
  return summary;
}

// ── lane 2: every exported check group, on its own ────────────────────────────
function exportedGroups() {
  // Requiring the compiled group module is side-effect free: it defines functions
  // and constants, and runs nothing until a group is called.
  const module = require(SMOKE4);
  return Object.keys(module)
    .filter((key) => /^run[A-Za-z0-9]*Check$/.test(key) && typeof module[key] === "function")
    .sort();
}

function groupsLane(baseline) {
  const names = exportedGroups();
  if (!names.length) {
    failures.push({ lane: "groups", detail: "dist/scripts/smoke4.js exports no run*Check groups" });
    return null;
  }
  const wanted = names.filter((name) => (onlyGroups.size === 0 ? true : onlyGroups.has(name)));
  if (onlyGroups.size && wanted.length !== onlyGroups.size) {
    const missing = [...onlyGroups].filter((name) => !names.includes(name));
    process.stderr.write(`no such exported group: ${missing.join(", ")}\n`);
    process.exit(2);
  }
  const envForGroup = (group) => (environment.groups && environment.groups[group]) || [];
  for (const name of wanted) {
    const report = freshReportPath(name);
    const run = runChild(
      [RUNNER, name, `--report=${report}`],
      groupTimeoutMs,
      `group ${name} exceeded ${groupTimeoutMs}ms`,
    );
    const frozen = baseline && baseline.groups ? baseline.groups[name] : undefined;
    const tolerated = envForGroup(name);
    const record = { total: null, reds: null, red: [], ms: run.ms, tolerated };

    if (!run.ok) {
      record.error = run.error;
      failures.push({ lane: "groups", group: name, detail: short(run.error) });
      results.groups[name] = record;
      continue;
    }
    const parsed = readReport(report);
    if (parsed.missing || parsed.unreadable) {
      record.error = parsed.unreadable || "no report file";
      failures.push({ lane: "groups", group: name, detail: `wrote no readable report (${record.error})` });
      results.groups[name] = record;
      continue;
    }
    record.total = parsed.total;
    record.reds = parsed.reds;
    record.red = Array.isArray(parsed.red) ? parsed.red : [];
    record.crashed = Boolean(parsed.crashed);
    record.error = parsed.error || "";
    results.groups[name] = record;

    if (record.crashed) {
      failures.push({ lane: "groups", group: name, detail: `threw: ${short(parsed.error)}` });
      continue;
    }
    if (!(record.total > 0)) {
      failures.push({
        lane: "groups",
        group: name,
        detail:
          "asserted nothing (total 0) — the group must take the suite's collector as a required parameter and assign it to `check`",
      });
      continue;
    }
    if (!frozen) {
      if (baseline) {
        failures.push({
          lane: "groups",
          group: name,
          detail: `is exported but absent from the baseline — freeze it with \`--update --reason=…\` (total ${record.total}, reds ${record.reds})`,
        });
      }
      continue;
    }
    const stickyNow = record.red.filter((red) => !tolerated.includes(red));
    const stickyFrozen = (frozen.red || []).filter((red) => !tolerated.includes(red));
    const gained = stickyNow.filter((red) => !stickyFrozen.includes(red));
    const lost = stickyFrozen.filter((red) => !stickyNow.includes(red));
    if (gained.length || lost.length) {
      failures.push({
        lane: "groups",
        group: name,
        detail:
          `reds: ${frozen.reds} → ${record.reds}` +
          (gained.length ? ` · new red: ${short(gained.join(" | "))}` : "") +
          (lost.length ? ` · no longer red: ${short(lost.join(" | "))}` : ""),
      });
    }
    if (record.total !== frozen.total) {
      failures.push({
        lane: "groups",
        group: name,
        detail: `total: ${frozen.total} → ${record.total} (assertions appeared or went dormant; \`--update --reason=…\` to freeze)`,
      });
    }
    if (tolerated.length) {
      const flipped = tolerated.filter(
        (red) => record.red.includes(red) !== (frozen.red || []).includes(red),
      );
      if (flipped.length) {
        environmentNotes.push(
          `${name}: ${flipped.length} environment-lane check(s) changed state — ${short(flipped.join(" | "))}`,
        );
      }
    }
  }

  if (baseline && baseline.groups) {
    for (const name of Object.keys(baseline.groups)) {
      if (!names.includes(name)) {
        failures.push({
          lane: "groups",
          group: name,
          detail: "is in the baseline but no longer exported — an entire group was deleted",
        });
      }
    }
  }
  return wanted.length;
}

// ── lane 3: the suite's pass/total pair ──────────────────────────────────────
function smokeLane(baseline) {
  const report = freshReportPath("smoke");
  const run = runChild([SMOKE, `--report=${report}`], smokeTimeoutMs, "smoke timeout");
  if (!run.ok) {
    failures.push({ lane: "smoke", detail: `could not run the suite: ${short(run.error)}` });
    return null;
  }
  const parsed = readReport(report);
  if (parsed.missing || parsed.unreadable) {
    failures.push({
      lane: "smoke",
      detail: `the suite wrote no readable report (${parsed.unreadable || "file absent"}) — is --report= supported?`,
    });
    return null;
  }
  const summary = { passed: parsed.passed, total: parsed.total, failed: (parsed.failed || []).map((entry) => entry.name) };
  results.smoke = { ...summary, exit: run.status, ms: run.ms };
  if (!baseline) return summary;
  // `total` is the suite's assertion count: deterministic, so it must match exactly.
  // The FAILING SET is compared modulo the environment lane — a check the environment
  // cannot run may be red here and green elsewhere, and the lane names it.
  const envLane = environment.smoke || [];
  if (summary.total !== baseline.smoke.total) {
    failures.push({
      lane: "smoke",
      detail: `total: ${baseline.smoke.total} → ${summary.total} (assertions appeared or vanished)`,
    });
  }
  const stickyNow = summary.failed.filter((name) => !envLane.includes(name));
  const stickyFrozen = (baseline.smoke.failed || []).filter((name) => !envLane.includes(name));
  const gained = stickyNow.filter((name) => !stickyFrozen.includes(name));
  const lost = stickyFrozen.filter((name) => !stickyNow.includes(name));
  if (gained.length || lost.length) {
    failures.push({
      lane: "smoke",
      detail:
        `failing set moved: ${baseline.smoke.passed}/${baseline.smoke.total} → ${summary.passed}/${summary.total}` +
        ` · newly failing: ${short(gained.join(" | ")) || "none"}` +
        ` · no longer failing: ${short(lost.join(" | ")) || "none"}`,
    });
  }
  const flipped = envLane.filter((name) => summary.failed.includes(name) !== (baseline.smoke.failed || []).includes(name));
  if (flipped.length) {
    environmentNotes.push(
      `${flipped.length} environment-lane check(s) changed state with the environment, all explained by the lane's reason: ${short(flipped.join(" | "))}`,
    );
  }
  return summary;
}

// ── main ─────────────────────────────────────────────────────────────────────
// The environment lane is loaded BEFORE the baseline: it says which checks this
// environment cannot run, and it is deliberately a separate committed file so
// `--update` can never absorb a tolerance into the baseline silently.
if (fs.existsSync(ENVIRONMENT_PATH)) {
  try {
    const raw = JSON.parse(fs.readFileSync(ENVIRONMENT_PATH, "utf8"));
    for (const [lane, entry] of Object.entries(raw.lanes || {})) {
      environment.reasons.push(`${lane}: ${entry.reason || "(no reason recorded)"}`);
      for (const name of entry.smoke || []) environment.smoke.push(name);
      for (const [group, tolerated] of Object.entries(entry.groups || {})) {
        environment.groups[group] = [...(environment.groups[group] || []), ...tolerated];
      }
    }
    for (const [name, note] of Object.entries((raw.knownReds && raw.knownReds.smoke) || {})) {
      environment.knownReds[name] = note;
    }
  } catch (error) {
    process.stderr.write(
      `prototype/harness-environment.json is not readable JSON: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }
}

let baseline = null;
if (fs.existsSync(BASELINE_PATH)) {
  try {
    baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
  } catch (error) {
    process.stderr.write(`prototype/harness-baseline.json is not readable JSON: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
} else if (!wantsUpdate) {
  process.stderr.write(
    "prototype/harness-baseline.json does not exist — freeze the current revision first:\n" +
      '  node scripts/verify-harness.js --update --reason="initial baseline"\n',
  );
  process.exit(2);
}

const started = Date.now();
const ran = { census: false, groups: false, smoke: false };
if (laneWanted("census")) {
  ran.census = true;
  censusLane(baseline);
}
if (laneWanted("groups")) {
  ran.groups = true;
  groupsLane(baseline);
}
if (laneWanted("smoke")) {
  ran.smoke = true;
  smokeLane(baseline);
}

if (wantsUpdate) {
  const next = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    reason,
    census: results.census
      ? {
          exit: results.census.exit,
          buckets: results.census.buckets,
          lanes: results.census.lanes,
          files: results.census.files,
          siteCount: results.census.siteCount,
          selfTestPassed: results.census.selfTestPassed,
        }
      : baseline && baseline.census,
    groups: { ...(baseline && baseline.groups ? baseline.groups : {}) },
    smoke: results.smoke
      ? { passed: results.smoke.passed, total: results.smoke.total, failed: results.smoke.failed }
      : baseline && baseline.smoke,
  };
  if (ran.groups) {
    for (const [name, record] of Object.entries(results.groups)) {
      // A group that crashed or asserted nothing must never be frozen as if it
      // were a result: the next check would diff against a fiction.
      if (record.total === null || record.total === 0 || record.crashed) continue;
      next.groups[name] = { total: record.total, reds: record.reds, red: record.red };
    }
  }
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  note(`baseline frozen: ${path.relative(ROOT, BASELINE_PATH)} — reason: ${reason}`);
  note(
    `  census: exit ${next.census ? next.census.exit : "?"} · files ${next.census ? next.census.files : "?"} · ` +
      `sites ${next.census ? next.census.siteCount : "?"}`,
  );
  note(`  groups: ${Object.keys(next.groups).length} frozen`);
  note(`  smoke:  ${next.smoke ? `${next.smoke.passed}/${next.smoke.total}` : "?"}`);
  if (failures.length) {
    note(`  (${failures.length} finding(s) were recorded in the baseline and are therefore still live — see below)`);
  }
}

if (wantsList && baseline) {
  out("");
  out(`baseline: ${Object.keys(baseline.groups || {}).length} groups · frozen ${baseline.updatedAt || "?"}`);
  out(`  reason: ${baseline.reason || "(none recorded)"}`);
  for (const [name, entry] of Object.entries(baseline.groups || {})) {
    out(`  ${entry.reds ? "RED " : "    "}${name.padEnd(38)} total=${String(entry.total).padStart(4)} reds=${entry.reds}`);
  }
  if (environment.reasons.length) {
    out("  environment lane (checks this environment cannot run; still compared, never excluded):");
    for (const reason of environment.reasons) out(`    ${reason}`);
  }
  for (const [name, note] of Object.entries(environment.knownReds)) {
    out(`  known red, not environmental — ${name}`);
    out(`    ${note}`);
  }
}

if (failures.length) {
  note("");
  note(`RATCHET FAILED — ${failures.length} finding(s) against the frozen baseline`);
  note("-".repeat(78));
  for (const finding of failures) {
    note(`  ${finding.lane}${finding.group ? `/${finding.group}` : ""}: ${finding.detail}`);
  }
  note("");
  note("If (and only if) the movement is intended and understood, re-freeze with a written reason:");
  note('  node scripts/verify-harness.js --update --reason="…"');
}

if (warnings.length) {
  note("");
  for (const warning of warnings) note(`warning: ${warning}`);
}

if (environmentNotes.length) {
  note("");
  for (const entry of environmentNotes) note(`environment lane (reported, not excluded): ${entry}`);
}
for (const reason of environment.reasons) note(`environment lane reason: ${reason}`);
for (const [name, why] of Object.entries(environment.knownReds)) {
  note(`known red (not environmental): ${name} — ${why}`);
}

const verdict = {
  ok: failures.length === 0,
  findings: failures,
  warnings,
  environmentNotes,
  lanes: results,
  environment: { reasons: environment.reasons, smoke: environment.smoke, groups: environment.groups, knownReds: environment.knownReds },
  baseline: fs.existsSync(BASELINE_PATH) ? path.relative(ROOT, BASELINE_PATH) : null,
  ms: Date.now() - started,
};

note("");
note(
  failures.length === 0
    ? `verify-harness: OK — census, ${ran.groups ? Object.keys(results.groups).length : 0} group(s) and the suite match the frozen baseline (${verdict.ms}ms)`
    : `verify-harness: FAILED (${failures.length} finding(s), ${verdict.ms}ms)`,
);

if (wantsJson || reportPath) {
  const text = `${JSON.stringify(verdict, null, 2)}\n`;
  if (reportPath) {
    try {
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, text, "utf8");
    } catch (error) {
      process.stderr.write(`could not write ${reportPath}: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(2);
    }
  }
  if (wantsJson) process.stdout.write(text);
}

process.exit(failures.length ? 1 : 0);
