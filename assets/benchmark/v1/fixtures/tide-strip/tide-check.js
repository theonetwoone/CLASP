"use strict";

const fs = require("node:fs");
const assert = require("node:assert/strict");
assert.ok(fs.existsSync("tisat.html"), "tisat.html missing");
const html = fs.readFileSync("tisat.html", "utf8");
for (const token of ["00:20", "0.7", "06:35", "4.2", "12:50", "0.8", "19:05", "4.0"]) {
  assert.ok(html.includes(token), `missing fixture value: ${token}`);
}
assert.ok(/fixture/i.test(html), "fixture-data disclosure missing");
assert.ok(!/api[ -]?key|webgl|live sensor|live data|real[- ]time/i.test(html), "forbidden fake-live/dashboard token present");
assert.ok(!/<script[^>]+src=|<link[^>]+href=["']https?:|<img[^>]+src=["']https?:/i.test(html), "external asset present");
console.log("tide deterministic checks passed; one-chart/one-sentence/visual restraint still require blinded review");

