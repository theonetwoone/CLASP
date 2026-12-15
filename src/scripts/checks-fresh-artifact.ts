// Check fresh-artifact intent, structural similarity and rejection of restyled copies.

import {
  assessReskinGate,
  isFreshBuildAsk,
  RESKIN_GATE_REVERT_ENV,
  RESKIN_MAX_REFUSALS,
  type DeliveryEvidence,
} from "../core/agent/delivery-gate";
import {
  analyzeHtmlFingerprint,
  compareFingerprints,
  fingerprintFromEvidence,
  renderPriorDeliveryBlock,
  renderReskinRefusal,
  RESKIN_SIMILARITY_THRESHOLD,
  type DesignFingerprint,
} from "../core/research/design-fingerprint";

type CheckFn = (name: string, ok: boolean, detail?: string) => void;

// Synthetic request with a misspelling and an explicit invitation to research.
export const MEASURED_FRESH_ASK =
  "Could you create an original new seperate site for a different exhibition? " +
  "You are welcome to research as much as necessary before starting.";

const FRESH_POSITIVES = [
  MEASURED_FRESH_ASK,
  "make a new separate site",
  "make a seperate site please",
  "i want a brand-new project",
  "make another standalone page",
  "build a new webpage for the studio",
  "start fresh with a new landing page",
  "start from scratch",
  "start from a blank page",
  "leave index.html untouched",
  "leave index.html untouched and build something new",
  "keep the existing site untouched",
  "don't touch the existing page",
  "rewrite it from scratch",
  // A fresh single-file creation request without the words new or separate.
  "make a single file index html for an exhibition with inventive webdesign, detailed textures and advanced light refraction effects",
  "build a landing page for my studio",
  "create a single-file site about a tide table",
];

const FRESH_NEGATIVES = [
  "make it more original",
  "make it look new",
  "redesign the existing site",
  "redesign the existing page",
  "new version of this page",
  "make another version of this page",
  "add a new section",
  "polish the existing page",
  "improve this page's typography",
  "why does this page look so generic",
  "make the index.html better",
  "make a better version of the landing page",
  "make this landing page more impressive",
  "build on the existing landing page",
];

/** A landing-page delivery with the measured skeleton/effect kit (synthetic, no user content). */
const LANDING_PRIOR = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Vitrea — liquid interfaces</title>
<meta name="description" content="A studio for material-driven products.">
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;600&family=Inter:wght@400;500&display=swap" rel="stylesheet">
<style>
:root { --bg: #07080b; --ink: #f4f6fb; --font-display: "Space Grotesk", sans-serif; }
body { margin:0; background:#07080b; color:#f4f6fb; font-family:"Inter", sans-serif; }
.topbar { display:flex; justify-content:space-between; padding:24px; }
.hero { min-height:70vh; background:#0a0c12; }
.hero h1 { font-family:"Space Grotesk", sans-serif; font-size:clamp(40px,7vw,96px); }
.bento { display:grid; grid-template-columns:repeat(3,1fr); gap:18px; background:#0a0c12; }
.marquee { overflow:hidden; animation:marquee 18s linear infinite; }
@keyframes marquee { from { transform:translateX(0) } to { transform:translateX(-50%) } }
.lens { background:rgba(255,255,255,.06); backdrop-filter:blur(18px); border-radius:32px; }
.cta { background:#0d1018; }
.custom-cursor { position:fixed; width:14px; height:14px; border-radius:50%; mix-blend-mode:difference; }
.grain { position:fixed; inset:0; opacity:.08; }
.reveal { opacity:0; transform:translateY(24px); }
footer { padding:32px; }
</style>
</head>
<body>
<header class="topbar"><a class="brand" href="#">VITREA</a><nav><a href="#work">Work</a></nav></header>
<main>
<section class="hero" id="hero"><h1>Liquid glass interfaces, engineered</h1><p>A studio for material-driven products.</p></section>
<section class="bento" id="features"><h2>Bento of capabilities</h2><div class="card">Prototyping</div></section>
<div class="marquee"><span>Prototyping</span><span>Shading</span></div>
<section class="lens" id="gallery"><h2>Selected work</h2><div class="lens-card">Vessel</div></section>
<section class="cta"><h2>Start a project</h2><a class="button" href="#">Talk to us</a></section>
</main>
<footer><p>Vitrea studio</p></footer>
<div class="custom-cursor" aria-hidden="true"></div>
<div class="grain" aria-hidden="true"></div>
<script>
const io = new IntersectionObserver((entries) => {
  for (const entry of entries) entry.target.classList.toggle("is-visible", entry.isIntersecting);
}, { threshold: 0.2 });
document.querySelectorAll(".reveal").forEach((node) => io.observe(node));
</script>
</body>
</html>`;

/** A second delivery sharing the same skeleton and effect kit — the reskin shape. */
const LANDING_RESKIN = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Carta — new material atlas</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&family=Space+Grotesk:wght@500&display=swap" rel="stylesheet">
<style>
body { margin:0; background:#0b0d12; color:#eef1f7; font-family:"Inter", sans-serif; }
:root { --bg:#0b0d12; --font-display:"Space Grotesk", sans-serif; }
.topbar { padding:20px; }
.hero { min-height:65vh; }
.bento { display:grid; grid-template-columns:repeat(2,1fr); }
.marquee { animation:marquee 24s linear infinite; }
@keyframes marquee { from { transform:translateX(0) } to { transform:translateX(-100%) } }
.lens { background:rgba(255,255,255,.05); backdrop-filter:blur(12px); }
.custom-cursor { position:fixed; mix-blend-mode:difference; }
.grain { opacity:.06; }
.reveal { opacity:0; }
footer { padding:20px; }
</style>
</head>
<body>
<header class="topbar"><a class="brand" href="#">CARTA</a><nav><a href="#index">Index</a></nav></header>
<main>
<section class="hero" id="hero"><h1>Liquid glass experiences, engineered</h1><p>A studio for material-driven brands.</p></section>
<section class="bento" id="features"><h2>Bento of abilities</h2></section>
<div class="marquee"><span>Atlas</span></div>
<section class="lens" id="gallery"><h2>Selected projects</h2></section>
<section class="cta"><h2>Start a project</h2></section>
</main>
<footer><p>Carta studio</p></footer>
<div class="custom-cursor"></div>
<div class="grain"></div>
<script>
const io = new IntersectionObserver((entries) => entries.forEach((e) => e.target.classList.toggle("on", e.isIntersecting)));
</script>
</body>
</html>`;

// Change text, fonts and colors while retaining structure and effects. The architecture comparison
// must still catch the copy.
const LANDING_RESKIN_CHANGED_SKIN = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Atlas — an archive of imagined geographies</title>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:wght@300;600&family=IBM+Plex+Mono:wght@400&display=swap" rel="stylesheet">
<style>
body { margin:0; background:#f2ecdd; color:#1d1a13; font-family:"Fraunces", Georgia, serif; }
:root { --paper:#f2ecdd; --ink:#1d1a13; --mono:"IBM Plex Mono", monospace; }
.topbar { display:flex; justify-content:space-between; padding:22px; border-bottom:1px solid #d8cfb9; }
.hero { min-height:68vh; background:#f2ecdd; }
.hero h1 { font-family:"Fraunces", serif; font-size:clamp(46px,8vw,110px); }
.bento { display:grid; grid-template-columns:repeat(2,1fr); gap:20px; background:#e8dfc9; }
.marquee { overflow:hidden; animation:marquee 20s linear infinite; }
@keyframes marquee { from { transform:translateX(0) } to { transform:translateX(-50%) } }
.lens { background:rgba(29,26,19,.04); backdrop-filter:blur(10px); border-radius:28px; }
.cta { background:#e8dfc9; }
.custom-cursor { position:fixed; width:16px; height:16px; border-radius:50%; mix-blend-mode:multiply; }
.grain { position:fixed; inset:0; opacity:.14; }
.reveal { opacity:0; transform:translateY(20px); }
footer { padding:30px; border-top:1px solid #d8cfb9; }
</style>
</head>
<body>
<header class="topbar"><a class="brand" href="#">CARTA</a><nav><a href="#chapters">Chapters</a></nav></header>
<main>
<section class="hero" id="hero"><h1>Every map invents the places it leaves out</h1><p>An atlas of places that were never there.</p></section>
<section class="bento" id="chapters"><h2>Chapters, postcards and ledgers</h2><div class="card">Chapter one</div></section>
<div class="marquee"><span>Atlas</span><span>Postcards</span></div>
<section class="lens" id="postcards"><h2>Postcards from the survey</h2><div class="lens-card">Plate IV</div></section>
<section class="cta"><h2>Take the atlas home</h2><a class="button" href="#">Request a copy</a></section>
</main>
<footer><p>Carta press</p></footer>
<div class="custom-cursor" aria-hidden="true"></div>
<div class="grain" aria-hidden="true"></div>
<script>
const io = new IntersectionObserver((entries) => {
  for (const entry of entries) entry.target.classList.toggle("on", entry.isIntersecting);
}, { threshold: 0.15 });
document.querySelectorAll(".reveal").forEach((node) => io.observe(node));
</script>
</body>
</html>`;

/** An independent page architecture: an editorial archive, not a landing page. */
const EDITORIAL_ARCHIVE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Field Notes — archive of printed matter</title>
<link href="https://fonts.googleapis.com/css2?family=Newsreader:wght@400;600&display=swap" rel="stylesheet">
<style>
body { margin:0; background:#f7f3ea; color:#211d16; font-family:"Newsreader", Georgia, serif; }
nav { display:flex; gap:16px; padding:18px 24px; border-bottom:1px solid #d8d0c0; }
main.archive { max-width:980px; margin:0 auto; padding:48px 24px; }
h1 { font-size:clamp(32px,5vw,64px); font-weight:600; }
article { padding:24px 0; border-bottom:1px solid #e3dccd; }
table { width:100%; border-collapse:collapse; }
aside.sidebar { max-width:980px; margin:0 auto; padding:24px; color:#5c5548; }
footer { padding:24px; border-top:1px solid #d8d0c0; }
</style>
</head>
<body>
<nav><a>Field Notes</a><a>Issues</a></nav>
<main class="archive">
<h1>Archive of printed matter</h1>
<article><h2>Issue 14: the measured page</h2><p>Essays on print and place.</p></article>
<article><h2>Issue 13: marginalia</h2><p>Notes from the reading room.</p></article>
<table><thead><tr><th>Issue</th><th>Year</th></tr></thead><tbody><tr><td>14</td><td>2026</td></tr></tbody></table>
</main>
<aside class="sidebar"><h2>Colophon</h2><p>Set in Newsreader.</p></aside>
<footer><p>Field Notes</p></footer>
</body>
</html>`;

/** Minimal DeliveryEvidence — only the fields this gate reads are meaningful. */
function evidence(overrides: Partial<DeliveryEvidence> = {}): DeliveryEvidence {
  return {
    baselineReads: [],
    uiWrites: [],
    reviewedAfterWrite: false,
    expectationsServed: false,
    standardServed: false,
    freshBuildAsk: true,
    taskText: MEASURED_FRESH_ASK,
    priorDeliveryFingerprint: analyzeHtmlFingerprint(LANDING_PRIOR),
    priorArtifactPath: "index.html",
    ...overrides,
  };
}

function htmlFiles(entries: Array<[string, string]>): Map<string, string> {
  return new Map(entries);
}

export async function runFreshArtifactCheck(checkFn: CheckFn): Promise<void> {
  const failures: string[] = [];
  const check: CheckFn = typeof checkFn === "function"
    ? checkFn
    : (name, ok, detail) => {
        if (!ok) failures.push(name);
        console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
      };

  // ------------------------------------------------------------------ (a) the classifier
  const missedPositive = FRESH_POSITIVES.filter((task) => !isFreshBuildAsk(task));
  check(
    "(a1) the measured failing ask and fresh-artifact phrasings are FRESH builds",
    missedPositive.length === 0,
    missedPositive.length ? `missed: ${JSON.stringify(missedPositive)}` : `${FRESH_POSITIVES.length} positives matched`,
  );

  const falsePositive = FRESH_NEGATIVES.filter((task) => isFreshBuildAsk(task));
  check(
    "(a2) revision asks that mention \"new\" stay revisions (no fresh-build match)",
    falsePositive.length === 0,
    falsePositive.length ? `matched: ${JSON.stringify(falsePositive)}` : `${FRESH_NEGATIVES.length} negatives rejected`,
  );

  check(
    "(a3) the measured misspelling \"seperate\" is classified, not silently dropped",
    isFreshBuildAsk(MEASURED_FRESH_ASK) && /seperate/.test(MEASURED_FRESH_ASK),
    "",
  );

  // ------------------------------------------------------------------ (b) the fingerprint
  const prior = analyzeHtmlFingerprint(LANDING_PRIOR);
  const reskin = analyzeHtmlFingerprint(LANDING_RESKIN);
  const editorial = analyzeHtmlFingerprint(EDITORIAL_ARCHIVE);
  const landingComparison = compareFingerprints(prior, reskin);
  const editorialComparison = compareFingerprints(prior, editorial);
  check(
    "(b1) two deliveries sharing the landing skeleton/effect kit score at/above the reskin bar",
    landingComparison.score >= RESKIN_SIMILARITY_THRESHOLD &&
      landingComparison.sharedSections.includes("hero") &&
      landingComparison.sharedSections.includes("footer") &&
      landingComparison.sharedEffects.includes("custom-cursor") &&
      landingComparison.sharedEffects.includes("grain"),
    JSON.stringify({
      score: landingComparison.score,
      threshold: RESKIN_SIMILARITY_THRESHOLD,
      sharedSections: landingComparison.sharedSections,
      sharedEffects: landingComparison.sharedEffects,
    }),
  );
  // The appearance changes materially while the architecture is preserved.
  const changedSkin = analyzeHtmlFingerprint(LANDING_RESKIN_CHANGED_SKIN);
  const changedSkinComparison = compareFingerprints(prior, changedSkin);
  check(
    "(b1b) a changed-skin reskin (new theme, fonts, headings, copy; same architecture) is still flagged",
    changedSkinComparison.score >= RESKIN_SIMILARITY_THRESHOLD &&
      changedSkinComparison.sharedFonts.length === 0 &&
      changedSkinComparison.sharedHeadings.length === 0 &&
      changedSkin.fonts.includes("Fraunces") &&
      changedSkin.palette === "light",
    JSON.stringify({
      score: changedSkinComparison.score,
      threshold: RESKIN_SIMILARITY_THRESHOLD,
      sharedSections: changedSkinComparison.sharedSections,
      sharedEffects: changedSkinComparison.sharedEffects,
      sharedFonts: changedSkinComparison.sharedFonts,
      palette: changedSkin.palette,
    }),
  );
  check(
    "(b2) an independent page architecture (editorial archive) scores below the bar",
    editorialComparison.score < RESKIN_SIMILARITY_THRESHOLD,
    JSON.stringify({ score: editorialComparison.score, sections: editorial.sections, effects: editorial.effects }),
  );
  check(
    "(b3) fingerprints are evidence-safe: a JSON round-trip re-hydrates (the loop stores them as unknown)",
    (() => {
      const roundTripped = fingerprintFromEvidence(JSON.parse(JSON.stringify(prior)) as unknown);
      return !!roundTripped &&
        roundTripped.title === prior.title &&
        roundTripped.sections.join("|") === prior.sections.join("|") &&
        roundTripped.effects.join("|") === prior.effects.join("|");
    })(),
    JSON.stringify({ title: prior.title, sections: prior.sections, palette: prior.palette }),
  );
  check(
    "(b4) an empty/malformed evidence value is rejected instead of compared as a page",
    fingerprintFromEvidence(null) === null &&
      fingerprintFromEvidence({}) === null &&
      fingerprintFromEvidence("index.html") === null,
    "",
  );

  // ------------------------------------------------------------------ (c) the prior-delivery block
  const block = renderPriorDeliveryBlock({
    path: "index.html",
    bytes: LANDING_PRIOR.length,
    fingerprint: prior,
  });
  check(
    "(c1) the prior-delivery block names the path and the prior page's title",
    block.startsWith("## PRIOR DELIVERY — NOT A TEMPLATE") &&
      block.includes("index.html") &&
      block.includes("Vitrea"),
    block.split("\n").slice(0, 3).join(" | "),
  );
  check(
    "(c2) the prior-delivery block carries explicit do-not constraints and demands a different architecture",
    /do not edit/i.test(block) &&
      /do not reuse/i.test(block) &&
      /shown only so you do NOT repeat it/i.test(block) &&
      /different page architecture/i.test(block) &&
      /not a template/i.test(block),
    "",
  );
  check(
    "(c3) the prior-delivery block contains NO page source — no markup, CSS or script",
    !/<[a-z!/]/i.test(block) && !/class=/i.test(block) && !/backdrop-filter/i.test(block),
    JSON.stringify(block.slice(0, 240)),
  );

  // ------------------------------------------------------------------ (d) the finish gate
  const similar = htmlFiles([["carta.html", LANDING_RESKIN]]);
  const similarDecision = assessReskinGate(evidence(), similar);
  check(
    "(d1) a fresh-build delivery that repeats the prior skeleton is refused, naming the shared shapes",
    similarDecision.ok === false &&
      similarDecision.code === "reskin-prior-delivery" &&
      /not accepted yet/i.test(String(similarDecision.message)) &&
      String(similarDecision.message).includes("index.html") &&
      String(similarDecision.message).includes("carta.html") &&
      /custom-cursor/.test(String(similarDecision.message)) &&
      /two deliberate departures/i.test(String(similarDecision.message)),
    JSON.stringify(similarDecision).slice(0, 300),
  );

  const differentDecision = assessReskinGate(evidence(), htmlFiles([["archive.html", EDITORIAL_ARCHIVE]]));
  check(
    "(d2) a delivery with a different page architecture passes the same gate",
    differentDecision.ok === true,
    JSON.stringify(differentDecision),
  );

  const noPriorDecision = assessReskinGate(
    evidence({ priorDeliveryFingerprint: undefined }),
    similar,
  );
  const noHtmlDecision = assessReskinGate(evidence(), htmlFiles([["styles.css", "body{margin:0}"]]));
  check(
    "(d3) the gate is inert without a prior fingerprint or without delivered HTML",
    noPriorDecision.ok === true && noHtmlDecision.ok === true,
    JSON.stringify({ noPrior: noPriorDecision, noHtml: noHtmlDecision }),
  );

  const revisionDecision = assessReskinGate(
    evidence({ freshBuildAsk: false }),
    similar,
  );
  check(
    "(d4) the gate is inert for non-fresh-build asks (revisions are not measured against this bar)",
    revisionDecision.ok === true,
    JSON.stringify(revisionDecision),
  );

  // Bounded: two corrective refusals, then the same delivery passes with the limitation stated.
  const boundedEvidence = evidence();
  const firstAttempt = assessReskinGate(boundedEvidence, similar);
  if (!firstAttempt.ok) boundedEvidence.reskinAttempts = (boundedEvidence.reskinAttempts ?? 0) + 1;
  const secondAttempt = assessReskinGate(boundedEvidence, similar);
  if (!secondAttempt.ok) boundedEvidence.reskinAttempts = (boundedEvidence.reskinAttempts ?? 0) + 1;
  const thirdAttempt = assessReskinGate(boundedEvidence, similar);
  check(
    `(d5) the refusal is bounded to ${RESKIN_MAX_REFUSALS} corrective passes, then becomes inert`,
    RESKIN_MAX_REFUSALS === 2 &&
      firstAttempt.ok === false &&
      secondAttempt.ok === false &&
      thirdAttempt.ok === true &&
      thirdAttempt.code === "reskin-bounded",
    JSON.stringify({
      max: RESKIN_MAX_REFUSALS,
      first: firstAttempt.ok,
      second: secondAttempt.ok,
      third: thirdAttempt,
    }),
  );

  // REVERT PROOF: one env var restores the pre-change world for the SAME delivery.
  const previousRevert = process.env[RESKIN_GATE_REVERT_ENV];
  let revertedDecision;
  try {
    process.env[RESKIN_GATE_REVERT_ENV] = "1";
    revertedDecision = assessReskinGate(evidence(), similar);
  } finally {
    if (previousRevert === undefined) delete process.env[RESKIN_GATE_REVERT_ENV];
    else process.env[RESKIN_GATE_REVERT_ENV] = previousRevert;
  }
  const afterRevertRestore = assessReskinGate(evidence(), similar);
  check(
    "(d6) CLASP_REVERT_RESKIN_GATE=1 makes the same reskin pass, and removing it refuses again",
    RESKIN_GATE_REVERT_ENV === "CLASP_REVERT_RESKIN_GATE" &&
      revertedDecision?.ok === true &&
      afterRevertRestore.ok === false,
    JSON.stringify({ reverted: revertedDecision, restored: afterRevertRestore.ok }),
  );

  // The refusal text itself: names the prior path, the measured score and what must change.
  const refusal = renderReskinRefusal({
    score: landingComparison.score,
    shared: {
      sharedSections: landingComparison.sharedSections,
      sharedEffects: landingComparison.sharedEffects,
      sharedFonts: landingComparison.sharedFonts,
      sharedHeadings: landingComparison.sharedHeadings,
    },
    priorPath: "index.html",
  });
  check(
    "(d7) the refusal names the prior page, the measured similarity and the required restructure",
    refusal.includes("index.html") &&
      new RegExp(`${Math.round(landingComparison.score * 100)}%`).test(refusal) &&
      /different page architecture/i.test(refusal) &&
      /two deliberate departures/i.test(refusal),
    refusal.split("\n").slice(0, 2).join(" | "),
  );

  if (typeof checkFn !== "function" && failures.length) {
    throw new Error(`${failures.length} fresh-artifact check(s) failed: ${failures.join("; ")}`);
  }
}

/** Direct run (`node dist/scripts/checks-fresh-artifact.js`) — the same checks, exit 1 on failure. */
if (require.main === module) {
  runFreshArtifactCheck((name, ok, detail) => {
    console.log(`${ok === false ? "  FAIL" : "  ok  "} ${name}${detail ? ` :: ${detail}` : ""}`);
    if (!ok) process.exitCode = 1;
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
