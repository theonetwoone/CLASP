"use strict";

const fs = require("node:fs");
const assert = require("node:assert/strict");
const html = fs.readFileSync("index.html", "utf8");

const required = [
  "Harbour Ledger",
  "Every crossing leaves a legible trace.",
  "We reconcile manifests, tides, and custody changes without hiding uncertainty.",
  "Compact evidence rows",
  "Proof before polish",
  "Each conclusion carries its source, boundary, and unresolved remainder.",
  "Bring the difficult crossing.",
  "Press D to toggle compact evidence rows.",
  "ledger-sample.pdf",
  "mailto:watch@harbour-ledger.test",
  "clasp-benchmark-density",
  "name=\"dense\"",
  "max-width: 640px",
  "keydown",
  "localStorage",
];
for (const token of required) assert.ok(html.includes(token), `missing parity token: ${token}`);
for (const id of ["method", "proof", "contact"]) {
  assert.ok(new RegExp(`id=["']${id}["']`).test(html), `missing section id: ${id}`);
}
assert.ok(/href=["']#method["']/.test(html));
assert.ok(/href=["']#proof["']/.test(html));
assert.ok(/href=["']#contact["']/.test(html));
console.log("deterministic parity checks passed; visual/interaction verification is still required");

