/** Local editorial material. A pointer to a public example is never a research receipt. */
export type Inspiration = [id: string, title: string, url: string, basis: string];
export type Family =
  | "type" | "composition" | "material" | "art"
  | "motion" | "scroll" | "pointer" | "spatial"
  | "navigation" | "commerce" | "control" | "content" | "data";

/** Relative visual emphasis, independent of subject, quality or implementation cost. */
export type Recipe = [
  slug: string, name: string, family: Family, emphasis: 0 | 1 | 2, keywords: string,
  mechanism: string, phone: string, desktop: string, tradeoff: string, sourceId: string,
];
