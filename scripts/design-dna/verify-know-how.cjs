/**
 * VERIFY-KNOW-HOW — the design-craft entry must be schema-valid and visible to the shipped pack loader.
 *
 * Uses the app's own compiled module (dist/core/context/know-how-pack.js), so this checks the real
 * contract: the validator accepts the entry, and the loaded pack lists it for every run.
 */
const path = require("path");
const fs = require("fs");

const ROOT = path.resolve(__dirname, "..", "..");
const modPath = ["core/context/know-how-pack.js", "core/context/know-how.js"]
  .map((c) => path.join(ROOT, "dist", c))
  .find((p) => fs.existsSync(p));
if (!modPath) {
  console.log("SKIP: not built — run npx tsc first");
  process.exit(0);
}
const mod = require(modPath);
const file = path.join(ROOT, "assets/know-how/design-dna-before-designing.json");
const pack = JSON.parse(fs.readFileSync(file, "utf8"));

let problems = 0;
console.log(`entry: ${pack.entries[0].id}`);

// The pack loader validates links against the WHOLE pack's id universe, so a
// link that names a non-existent entry rejects the entire file. Validating in
// isolation skips that check — which is how this entry was reported ACCEPTED
// for days while never being served. Pass the same universe the loader uses.
const knowHowDir = path.join(ROOT, "assets", "know-how");
let knownIds = [];
try {
  knownIds = fs
    .readdirSync(knowHowDir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return (JSON.parse(fs.readFileSync(path.join(knowHowDir, f), "utf8")).entries || []).map((e) => e.id);
      } catch {
        return [];
      }
    })
    .filter(Boolean);
} catch {
  /* fall through: no knownIds means the check is skipped, and we say so below */
}

if (typeof mod.validateKnowHowEntries === "function") {
  const res = mod.validateKnowHowEntries(pack.entries, { knownIds });
  const ok = res === true || (res && (res.ok === true || (Array.isArray(res) && res.length === 0)));
  const text = JSON.stringify(res) ?? String(res);
  console.log(`validateKnowHowEntries: ${ok ? "ACCEPTED" : "REJECTED"} — ${String(text).slice(0, 500)}`);
  if (!knownIds.length) console.log("  ! no knownIds gathered — the cross-file link check was skipped");
  if (!ok) problems += 1;
} else {
  console.log("validateKnowHowEntries: not exported");
  problems += 1;
}

// The loader's own rejection list is the ground truth: it is what actually
// decides whether the entry is served.
if (typeof mod.loadKnowHowPack === "function") {
  const loaded = mod.loadKnowHowPack({ projectRoot: ROOT });
  if (loaded.rejected && loaded.rejected.length) {
    console.log(`loadKnowHowPack rejected ${loaded.rejected.length}:`);
    for (const r of loaded.rejected) console.log(`  ${r.id || r.ref} → ${(r.reasons || []).join(", ")}`);
    problems += 1;
  }
  for (const w of loaded.warnings || []) console.log(`  warning: ${w}`);
}

if (typeof mod.listKnowHowEntries === "function") {
  const listed = mod.listKnowHowEntries(ROOT);
  const ids = (Array.isArray(listed) ? listed : []).map((e) => (typeof e === "string" ? e : e && (e.id || e.title)));
  const present = ids.some((id) => String(id).includes("design-dna"));
  console.log(`listKnowHowEntries: ${ids.length} entries, contains the design entry: ${present ? "YES" : "NO"}`);
  if (!present) problems += 1;
} else {
  console.log("listKnowHowEntries: not exported");
  problems += 1;
}

console.log(problems ? `\n${problems} problem(s)` : "\npack entry validated and listed — it is served without the model choosing it");
process.exit(problems ? 1 : 0);
