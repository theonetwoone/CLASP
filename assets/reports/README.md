# Native Clasp reports

Open the `reports` capability with `capability_open {"id":"reports"}`. This capability is available to local and hosted models, and is loaded on demand so ordinary coding turns do not carry report schemas.

1. Use `report_schema` for the compact JSON format. `example.report.json` beside this file demonstrates the full presentation surface.
2. Save a report spec with `write_file`, then call `present_report {"specPath":"report.json","path":"reports/overview.report.html","exports":["pdf","docx","xlsx","pptx"]}`. You can also pass a report object directly.
3. The native renderer validates the spec, checks desktop and phone layouts, saves JSON/CSV and requested exports, and opens the interactive HTML in Live. No npm project or provider-specific tool format is required.
4. `report_export` adds a format to an existing report; optional numeric `values` set a scenario while preserving the HTML's arithmetic bindings. Heavy Office libraries load only for requested exports.
5. `report_validate` checks the saved report, data and all final exports. The finish tool repeats this check for native reports produced by the run. Changed, missing or unrendered files cannot be handed over as successfully completed native reports.

The final handover should include the saved `.report.html` and the requested downloads, explaining what is interactive and what is a snapshot. Saved report paths reopen correctly after the app restarts, without depending on an old localhost port. HTML is self-contained; its adjacent export files should be shared alongside it when those downloads are needed.

Final result messages also render native reports directly in the feed. Sliders, charts, filters and downloads stay interactive there, with Expand report and Open in Live controls. Reports load when visible; offscreen views release their browsing context and retain the scenario for restoration. At most two report contexts remain active at a time. Native report links in restored messages also resolve even when their artifact metadata is absent. The host verifies the saved report and exports before embedding it; stale outputs show an explicit inline failure. Frames have no Clasp IPC bridge, Node access or parent-document access.

Accepted finishes append links to the actual native report files and clarify snapshot semantics. Reopened reports and reports carried into a resumed run retain their validation guard. Updating a report also refreshes its previously requested export formats, preventing old PDF/Office downloads from surviving a newer revision. If a visual panel is too tall for a readable figure export, split it into smaller panels before handing it over.

Supported panels: Markdown-style text, metric cards, line/bar/area/scatter/donut charts with accessible data views, filterable tables, node/edge diagrams, geographic maps with zoom/pan, and embedded project images. Controls are numeric sliders or selectors. Values may use numbers or arithmetic expressions over declared controls (`customers * price`); executable model code is not accepted. Set `span:"half"` to place two panels side by side on larger screens.

Mark illustrative figures with `illustrative:true`. Identify real sources with `sources` or panel `source` fields. Do not describe generated figures as measured facts or claim semantic/source correctness merely because rendering passed.

Print/PDF and current-value JSON downloads reflect the displayed scenario. Saved PDF/Office/data exports reflect the initial or explicitly exported scenario. The HTML remains interactive. Word exports include narrative, data and rendered figures; spreadsheets preserve numeric/tabular data; presentations use rendered panels where available. Those formats do not carry the HTML's live sliders.

The renderer uses fixed JavaScript, SVG and CSS, system fonts, offline map data and embedded images (up to 10 MB per image and 20 MB total). The PDF renderer uses Chromium; Word, Excel and PowerPoint use the shipped docx, ExcelJS and PptxGenJS libraries. Existing generative-media capabilities can produce image assets for an image panel when the user has enabled them. Native reports do not bypass media authorization or imply that a local language model can generate bitmap imagery itself.
