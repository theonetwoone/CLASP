# SKILL: data-analysis
description: Reconcile data and conclusions

## Approach
1. Define the decision and what one row represents. Identify the unit, time zone, population, rounding and date cutoff. Keep raw inputs intact. Inspect a sample and profile the full dataset before applying a transformation.
2. Use the project's available analytic tools. Inspect types, encodings, formulas and hidden filters. Compare row counts, distinct keys and totals before and after each join. If a key expands, inspect the matching rows and establish the intended cardinality. Distinguish missing, zero, suppressed and invalid values.
3. Compute with a rerunnable query or script when practical. For rates, inspect numerators and denominators before averaging. For changes, compare matched cohorts. Check whether a conclusion survives a plausible change to exclusions, aggregation or weighting. Describe uncertainty at the level the data supports.
4. Choose representations to answer the question. Preserve units and independent scales. In a workbook keep assumptions editable, separate inputs from derived values and test recalculation by perturbing an input in a copy. Inspect the exported artifact at reading size and reopen it in a compatible reader.
5. Verify an important result by a different path, such as a source subtotal, a hand-worked boundary case or a separately grouped query. Record provenance and reconciliation gaps without copying sensitive records into chat.

## What a pass proves
The reported result can be reproduced for the stated data and assumptions.

## What it does NOT prove
Matching totals alone cannot validate a join, causal claim or population coverage.

## Failures that happen
An apparently correct average reverses after stratifying the population. A formatted value hides a broken formula. A last-day cutoff excludes an entire afternoon.
