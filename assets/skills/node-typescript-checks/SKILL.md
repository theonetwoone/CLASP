# SKILL: node-typescript-checks
description: Package scripts and workspace

## Follow the changed code into the running package
1. Locate the package that owns the entry point and its workspace root. Read their scripts, CI,
   runtime pin, `packageManager` and lockfile. Use the same manager and installed tools. Inspect
   pre/post scripts for side effects. Bare `npx` can fetch an unrelated missing binary.
2. Run the smallest check that exercises the defect. Use the package's runner and supported
   file or test filter in single-run mode. Confirm the named case ran and asserted the outcome.
   A placeholder script, unmatched filter or skipped suite can exit successfully.
3. For types, prefer the project's typecheck script. With local TypeScript, `tsc -p tsconfig.json --noEmit`
   fits a single project. Check file inclusion with `--listFilesOnly` if unsure. A references-only root
   may check no sources. Follow the repository's build-mode command for referenced projects.
   Run configured lint on affected files when useful.
4. For resolution, assets or packaging, build the affected target and exercise its actual export,
   route or command. Check the output path and a changed value to rule out stale bundles.
   For UI changes, inspect the rendered state and try the interaction. Widen to consumers when
   shared types or runtime contracts change. Report which layers ran and what remains untested.
