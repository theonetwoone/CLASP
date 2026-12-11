/**
 * Pinterest inspiration surfaces:
 *  - user-selected crop manifest + prompt block (compliant picker path)
 *  - official BYOK API path fails clearly when no token is configured
 *  - API results carry attribution, never a fabricated pin
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-pinterest-home-"));
process.env.CLASP_HOME = home;

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  [${detail ?? ""}]`}`);
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-pinterest-project-"));
  const dir = path.join(root, ".clasp-inspiration", "picks", "1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "01.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(root, ".clasp-inspiration", "last.json"), JSON.stringify({
    version: 1,
    source: "pinterest",
    capturedAt: "2026-12-08T00:00:00.000Z",
    pageUrl: "https://www.pinterest.com/pin/123/",
    note: "user selected",
    items: [{
      pageUrl: "https://www.pinterest.com/pin/123/",
      imageUrl: "https://i.pinimg.com/abc.jpg",
      alt: "dark editorial typography reference",
      cropPath: ".clasp-inspiration/picks/1/01.png",
      width: 400,
      height: 600,
    }],
  }));

  const { readInspiration, renderPinterestInspirationBlock } = await import("../core/research/pinterest-inspiration");
  const { getPinterestApiToken, renderPinterestPins, searchPinterestPins } = await import("../core/research/pinterest-api");

  const selected = readInspiration(root);
  check("user-selected Pinterest manifest reads back", selected?.items.length === 1 && (selected.items[0].alt || "").includes("editorial"), JSON.stringify(selected));
  const block = renderPinterestInspirationBlock(root);
  check("selected crops become a prompt block with local paths + attribution",
    block.includes("## USER-SELECTED PINTEREST INSPIRATION") &&
      block.includes(".clasp-inspiration/picks/1/01.png") &&
      block.includes("https://www.pinterest.com/pin/123/") &&
      block.includes("Do not scrape Pinterest"),
    block,
  );
  check("no manifest means no prompt block", renderPinterestInspirationBlock(fs.mkdtempSync(path.join(os.tmpdir(), "clasp-empty-"))) === "");

  check("API token is absent in the isolated vault", getPinterestApiToken() === "");
  const noToken = await searchPinterestPins("editorial typography");
  check("official API without token fails with the SETUP instruction and never invents pins",
    noToken.ok === false && /PINTEREST API/.test(noToken.error) && !/items/i.test(noToken.error),
    JSON.stringify(noToken),
  );

  const rendered = renderPinterestPins("brutalist type", [{
    id: "123",
    title: "Type study",
    description: "A reference",
    image: "https://i.pinimg.com/abc.jpg",
    pinUrl: "https://www.pinterest.com/pin/123/",
  }]);
  check("API result rendering keeps source attribution",
    rendered.includes("Type study") &&
      rendered.includes("https://www.pinterest.com/pin/123/") &&
      rendered.includes("https://i.pinimg.com/abc.jpg"),
    rendered,
  );

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
