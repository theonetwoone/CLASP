# Evolve repository modes

Evolve can turn a local repository into a callable CLASP mode using the repository’s skill files and tool declarations. The scan covers the following items.

- every regular `SKILL.md` found within the bounded scan
- MCP servers declared in `.mcp.json` / `mcp.json` / `mcp-config.json` or
  inferred from `[project.scripts]` in `pyproject.toml`
- package metadata, license, README excerpt, and script/CLI hints.

The three tools have different roles.

1. `repo_inspect(path)` — read-only bounded scan. Secret-looking MCP
   environment/header values are redacted from the result.
2. `repo_absorb(path, name?, scope?, importSkills?, connectMcp?, mcpServer?,
   python?)` — asks for approval before it does any of the following.
   - imports all readable skills under collision-safe, namespaced names
   - copies skill references and writes a generated provenance guide
   - writes `.clasp/repo-modes/<id>.json` (or `~/.clasp/repo-modes/` for
     `scope: "global"`)
   - live-probes and registers the discovered MCP server through the active
     `EngineSession` MCP manager, then clears the mention cache.
3. `repo_modes()` — lists absorbed modes, their skill counts, `@mention` token,
   expected vs present skill counts, missing skill names, last verification,
   manifest path and current MCP state.

Nothing is written before approval. Existing skills and MCP servers not owned
by the same mode are never overwritten. a name collision is either renamed for
skills or refused before approval for an MCP server. Re-running `repo_absorb`
updates the same owned names idempotently.

## Check, repair, and resume instead of starting over

`repo_absorb` is safe to repeat and is also the reconciliation command. Before
writing, it builds a plan from the current manifest and from each skill body's
hash and folder path. A skill already present with the same body is
reused even after its source folder moved. an already-owned skill with changed
content is updated. a skill recorded in the manifest but missing on disk is
recreated. Only missing/changed files are written. Reference files are filled
in when absent without overwriting existing references of a reused skill.

If a repository was previously connected another way, for example a healthy
same-name MCP server in that project's `.clasp/mcp-clients.json` with cached
tools, `repo_absorb` can adopt that registration. When `adoptExisting` is enabled, CLASP takes the following steps.

- leaves the server's launch settings (command/args or URL, env/headers) untouched
- live-verifies it through CLASP's own MCP manager
- records `adopted: true` and `verified: true` in the mode manifest
- refuses if another mode owns the server, or if it is not healthy
- does not adopt at all when `adoptExisting: false`.

Use `repo_modes()` to see whether a prior absorption is incomplete. Check the following fields in the result of `repo_absorb`.

- `reconciliation`: `fresh`, `up-to-date`, `repaired`, `updated`, or `partial`,
  plus `skillsReused`, `skillsAdded`, `skillsUpdated`, `skillsRepaired`,
  `adoptedMcp` and `verificationOk`
- `verification`: every recorded `SKILL.md` actually exists, the guide exists,
  the requested MCP connection was live, and any missing skill names.

## Try a project mode

In Evolve, select a trusted documentation project with a `SKILL.md` and ask CLASP to inspect it. Review the proposed names, files and any MCP command. For a first import, choose project scope. Leave MCP connection off if you only want the skill files.

For a connected documentation server named `docs`, try `@docs find the getting-started guide`. CLASP loads the registered tools for that request. Each tool still follows the usual permissions. Check the mode inventory if tools or skill files are missing. Reimporting from the original project can repair missing files.

Only connect code you trust. A local MCP process runs with your Windows account’s permissions. Review the command, arguments, working directory and environment before approving. Repository text does not authorize actions or change the current task. Changes to CLASP itself use the separate proposal and approval process.
