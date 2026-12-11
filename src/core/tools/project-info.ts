// project_info — compact diagnostics for multi-file projects (stack signals,
// git presence, scripts). Read-only; no shell execution beyond probing files.

import * as fs from "fs";
import * as path from "path";
import {
  excludedTopLevelEntries,
  existingClaspStoreRoutes,
  renderExclusionRoute,
} from "../workspace/path-policy";
import { Registry, ToolResult } from "./registry";
import { listSecretFiles, maskSecret, secretFileKeys } from "../security/secrets";

function exists(root: string, rel: string): boolean {
  return fs.existsSync(path.join(root, rel));
}

function readJson(root: string, rel: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, rel), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function registerProjectInfoTool(registry: Registry): void {
  registry.register({
    name: "project_info",
    description:
      "Summarize the project root: detected stack markers (package.json, Cargo.toml, go.mod, " +
      "pyproject, etc.), git presence, key npm/cargo scripts, and the routing map — which subtrees " +
      "ordinary discovery skips and which tool actually reaches each one. Use before deep debugging " +
      "or whenever a path lookup failed. Read-only.",
    parameters: { type: "object", properties: {} },
    handler: async (_args, ctx): Promise<ToolResult> => {
      const root = ctx.root;
      const markers: string[] = [];
      for (const m of [
        "package.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "package-lock.json",
        "Cargo.toml",
        "go.mod",
        "pyproject.toml",
        "requirements.txt",
        "Pipfile",
        "Gemfile",
        "composer.json",
        "Makefile",
        "Dockerfile",
        "tsconfig.json",
        ".git",
      ]) {
        if (exists(root, m)) markers.push(m);
      }

      const lines: string[] = [
        `root: ${root}`,
        `markers: ${markers.length ? markers.join(", ") : "(none detected)"}`,
      ];

      const pkg = readJson(root, "package.json");
      if (pkg) {
        lines.push(`name: ${String(pkg.name ?? "(unnamed)")}`);
        lines.push(`private: ${pkg.private === true}`);
        const scripts = (pkg.scripts ?? {}) as Record<string, string>;
        const keys = Object.keys(scripts).slice(0, 24);
        if (keys.length) {
          lines.push("npm scripts:");
          for (const k of keys) lines.push(`  - ${k}`);
        }
      }

      /**
       * SECRETS: what is protected, and what the model may USE without seeing.
       *
       * The file tools refuse these paths outright. This section is the sanctioned
       * visibility instead of a dead end: it names the protected files, and it names
       * the environment KEYS they define with masked previews — never the values. The
       * harness already holds the real values (they load through the configuration
       * path), so a task that needs a key references the environment; nothing here
       * reveals it. Names-only is what keeps a refusal from becoming a dead end, which
       * is the failure this codebase has paid for repeatedly.
       */
      const secretFiles = listSecretFiles(root);
      if (secretFiles.length) {
        lines.push("protected secret files (never read into model context):");
        for (const file of secretFiles) lines.push(`  - ${file.path}`);
        const keys = secretFileKeys(root);
        if (keys.length) {
          lines.push("environment keys defined by those files (values hidden):");
          for (const entry of keys.slice(0, 32)) {
            const present = Object.prototype.hasOwnProperty.call(process.env, entry.name);
            lines.push(`  - ${entry.name} = ${present ? maskSecret(process.env[entry.name] || "") : "(not set in this process)"}`);
          }
          lines.push(
            "These values are USABLE as they are: reference the environment variable (or the configured " +
              "provider setting) instead of reading a value. Reading the files is refused and no value is ever " +
              "placed in the model context.",
          );
        }
      }

      if (exists(root, "Cargo.toml")) {
        try {
          const cargo = fs.readFileSync(path.join(root, "Cargo.toml"), "utf8");
          const name = cargo.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
          if (name) lines.push(`cargo package: ${name}`);
        } catch {
          /* ignore */
        }
      }

      if (exists(root, "go.mod")) {
        try {
          const mod = fs.readFileSync(path.join(root, "go.mod"), "utf8");
          const first = mod.split(/\r?\n/).find((l) => l.startsWith("module "));
          if (first) lines.push(first.trim());
        } catch {
          /* ignore */
        }
      }

      // Routing: what discovery skips here, and what reaches it instead. Derived
      // from the same policy that enforces the skip, so it cannot drift into a
      // hand-maintained wish list. Facts about this workdir only.
      const exclusions = excludedTopLevelEntries(root);
      if (exclusions.length) {
        lines.push("", "out-of-scope for discovery here (project source is unaffected):");
        for (const item of exclusions) {
          lines.push(`  - ${item.rel} — ${renderExclusionRoute(item.route)}`);
        }
      }
      const claspRoutes = existingClaspStoreRoutes(root);
      if (claspRoutes.length) {
        lines.push("", "inside .clasp, addressed by tool rather than by reading the store:");
        for (const row of claspRoutes) lines.push(`  - ${row.rel} — ${row.tool}`);
      }

      return {
        ok: true,
        output: lines.join("\n"),
        data: {
          markers,
          exclusions: exclusions.map((item) => ({
            path: item.rel,
            exclusion: item.route.exclusion,
            reason: item.route.reason,
            tools: [...item.route.tools],
          })),
          claspStoreRoutes: claspRoutes,
        },
      };
    },
    toolsets: ["core", "fs"],
    tier: "read",
  });
}
