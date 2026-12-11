# Scroll and performance

Select the trigger first. whileInView/useInView handles viewport entry; viewport.once is useful for a reveal that should not replay. useScroll exposes progress Motion values for an animation linked continuously to scrolling. Derive outputs with useTransform, optionally smooth with useSpring, and bind them to motion styles. [Scroll APIs](https://motion.dev/docs/react-scroll-animations)

For a section effect, supply its target ref and deliberate offsets. For an independently scrolling region, use the container ref. Test the actual scroll parent, initial restored scroll position, navigation and resize. React state should describe semantic state changes, not every scroll frame.

CLASP recipe for a sticky horizontal story:

1. Measure content overflow after mount and on resize; derive travel from content width minus viewport width.
2. Reserve a vertical track proportional to the intended travel, with a sticky viewport. Map this section's normalized scroll progress to x from zero to negative travel.
3. Handle no overflow, changing content, mobile and reduced motion with a readable stacked or ordinary scrolling layout.
4. Confirm users can reach all content by keyboard and ordinary document navigation. Test layout after fonts and images finish loading; do not put essential controls offscreen without access.

Use transforms and opacity where suitable. Layout animation has measurement costs; blurs, shadows and large layered surfaces can be expensive. SVG and every transform are not universally guaranteed to run on the compositor. Profile the effect actually implemented. Do not add will-change to hundreds of elements or keep offscreen infinite effects active. [Performance guidance](https://motion.dev/docs/performance)

Keep continuous signals in Motion values. Clean up subscriptions, timers, observers and animation controls; avoid duplicate initialization on remount. Use bounded particles/layers and suspend decorative work where practical when the page is hidden. If an effect introduces stutter, measure its cost, reduce complexity and check responsiveness again.

Reduced motion should eliminate parallax and large spatial travel while showing final content. Do not merely set duration to zero while leaving an offscreen initial state or transform-bound scroll trap. [Preference hook](https://motion.dev/docs/react-use-reduced-motion)

Checked 2026-10-09. The sticky-story steps are an application recipe, not a packaged Motion component.
