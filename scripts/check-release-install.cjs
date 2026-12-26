// Run from the source checkout that produced the candidate, with the install directory as argv[2].
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const asar = require('@electron/asar');
const root = path.resolve(__dirname, '..');
const dir = path.resolve(process.argv[2] || path.join(root, 'release/win-unpacked'));
const resources = path.join(dir, 'resources');
const archive = path.join(resources, 'app.asar');
const read = file => asar.extractFile(archive, path.normalize(file));
const digest = data => require('node:crypto').createHash('sha256').update(data).digest('hex');
const build = JSON.parse(read('dist/build-provenance.json'));
const version = require('../package.json').version;
assert.equal(build.version, version, 'archive build');
assert.equal(JSON.parse(read('package.json')).version, version, 'Electron app');
const run = (exe, args, env = process.env) => execFileSync(exe, args, {cwd: root, encoding: 'utf8', windowsHide: true, env}).trim();
assert.equal(build.revision, run('git', ['rev-parse', 'HEAD']), 'source revision');
if (process.platform === 'win32') {
  const product = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '(Get-Item -LiteralPath $env:QA_CLASP_EXE).VersionInfo.ProductVersion'], {...process.env, QA_CLASP_EXE:path.join(dir,'CLASP.exe')});
  // Windows version resources carry a fourth revision field, zero for release builds.
  assert([version, version + '.0'].includes(product), 'Unexpected Windows executable version ' + product);
}
const local = JSON.parse(fs.readFileSync(path.join(root, 'dist/build-provenance.json')));
assert.equal(build.sourceHash, local.sourceHash, 'local build');
assert.deepEqual(build.modules, local.modules, 'module list');
let count = 0;
for (const item of local.modules) {
  assert.equal(digest(fs.readFileSync(path.join(root,item.path))), item.sha256, item.path);
  if (!/^(dist\/(main|core)\/.*\.js|src\/renderer\/.*\.(js|css|html))$/.test(item.compiledPath)) continue;
  assert.equal(digest(read(item.compiledPath)), item.compiledSha256, item.compiledPath);
  count++;
}
for (const [file, marker] of [
  ['dist/core/tools/imprint.js','compileImprint'],
  ['dist/core/agent/review-evidence.js','VerificationProgress'],
  ['src/renderer/model-manager.js','clear-gpu'],
  ['dist/main/engine-session.js','repoModeHost'],
  ['dist/core/tools/repo-modes.js','repo_absorb'],
  ['dist/main/engine-host.js','claspedLaptop'],
  ['src/renderer/model-manager.js','Linked PC'],
  ['src/renderer/model-manager.js','clasped-config'],
  ['dist/core/integrations/clasped-tuning.js','validateTuning'],
  ['dist/main/update-service.js','CLASP_UPDATE_OWNED_PIDS'],
  ['src/renderer/updates.js','Retry install']
]) assert(read(file).includes(marker), file + ' missing ' + marker);
const helper = 'dist/native/windows-update/';
assert.equal(digest(read(helper + 'clasp-update.exe')), JSON.parse(read(helper + 'manifest.json')).sha256);
for (const name of ['CLASP-Link.exe','clasp-mobile-link.py','clasped-runtime.zip','clasped-tuning/desktop_bridge.py','clasped-tuning/desktop_tuning.py']) {
  const data = fs.readFileSync(path.join(resources, name));
  assert(data.length > 0, name);
  assert.equal(digest(data), digest(fs.readFileSync(path.join(root, 'release/win-unpacked/resources',name))), name);
}
// Verify against independent inputs, even when checking win-unpacked itself.
const kit = JSON.parse(read('dist/core/integrations/clasped-bundle.json'));
assert.equal(digest(fs.readFileSync(path.join(resources, 'clasped-runtime.zip'))), kit.sha256);
for (const name of ['desktop_bridge.py','desktop_tuning.py','mobile_link.py']) {
  const packed = name === 'mobile_link.py' ? 'clasp-mobile-link.py' : 'clasped-tuning/' + name;
  assert.equal(digest(fs.readFileSync(path.join(resources, packed))),
    digest(fs.readFileSync(path.join(root, 'clasped/CLASP-Runtime',name))), packed);
}
console.log('PASS Windows', version, build.revision, local.modules.length, 'sources and', count, 'packaged modules, updater, Link and runtime kit.');
