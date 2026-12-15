# SKILL: document-production
description: Documents, slides and print

## When
Use for requested documents, decks, reports or printable files. Preserve the source and user edits unless an in-place change is requested. Let the audience, brief and existing work guide the form.

## Procedure
1. Establish what the reader needs to understand or decide. Inspect the source, required content, medium, page or slide dimensions and editable elements. Track figures, units and sources through revisions.
2. Choose a production path that supports those requirements. For a structured report, open the reports capability via `capability_open`, consult `report_schema` and use `present_report` with a workspace path ending in .report.html. Use `report_export` for saved reports. For bespoke layouts or existing Office files, use a compatible installed writer via permitted `run_command` or an enabled, approved desktop application. Check the actual capabilities first.
3. Build the reading sequence around the material. Keep headings with their content, label chart axes and units, preserve image proportions, and break dense tables at meaningful boundaries with repeated headers. For slides, check legibility from the intended viewing distance. For print, account for trim, margins and any required bleed.
4. Reopen the final file. Reconcile text, values, page order, links and required editable objects against the source. Inspect rendered pages or slides at output size for clipping, font substitution, broken wraps, missing glyphs and contrast. Use `inspect_artifact` for supported PDFs or page images. Correct the source, re-export and recheck affected pages and subsequent flow.

## Limits
`report_validate` checks native report receipts. Office exports can contain rasterized visuals. Confirm editability separately. Identify the delivered files, scenario values and any unverified rendering or print requirements.
