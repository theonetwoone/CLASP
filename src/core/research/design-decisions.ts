/** A small, medium-independent procedure. No genre, score, or threshold decides a look. */
export const transferGuide = [
  "Start from a real moment. Who needs to notice, feel or accomplish what, how often, and what would make a mistake costly? Protect the shortest successful path. Let deliberate friction earn its time through discovery, understanding or delight.",
  "Imagine a solution made from this subject alone. Compare it with the most promising borrowed principle. If both would survive swapping in unrelated content unchanged, look for a more specific organizing idea in the material or action.",
  "Read each source in its own conditions. Separate what was seen from a possible cause. For behavior distinguish input, sampled intermediate response, result and interruption. Compare with idle or reverse input when causality matters. A still leaves those open.",
  "Carry a whole relationship when the brief calls for fidelity. Borrow a part when only its effect transfers. Combine when each solves a different need and they share a hierarchy, state and timing. Drop a conflict or an irrelevant reference, even if admired.",
  "Preserve the outcome across inputs and media. A gesture might become a labelled action, a timed sequence a spatial comparison, an animated cue a persistent state. Keep the project's idioms and available assets.",
  "Keep only constraints, the consequential choice, its basis and the remaining uncertainty. Try the risky moment with and without the idea. If the task and character already hold or more research cannot change the call, move on. No lookup or recipe required."
].join("\n");

type Adaptation = [label: string, match: RegExp, advice: string, reference?: string];
export const adaptations: Adaptation[] = [
  ["React Native", /\b(?:react native|expo)\b/, "Keep committed state independent of gesture progress. For compatible transforms use a native driver. Try interrupting with Back and a second touch while the JS thread is busy.", "https://reactnative.dev/docs/animations"],
  ["Next.js", /\bnext(?:\.?js| js| app router)\b/, "Serve meaningful content before hydration. Isolate input and animation in a small client component. Preserve image geometry and test a direct route and Back on a slow load.", "https://nextjs.org/docs/app/getting-started/server-and-client-components"],
  ["React", /\breact(?:\.?js)?\b(?! native)/, "Let state describe the intended outcome. Keep frame values local to the animated element. Undo listeners and animation work on cleanup. Check remounts for a doubled response.", "https://react.dev/reference/react/useEffect"],
  ["Vue", /\b(?:vue(?:\.?js)?|nuxt)\b/, "Preserve item keys across sorting. Use TransitionGroup for list movement when object identity helps tracking. Check focus after filtering the active item away.", "https://vuejs.org/guide/built-ins/transition-group.html"],
  ["Svelte", /\bsvelte(?:kit)?\b/, "Prefer a reversible transition when rapid toggles should pick up in place. Check outgoing nodes for lingering focus and hit areas before they leave the DOM.", "https://svelte.dev/docs/svelte/transition"],
  ["SwiftUI", /\b(?:swiftui|swift ui)\b/, "Drive visual and accessibility states from the same selection. Read accessibilityReduceMotion for large changes in position. Test large type with a sheet open and the keyboard raised.", "https://developer.apple.com/documentation/swiftui/environmentvalues/accessibilityreducemotion"],
  ["Jetpack Compose", /\b(?:jetpack compose|compose ui|android compose)\b/, "Use state targets for interruptible changes. Reserve layout space when neighbours must stay still. Check semantics and touch bounds during visibility changes and after recreation.", "https://developer.android.com/develop/ui/compose/animation/quick-guide"],
  ["Flutter", /\bflutter\b/, "Start with an implicit animation for a simple state target. Use a controller for coordinated or scrubbable phases and dispose it with its owner. Check text scaling, back and gesture cancellation.", "https://docs.flutter.dev/ui/animations/overview"],
  ["GSAP", /\b(?:gsap|scrolltrigger)\b/, "Scope timelines to the owning view. Use matchMedia to unwind pins and transforms across breakpoints or motion preferences. Return to the view and check for duplicate scroll handlers.", "https://gsap.com/docs/v3/GSAP/gsap.matchMedia()/"],
  ["WebGL / Three.js", /\b(?:webgl\w*|three\.?js|three js|r3f|webgpu)\b/, "Keep navigation and meaningful text outside the render loop. Measure fill cost on the lower tier, reduce drawing resolution before interaction quality, release buffers and provide a still or controls if rendering fails."],
  ["Webflow / Framer", /\b(?:webflow|framer sites?)\b/, "Take repeated content from the CMS and give each interactive property one owner. Publish a test page and check real breakpoints, keyboard traversal, long fields and empty collections."],
  ["Shopify / liquid", /\b(?:shopify|liquid theme)\b/, "Use the real variant form as the source for media, price and availability. Keep it usable before enhancement. Recheck cart state after section replacement and browser Back."],
  ["Tailwind", /\btailwind(?:css)?\b/, "Express recurrent decisions as shared tokens. Keep full variant class strings visible to the build. Verify the production bundle at content breakpoints, high zoom and focus-visible."],
  ["HTML / CSS", /\b(?:html5?|css|vanilla|waapi|web components?)\b/, "Keep state legible in semantic markup. Layer feedback on focus and explicit actions, then enhance capable pointers. Remove nonessential travel under reduced motion and test without script.", "https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion"],
  ["Desktop apps", /\b(?:electron|tauri|qt|wpf|winui|windows app|macos)\b/, "Account for resizable panes, focus return across windows, keyboard commands and platform menus. Check high scaling, minimum window size, suspended background work and a lost pointer."],
  ["Touch", /\b(?:ios|android|mobile|phone|touch|tablet|ipad)\b/, "Design for reach, browser bars and a soft keyboard. Preserve position through detail and Back. Give drag and hover outcomes direct controls, keep scrolling and zoom available."],
  ["Wide / hybrid", /\b(?:desktop|pc|wide|keyboard|pointer|hybrid)\b/, "Use space for context or simultaneous comparison where it helps. Bound reading width and verify keyboard, mouse and touch independently. Screen width alone says little about input.", "https://developer.mozilla.org/en-US/docs/Web/CSS/@media/hover"],
  ["Print / static", /\b(?:print|poster|pdf|static art)\b/, "Translate time into reading order, scale or adjacent states. Replace hover-only detail with a caption or key. Look at actual output size, including smallest type and critical edge crops."],
  ["Slides / video", /\b(?:slides?|powerpoint|keynote|film|video)\b/, "Let the audience follow what persists across the cut. For a live deck preserve meaning on a skipped build. For recorded work test the sound-off export at playback size."],
  ["Games / spatial UI", /\b(?:godot|unity|unreal|game ui|gameplay|xr)\b/, "Keep input feedback tied to real simulation state. Test pause, controller focus and frame-rate changes. Check whether a world cue is still legible from a different camera or needs a stable equivalent."],
];

export function adaptToMedium(query: string, max = 3): string[] {
  return adaptations.filter(([,test]) => test.test(query)).slice(0, max)
    .map(([label,,advice]) => label + " · " + advice);
}

/** Short prompts only when the ask identifies an actual trade-off. Never echo the query. */
export function decisionQuestion(positiveBrief: string): string {
  const stakes = /\b(?:checkout|booking|payment|purchase|pay|check out|order|sign up|reservation|book|betaling|bestilling)\b/.test(positiveBrief);
  const repetition = /\b(?:recurring|daily|workflow|dashboard|monitor|editor|frequent|inbox|operator|repeat\w*|daglig\w*)\b/.test(positiveBrief);
  const experience = /\b(?:immersive|cinematic|worldbuilding|exploration|playful|memorable|storytelling|discovery|exhibition|oplevelse|fortaelling)\b/.test(positiveBrief);
  if (experience && stakes) return "Where does exploration help a decision? Keep price and direct action accessible without playing an effect. Confirm how the product actually works before depicting it.";
  if (experience && repetition) return "Where should exploration turn into direct action? Preserve continuity without making people replay the experience.";
  if (stakes) return "At commitment, can people see what changes, its cost and how to correct it? Spend expressive time where it helps them decide.";
  if (repetition) return "What should stay in place across repeated actions? Check speed, peripheral cues and recovery on the tenth use.";
  if (experience) return "What can a visitor discover by acting here that a still cannot convey? Preserve a direct way through for return visits.";
  if (/\b(?:webshop|storefront|shop|e commerce|ecommerce|netbutik|webbutik)\b/.test(positiveBrief)) return "What uncertainty prevents choosing? Test whether more detail or interaction helps comparison while keeping purchase direct.";
  return "What makes this subject distinctive? Weigh the value of attention against delay, repetition and error.";
}
