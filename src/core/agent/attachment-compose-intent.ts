// Attached image + make/showcase/"in that theme" / site-clone asks.
// The image is the SUBJECT; baseline/themes are craft language — not a substitute.

import {
  stageAttachmentsToWorkdir,
  StagedWorkAttachment,
  AttachmentMeta,
} from "./attachments";

/** Clone / reproduce / match the attached (or linked) reference. */
export function isCloneFromReferenceAsk(task: string, attachmentCount: number): boolean {
  if (attachmentCount <= 0 && !/\bhttps?:\/\//i.test(task)) return false;
  const t = String(task || "").toLowerCase().trim();
  if (!t) return attachmentCount > 0; // image-only → treat as subject compose/clone candidate
  return (
    /\b(clone|recreate|reproduce|remake|replicate|mirror|match|copy)\b/.test(t) ||
    /\b(based on|from)\b[\s\S]{0,40}\b(attached|attachment|screenshot|image|photo|reference)\b/.test(
      t,
    ) ||
    /\b(screenshot|attached image|design comp)\b[\s\S]{0,60}\b(website|site|page|landing)\b/.test(t)
  );
}

/**
 * Soft heuristic for attachment+compose asks.
 * Prefer LLM intent clarify (INTENT toggle) for typos / other languages —
 * this regex is the fallback when intent clarify is off or fails.
 * Structural honesty may still FORCE compose when clone+attachments (see intent-clarify).
 */
export function isAttachmentComposeAsk(task: string, attachmentCount: number): boolean {
  if (attachmentCount <= 0) return false;
  const t = String(task || "").toLowerCase().trim();
  if (!t) return true; // image-only → compose subject
  // Pure vision Q&A is not compose.
  if (
    /\b(what do you see|describe (the|this)|who (is|are) (this|that)|tell me what you see)\b/.test(t) &&
    !/\b(make|build|create|design|showcase|website|webgl|page|site|ui|clone|recreate)\b/.test(t)
  ) {
    return false;
  }
  if (isCloneFromReferenceAsk(t, attachmentCount)) return true;
  const openUi =
    /\b(impress|showcase|landing\s*page|frontend\s*(dev|skill|craft)|data-dense|instrument\s*ui)\b/.test(
      t,
    ) ||
    /\b(make|build|design|create)\b[\s\S]{0,80}\b(html|ui|page|interface|dashboard|website|site|webgl)\b/.test(
      t,
    ) ||
    /\b(improve|overhaul|redesign)\b[\s\S]{0,60}\b(design|ui|look|generic|html|page)\b/.test(t) ||
    /\b10x\b/.test(t);
  if (openUi) return true;
  return (
    /\b(showcase|feature|display|present)\b/.test(t) ||
    /\b(this|these)\b[\s\S]{0,40}\b(in|with|using)\b[\s\S]{0,40}\b(theme|style|look|aesthetic|vibe)\b/.test(
      t,
    ) ||
    /\b(in|with|using)\b[\s\S]{0,30}\b(that|those|the)\b[\s\S]{0,20}\b(theme|style|look)\b/.test(t) ||
    /\b(make|build|create|design)\b[\s\S]{0,60}\b(from|with|of|around)\b[\s\S]{0,40}\b(this|image|photo|pic)\b/.test(
      t,
    ) ||
    /\bwebgl\b/.test(t)
  );
}

/** @deprecated use stageAttachmentsToWorkdir — kept for call sites / smoke. */
export function stageSubjectAssets(
  projectRoot: string,
  metas: AttachmentMeta[],
): string[] {
  return stageAttachmentsToWorkdir(projectRoot, metas).map((s) => s.workPath);
}

export function attachmentComposeConstraint(
  staged: StagedWorkAttachment[] | string[],
  opts: { cloneFromReference?: boolean } = {},
): string {
  const paths =
    staged.length === 0
      ? ["./clasp-attach-0.jpg (write the attached image into the project if missing)"]
      : typeof staged[0] === "string"
        ? (staged as string[]).map((n) => `./${n}`)
        : (staged as StagedWorkAttachment[]).map(
            (s) => `./${s.workPath} (tag=${s.tag})`,
          );
  const clone = !!opts.cloneFromReference;
  return [
    clone
      ? "## ATTACHED IMAGE → SITE CLONE (REFERENCE = GROUND TRUTH)"
      : "## ATTACHED IMAGE → COMPOSE (SUBJECT + THEME)",
    clone
      ? "The user attached screenshot(s) / comps AND asked to clone/reproduce the design."
      : "The user attached image(s) AND asked you to build/showcase something with them.",
    "Interpolate — do not treat the image as 'unrelated' to themes/baseline.",
    "",
    "### Ordered workflow (mandatory)",
    "1) VISION-READ the attachments: sections, type hierarchy, palette, motion, what is on screen.",
    clone
      ? "2) RECREATE the page in HTML/CSS/JS (and WebGL/canvas/SVG when the shot shows 3D/motion) — " +
        "match layout, type, chrome, and centerpiece. The screenshot is a REFERENCE, not a texture pack."
      : "2) WRITE an original delivery that features the subject pixels.",
    clone
      ? "3) Do NOT drop clasp-attach-* as the hero sculpture / photo-in-a-card stand-in for the 3D form. " +
        "Optional tiny corner reference is fine; the first viewport must be a recreation."
      : "3) WIRE staged files as VISIBLE page media in the first viewport:\n" +
        `   ${paths.join(", ")}\n` +
        "   Prefer <img> or full-bleed CSS background — NOT a TextureLoader 'material accent' on particles.",
    "4) WebGL/Spline/shaders when the reference itself uses them (or after structure already matches).",
    "   Capability-flex language must NOT override fidelity to the shot.",
    "5) AFTER write: craft review vs ## STANDARD (portable bar). Baseline samples = quality check only.",
    "   Do NOT restyle into corpus cyber/industrial skins. Do NOT import fonts/hex/classes from baseline.",
    "",
    "### Hard rules",
    clone
      ? "- Clone = recreate. Pasting the screenshot as the centerpiece is REJECTED."
      : "- SUBJECT pixels must dominate the first viewport — not a caption about them.",
    clone
      ? "- Failure mode: photo-in-a-card / opacity-0 overlay theater instead of rebuilding the UI+form."
      : "- Failure mode: cyan/WebGL particle field + HUD with no photo, or TextureLoader-only accent.",
    "- Multi-attach: map each clasp-attach-* to a section (compose) or explain unused in assessment.",
    "- MUST write_file/edit_file this run — open_preview of an old page is NOT delivery.",
    "finish rejects weak subject refs (compose), screenshot-as-hero cheats (clone), and fidelity theater.",
  ].join("\n");
}

/** Any mention of local raster / TextureLoader — NOT enough to finish compose. */
export function htmlHasWeakLocalImageRef(html: string): boolean {
  const h = String(html || "");
  if (!h.trim()) return false;
  if (/clasp-attach-\d+\.(jpe?g|png|webp|gif)/i.test(h)) return true;
  if (/clasp-subject-\d+\.(jpe?g|png|webp|gif)/i.test(h)) return true;
  if (/<img\b[^>]*\bsrc\s*=\s*['"][^'"]+\.(jpe?g|png|webp|gif)/i.test(h)) return true;
  if (/url\s*\(\s*['"]?[^)'"]+\.(jpe?g|png|webp|gif)/i.test(h)) return true;
  if (
    /(?:TextureLoader|loadTexture|THREE\.Texture)\b[\s\S]{0,200}\.(jpe?g|png|webp|gif)/i.test(h)
  ) {
    return true;
  }
  if (
    /\.(jpe?g|png|webp|gif)['"`]\s*[,)]/.test(h) &&
    /texture|ImageBitmap|createImageBitmap|new Image/i.test(h)
  ) {
    return true;
  }
  return false;
}

/**
 * Dominant / first-viewport subject — required to finish COMPOSE (feature the photo).
 * Not required for CLONE (screenshot is reference to recreate). TextureLoader accents,
 * opacity:0 overlays, and generic non-staged jpgs do NOT qualify.
 */
export function htmlHasStrongLocalImageRef(html: string): boolean {
  const h = String(html || "");
  if (!h.trim()) return false;

  const hiddenNearby = (chunk: string): boolean =>
    /(?:opacity\s*:\s*0(?:\.0+)?\b|display\s*:\s*none\b|visibility\s*:\s*hidden\b|width\s*:\s*[0-3](?:\.\d+)?px\b|height\s*:\s*[0-3](?:\.\d+)?px\b)/i.test(
      chunk,
    );

  // Explicit <img> to clasp-attach / clasp-subject only
  const imgRe =
    /<img\b([^>]*)\bsrc\s*=\s*['"]([^'"]*(?:clasp-attach|clasp-subject)-\d+\.(?:jpe?g|png|webp|gif))['"]([^>]*)>/gi;
  let img: RegExpExecArray | null;
  while ((img = imgRe.exec(h)) !== null) {
    const tag = `${img[1]} ${img[3]}`;
    const aroundStart = Math.max(0, img.index - 180);
    const around = h.slice(aroundStart, img.index + img[0].length + 180);
    if (hiddenNearby(tag) || hiddenNearby(around)) continue;
    if (/\b(?:aria-hidden\s*=\s*['"]true['"]|hidden\b)/i.test(tag)) continue;
    return true;
  }

  // Full-bleed / hero CSS background with clasp-attach / clasp-subject
  const bgRe =
    /(?:background(?:-image)?\s*:\s*[^;{]*url\s*\(\s*['"]?[^)'"]*((?:clasp-attach|clasp-subject)-\d+\.(?:jpe?g|png|webp|gif))[^)]*\))/gi;
  let bg: RegExpExecArray | null;
  while ((bg = bgRe.exec(h)) !== null) {
    const aroundStart = Math.max(0, bg.index - 220);
    const around = h.slice(aroundStart, bg.index + bg[0].length + 120);
    if (hiddenNearby(around)) continue;
    return true;
  }

  // Video poster / source with attach
  if (
    /<(?:video|source)\b[^>]*(?:src|poster)\s*=\s*['"][^'"]*(?:clasp-attach|clasp-subject)-\d+/i.test(
      h,
    )
  ) {
    const m = /<(?:video|source)\b[^>]*(?:src|poster)\s*=\s*['"][^'"]*(?:clasp-attach|clasp-subject)-\d+[^>]*>/i.exec(
      h,
    );
    if (m) {
      const aroundStart = Math.max(0, (m.index || 0) - 180);
      const around = h.slice(aroundStart, (m.index || 0) + m[0].length + 120);
      if (!hiddenNearby(around) && !hiddenNearby(m[0])) return true;
    }
  }
  return false;
}

/**
 * Clone cheat: visible clasp-attach used as the hero sculpture / photo card
 * instead of recreating the UI. Returns true when the staged shot is dominant media.
 */
export function htmlIsCloneScreenshotHeroCheat(html: string): boolean {
  if (!htmlHasStrongLocalImageRef(html)) return false;
  return true;
}

/**
 * Evidence the page recreates craft (not a photo drop-in): WebGL, canvas drawing,
 * substantial SVG, or layered CSS hero chrome without a strong attach hero.
 */
export function htmlHasCloneRecreationSignal(html: string): boolean {
  const h = String(html || "");
  if (!h.trim()) return false;
  // Real WebGL scene — not TextureLoader-only accent on an empty canvas.
  if (
    /WebGLRenderer|new\s+THREE\.(Scene|Mesh|Group|PerspectiveCamera)\b/i.test(h)
  ) {
    return true;
  }
  if (
    /<canvas\b/i.test(h) &&
    /getContext\s*\(\s*['"](?:webgl2?|2d)['"]/i.test(h) &&
    !/TextureLoader/.test(h)
  ) {
    return true;
  }
  // 2d canvas with draw loop (particles/grid) counts when not just loading the shot.
  if (
    /getContext\s*\(\s*['"]2d['"]/i.test(h) &&
    /requestAnimationFrame/i.test(h) &&
    !htmlHasStrongLocalImageRef(h)
  ) {
    return true;
  }
  if (/<svg\b[\s\S]{500,}<\/svg>/i.test(h)) return true;
  // Layered immersive CSS hero without dumping the screenshot as the sculpture.
  if (
    !htmlHasStrongLocalImageRef(h) &&
    /grid-template|clip-path|mix-blend|backdrop-filter|position:\s*fixed/i.test(h) &&
    /\b(LET'S TALK|MENU\s*\+|Designed to mean|HOLD TO|START A PROJECT)\b/i.test(h)
  ) {
    return true;
  }
  return false;
}

/** @deprecated use htmlHasWeakLocalImageRef / htmlHasStrongLocalImageRef */
export function htmlReferencesLocalImage(html: string): boolean {
  return htmlHasWeakLocalImageRef(html);
}

/** Which clasp-attach-N stems appear in the HTML. */
export function listedAttachmentTagsInHtml(html: string): string[] {
  const found = new Set<string>();
  for (const m of String(html || "").matchAll(/clasp-attach-(\d+)\.(jpe?g|png|webp|gif)/gi)) {
    found.add(`clasp-attach-${m[1]}`);
  }
  for (const m of String(html || "").matchAll(/clasp-subject-(\d+)\.(jpe?g|png|webp|gif)/gi)) {
    found.add(`clasp-subject-${m[1]}`);
  }
  return [...found].sort();
}

/**
 * Assessment must speak to screenshot/attachment fidelity — not only baseline CSS.
 * Requires attach/clasp-attach mention AND at least one concrete cue.
 */
export function assessmentAddressesAttachmentFidelity(assessment: string): boolean {
  const a = String(assessment || "");
  if (!a.trim()) return false;
  if (
    /\b(inspired by|reviewed craft density|craft density|baseline (css|sample)|token mapping)\b/i.test(
      a,
    ) &&
    !/\b(clasp-attach|attach(?:ed|ment)?|screenshot)\b/i.test(a)
  ) {
    return false;
  }
  const namesAttach = /\b(clasp-attach|attach(?:ed|ment)?s?|screenshot|subject\s+image)\b/i.test(
    a,
  );
  const concreteCue =
    /\b(palette|colors?|typograph\w*|typeface|fonts?|layout|hierarch\w*|composition|sections?|first\s+viewport|hero|nav(?:igation)?|grid|spacing|contrast|silhouette|logo|headline)\b/i.test(
      a,
    );
  return namesAttach && concreteCue;
}

export const WEAK_SUBJECT_REJECT_MESSAGE =
  "finish not accepted yet: compose ask — subject image is only a WEAK ref " +
  "(e.g. TextureLoader accent / path mention). Put clasp-attach-* as a dominant first-viewport " +
  "<img> or full-bleed background (or clear hero media), not a material accent on particles. " +
  "Revise the structure, then inspect the current artifact against the user's fidelity criterion.";

export const CLONE_SCREENSHOT_HERO_REJECT_MESSAGE =
  "finish not accepted yet: clone ask — clasp-attach-* must NOT be the hero sculpture / photo card. " +
  "The screenshot is REFERENCE ground truth: recreate layout, type, chrome, and the 3D/centerpiece " +
  "in HTML/CSS/canvas/WebGL. Remove the dominant attach <img> stand-in, rebuild the form, and collect current render evidence.";

export const CLONE_RECREATE_REQUIRED_MESSAGE =
  "finish not accepted yet: clone ask — no recreation signal found (WebGL/Three, drawing canvas, " +
  "substantial SVG, or layered CSS hero chrome matching the shot). Do not ship a hollow shell. " +
  "Rebuild the reference in code and inspect the resulting artifact against the original criterion.";

export const FIDELITY_ASSESSMENT_MESSAGE =
  "finish not accepted yet: compose/clone ask — assessment must name fidelity vs attached " +
  "screenshots (what matched / missed: sections, type hierarchy, subject pixels). " +
  "Do not only cite baseline CSS 'craft density' or say 'inspired by'. Rewrite assessment, " +
  "revise the page if short of the shots, then finish.";
