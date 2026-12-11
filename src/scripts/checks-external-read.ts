/**
 * Explicit external read authority for reverse-engineering targets.
 *
 * The measured failure: a local model was asked to reverse engineer an installed
 * app outside the project root. list_files/inspect_artifact refused the path,
 * it opened a nonexistent "browser" capability, wrote notes, and checkpointed.
 *
 * User-named paths now grant READ-ONLY external access; mutations stay rooted.
 *
 * Run: node dist/scripts/checks-external-read.js
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  explicitExternalReadRoots,
  pathAllowedExternal,
} from "../core/workspace/external-authority";
import { listExternalFiles, resolveReadWithin } from "../core/tools/fs";

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-external-read-"));
const root = path.join(tmp, "project");
const external = path.join(tmp, "Vector Magic");
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(external, { recursive: true });
const exe = path.join(external, "VectorMagic.exe");
const readme = path.join(external, "README.txt");
const secret = path.join(external, ".env");
fs.writeFileSync(exe, "MZ fake pe");
fs.writeFileSync(readme, "hello");
fs.writeFileSync(secret, "TOKEN=do-not-read");

try {
  // ---- extraction ---------------------------------------------------------
  const task = `please reverse engineer ${external}`;
  const roots = explicitExternalReadRoots(task, root);
  check("unquoted external path at end of task is granted", roots.length === 1 && roots[0].toLowerCase() === path.resolve(external).toLowerCase(), JSON.stringify(roots));
  const quoted = explicitExternalReadRoots(`reverse engineer ${JSON.stringify(external)} and report`, root);
  check("quoted external path followed by prose is granted", quoted.length === 1 && quoted[0].toLowerCase() === path.resolve(external).toLowerCase(), JSON.stringify(quoted));
  check("project-internal absolute path is not an external grant", explicitExternalReadRoots(`inspect ${path.join(root, "src")}`, root).length === 0);
  check("relative path is not an external grant", explicitExternalReadRoots("inspect src/app.ts", root).length === 0);
  check("nonexistent path is not a grant", explicitExternalReadRoots("reverse engineer C:\\Windows\\System32\\definitely-not-here-xyz.exe", root).length === 0);
  check("unquoted path followed by prose does not over-grant a parent", explicitExternalReadRoots(`reverse engineer ${external} please`, root).length === 0);

  // ---- resolution ---------------------------------------------------------
  let refused = false;
  try { resolveReadWithin(root, exe); } catch { refused = true; }
  check("external read is refused without a user-named grant", refused);
  check("external file resolves with the grant", resolveReadWithin(root, exe, roots) === path.resolve(exe));
  check("external directory child resolves with the grant", resolveReadWithin(root, path.join(external, "sub", "x.txt"), roots) === path.resolve(external, "sub", "x.txt"));
  check("relative workspace path still resolves", resolveReadWithin(root, "src/app.ts", roots) === path.join(root, "src", "app.ts"));
  let secretRefused = false;
  try { resolveReadWithin(root, secret, roots); } catch (error) { secretRefused = /secret file/i.test(String((error as Error).message)); }
  check("secret files remain refused even under an external grant", secretRefused);
  let otherRefused = false;
  try { resolveReadWithin(root, path.join(tmp, "other", "x.txt"), roots); } catch { otherRefused = true; }
  check("a different external path is still refused", otherRefused);
  check("pathAllowedExternal matches only the granted root", pathAllowedExternal(roots, exe) && !pathAllowedExternal(roots, path.join(tmp, "other")));

  // ---- external listing ---------------------------------------------------
  const listing = listExternalFiles(external, {});
  check("external listing returns absolute executable paths", listing.ok && listing.output.includes(path.resolve(exe)), listing.output.slice(0, 200));
  check("external listing hides secret files", !listing.output.includes(".env"));
  const filtered = listExternalFiles(external, { pattern: "*.exe" });
  check("external listing honors an extension filter", filtered.output.includes(path.resolve(exe)) && !filtered.output.includes(path.resolve(readme)), filtered.output);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
