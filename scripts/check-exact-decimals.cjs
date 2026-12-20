const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const source = fs.readFileSync(path.join(__dirname, "../src/core/memory/exact.ts"), "utf8");
const out = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const api = {};
new Function("require", "exports", out.outputText)(require, api);
for (const value of ["min(1, 0.8/max(L,R))", "0.5/x", "a / 2.25", "x=1.5 / y"]) {
  const atoms = api.sanitizeExactAtomsForStore(api.normalizeExactAtoms([{kind:"formula", value}]));
  assert.equal(atoms[0]?.value, value);
  assert.equal(atoms[0].checksum, api.checksumAtom(value));
}
for (const value of ["./v2.0/input.pdf", "dir(1)/data.001", "C:\\a\\b.md", "sub/file.pdf", "/home/me/v1.0", "file:///tmp/x", "../file.001"]) {
  assert.equal(api.isLocalFileLocator(value), true, value);
}
console.log("Decimal formula round trips and path exclusions passed");
