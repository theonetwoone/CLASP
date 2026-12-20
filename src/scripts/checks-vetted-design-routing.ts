// Offline selection and source provenance. Every network path uses a fixture.
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { buildDesignResearchPlan, formatDesignResearchPlanForPrompt, rankDesignSearchHits } from "../core/research/design-research-brain";
import { allCuratedDesignHosts, matchDesignResearchDomain } from "../core/research/design-sources";
import { renderResearchBlock } from "../core/context/research";
import { webSearch } from "../core/research/web-search";
import { buildResearchBrief } from "../core/research/brief";

async function main() {
  process.env.CLASP_DESIGN_DNA_TOOLS ||= path.resolve("scripts/design-dna");
  // Task judgment can activate discovery in any language. Vocabulary does
  // not grant a lookup, pick a visual category or emit stock queries.
  const explore = { taskVisualNeed: "explore" } as const;
  const briefs = [
    "Find minimal editorial website inspiration for an architecture studio",
    "Find WebGL motion inspiration for a cinematic portfolio",
    "Design an accessible SaaS dashboard with keyboard navigation",
    "Design a mobile ecommerce checkout form with validation",
    "可否讓這件作品帶給人驚喜",
  ];
  const editorial = buildDesignResearchPlan(briefs[0], explore);
  for (const task of briefs) {
    const plan = buildDesignResearchPlan(task, explore);
    assert.ok(plan.active);
    assert.deepEqual(plan, editorial);
    assert.deepEqual(plan.categories, []);
    assert.deepEqual(plan.preferredDomains, []);
    const prompt = formatDesignResearchPlanForPrompt(plan);
    assert.match(prompt, /visualReferences=true/);
    assert.doesNotMatch(prompt, /Curated leads|search ideas|typography|dashboard|awwwards|brutalis|glassmorphism/i);
  }
  for (const task of ["An impressive answer", "Fix a motion API", "Discuss the form of a proposal", ...briefs]) {
    assert.equal(buildDesignResearchPlan(task).active, false);
    assert.doesNotMatch(renderResearchBlock("auto", { task }), /visualReferences=true|Frontend /);
  }
  const task = "Make something surprising";
  assert.match(renderResearchBlock("auto", { task, ...explore, taskResearchNeed:"not_needed" }), /visualReferences=true/);
  assert.doesNotMatch(renderResearchBlock("auto", { task, ...explore, projectLed: true }), /visualReferences=true/);
  assert.doesNotMatch(renderResearchBlock("auto", { task, ...explore, attachmentCount: 1 }), /visualReferences=true/);
  assert.equal(renderResearchBlock("off", { task, ...explore }), "");
  assert.equal(buildDesignResearchPlan(briefs[1], { taskVisualNeed:"locked", uiOutcome:true }).active, false);
  assert.equal(buildDesignResearchPlan("Make a website without external research", explore).active, false);
  assert.equal(buildDesignResearchPlan("Recreate the attached screenshot as a website", { ...explore, attachmentCount: 1 }).active, false);
  const selected = buildDesignResearchPlan(task, {sourceCategories:["accessibility", "forms"]});
  assert.ok(selected.preferredDomains.includes("w3.org") && selected.preferredDomains.includes("formdesignpatterns.com"));
  const catalog = allCuratedDesignHosts();
  for (const venue of ["awwwards.com","fontsinuse.com","minimal.gallery","webgpu.com","60fps.design","refero.design","baymard.com"])
    assert.ok(matchDesignResearchDomain(venue, catalog), venue);
  assert.equal(matchDesignResearchDomain("https://awwwards.com.bad.example/", catalog), null);

  const hit = (url: string, title: string) => ({ url, title, snippet: "fixture" });
  const inputs = [
    hit("https://fontsinuse.com/a", "Editorial typefaces"),
    hit("https://fontsinuse.com/b", "Editorial typefaces"),
    hit("https://www.typewolf.com/c", "Editorial typefaces"),
    hit("https://studio.example/", "Editorial architecture studio typefaces"),
  ];
  assert.deepEqual(rankDesignSearchHits(inputs, editorial.preferredDomains).map(row => row.url), inputs.map(row => row.url));
  const ranked = rankDesignSearchHits(inputs, editorial.preferredDomains, { query: "editorial architecture studio", reRankToCatalog: true });
  assert.deepEqual(ranked.map(row => row.url), [inputs[3].url, inputs[0].url, inputs[2].url, inputs[1].url]);

  const pages: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    pages.push(url.hostname);
    const text = url.searchParams.get("format") === "rss"
      ? "<rss><channel><item><title>Awwwards</title><link>https://www.awwwards.com/websites/</link><description>Collection of designs.</description></item></channel></rss>"
      : url.hostname === "minimal.gallery"
        ? '<a href="https://observed.example/">Editorial architecture studio</a><a href="https://second.example/">Archive</a>'
        : "<html>no results</html>";
    return new Response(text, { status: 200 });
  }) as typeof fetch;
  const result = await webSearch("minimal editorial website inspiration", {
    visualReferences:true, fetchImpl, galleryHosts: ["minimal.gallery"], maxResults: 2,
  });
  assert.equal(result.hits.length, 2);
  assert.equal(result.hits[0].url, "https://observed.example");
  assert.equal(result.hits[0].galleryHost, "minimal.gallery");
  assert.equal(result.hits[0].galleryUrl, "https://minimal.gallery/");
  assert.ok(!pages.includes("www.awwwards.com") && !pages.includes("observed.example"));

  // Listing layouts observed on Minimal Gallery, Httpster and One Page Love.
  // Keep the label and later category links bound to the same outbound project.
  const listings = new Map([
    ["minimal.gallery", `
      <a href="https://named.example" title="Visit website" aria-label="Visit Abel &amp; Co website"><svg></svg></a>
      <a href="https://alt.example"><img src="local.jpg" alt="Index &#x2014; Vol. 2"></a>
      <script>const text = '<a href="https://script.example/">Hidden</a>'</script>
      <a data-href="https://data.example/" href="/internal">Detail</a>
      <a href="https://user:pass@credentials.example/">Hidden</a>
      <a href="https://127.0.0.1/">Hidden</a>`],
    ["httpster.net", `
      <article><a class="Preview__title" href="/website/journal/">Field Journal</a><a href="https://field.example/?ref=listing">Visit</a></article>
      <article class="Preview Preview--sponsored"><a href="https://sponsor.example/">Sponsor</a></article>
      <a href="https://www.footer.design/">Footer Design Gallery</a>
      <a href="https://other.example/collections/">Best examples</a>`],
    ["onepagelove.com", `
      <div class="thumb thumb-inspiration"><span class="thumb-template-label">$39</span><a href="https://demo.example/">Launch demo</a></div>
      <div class="thumb thumb-inspiration"><h2><a href="https://onepagelove.com/item" title="Orion">Orion</a></h2>
        <div><a href="https://orion.example" aria-label="Launch website"><svg></svg></a></div>
        <a href="/genre/portfolio" rel="category">Portfolio</a>
        <a href="/genre/art" rel="category">Art</a></div>
      <div class="thumb thumb-inspiration"><a href="https://next.example/">Visit</a></div>`],
  ]);
  const searchListing = (discoveryRun?: string) => webSearch("art portfolio website inspiration", {
    visualReferences: true, maxResults: 8, galleryHosts: [...listings.keys()], discoveryRun,
    fetchImpl: async input => new Response(listings.get(new URL(String(input)).hostname) ?? "No results"),
  });
  // One inaccessible feed must not suppress the other candidates or disappear
  // from the receipt. An explicit transport must never be replaced by Chromium.
  const mixed = await webSearch("interactive website inspiration", {
    visualReferences:true, galleryHosts:["www.awwwards.com","minimal.gallery"],
    browserSearch:Object.assign(async () => { throw new Error("offline"); }, {
      readGallery:async () => { throw new Error("Unexpected listing transport"); },
    }),
    fetchImpl:async input => {
      const host = new URL(String(input)).hostname;
      if (host === "www.awwwards.com") return new Response("Forbidden", {status:403});
      return new Response(listings.get(host) ?? "No results");
    },
  });
  assert.ok(mixed.hits.some(hit => hit.galleryHost === "minimal.gallery"));
  assert.equal(mixed.galleryIssues?.filter(v=>v.includes("HTTP 403")).length,2);
  assert.ok(!mixed.error);
  const picked = (await searchListing("fixed")).hits;
  assert.deepEqual(picked, (await searchListing("fixed")).hits);
  assert.equal(picked[0].url, "https://orion.example");
  assert.match(picked[0].title, /^Orion /);
  assert.match(picked[0].snippet, /Portfolio, Art/);
  assert.equal(picked.find(hit => hit.url === "https://next.example")?.snippet, "One Page Love");
  assert.equal(picked.length, 5);
  assert.ok(picked.some(hit => hit.title.startsWith("Abel & Co ")));
  assert.ok(picked.some(hit => hit.title.startsWith("Index — Vol. 2 ")));
  assert.ok(picked.some(hit => hit.title.startsWith("Field Journal ")));
  assert.deepEqual((await searchListing()).hits.map(row => row.url).sort(), picked.map(row => row.url).sort());

  // The author explores one hypothesis. The gallery must still expose the
  // requested subject and a different venue, while general search keeps the query.
  const sample = async (designTask: string, discoveryRun: string, mixed: boolean) => {
    const query = "Kinetic navigation website inspiration";
    const result = await webSearch(query, {
      designTask, discoveryRun, visualReferences:true, maxResults:6,
      galleryHosts:["minimal.gallery","httpster.net","onepagelove.com"],
      fetchImpl:async input => {
        const url = new URL(String(input));
        assert.ok(!url.href.includes("privateCANARY"));
        assert.ok(!url.hostname.includes("awwwards"));
        if (url.hostname === "minimal.gallery") return new Response(
          '<a href="https://one.example">Kinetic navigation</a><a href="https://two.example">Kinetic</a>');
        if (url.hostname === "httpster.net") return new Response('<a href="https://three.example">Orchard</a>');
        if (url.hostname === "onepagelove.com") return new Response('<a href="https://four.example">Coast</a>');
        if (mixed && url.searchParams.get("format") === "rss") {
          assert.equal(url.searchParams.get("q"), query);
          return new Response("<rss><channel><item><title>Kinetic navigation</title>" +
            "<link>https://docs.example/technique</link><description>Interaction</description></item></channel></rss>");
        }
        return new Response("No results");
      },
    });
    if (mixed) assert.ok(result.hits.some(h => h.url.startsWith("https://docs.example/")));
    return result.hits.slice(0,3).map(h => h.url);
  };
  const briefText = "Build an orchard website with great animations. privateCANARY";
  const leads = await sample(briefText, "same", true);
  assert.deepEqual(leads, await sample(briefText, "same", true));
  assert.deepEqual(leads, await sample(briefText, "same", false));
  assert.deepEqual(new Set(leads), new Set(["https://one.example","https://three.example","https://four.example"]));
  assert.equal((await sample("Build a kinetic navigation website", "same", true))[0], "https://one.example");

  for (const [query, visualReferences, designTask] of [
    ["site:awwwards.com website inspiration", true, "Choose among the named projects"],
    ["website inspiration", undefined, "A creative website with award-winning visual inspiration"],
    ["Make this website impressive", false, "Find references"],
    ["Fix SQL query", undefined, "A creative website with award-winning visual inspiration"],
    ["formal experiments", true, "Keep the existing layout"],
  ] as const) {
    pages.length = 0;
    await webSearch(query, { fetchImpl, designTask, visualReferences });
    assert.ok(!pages.some(host => ["www.awwwards.com", "minimal.gallery", "httpster.net", "onepagelove.com"].includes(host)));
  }
  const full = await webSearch("minimal editorial website inspiration", {
    visualReferences:true, maxResults: 2, galleryHosts: ["minimal.gallery"], fetchImpl: (async input => {
      if (new URL(String(input)).searchParams.get("format") === "rss") {
        return new Response("<rss><channel>" + [1,2,3].map(i =>
          "<item><title>Minimal editorial website inspiration</title><link>https://unvetted" + i +
          ".example/</link><description>Examples of minimal editorial website inspiration</description></item>"
        ).join("") + "</channel></rss>");
      }
      return fetchImpl(input);
    }) as typeof fetch,
  });
  assert.equal(full.hits.length, 2);
  assert.ok(full.hits.some(hit => hit.galleryHost === "minimal.gallery"));
  assert.ok(full.hits.some(hit => hit.url.includes("unvetted")));
  assert.ok(buildDesignResearchPlan("Compare the projects", {taskVisualNeed:"explore"}).active);
  const fetched: string[] = [];
  const brief = await buildResearchBrief({
    question: "visual design",
    urls: ["https://denied.example/", "https://chosen.example/page"],
    maxPages: 1,
    allowlist: ["chosen.example"],
    fetchFn: async url => { fetched.push(url); return { ok: true, output: "Page\n" + "Evidence about a design choice. ".repeat(20) }; },
    browseTextFn: async () => { throw new Error("unexpected browser fallback"); },
    searchFn: async () => { throw new Error("unexpected search"); },
  });
  assert.ok(brief.ok);
  assert.deepEqual(fetched, ["https://chosen.example/page"]);
  console.log("PASS vetted design routing, brief diversity, exclusions, source provenance, scoped search and approved reads");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
