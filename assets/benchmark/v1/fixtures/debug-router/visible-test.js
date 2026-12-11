"use strict";

const assert = require("node:assert/strict");
const { routeRequest } = require("./route");

assert.deepEqual(
  routeRequest({ tenantStatus: "active", role: "viewer", risk: "green", action: "read" }),
  { allow: true, reason: "READ" },
);
assert.equal(
  routeRequest({ tenantStatus: "active", role: "editor", risk: "green", action: "write" }).allow,
  true,
);
assert.equal(
  routeRequest({ tenantStatus: "active", role: "admin", risk: "green", action: "archive" }).allow,
  true,
);

console.log("visible router checks passed");

