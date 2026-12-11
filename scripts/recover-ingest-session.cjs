// Read-only recovery of one explicitly selected session. Never promotes memory.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const [store, runId, destination] = process.argv.slice(2);
if (!store || !/^[a-zA-Z0-9_-]+$/.test(runId || '') || !destination) {
  throw new Error('Usage: node scripts/recover-ingest-session.cjs <.clasp> <runId> <new-output-directory>');
}
const out = path.resolve(destination);
if (fs.existsSync(out)) throw new Error('Recovery destination already exists; refusing to overwrite');
const run = path.join(path.resolve(store), 'runs', runId);
const events = fs.readFileSync(path.join(store, 'sessions', `${runId}.jsonl`), 'utf8')
  .split(/\r?\n/).filter(Boolean).map(JSON.parse);
const proposals = events.filter(e => e.type === 'tool_call' && e.data?.tool === 'memory_propose');
const entries = fs.readdirSync(path.join(run, 'ingest-notebooks')).filter(f => f.endsWith('.json'))
  .map(file => ({ file, bytes: fs.readFileSync(path.join(run, 'ingest-notebooks', file)) }));
fs.mkdirSync(path.join(out, 'notebooks'), { recursive: true });
const manifest = { schemaVersion: 1, runId, sourceStore: path.resolve(store), recoveredAt: new Date().toISOString(),
  status: 'research-only-unvalidated', executedProposalCalls: proposals.length, notebooks: [] };
const report = ['# Recovered ingest research', '',
  'These are preserved source observations, not approved or reconstruction-validated capsules. No active memory was changed.', '',
  'The failed malformed tool call was not persisted as an executable proposal. Its missing arguments cannot be recovered from the error message.', '',
  'Legacy finalization with expectedChunks=0 does not prove full source coverage. Re-audit the source slices and reconstruct any drafted capsules before approval.', ''];
for (const { file, bytes } of entries) {
  const n = JSON.parse(bytes.toString('utf8'));
  fs.writeFileSync(path.join(out, 'notebooks', file), bytes);
  const observations = n.passes.flatMap(p => p.observations || []);
  manifest.notebooks.push({ source: n.sourceLabel, file: `notebooks/${file}`, sourceHash: n.sourceHash,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'), observations: observations.length,
    legacyFinalized: !!n.finalizedAt, expectedChunks: n.expectedChunks, validation: 'not-reconstruction-tested' });
  report.push(`## ${n.sourceLabel}`, '', `Source hash: ${n.sourceHash}`, '',
    ...(observations.flatMap(o => [`### ${o.kind}`, '', o.statement, '',
      ...(o.exactSnippet ? ['````text', o.exactSnippet, '````', ''] : []),
      `Source references: ${(o.sourceRefs || []).join(', ') || '(not recorded)'}`, ''])),
    '### Saved source synthesis', '', n.synthesis || n.workingSynthesis || '(none)', '');
}
// Preserve acquisition evidence and source maps, but no settings, credentials or unrelated history.
for (const name of ['ingest-source-maps.json', 'ingest-sources', 'ingest-browser']) {
  const source = path.join(run, name);
  if (fs.existsSync(source)) fs.cpSync(source, path.join(out, name), { recursive: true, errorOnExist: true, force: false });
}
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(out, 'RECOVERED-RESEARCH.md'), report.join('\n'));
console.log(JSON.stringify({ output: out, notebooks: entries.length,
  observations: manifest.notebooks.reduce((n, x) => n + x.observations, 0), executedProposalCalls: proposals.length }));
