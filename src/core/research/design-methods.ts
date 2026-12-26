import { adaptToMedium, decisionQuestion, transferGuide } from "./design-decisions";

// Production options for an actual brief. No IO, style templates or capability grants.
// Keep technique details local until a model asks for them via tool_help.
interface Method {
  id: string;
  title: string;
  match: RegExp;
  hint: string;
  detail: string;
  skill?: string;
}
function method(id: string, title: string, match: RegExp, hint: string, detail: string, skill?: string): Method {
  return { id, title, match, hint, detail, skill };
}

const methods: Method[] = [
  method("reference", "Reference to implementation",
    /\b(?:reference (?:image|design|photo|layout|art|screenshot)|image to code|pixels? to code|screenshot (?:to|into)|match (?:this|the) (?:reference|image|mockup)|from (?:this |the |a )?(?:screenshot|mockup|wireframe)|pixel perfect|from an? image|using (?:this |the )?(?:reference|image|screenshot)|image as reference|illustration as reference|recreate|figma to|skaermbillede|referencebillede|genskab|efterlign)\b/,
    "Measure anchors and crop at the source viewport. Rebuild flexible constraints or fixed artwork as appropriate. Overlay the render and inspect the residual.",
    "Separate assets, type metrics, spacing and layering. Register both images at the same scale before comparing. Correct large alignment errors before tuning edges. A still leaves behavior unknown.",
    "look-and-feel-transfer"),
  method("type", "Typography and multilingual text",
    /\b(?:typograph\w*|typografi\w*|fonts?|typeset\w*|kerning|type leading|letter tracking|letter spacing|line height|headlines?|skrifttyp\w*|broedtekst|skrift\w*|overskrift\w*|tipografia|schriftart\w*|rtl|arabic text)\b/,
    "Fit type by actual glyph width and x-height. Compare a different measure or optical size. Check wrapping, accents and fallback fonts in the final output.",
    "Test the real longest label and a mixed-script line. Preserve shaping and direction. In HTML compare the loaded face with fallback at zoom. In print inspect embedded fonts and searchable text.",
    "readability-and-ux-bar"),
  method("motion", "Timing and interruptible motion",
    /\b(?:animat\w*|animer\w*|motion(?! to dismiss| for summary)|keyframes?|transition\w*|easing|springs?|parallax|gsap|lottie|rive|hover|microinteraction\w*|swipe\w*|scroll driven|scroll linked|bevaeg\w*|overgange?|animacion\w*)\b/,
    "Use keyed poses for authored timing or a damped spring for reversible input. Inspect onset, midpoint, interruption and settle. Keep a reduced-motion path.",
    "For an interactive transition, sample position versus time. Retarget from the current velocity instead of snapping to a start pose. For a loop compare the closing tangent to the opening tangent and check for a duplicated seam frame.",
    "motion-animation"),
  method("sound", "Sound, sync and reactive media",
    /\b(?:sound design|soundtrack|soundscapes?|ambient audio|audio|sound|music|lyd|musik|audio track\w*|music production|audio reactive|audiovisual|waveforms?|spectrograms?|beat sync\w*|audio visuali\w*|sound effects?|foley|voiceover|lyddesign|lydspor|musikvideo|musiksynk\w*|lydreaktiv\w*|audio mix\w*)\b/,
    "Sync cues to audio time. Choose marked beats or a smoothed spectral envelope for reactive work. Listen for clipping and check drift near the end.",
    "Keep cues in samples or seconds and derive frame positions from the output timebase. For reactive graphics separate attack and release. Audition the encoded mix at low volume and in mono. Give essential audio cues a visual equivalent."),
  method("edit", "Video, compositing and time",
    /\b(?:video edit\w*|edit (?:this |a |the )?video|video production|film\w*|video|videos|composit\w*|storyboards?|after effects|davinci resolve|premiere pro|ffmpeg|timecode|frame rate|stop motion|b roll|videoklip\w*|videorediger\w*|klipning|videomontage|make a video|create a video|lav en video)\b/,
    "Cut on action for continuity or hold a deliberate discontinuity. Work in a known timebase. Decode the export and inspect cut boundaries, audio sync and end frame.",
    "For composites align camera movement and light direction before matching grade. Check alpha edges on light and dark plates. Inspect frame duration, color range and aspect ratio in the actual player.",
    "state-sequence-evidence"),
  method("surface", "Material response and lighting",
    /\b(?:pbr|materials?(?! design)|metallic|brushed metal|roughness|fresnel|glass|refractions?|reflections?|specular|lighting|shading|shadow\w*|texture\w*|realistic|photorealis\w*|physical rendering|ray trac\w*|belysning|glas|materiale\w*|refleks\w*|skygge\w*|tekstur\w*|fotorealis\w*)\b/,
    "Separate base color, roughness and normal detail. Use geometry for silhouette or maps for small relief. Move the light or viewpoint to check highlight travel.",
    "Fix real scale and the light source first. A bevel changes grazing reflections. Roughness changes highlight spread. Treat normal and roughness maps as data. Inspect contact shadows, repeated texture and clipped highlights under another light."),
  method("scene", "3D composition and rendering",
    /\b(?:3d|blender|threejs|maya|cinema 4d|houdini|gltf|glb|mesh\w*|geometry nodes|orthographic|isometric|3d model\w*|tredimension\w*|rumlig\w*)\b/,
    "Compare perspective with orthographic framing. Block out true scale before detailing. Check silhouette, contact, normals and occlusion from another camera.",
    "In Blender validate object transforms before bevels and simulation. In a realtime scene compare instancing with merged static meshes. Reopen exported geometry to check axis orientation, units, material slots and texture links.",
    "asset-sourcing"),
  method("shader", "Visual code and GPU effects",
    /\b(?:webgl\w*|webgpu|glsl|wgsl|shader\w*|threejs|shadertoy|signed distance|sdf|procedural\w*|generative art|particle system\w*|gpu effect\w*|creative coding|p5js|kodekunst|generativ kunst)\b/,
    "Choose a fragment field for continuous surfaces or instancing for discrete objects. Normalize coordinates by aspect. Profile frame time at target resolution.",
    "Keep pointer, framebuffer and CSS coordinates distinct. For signed distances, soften coverage by the screen-space derivative. Compare high and low pixel density and handle context loss or missing GPU support without losing controls."),
  method("draw", "2D illustration and raster layers",
    /\b(?:2d|canvas|raster|illustrat\w*|photoshop|procreate|collage\w*|sprite\w*|pixel art|digital paint\w*|photo edit\w*|billedredig\w*|tegning\w*|tegneseri\w*)\b/,
    "Test a silhouette before detail. Choose editable masks for layered work or a cached raster for static regions. Check edges and alpha at output scale.",
    "Separate subject, occlusions and contact shadows. In Canvas keep a consistent world-to-screen transform and invert it for hit tests. For sprites inspect pivot drift, atlas bleeding and animation seams in the target renderer."),
  method("vector", "Vector paths and identity",
    /\b(?:svg|vectors?|vektor\w*|logos?|logotype\w*|icons?|ikoner?|pictogram\w*|illustrator|inkscape|path morph\w*|wordmarks?|brand identity|visuel identitet)\b/,
    "Compare a stroked path with an outlined silhouette. Tune tangents and optical alignment. Test tiny and large exports for clipped joins or closed counters.",
    "Use extrema as anchors for smooth curves. Set explicit winding rules for holes. Check the SVG viewBox with strokes included. For morphing, align subpath order and direction. Retain an editable master before expanding paths."),
  method("print", "Print and publication",
    /\b(?:print ready|book covers?|record sleeves?|album covers?|print design|prepress|booklet\w*|brochure\w*|posters?|plakat\w*|indesign|typesetting|bleed|cmyk|tryk\w*|pdf layout|pdf design|omslag\w*|flyers?|magazine\w*|affiche\w*|cartel\w*)\b/,
    "Build at trim size. Extend full-bleed art or keep a clear margin per the output spec. Preflight fonts, image resolution, page boxes and overflow.",
    "Use paragraph styles for repeatable hierarchy and deliberate keep rules for page breaks. For press work use the printer’s profile. For screen distribution preserve text, links and reading order. Render the exported pages for inspection."),
  method("data", "Data graphics and diagrams",
    /\b(?:charts?|plots?|plotting|histogram\w*|diagrams?|infographic\w*|dashboards?|visuali[sz]e (?:my |these |our |the )?(?:data|numbers|statistics|results)|data (?:viz|visuali\w*)|datavisual\w*|diagrammer|grafer|d3js|matplotlib|ggplot\w*|vega lite|tableau|infografik|infografias?)\b/,
    "Map comparisons to aligned positions or trends to lines. Keep units and missing values explicit. Recompute plotted extremes and inspect label collisions.",
    "Choose scale from the comparison. Show magnitude bars against a meaningful baseline. Preserve gaps in a time series. For networks, inspect crossings and arrow direction. Provide text or tabular access to the underlying values."),
  method("native", "Platform-native interfaces",
    /\b(?:android|jetpack compose|compose ui|swiftui|uikit|flutter|react native|ios|xaml|wpf|winui|qt widgets|native (?:app|ui|interface)|mobilapp\w*|mobilgraenseflade)\b/,
    "Use platform controls for semantics or custom drawing with matching hit regions. Test insets, font scaling, keyboard, back navigation and state restoration.",
    "In Compose derive drawing and semantics from shared state. In SwiftUI test Dynamic Type and layout priorities. In Flutter inspect the constraints passed to the child. Verify with the target runtime and identify emulator-only evidence.",
    "state-sequence-evidence"),
  method("responsive", "Responsive constraints",
    /\b(?:responsive\w*|responsiv\w*|breakpoints?|mobile first|container quer\w*|viewports?|reflow|flexbox|css grid|narrow screen\w*|screen sizes?|skaermstoerrel\w*|mobilvenlig\w*|adaptiv\w*)\b/,
    "Let content determine the changeover. Try fluid tracks or a container query. Sweep widths around the first failure with long labels and zoom.",
    "Find the element whose minimum size forces overflow. Distinguish an intentional scroll region from an accidental page scroll. At intermediate widths compare crop, focus order and the accessibility of primary actions.",
    "multi-viewport-judgment"),
  method("access", "Accessible interaction",
    /\b(?:accessib\w*|a11y|wcag|screen reader\w*|keyboard navigation|focus order|focus ring\w*|aria|color contrast|colour contrast|reduced motion|tilgaengelig\w*|skaermlaeser\w*|kontrast\w*|tastaturnavigation)\b/,
    "Use native semantics or implement the equivalent names, roles and states. Traverse by keyboard and inspect focus, errors and contrast across states.",
    "Confirm focus returns after a dialog closes. Exercise loading, validation and disabled states. Pair color signals with text or shape. Inspect the accessibility tree and verify reading order with the target assistive technology where available.",
    "readability-and-ux-bar"),
  method("slides", "Presentations and editorial sequence",
    /\b(?:slides?|slideshows?|powerpoint|pptx|keynote|pitch deck|slide deck|praesentation\w*|dias|diasshow)\b/,
    "Use a master for repeated landmarks or custom layouts for distinct arguments. Render the actual deck and inspect text fit, reading order and transitions.",
    "Map each claim to the evidence that supports it. Compare a single annotated figure with a staged reveal. Keep editable charts and text where required. Check fallback fonts and alignment in the receiving presentation app."),
  method("interaction", "Interactive components",
    /\b(?:interaction\w*|interactive|interaktiv\w*|gesture\w*|drag and drop|buttons?|forms?|menus?|knap\w*|formular\w*|touchscreen|hit test\w*|microinteraktion\w*)\b/,
    "Choose a discrete state change or direct manipulation. Test the actual hit area, drag cancellation, focus return and recovery from a failed action.",
    "Draw the valid state transitions. Keep action, pending state and confirmation distinct. In component frameworks preserve identity with stable keys and release pointer capture, listeners and timers on teardown.",
    "state-sequence-evidence"),
  method("layout", "Layout and hierarchy",
    /\b(?:layout\w*|editorial|hierarchy|composition|compositions|spacing|alignment|whitespace|negative space|wireframe\w*|visuelt hierarki|opsaetning|komposition\w*|mellemrum|maquetacion|mise en page)\b/,
    "Start with the content that carries the decision. Compare shared alignment with deliberate asymmetry. Check reading order, density and wrapping at real size.",
    "Use actual content to establish the longest and shortest measures. Compare a compact overview with progressive disclosure. Squint at a thumbnail to test hierarchy, then inspect full-size baselines, spacing and edge tension."),
  method("interface", "Screen design and visual implementation",
    /\b(?:ui|ux|interface\w*|websites?|sites?|homepages?|web pages?|web design|webdesign|landing page\w*|front end|frontend|web app\w*|mobile apps?|app design|redesign\w*|hjemmeside\w*|webside\w*|brugerflade\w*|designsystem\w*|dashboard\w*|visuelt design|visual design|figma|mockups?|sitio web)\b/,
    "Translate content hierarchy into layout constraints. Compare intrinsic flow with explicit tracks. Render realistic states and inspect the main action at narrow widths.",
    "Build repeated components from shared sizing and spacing relationships. In Figma compare auto layout with pinned constraints. In HTML check resolved CSS and actual overflow. Test empty, populated and error states through the real controls.",
    "multi-viewport-judgment"),
  method("components", "Framework components and CSS",
    /\b(?:react components?|jsx|tsx|tailwind\w*|css|vue components?|svelte|web components?|storybook|design system\w*|component librar\w*)\b/,
    "Choose shared tokens for recurring constraints or local rules for exceptions. Check computed styles, long text and live state changes in the mounted component.",
    "In React isolate fast-changing animation values from structural state. In utility CSS make variant classes discoverable at build time. Test production output for missing styles, hydration shifts and keyboard behavior.",
    "readability-and-ux-bar"),
  method("realtime", "Games and spatial interaction",
    /\b(?:unity|unreal engine|godot|gameplay|platformer\w*|game scene\w*|game loop\w*|3d game\w*|2d game\w*|xr|vr|augmented reality|virtual reality|spildesign|spilverden)\b/,
    "Choose world-space cues or a stable overlay by viewing distance. Separate simulation time from drawing. Replay inputs at different frame rates and check contact.",
    "Measure scene scale before tuning camera motion. Interpolate between fixed simulation steps. Check collision boundaries against visual outlines. For spatial input test occlusion, reach, recentering and comfort on intended hardware.",
    "state-sequence-evidence"),
];

function normalized(s: string): string {
  return s.toLowerCase().replace(/æ/g,"ae").replace(/ø/g,"oe").normalize("NFKD")
    .replace(/\p{M}/gu,"").replace(/’/g,"'").replace(/\b(three|d3|p5)\.js\b/g,"$1js")
    .replace(/[-_/]+/g," ").replace(/[ \t]+/g," ").trim();
}

const direction = /\b(?:create|make|build|design|draw|sketch|implement|develop|style|redesign|illustrate|visuali[sz]e|animate|improve|refine|polish|render|edit|produce|mock up|prototype|compare|match|generate|recreate|compose|format|audit|critique|look and feel|arrange|lav|lave|skab|design[e]?|byg|tegn|animer|vis|forbedr\w*|genskab|udform|rediger|gestalte|erstelle|crea\w*|disena\w*|creer|concevoir)\b/;
const deny = /\b(?:no|never|avoid|without|skip|omit|exclude|not|don't|do not|instead of|rather than|ikke|ingen|intet|uden|undga|fravaelg|kein\w*|ohne|sans|sin)\b/;
function positive(input: string): string {
  const clean = normalized(input).replace(/\b(?:not (?:only|just)|ikke (?:kun|bare)|no need to avoid)\b/g,"");
  let excluded = false;
  const kept: string[] = [];
  for (const section of clean.split(/([.!?;\n,]|\b(?:but|instead use|instead make|however|men|derimod|aber|mais|pero)\b)/)) {
    if (section === "\n") { excluded = false; continue; }
    if (section === ",") continue;
    if (/^(?:[.!?;\n]|but|instead use|instead make|however|men|derimod|aber|mais|pero)$/.test(section)) {
      excluded = false;
      continue;
    }
    const cut = section.search(deny);
    const head = cut < 0 ? section : section.slice(0,cut);
    const resumes = direction.test(head) || /^\s*(?:use|med|with|try|brug|just|only|static|still|instead|bare|kun|statisk\w*|hellere|i stedet)\b/.test(head);
    if (!excluded || resumes) kept.push(head);
    excluded = cut >= 0 || (excluded && !resumes);
  }
  return kept.join(" ").replace(/\s+/g," ").trim();
}

function ranked(text: string): Method[] {
  return methods.map(m=>{
    const hits = text.match(new RegExp(m.match.source,"g")) || [];
    return {m,score:Math.min(3,new Set(hits).size) + (hits.some(hit=>hit.includes(" ")) ? .5 : 0)};
  }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).map(x=>x.m);
}

/** Short optional guidance for the active brief only. Never copy user text into instructions. */
export function designMethodHints(task: string, help: "index" | "open" | "none" = "index"): string {
  const text = positive(String(task || "").slice(0,24000));
  if (!text) return "";
  const matches = ranked(text);
  if (!matches.length && /\b(?:webshop|storefront|shop|checkout|booking|app|webbutik|netbutik|butik|game studio|ecommerce|e commerce)\b/.test(text)) {
    matches.push(methods.find(m => m.id === "interface")!);
  }
  if (!matches.length) return "";
  const explicit = /\b(?:typograph\w*|art direction|layout|visual\w*|visuel\w*|redesign\w*|front end|font size|animat\w*|contrast|responsive|ui design|look and feel|keyframes?|render|rendered|rendering|shader\w*|accessibility|a11y)\b/.test(text);
  const engineering = /\b(?:backend|database|schema|sql|api(?: endpoint| client)?|unit tests?|dependency|dependencies|auth|authentication|authorization|drivers?|installer|ci pipeline|parse|extract|summari[sz]e|translate|oversaet|resume af|debug|logging|log files?|permissions?|metadata|transcrib\w*|downloads?|streaming api|file conversion|lawsuit)\b/.test(text);
  if (engineering && (!explicit || /\b(?:database|schema|memory|disk|directory|folder|keyboard) layout\b/.test(text))) return "";
  if (!direction.test(text) && !explicit && !/\b(?:wireframe|poster|brochure|logo|material study|storyboard|mockup|lyddesign|sound design|pitch deck|reflow|typografi|skrifttype|plakat|referencebillede)\b/.test(text)) return "";
  const fidelity = matches.some(m => m.id === "reference") ||
    /\b(?:exact\w*|clone|fidelity|preserve|as is|identical|pixel perfect|keep the design|uaendret)\b/.test(text);
  const lines = ["Options for this brief"];
  // The standalone reference includes an index. In the agent loop, naming a
  // command or placeholder here can lead a small model to call it verbatim.
  const more = help === "index" ? "Optional tool_help design:index" :
    help === "open" && !fidelity ? "These techniques are optional. Let the brief and observed work guide the choice." : "";
  const fit = !fidelity && matches.some(m => /^(?:interface|interaction|native|components|layout|responsive|realtime|data)$/.test(m.id))
    ? decisionQuestion(text) : "";
  for (const {id,hint} of matches) {
    const line = "- "+id+" · "+hint;
    if ([...lines,line,more].join("\n").length<=600) lines.push(line);
    if (lines.length===4) break;
  }
  if (lines.length < 2) return "";
  // Spend unused room on context, within the existing ceiling. No examples in the prompt.
  for (const note of [fit, ...adaptToMedium(text, 1)]) {
    if (note && [...lines,note,more].join("\n").length <= 600) lines.push(note);
  }
  return [...lines,more].filter(Boolean).join("\n");
}

/** On-demand search over IDs, technique vocabulary, production details and associated skills. */
export function lookupDesignMethods(query: string, runId = ""): string {
  const raw = String(query || "").slice(0,512).trim();
  const text = normalized(raw);
  if (text === "imprint") return require("../tools/imprint").imprintGuide;
  if (text === "transfer") return transferGuide;
  if (/^adapt(?: |$)/.test(text)) {
    const notes = adaptToMedium(positive(text));
    return notes.length ? notes.join("\n") : "Keep the outcome across inputs. Choose an idiom the existing project can maintain and verify in the target runtime.";
  }
  const search = /^(?:ideas?|recipes?|catalog)(?:\s+|$)/i.exec(raw);
  if (search) {
    // The full library is loaded on explicit lookup only, outside the per-turn prefix.
    const catalog: typeof import("./recipe-catalog") = require("./recipe-catalog");
    const q = raw.slice(search[0].length).trim();
    return catalog.lookupIdeas(q, positive(q), runId);
  }
  if (!text || text==="index") return [
    "Optional tool_help · use design:imprint for custom coded artwork, design:transfer for judgment, design:adapt plus a medium, or design:ideas plus keywords for alternatives. Put the whole phrase in name. Skip if settled.",
    ...methods.map(m=>m.id+" · "+m.title),
  ].join("\n");
  const exact = methods.find(m=>m.id===text);
  const words = [...new Set(positive(text).match(/[a-z0-9]{3,}/g)||[])].filter(w=>!["the","for","and","with","from","how","can","use","design"].includes(w));
  const results = exact ? [exact] : [...new Set([...ranked(positive(text)),...methods.map(m=>{
    const terms=new Set(normalized([m.title,m.hint,m.detail,m.skill].join(" ")).match(/[a-z0-9]+/g)||[]);
    return {m,n:words.filter(w=>terms.has(w)).length};
  }).filter(hit=>hit.n).sort((a,b)=>b.n-a.n).map(hit=>hit.m)])].slice(0,3);
  return results.length ? results.map(m=>[
    m.id+" · "+m.title,m.hint,m.detail,
    ...(m.skill?["Related bundled skill · "+m.skill]:[]),
  ].join("\n")).join("\n\n") : 'No matching production method. Try tool_help {"name":"design:index"}.';
}
