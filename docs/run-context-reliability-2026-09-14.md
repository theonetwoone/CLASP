# Run context, output and completion fixes

Implemented:

- New attachments are registered beneath the current run, with original-byte hashes and native image evidence references. Normal discovery excludes legacy staging copies without deleting them.
- `evidence_open` reopens originals; `attachment_export` writes an explicitly requested deployable asset without overwriting another file. No broad access to internal stores is granted.
- `run_notes` reads/replaces the notebook in the existing working-set ledger; the current notebook is included through prompt provenance and is not approved memory or system authority.
- Requests describe their resolved output allocation in tokens, provider ceiling and shared reasoning/JSON costs. The final envelope includes this notice and notebook. Whole-file writes remain supported; build output reserves account for artifact size within provider limits.
- DeepSeek malformed-call diagnostics retain stop reason, requested output limit and received argument size. Partial JSON is never executed. Generic parse errors no longer inject capsule instructions into unrelated tasks.
- Configured expectations no longer prescribe corpus-reading counts, post-write phases or mandatory complexity growth.
- Goal evidence retains original-run references. Legacy references are resolved only through explicitly resumed goal checkpoints and matching checksummed bodies. Bare IDs without recoverable evidence remain unverified.
- Completion failures report the actual blocking integrity issue, not an auditor's optional suggestion. Uncited claims no longer receive arbitrary successful tool evidence automatically.

Verification: `npm run build` only; no provider, browser, download, packaging or broad test execution.

Pending user validation:

- Fresh image task uses supplied identity/observations, reopens only for missing detail, and exports an asset when required.
- Notebook survives request compaction without importing unrelated runs.
- A large write receives a complete-file-sized budget and any malformed response reports actual provider termination information.
- Resumed goal evidence resolves to its original run; missing or damaged evidence remains visibly unverified.
- A satisfactory deliverable completes without mandatory benchmark research; meaningful defects still trigger correction.

Limitations: token-to-byte conversion is model-dependent, and exact remaining generation tokens are not observable mid-response. Compilation does not establish runtime or semantic reliability. Existing running app processes do not hot-load these source changes.
