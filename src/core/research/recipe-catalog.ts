import { componentRecipes, componentSources } from "./recipes-components";
import { visualRecipes, visualSources } from "./recipes-visual";
import { motionRecipes, motionSources } from "./recipes-motion";
import { adaptToMedium } from "./design-decisions";
import type { Family, Recipe } from "./recipe-types";

// No screen blueprints. No tool calls, working-set writes or memory. This module
// is loaded only for a deliberate search. Retrieval never assigns an aesthetic.
export const recipes = [...componentRecipes, ...visualRecipes, ...motionRecipes];
export const inspirations = [...componentSources, ...visualSources, ...motionSources];
const sources = new Map(inspirations.map(item => [item[0],item]));
const families = new Set(recipes.map(item => item[2]));
const kinetic = new Set<Family>(["scroll","pointer","motion","spatial"]);
const synonyms: Record<string,string> = {
  webshop:"shop", commerce:"shop", ecommerce:"shop", store:"shop", storefront:"shop", retail:"shop",
  butik:"shop", netbutik:"shop", webbutik:"shop", shopping:"shop", cart:"basket", kurv:"basket",
  betaling:"checkout", produkt:"product", gaming:"game", spil:"game",
  galleries:"gallery", photography:"photo", photograph:"photo", billede:"image",
  analytics:"data", diagram:"chart", dataviz:"chart", graph:"chart", accounting:"finance", financial:"finance",
  formular:"form", inputs:"input", knap:"button", colour:"color",
  typography:"type", typografi:"type", font:"type", typeface:"type", typographic:"type",
  layout:"composition", komposition:"composition", texture:"material", illustration:"art",
  nav:"navigation", navbar:"navigation", filtering:"filter",
  animation:"motion", animated:"motion", animate:"motion", animat:"motion", bevaegelse:"motion",
  scrolling:"scroll", cursor:"pointer", hovering:"hover", gesture:"drag", swipe:"drag",
  minimalism:"minimal", minimalist:"minimal", brutalism:"brutalist", neobrutalism:"brutalist", neobrutalist:"brutalist",
  storytelling:"story", narrative:"story", cinematic:"cinema", film:"cinema"
};
const ignored = new Set(("the a an with for from of and or in to as by how design build create use make using my i need " +
  "web website site page app interface ui ux on awwwards good unique visual impressive ideas recipe example " +
  "no not avoid without skip desktop pc phone mobile responsive touch screen tablet only reduced low simple calm " +
  "quiet restrained expressive subtle lightweight immersive elaborate bold dramatic spectacle static fast").split(" "));
function tokens(s: string): Set<string> {
  const values = s.toLowerCase().replace(/\be[- ]commerce\b/g, "ecommerce").match(/[a-z0-9]{2,36}/g) || [];
  const out = new Set<string>();
  for (const word of values) {
    if (ignored.has(word)) continue;
    const base = word.length > 3 && !/(ss|us|is)$/.test(word) ? word.replace(/s$/, "") : word;
    if (ignored.has(base)) continue;
    out.add(Object.hasOwn(synonyms, word) ? synonyms[word] : Object.hasOwn(synonyms,base) ? synonyms[base] : base);
  }
  return out;
}
const index = recipes.map(item => ({
  item, tags: tokens([item[0],item[2],item[4]].join(" ")), text: tokens(item[1]+" "+item[5])
}));
const frequencies = new Map<string,number>();
for (const {tags} of index) for (const term of tags) frequencies.set(term,(frequencies.get(term) || 0)+1);

// Vary close alternatives between runs, never within one. A run identifier can
// only break near ties. It never appears in output or affects exact lookup.
function variation(id: string, run: string): number {
  let hash = 2166136261;
  for (const ch of run.slice(-96) + "/" + id) hash = Math.imul(hash ^ ch.charCodeAt(0),16777619);
  return (hash >>> 0) / 4294967296;
}

export function alternatives(raw: string, positive: string, run: string): Recipe[] {
  const q = raw.toLowerCase().replace(/[-_]/g," ");
  const still = /\b(?:static only|still only|motion free|static|reduced motion|(?:no|avoid|without|skip|ingen|uden|don't use|do not use) (?:any |all )?(?:motion|animation\w*|movement|parallax|effects?|animated|bevægelser?))\b/.test(q);
  const noHover = /\b(?:touch only|no hover|without hover|avoid hover|no cursor)\b/.test(q);
  const no3D = /\b(?:no|avoid|without|skip|ingen|uden) (?:3d|webgl|shaders?)\b/.test(q);
  const quiet = /\b(?:fast|simple|quiet|subtle|lightweight|restrained|low bandwidth|low end|calm|diskret|enkel)\b/.test(positive);
  const bold = /\b(?:immersive|spectacle|bold|dramatic|elaborate|expressive|cinematic)\b/.test(positive);
  const terms = tokens(positive);
  // A shared positive tag must not re-admit a recipe indexed under an excluded tag.
  // Compare normalized aliases and leave incidental mentions in body text alone.
  const excluded = [...tokens(q)].filter(t => frequencies.has(t) && !terms.has(t));
  if (!terms.size) return [];
  const wanted = [...terms].filter(t => families.has(t as Family));
  const result: Array<{item: Recipe; score: number}> = [];
  for (const {item,tags,text} of index) {
    const [slug,,family,level] = item;
    if (excluded.some(term => tags.has(term))) continue;
    if (still && kinetic.has(family) || noHover && family === "pointer" || no3D && family === "spatial" ||
        (quiet && !bold || still) && level === 2) continue;
    if (still && /\b(?:animated|animation|parallax|kinetic|autoplay|looping)\b/i.test(item[5])) continue;
    if (no3D && /\b(?:3d|webgl|shaders?)\b/i.test(item[4]+" "+item[5])) continue;
    if (noHover && /\b(?:hover|cursor)\b/i.test(item[4]+" "+item[5])) continue;
    const hits = [...terms].filter(t => tags.has(t));
    const secondary = [...terms].filter(t => !tags.has(t) && text.has(t));
    if (!hits.length && (secondary.length < Math.min(terms.size,2) || secondary.some(t => frequencies.has(t)))) continue;
    const match = hits.reduce((n,t) => n + 2 + Math.log(1+recipes.length/(frequencies.get(t) || 1)),0)
      + secondary.length * 1.25;
    const emphasis = (Number(bold)-Number(quiet)) * level;
    result.push({item, score: match + emphasis + variation(slug,run) * 0.9});
  }
  result.sort((a,b) => b.score-a.score);
  const kept: Recipe[] = [];
  const floor = Math.max(0.1, (result[0]?.score || 0) * 0.5);
  // Favor equally relevant alternatives with a different mechanism or provenance.
  const merit = (candidate: typeof result[number]) => candidate.score -
    (kept.some(r => r[2] === candidate.item[2]) && !wanted.includes(candidate.item[2]) ? 1.75 : 0) -
    (kept.some(r => sources.get(r[9])?.[2] === sources.get(candidate.item[9])?.[2]) ? 1.4 : 0);
  while (kept.length < 3 && result.length) {
    const selection = result.filter(row => row.score >= floor).sort((a,b) => merit(b)-merit(a))[0];
    if (!selection) break;
    kept.push(selection.item);
    result.splice(result.indexOf(selection),1);
  }
  return kept;
}

export function lookupIdeas(raw: string, positive: string, run = ""): string {
  if (!raw || /^(index|help)$/i.test(raw)) return [
    "Optional local alternatives · " + recipes.length + " techniques · " + [...families].join(", "),
    "For an open decision put design:ideas and relevant terms together in the name field. Add phone, desktop, quiet, bold or static when relevant. An exact ID gives the adaptation and its source note.",
    "Use all, part, an independent solution or nothing. No result here is evidence of a live site or a required task step."
  ].join("\n");
  const exact = recipes.find(r => r[0] === raw.toLowerCase());
  if (exact) {
    const [id,title,family,,,mechanism,phone,desktop,caution,sourceId] = exact;
    const [,label,url,basis] = sources.get(sourceId)!;
    return [
      title + " · " + family + " · " + id, mechanism, "Phone · " + phone, "Desktop · " + desktop,
      "Limits · " + caution, "Inspiration only · " + label + " · " + url, basis,
      "The proposal and device adaptations are independent suggestions. This note does not prove live behavior."
    ].join("\n");
  }
  const found = alternatives(raw, positive,run);
  if (!found.length) return "No close local option. Work from the subject and existing interactions. Skip the library.";
  const narrow = /\b(?:phone|mobile|touch|ios|android|mobil)\b/.test(positive);
  const wide = /\b(?:pc|desktop|wide|mouse|keyboard)\b/.test(positive);
  const out = ["Suggestions only, never evidence. Compare with your own idea, use or discard these and proceed. Rephrasing the same lookup adds little."];
  for (const [id,title,,,,mechanism,phone,desktop,caution] of found) {
    const card = [title + " · " + id, mechanism,
      ...(!wide || narrow ? ["Phone · " + phone] : []),
      ...(!narrow || wide ? ["Desktop · " + desktop] : []),
      "Limits · " + caution].join("\n");
    if (out.join("\n\n").length + card.length + 2 <= 1900) out.push(card);
  }
  const medium = adaptToMedium(positive,1)[0];
  if (medium && out.join("\n\n").length + medium.length + 2 <= 2150) out.push(medium);
  return out.join("\n\n");
}
