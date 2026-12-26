// Exercise the actual renderer state machine with an offline bridge and a tiny DOM.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../src/renderer/updates.js"), "utf8");
const info = { ok:true, available:true, currentVersion:"1.2.3", latestVersion:"1.2.4", sha256:"a".repeat(64),
  releaseUrl:"https://github.com/theonetwoone/CLASP/releases/tag/v1.2.4", assetSize:1024, notes:"<script>example</script>" };
let modal, dirty = true, pending, prepared = false, installs = 0, downloads = 0;
class Element extends EventTarget {
  constructor(tag, attrs, ...kids) {
    super();
    Object.assign(this, {tag, dataset:{}, kids, textContent:typeof kids[0] === "string" ? kids[0] : ""}, attrs);
  }
  click() { if (!this.disabled && !this.hidden) this.dispatchEvent(new Event("click")); }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event("close")); }
  remove() { modal = null; }
}
const document = { body:{append:node=>{ modal = node; }}, querySelector:()=>modal };
const rpc = async (method, params) => {
  switch (method) {
    case "updateProgress": return { ready:prepared, version:info.latestVersion, sha256:info.sha256, bytes:0 };
    case "updateCheck": return info;
    case "updateDownload":
      downloads++;
      assert.deepEqual(params, {version:info.latestVersion,sha256:info.sha256});
      return new Promise(resolve=>{ pending = ready=>{ prepared = ready; resolve({ready}); }; });
    case "updateCancel": pending(false); return true;
    case "updateInstall":
      installs++;
      if (installs === 1) throw Error("Close CLASP Link (PID 456).");
      return {ok:true};
    default: throw Error("Unexpected RPC " + method);
  }
};
const window = { UI:{el:(...args)=>new Element(...args), rpc},
  ClaspIDE:{modules:{editor:{api:{hasUnsavedChanges:()=>dirty}}}} };
new Function("window", "document", source)(window, document);
const flush = () => new Promise(resolve => setImmediate(resolve));
const state = next => assert.equal(modal.dataset.state, next);
const buttons = () => modal.kids[2].kids;
async function click(index) { buttons()[index].click(); await flush(); }
(async()=>{
  const first = window.ClaspUpdates.show(info);
  await flush(); state("offer"); assert.equal(downloads, 0);
  assert.equal(modal.kids[1].kids[2].textContent, info.notes);
  await click(2); state("fetching");
  await click(1); state("offer"); assert.equal(installs, 0);
  await click(2); pending(true); await flush(); state("ready");
  assert.equal(buttons()[2].textContent,"Install & restart");
  assert.match(modal.kids[1].kids[4].textContent,/reopen automatically/);
  await click(2); state("ready"); assert.equal(installs, 0);
  assert.match(modal.kids[1].kids[4].textContent, /unsaved/);
  await click(1); await first; assert.equal(modal, null);
  dirty = false;
  void window.ClaspUpdates.show(info); await flush(); state("ready");
  await click(2); state("ready"); assert.equal(installs, 1);
  assert.match(modal.kids[1].kids[4].textContent,/CLASP Link.*456/);
  assert.equal(buttons()[2].textContent,"Retry install");
  await click(2); state("opening"); assert.equal(installs, 2);
  assert.equal(downloads, 2);
  assert(buttons()[1].disabled && buttons()[2].disabled);
  console.log("PASS update dialog consent, cancel, resume, unsaved edits, retry and handoff");
})().catch(error=>{console.error(error);process.exitCode=1;});
