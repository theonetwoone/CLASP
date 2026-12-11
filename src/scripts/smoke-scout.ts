// Smoke: scout fit path, tool presence, env dialect, status event shape.
import { chooseScoutModeForTest } from "../core/integrations/llamacpp/scout-runtime";
import { renderFrameworkMap } from "../core/context/framework-map";
import { probeEnvironment } from "../core/context/environment";
import { Registry } from "../core/tools/registry";
import { registerScoutTools } from "../core/tools/scout";
import {
  parseHandToMainArgs,
  registerHandToMainTool,
} from "../core/tools/hand-to-main";
import { annotateEvent } from "../core/events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
const checks: Check[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function main(): void {
  check(
    "fit dual when free VRAM covers scout+reserve",
    chooseScoutModeForTest({
      enabled: true,
      scoutPathOk: true,
      freeVramGb: 8,
      scoutSizeGb: 1.2,
      reserveGb: 1.25,
    }) === "dual",
  );
  check(
    "fit swap when free VRAM too small",
    chooseScoutModeForTest({
      enabled: true,
      scoutPathOk: true,
      freeVramGb: 1.0,
      scoutSizeGb: 2.0,
      reserveGb: 1.25,
    }) === "swap",
  );
  check(
    "fit swap when free VRAM unknown",
    chooseScoutModeForTest({
      enabled: true,
      scoutPathOk: true,
      freeVramGb: null,
      scoutSizeGb: 0.5,
    }) === "swap",
  );
  check(
    "fit off when scout disabled",
    chooseScoutModeForTest({
      enabled: false,
      scoutPathOk: true,
      freeVramGb: 20,
      scoutSizeGb: 0.5,
    }) === "off",
  );
  check(
    "fit off when path missing",
    chooseScoutModeForTest({
      enabled: true,
      scoutPathOk: false,
      freeVramGb: 20,
      scoutSizeGb: 0.5,
    }) === "off",
  );

  const offReg = new Registry();
  check("tool absent before register", !offReg.get("scout_recon"));
  registerScoutTools(offReg);
  check("tool present after register", !!offReg.get("scout_recon"));

  const fw = renderFrameworkMap();
  check("framework documents scout_recon", /scout_recon/i.test(fw));
  check(
    "framework browse_page primary look-at",
    /browser|browse_page/i.test(fw) &&
      /open_preview/i.test(fw) &&
      /inspect_artifact/i.test(fw),
  );
  check(
    "framework FRONT handoff",
    /FRONT/i.test(fw) && /hand_to_main/i.test(fw),
  );

  const handReg = new Registry();
  registerHandToMainTool(handReg, () => undefined);
  check("hand_to_main registered", !!handReg.get("hand_to_main"));
  const parsed = parseHandToMainArgs({
    enhancedTask: "build the auth module with the paths found",
    findings: ["src/auth.ts exports login"],
    reason: "needs heavier delivery",
  });
  check("hand_to_main parse ok", !!parsed.bag && !!parsed.bag.enhancedTask);
  check("hand_to_main rejects empty", !!parseHandToMainArgs({}).error);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-scout-env-"));
  const env = probeEnvironment(root);
  const dialectOk =
    process.platform === "win32"
      ? /cmd\.exe \/c/i.test(env) && /NOT PowerShell/i.test(env)
      : /sh -c/i.test(env);
  check("ENVIRONMENT shell dialect", dialectOk, env.split("\n").find((l) => /Shell dialect/i.test(l)));

  const ev = annotateEvent("status", {
    scout: true,
    phase: "start",
    message: "main waiting · scout searching",
    mascotHint: "inspecting",
  });
  check("scout status event shape", ev.type === "status" && ev.data.scout === true);
  check("scout status phase", ev.data.phase === "start");
  check(
    "scout mascot inspecting",
    ev.mascotActivity === "inspecting",
    String(ev.mascotActivity),
  );

  const handoff = annotateEvent("status", {
    scout: true,
    phase: "handoff",
    message: "scout → main · 3 finding line(s)",
    mascotHint: "inspecting",
  });
  check(
    "scout handoff message",
    /scout → main/i.test(String(handoff.data.message || "")),
  );

  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ok */
  }

  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    console.error(`\n${failed.length} scout smoke failure(s)`);
    process.exit(1);
  }
  console.log(`\nAll ${checks.length} scout smoke checks passed.`);
}

main();
