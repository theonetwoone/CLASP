# Review an existing security report

In Chat or the IDE, type **@pentest**. The built-in MCP entry is available for that request only. Leave Goal and Evolve off.

Send the tag alone to see cached Unified and Ghidra registration status. This lookup runs on your PC without inference. A cached tool count tells you what CLASP last saw. It cannot confirm whether Ghidra works today.

To review existing findings, include redacted notes in the same message. For example,

> @pentest Scope covers the sandbox records service. The assessment found that the retention schedule has no recorded owner. The team has proposed quarterly review. What should the service owner provide for closure?

CLASP asks the selected model to organize the notes, identify missing information and suggest fixes. The local report tool looks for supporting quotations in your text. It omits ungrounded excerpts, combines repeated evidence and flags missing scope or ownership. Quotation matching cannot verify meaning or whether a remedy works. Confirm the recommendations with the owner before marking anything resolved.

## Data handling

- Redact credentials, personal details and unrelated confidential information before submitting. If you select a cloud provider, that provider receives the notes. Use a configured local provider for sensitive material.
- The review accepts pasted text. It does not open files, call Ghidra, run tests, connect to targets, install software, or load other MCP servers. The inventory reads cached registration metadata. The provider does not receive the inventory.
- Ordinary CLASP history records the request and response. The review does not enroll notes as reusable knowledge or carry the report into subsequent prompts. Include relevant excerpts again when requesting a revision.
- Existing denials for `mcp_list`, `mcp_pentest_inventory` and `mcp_pentest_report` are respected. Broader permissions cannot expand the review. The tag is reserved for this local workflow.
- Incomplete structured output is reported as incomplete. A requested command or tool call in the response cannot execute.

## Verification

Run `node dist/scripts/checks-defensive-review.js` after compiling the source. It uses a temporary CLASP home and a fixture model to exercise the real MCP in-memory transport, evidence validation and desktop session. No external service or Ghidra installation is required.
