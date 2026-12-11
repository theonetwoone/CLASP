# SKILL: research-when-search-is-blocked
description: What to do when every search backend fails

## When every backend failed
1. Read the recorded engine outcomes first. One failure repeated five times is not five findings, and
   each engine's reason (captcha, no-results page, timeout) decides the next move.
2. Retry with a DIFFERENT engine set and a real user-agent in a non-headless browser context — the
   blocked set is a property of that context, not of the web.
3. Open a search URL in the user's own configured browser via `browse_page`
   (`https://duckduckgo.com/?q=…`, `https://www.bing.com/search?q=…`). Their authenticated session is
   the asset: a logged-in browser reaches pages a fresh headless one is refused.

## If it is still blocked
4. Record an honest degradation: the exact missing fact, what would close it, and that research did
   NOT happen. Name it as an open need.
5. Ask the user for reference URLs when the need is taste- or reference-driven. A named reference
   beats a generic search.

If every search path is blocked, say so plainly and state the exact fact that is missing and what
would close it. Do not substitute local-only content for external research and present it as
grounding. Ask the user for reference URLs when the need is taste- or reference-driven.

## Failures that happen
- Silent degradation: local files cited as if they were external grounding.
- A captcha or no-results page parsed as an empty result set, so "no sources exist" is reported where
  the truth is "this engine refused".
- One retry inside the same blocked context, then a claim that research was attempted.
