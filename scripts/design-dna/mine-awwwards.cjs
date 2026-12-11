/**
 * AWWWARDS MINER — reads the discovery surface, not the design.
 *
 * A gallery page is a LEAD, never evidence of a design (CLASP: "discovery surfaces are not
 * evidence"). What it legitimately gives: the site's own URL, the award, the jury's words, the
 * declared tech tags, the named fonts and the declared palette. Everything visual is measured
 * from the site itself by extract.cjs — this file only mines the metadata layer.
 *
 * Usage: node scripts/design-dna/mine-awwwards.cjs [--out=research/design-dna/awwwards]
 */
const fs = require("fs");
const path = require("path");

const { TOOLS, PROJECT: ROOT, OUTROOT, inProject } = require("./_paths.cjs");
const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const OUT = arg("out") ? inProject(arg("out")) : path.join(OUTROOT, "awwwards");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const decode = (s) =>
  String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const strip = (html) => decode(String(html || "").replace(/<[^>]*>/g, " "));

function between(html, startRe, endRe) {
  const s = html.search(startRe);
  if (s < 0) return "";
  const rest = html.slice(s);
  const e = rest.slice(60).search(endRe);
  return e < 0 ? rest.slice(0, 4000) : rest.slice(0, e + 60);
}

function all(html, re, group = 1) {
  const out = [];
  for (const m of html.matchAll(re)) out.push(decode(m[group]));
  return out;
}

function parseAwwwards(html, url) {
  const title = decode((html.match(/<title>([^<]*)<\/title>/) || [])[1]);
  const description = decode((html.match(/<meta name="description" content="([^"]*)"/) || [])[1]);
  const ogImage = decode((html.match(/<meta property="og:image" content="([^"]*)"/) || [])[1]);
  const canonical = decode((html.match(/<link rel="canonical" href="([^"]*)"/) || [])[1]);

  // The awarded site's own address ("Visit website" outbound link).
  const outbound = all(html, /class="[^"]*(?:button-visit|visit-site|btn-visit)[^"]*"[^>]*href="([^"]+)"/g)
    .concat(all(html, /href="(https?:\/\/(?!www\.awwwards\.com)[^"]+)"[^>]*class="[^"]*(?:visit|goto|site-link)[^"]*"/g))
    .filter(Boolean);

  // Award line, e.g. "Site of the Day  May 12, 2024" / "Honorable Mention"
  const awardText = strip(between(html, /class="[^"]*(?:box-award|award|honor)[^"]*"/i, /<\/div>|<\/section>/i)).slice(0, 300);
  const awards = all(html, /(Site of the Day|Developer Award|Honorable Mention|Site of the Month|Site of the Year)[^<]{0,60}/g);
  const dateLine = decode((html.match(/(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+20\d{2}/) || [])[0]);

  // Score block (design / usability / creativity / content)
  const scoreJson = (() => {
    const m = html.match(/data-score='([^']+)'/);
    if (!m) return null;
    try {
      return JSON.parse(m[1]);
    } catch {
      return null;
    }
  })();
  const scoreNumbers = (() => {
    const seg = between(html, /class="[^"]*(?:box-score|score-details|average)[^"]*"/i, /<\/section>|<\/aside>/i);
    const nums = all(seg, />\s*(\d{1,2}\.\d{1,2}|\d{1,2})\s*</g).map(Number).filter((n) => n > 0 && n <= 10);
    return nums.slice(0, 8);
  })();
  const votes = (() => {
    const m = strip(between(html, /class="[^"]*box-votes[^"]*"/i, /<\/div>/i));
    return m.slice(0, 200);
  })();

  // Declared tech ("Made with")
  const tech = (() => {
    const seg = between(html, /Made with/i, /Colors|Fonts|<\/section>|box-colors/i);
    return Array.from(new Set(all(seg, /<a[^>]*>([^<]{2,40})<\/a>/g))).slice(0, 30);
  })();
  const tags = Array.from(new Set(all(html, /class="[^"]*tag[^"]*"[^>]*>\s*([^<]{2,40}?)\s*</g))).slice(0, 30);

  // Fonts named by the gallery
  const fontsBlock = between(html, /Fonts/i, /Colors|<\/section>/i);
  const fonts = Array.from(new Set(all(fontsBlock, /<(?:a|span|h4|p|div)[^>]*>\s*([A-Za-z0-9][A-Za-z0-9 '\-+&.]{2,44})\s*<\/(?:a|span|h4|p|div)>/g))).slice(0, 20);

  // Colours named by the gallery (swatch blocks carry a background style)
  const colorsBlock = between(html, /Colors/i, /<\/section>|box-fonts/i);
  const colors = Array.from(new Set(all(colorsBlock, /#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g))).slice(0, 24);
  const rgbColors = Array.from(new Set(all(colorsBlock, /rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)/g))).slice(0, 12);

  const jury = (() => {
    const seg = between(html, /class="[^"]*(?:jury|review|comment|box-description)[^"]*"/i, /box-(?:colors|fonts|tech|score)/i);
    return strip(seg).slice(0, 1400);
  })();

  const country = decode((html.match(/class="[^"]*country[^"]*"[^>]*>\s*([^<]{2,40})/i) || [])[1]);
  const developer = (() => {
    const seg = between(html, /(?:Agency|Developer|Studio)\b/i, /<\/section>/i);
    return strip(seg).slice(0, 300);
  })();
  const screenshots = Array.from(
    new Set(all(html, /(https?:\/\/[^"']*?(?:assets\.awwwards\.com|awwwards\.com\/images)[^"']*?\.(?:jpg|png|webp|jpeg))/g)),
  ).slice(0, 12);

  return {
    url,
    title,
    description,
    canonical,
    ogImage,
    awards: Array.from(new Set(awards)).slice(0, 6),
    dateLine,
    awardText: awardText.slice(0, 200),
    scoreJson,
    scoreNumbers,
    votes,
    tech,
    tags,
    fonts,
    colors: Array.from(new Set(colors.concat(rgbColors))),
    jury,
    country,
    developer,
    outbound: Array.from(new Set(outbound)).slice(0, 6),
    screenshots,
  };
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(TOOLS, "sites.json"), "utf8"));
  fs.mkdirSync(OUT, { recursive: true });
  const results = [];
  for (const site of manifest.sites) {
    try {
      // In-memory only: the gallery page is parsed and discarded, never stored.
      const res = await fetch(site.awwwards, { headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" } });
      const html = await res.text();
      await new Promise((r) => setTimeout(r, 700));
      const parsed = parseAwwwards(html, site.awwwards);
      parsed.slug = site.slug;
      parsed.siteUrl = site.url;
      fs.writeFileSync(path.join(OUT, `${site.slug}.json`), JSON.stringify(parsed, null, 2), "utf8");
      results.push(parsed);
      console.log(
        `ok ${site.slug}: awards=[${parsed.awards.join(",")}] tech=[${parsed.tech.slice(0, 6).join(",")}] fonts=[${parsed.fonts.slice(0, 4).join(",")}] colors=${parsed.colors.length}`,
      );
    } catch (e) {
      console.log(`FAIL ${site.slug}: ${e.message}`);
      results.push({ slug: site.slug, url: site.awwwards, error: e.message });
    }
  }
  fs.writeFileSync(path.join(OUT, "_index.json"), JSON.stringify(results, null, 2), "utf8");
  console.log(`awwwards: ${results.filter((r) => !r.error).length}/${results.length} mined`);
}

main();
