// Shared path helpers. Global CLASP state lives under ~/.clasp; CLASP_HOME
// overrides the base dir so tests and smokes stay hermetic.

import * as os from "os";
import * as path from "path";

/** Base dir for global CLASP state (skills, model profiles, config). */
export function claspHome(): string {
  return process.env.CLASP_HOME ?? path.join(os.homedir(), ".clasp");
}
