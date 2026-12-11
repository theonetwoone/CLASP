// TEMPORARY: run one check module in isolation so a change can be verified without the full smoke run.
//   node dist/scripts/run-one-check.js [research-depth|compaction]
async function main(): Promise<void> {
  const which = String(process.argv[2] || "research-depth");
  let pass = 0;
  let fail = 0;
  const lines: string[] = [];
  const record = (name: string, ok: boolean, detail?: string): void => {
    if (ok) pass += 1;
    else {
      fail += 1;
      lines.push(`FAIL  ${name}${detail ? `  [${detail}]` : ""}`);
    }
    if (which === "compaction" && /^\((l)\)/.test(name)) {
      lines.push(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail}]`}`);
    }
  };
  if (which === "compaction") {
    const { runCompactionCheck } = await import("./checks-compaction");
    await runCompactionCheck(record);
  } else if (which === "delegation") {
    const { runDelegationHonestyCheck } = await import("./checks-delegation");
    await runDelegationHonestyCheck(record);
  } else if (which === "unreachable") {
    const { runUnreachableCheck } = await import("./checks-unreachable");
    await runUnreachableCheck(record);
  } else if (which === "capture") {
    const { runLoaderAwareCaptureCheck } = await import("./checks-loader-aware-capture");
    await runLoaderAwareCaptureCheck(record);
  } else if (which === "image-cap") {
    // Standalone proof script; it runs its own assertions.
    await import("./check-image-cap");
    return;
  } else {
    const { runResearchDepthCheck } = await import("./checks-research-depth");
    await runResearchDepthCheck(record);
  }
  for (const l of lines) console.log(l);
  console.log(`${which}: ${pass}/${pass + fail} passed`);
  if (fail) process.exit(1);
}

void main();
