# Instatic integration (optional)

Opt-in CMS target for CLASP. **Off by default.** Enable in SETUP → INSTATIC.

## What this does

- Installs [Instatic](https://github.com/CoreBunch/Instatic) only from a pinned,
  checksummed component under `CLASP_HOME/integrations/instatic/<version>`
- Keeps Bun and package dependencies inside that immutable managed component;
  the project receives no runtime or `node_modules`
- Starts/stops the managed service through the shared lease/lifecycle manager
- Opens the admin URL
- Agent tools only register when enabled — plain HTML delivery still works

## Remove completely

1. SETUP → INSTATIC → disable (or delete `instatic` from config)
2. Delete this folder: `src/core/integrations/instatic/`
3. Remove wire points (search `integrations/instatic` or `INSTATIC`):
   - `src/core/config.ts` — `instatic?: InstaticConfig`
   - `src/main/engine-session.ts` — register + RPC methods
   - `src/main/engine-host.ts` — RPC cases
   - `src/renderer/screens.js` — SETUP panel
   - `src/core/agent/loop.ts` — constraint inject
   - `src/core/tools/policy.ts` — tool tier map entries
4. Uninstall the managed component from Tools / Models settings
5. `npm run build`

No other core systems depend on this module.
