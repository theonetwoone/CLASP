# SKILL: research-candidate-quality
description: Judge a research candidate before it becomes evidence

A search result is a candidate, not evidence. It becomes evidence only when you have opened it and can
quote the line that supports the exact claim you are making.

## Do
1. Open the candidate in full. A snippet or a search summary is a pointer: open the page and read the
   passage in its context. A rendered/interactive check of the live page — scrolling it, hovering the
   things that look interactive, expanding the collapsed parts (tables, footnotes, "show more", the
   methodology) — surfaces content a text fetch cannot: lazy-loaded tables, paginated figures,
   tooltips, footnotes, the thing that only appears after you interact. A fetch that returns a
   boilerplate shell has not read the source.
2. Identify the author, the date and the type: named person or unnamed; the publication date, not the
   crawl date; primary (the dataset, the filing, the spec, the changelog, the author's own post) vs
   secondary (someone summarising it) vs tertiary (an aggregator or a generated summary). Prefer
   primary; when you cite secondary, say so and name the primary it points at.
3. Write the claim in one sentence FIRST, then the exact quoted line that supports it, with the URL,
   the heading it sits under, and enough surrounding words to be unambiguous. No quote, no evidence: a
   paraphrase you produced is your inference, not the source's claim.
4. Check the date against the claim. A 2019 benchmark does not support "currently fastest" — state the
   as-of date in the answer.
5. Compare two candidates on the SAME claim before choosing: which is primary, which is newer, which
   states the number with its method, which one the other cites. When they disagree, report the
   disagreement and what would settle it; never average them.
6. Say when no candidate met the bar: "no candidate met the bar for X", what was searched, and what
   would close it. One honest gap beats three weak sources, and a padded list is read as evidence by
   whoever comes next.
7. Keep the count honest: N candidates opened in full, M quoted, K rejected, and why each was rejected.

## What a pass proves
That for each claim you can name the source, its type, its date, the passage you read it in, and the
quoted line — and that you opened the page rather than the result list.

## What a pass does NOT prove
A search summary does not prove the source says what the summary says, that the page still exists,
that it is the primary version, or that the claim is true — only that a summary asserted it. Three
candidates agreeing is not three sources when all three cite the same one. An opened page proves the
passage exists there, not that the passage is correct.

## Failures that happen
- A snippet quoted as the source: the surrounding paragraph says the opposite.
- The aggregator cited instead of the primary it summarises, so the number loses its method.
- Undated "current" claims: the figure is from an older version of the same page.
- A paywalled or script-only page reported as read — what you have is the meta description.
- Padding: a weak candidate kept because the answer looked better with three sources.
- Two "independent" sources that share one origin.
