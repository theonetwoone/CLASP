# Non-React and SVG routes

For a non-React website use the JavaScript animate API from motion. motion/mini is a smaller entry point with a narrower feature set; verify support before choosing it. Scope selectors to the actual component and retain animation controls so unmount/navigation can stop work. React-specific hooks and components do not belong in a plain DOM implementation. [JavaScript animate](https://motion.dev/docs/animate)

Plan a sequence as explicit steps and overlap points, deriving it from the actual UI state. Avoid repeated initialization of the same element and do not let CSS and JavaScript independently overwrite the same transform. With a different existing animation library, compose within that stack or isolate ownership instead of migrating the whole site for one effect.

For React SVG, motion SVG elements support path drawing through normalized pathLength and related properties. Preserve the coordinate system, viewBox and stroke geometry. A CSS transform and a geometry attribute have different effects; select intentionally. Arbitrary shapes are not automatically compatible for path interpolation: normalize their structure or choose a supported morphing solution. [SVG documentation](https://motion.dev/docs/react-svg-animation)

CLASP checks:

- Give informative SVG an accessible name or text alternative; hide purely decorative SVG from assistive technology.
- On reduced motion show the final drawing immediately. A drawing animation must not obscure the current data or label.
- Check clipping, transformed origins, stroke scaling, resize and remount. Profile expensive geometry animation rather than assuming all SVG runs on the GPU.
- Use the documentation matching the site's framework. Vue uses a separate integration; follow its official guide rather than translating React hooks literally.

The public API and ordinary examples can inform the implementation; Motion+ examples may require access. Use only source actually available and retain its applicable license/attribution. [Official site](https://motion.dev/)

Checked 2026-10-09.
