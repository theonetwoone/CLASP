// Offline selection and source provenance. Every network path uses a fixture.
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { buildDesignResearchPlan, formatDesignResearchPlanForPrompt, rankDesignSearchHits } from "../core/research/design-research-brain";
import { allCuratedDesignHosts, matchDesignResearchDomain } from "../core/research/design-sources";
import { webSearch } from "../core/research/web-search";
import { buildResearchBrief } from "../core/research/brief";

async function main() {
  process.env.CLASP_DESIGN_DNA_TOOLS ||= path.resolve("scripts/design-dna");
  const editorial = buildDesignResearchPlan("Find minimal editorial website inspiration for an architecture studio");
  const motion = buildDesignResearchPlan("Find WebGL motion inspiration for a cinematic portfolio");
  const dashboard = buildDesignResearchPlan("Design an accessible SaaS dashboard with keyboard navigation");
  const shop = buildDesignResearchPlan("Design a mobile ecommerce checkout form with validation");
  const has = (domains: string[], host: string) => assert.ok(domains.includes(host), `${host} missing from ${domains}`);
  has(editorial.preferredDomains, "minimal.gallery");
  has(editorial.preferredDomains, "fontsinuse.com");
  has(motion.preferredDomains, "awwwards.com");
  has(motion.preferredDomains, "webgpu.com");
  has(buildDesignResearchPlan("Design a mobile UI with motion and animation").preferredDomains, "60fps.design");
  has(dashboard.preferredDomains, "w3.org");
  has(dashboard.preferredDomains, "refero.design");
  has(shop.preferredDomains, "baymard.com");
  has(shop.preferredDomains, "formdesignpatterns.com");
  assert.notDeepEqual(editorial.preferredDomains, motion.preferredDomains);
  for (const plan of [editorial, motion, dashboard, shop]) {
    const prompt = formatDesignResearchPlanForPrompt(plan);
    assert.match(prompt, /Curated leads for this brief/i);
    assert.doesNotMatch(prompt, /open (?:the best )?\d[–-]\d|verbatim quote/i);
    assert.ok(plan.preferredDomains.every(host => matchDesignResearchDomain(host, allCuratedDesignHosts())));
  }
  assert.equal(matchDesignResearchDomain("https://awwwards.com.bad.example/", allCuratedDesignHosts()), null);
  assert.equal(buildDesignResearchPlan("Make a website without external research").active, false);
  assert.equal(buildDesignResearchPlan("Fix the TypeScript error in an API endpoint").active, false);
  assert.equal(buildDesignResearchPlan("Recreate the attached screenshot as a website", { attachmentCount: 1 }).active, false);
  const positive = buildDesignResearchPlan("Build a portfolio website with good performance. Avoid dashboards, forms or animation.");
  assert.ok(!positive.categories.some(category => ["forms", "motion", "dashboards"].includes(category)));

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
    fetchImpl, galleryHosts: ["minimal.gallery"], maxResults: 2,
  });
  assert.equal(result.hits.length, 2);
  assert.equal(result.hits[0].url, "https://observed.example");
  assert.equal(result.hits[0].galleryHost, "minimal.gallery");
  assert.equal(result.hits[0].galleryUrl, "https://minimal.gallery/");
  assert.ok(!pages.includes("www.awwwards.com") && !pages.includes("observed.example"));
  for (const query of ["site:awwwards.com website inspiration", "fix SQL query"]) {
    pages.length = 0;
    await webSearch(query, { fetchImpl, designTask: "A creative website with award-winning visual inspiration" });
    assert.ok(!pages.some(host => ["www.awwwards.com", "minimal.gallery", "httpster.net", "onepagelove.com"].includes(host)));
  }
  const full = await webSearch("minimal editorial website inspiration", {
    maxResults: 2, galleryHosts: ["minimal.gallery"], fetchImpl: (async input => {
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
  assert.ok(buildDesignResearchPlan("please do some acutal research so you can make it much much less generic looks like a site you already did in another workspace").categories.includes("gallery"));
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
