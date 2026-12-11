"use strict";

// Intentionally incomplete starter. The fictional business rules are held out
// from the task prompt and are available only through the treatment capsule.
function routeRequest(input) {
  if (!input || typeof input !== "object") return { allow: false, reason: "INVALID" };
  if (input.role === "admin") return { allow: true, reason: "ROLE" };
  if (input.role === "editor" && input.action === "write") {
    return { allow: true, reason: "ROLE" };
  }
  if (input.action === "read") return { allow: true, reason: "READ" };
  return { allow: false, reason: "DENY" };
}

module.exports = { routeRequest };

