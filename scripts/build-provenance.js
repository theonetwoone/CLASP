// Compilation metadata only: no Git requirement, network or executable probes.
const fs = require("fs"), path = require("path"), crypto = require("crypto"), ts = require("typescript");
const root = path.resolve(__dirname, "..");
const sha = value => crypto.createHash("sha256").update(value).digest("hex");
const files = [];
function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() && ["bin","obj"].includes(entry.name) && dir===path.join(root,"scripts","laptop-fixture")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    // `cjs`/`mjs` matter here: the verification instruments (`prototype/*.cjs`,
    // `scripts/verify-harness.js`'s helpers) are runnable checks too, and until this
    // list included them a change to the harness's own measuring tools left the
    // build's source hash untouched.
    else if (/\.(ts|js|cjs|mjs|css|html|cs)$/.test(entry.name)) files.push(full);
  }
}
for (const dir of ["src/core", "src/main", "src/renderer", "src/scripts", "native", "scripts", "prototype"]) walk(path.join(root, dir));
// The instruments' own data: the frozen baseline, the environment lane and the
// unreachable allow-list are what "green" means here, so their bytes belong in
// provenance next to the code.
for (const relative of [
  "prototype/harness-baseline.json",
  "prototype/harness-environment.json",
  "prototype/unreachable-allow.json",
]) {
  const full = path.join(root, relative);
  if (fs.existsSync(full)) files.push(full);
}
files.push(path.join(root, "package.json"), path.join(root, "package-lock.json"), path.join(root, "tsconfig.json"));
const modules = [], tools = {}, schemas = {}, rpc = {};
for (const file of files.filter(file => fs.existsSync(file)).sort()) {
  const relative = path.relative(root, file).replace(/\\/g, "/"), bytes = fs.readFileSync(file);
  const owner = relative.startsWith("src/") ? relative.split("/").slice(1, relative.startsWith("src/core/") ? 3 : 2).join("/") : relative.split("/")[0];
  const compiled = relative.startsWith("src/") && file.endsWith(".ts") ? relative.replace(/^src\//, "dist/").replace(/\.ts$/, ".js") : relative;
  const compiledFile = path.join(root, compiled);
  modules.push({ path: relative, owner, sha256: sha(bytes), bytes: bytes.length, compiledPath: compiled,
    compiledSha256: fs.existsSync(compiledFile) ? sha(fs.readFileSync(compiledFile)) : null });
  if (!relative.startsWith("src/") || !/\.[jt]s$/.test(relative)) continue;
  const source = ts.createSourceFile(relative, bytes.toString("utf8"), ts.ScriptTarget.Latest, true);
  const fact = node => ({ module: relative, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, sha256: sha(node.getText(source)) });
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "register" && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
      const name = node.arguments[0].properties.find(prop => ts.isPropertyAssignment(prop) && prop.name?.getText(source) === "name");
      if (name && ts.isStringLiteral(name.initializer)) (tools[name.initializer.text] ||= []).push(fact(node));
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text.endsWith("Schema") && node.initializer) schemas[`${relative}:${node.name.text}`] = fact(node.initializer);
    if (relative === "src/main/engine-host.ts" && ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) rpc[node.expression.text] = fact(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
}
let revision = "unavailable";
if (fs.existsSync(path.join(root, ".git"))) {
  try { revision = require("child_process").execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* content hashes remain authoritative */ }
}
const providerModules = modules.filter(item => item.path.replace(/\\/g, "/").startsWith("src/core/providers/"));
const manifest = { schemaVersion: 1, generatedAt: new Date().toISOString(), version: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version,
  revision, sourceHash: sha(JSON.stringify(modules.map(item => [item.path, item.sha256]))),
  providerSourceHash: sha(JSON.stringify(providerModules.map(item => [item.path, item.sha256]))),
  modules, tools, schemas, rpc };
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "build-provenance.json"), JSON.stringify(manifest, null, 2));
console.log(`Build provenance: ${modules.length} actual source hashes; revision ${revision}.`);
