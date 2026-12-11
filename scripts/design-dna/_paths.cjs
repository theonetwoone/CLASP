/**
 * PATH RESOLUTION for the design-DNA tools.
 *
 * These scripts ship with CLASP but operate on WHATEVER PROJECT a run is working in. So:
 *   TOOLS   — where the shipped data lives (venues.json, sites.json): beside these scripts.
 *   PROJECT — the project being worked on: CLASP_PROJECT_ROOT when the app sets it, else the cwd.
 *   OUTROOT — where results go: <project>/.clasp/design-dna/ — inside the project, never the app.
 *
 * The bug this fixes: the tools previously wrote to their own repo root, so running them from a
 * different project either failed or scattered results into the app's source tree.
 */
const path = require("path");

const TOOLS = __dirname;
const PROJECT = path.resolve(process.env.CLASP_PROJECT_ROOT || process.cwd());
const OUTROOT = path.join(PROJECT, ".clasp", "design-dna");

/** Resolve a user-supplied path against the project, not the tools. */
const inProject = (p) => (path.isAbsolute(p) ? p : path.join(PROJECT, p));

/** The CLASP app root, for the diagnostics that read `dist/`. */
const APP_ROOT = process.env.CLASP_APP_ROOT || path.resolve(TOOLS, "..", "..");

module.exports = { TOOLS, PROJECT, OUTROOT, APP_ROOT, inProject };
