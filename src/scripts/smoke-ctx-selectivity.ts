// Focused smoke for context-compiler selectivity (slice / research / repomap / local / receipt).
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compileContext } from "../core/context/compiler";
import { selectStandardSections, saveStandard } from "../core/context/standards";
import { extractTaskUrls, renderResearchBlock } from "../core/context/research";
import { shouldSkipRepoDir, buildRepoMap } from "../core/context/repomap";
import { renderLocalModelGuidance } from "../core/context/local-model-guidance";
import { loadConfig } from "../core/config";
import { CapsuleStore } from "../core/memory/store";
import { bootSqlJs } from "../core/sqljs";

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
const checks: Check[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`${mark} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main(): Promise<void> {
  await bootSqlJs();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-ctx-sel-"));
  const store = new CapsuleStore(root);
  const config = loadConfig(root);

  const sliced = selectStandardSections(
    [
      "### Cross-cutting craft",
      "- density and honest empty states",
      "### Anti-patterns",
      "- stock showcase slop",
      "### Style families",
      "- quiet type hierarchy for editorial pages",
      "### Systems & TypeScript modules",
      "- monorepo package boundaries and API schemas",
    ].join("\n"),
    { task: "build a single-file HTML landing page with CSS", tokenCap: 700 },
  );
  check(
    "STANDARD slice keeps craft floors",
    /Cross-cutting craft/i.test(sliced) && /Anti-patterns/i.test(sliced),
  );
  check(
    "STANDARD slice drops Systems/API for HTML",
    !/Systems & TypeScript|API schemas/i.test(sliced),
  );

  check("extractTaskUrls", extractTaskUrls("see https://a.example/x and https://b.example/y").length >= 2);
  const urlBlock = renderResearchBlock("auto", {
    task: "Follow https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API",
  });
  check(
    "user URL policy, no primary catalog",
    /User-supplied references/i.test(urlBlock) && !/Primary sources catalog/i.test(urlBlock),
  );
  check(
    "plain HTML edit has no geo catalog",
    !/geo-marine|Primary sources catalog/i.test(
      renderResearchBlock("auto", { task: "tiny local edit to button color in index.html" }),
    ),
  );

  check(
    "repomap skip dirs",
    shouldSkipRepoDir("tmp") && shouldSkipRepoDir("chrome_test_profile") && shouldSkipRepoDir("benchmark-runs"),
  );
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "app.ts"), "export function appMain() {}\n");
  fs.writeFileSync(path.join(root, "tmp", "junk.ts"), "export function junkTmp() {}\n");
  const mapText = buildRepoMap(root, "appMain", 800);
  check("repomap excludes tmp", /app\.ts/.test(mapText) && !/junkTmp|tmp\/junk/.test(mapText));

  const local = renderLocalModelGuidance();
  check(
    "local guidance: no fixed Open UI chain",
    /Evidence → next action|Evidence -> next action/i.test(local) &&
      !/memory_read\s*→\s*web_search|memory_read\s*->\s*web_search/i.test(local),
  );

  saveStandard(
    root,
    "standard",
    "### Cross-cutting craft\n- density\n### Anti-patterns\n- slop\n### Style families\n- type\n### Systems & TypeScript modules\n- APIs\n",
  );
  const compiled = compileContext({
    root,
    task: "build a single-file HTML page",
    store,
    config: {
      ...config,
      provider: { ...config.provider, provider: "llamacpp", model: "local.gguf" },
    },
  });
  check(
    "compile serves STANDARD + barConfigured",
    compiled.manifest.barConfigured &&
      compiled.manifest.blocks.includes("standard") &&
      !!compiled.standardText,
  );
  check(
    "compile receipt has systemBlockTokens",
    typeof compiled.manifest.contextReceipt?.systemBlockTokens === "number" &&
      (compiled.manifest.contextReceipt?.systemBlockTokens || 0) > 0,
  );
  check(
    "served STANDARD smaller than full Systems dump",
    !!compiled.standardText &&
      !/Systems & TypeScript|monorepo package/i.test(compiled.standardText || ""),
  );
  check("localModel block present", compiled.manifest.blocks.includes("localModel"));

  const failed = checks.filter((c) => !c.ok);
  fs.rmSync(root, { recursive: true, force: true });
  if (failed.length) {
    console.error(`\n${failed.length} failed`);
    process.exit(1);
  }
  console.log(`\nAll ${checks.length} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
