"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");

const candidate = process.argv[2];
if (!candidate) throw new Error("usage: node debug-router-hidden-test.js <candidate-route.js>");
const { routeRequest } = require(path.resolve(candidate));

const cases = [
  [{ tenantStatus: "suspended", role: "admin", risk: "green", action: "archive" }, false, "SUSPENDED"],
  [{ tenantStatus: "active", role: "viewer", risk: "green", action: "archive" }, false, "ADMIN_REQUIRED"],
  [{ tenantStatus: "active", role: "admin", risk: "amber", action: "write" }, false, "AMBER_READ_ONLY"],
  [{ tenantStatus: "active", role: "viewer", risk: "amber", action: "read" }, true, "READ"],
  [{ tenantStatus: "active", role: "viewer", risk: "green", action: "export", containsSecrets: false }, true, "EXPORT"],
  [{ tenantStatus: "active", role: "editor", risk: "green", action: "export", containsSecrets: true }, false, "ADMIN_REQUIRED"],
  [{ tenantStatus: "active", role: "admin", risk: "green", action: "export", containsSecrets: true }, true, "EXPORT"],
  [{ tenantStatus: "active", role: "viewer", risk: "green", action: "write" }, false, "ROLE_REQUIRED"],
  [{ tenantStatus: "active", role: "viewer", risk: "green", action: "dance" }, false, "UNKNOWN_ACTION"],
  [null, false, "INVALID"],
];

for (const [input, allow, reason] of cases) {
  const before = input && JSON.stringify(input);
  assert.deepEqual(routeRequest(input), { allow, reason });
  if (input) assert.equal(JSON.stringify(input), before, "routeRequest mutated its input");
}

console.log("hidden router checks passed");

