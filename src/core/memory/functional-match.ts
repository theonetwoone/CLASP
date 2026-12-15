import { tokenize, type Capsule } from "./capsule";

/**
 * Secondary ordering among already admitted candidates. A named result and a
 * declared input on the SAME causal link are stronger evidence than jargon.
 * No generated edges, inferred equality, embedding call or corpus-wide B2 scan.
 */
export function functionalMatchFor(query: string) {
  const tokens = tokenize(query);
  const position = new Map<string, number>();
  tokens.forEach((word, i) => { if (!position.has(word)) position.set(word, i); });
  const locate = (value: string): number | undefined => {
    const terms = tokenize(value).filter(t => t.length >= 3);
    if (!terms.length) return undefined;
    const matches = terms.map(term => position.get(term)).filter((n): n is number => n !== undefined);
    // A single generic word in a long sentence is not an endpoint.
    return matches.length >= Math.ceil(terms.length * 0.6) ? Math.min(...matches) : undefined;
  };
  return (c: Capsule) => {
    let transformation = false;
    for (const link of c.b2?.causalLinks || []) {
      const from = locate(link.from), to = locate(link.to);
      if (from != null && to != null && from < to) { transformation = true; break; }
    }
    const closure = (c.b3?.terminalConditions || []).some(t => locate(t) !== undefined);
    return { transformation, closure, rank: (transformation ? 2 : 0) + (closure ? 1 : 0) };
  };
}
