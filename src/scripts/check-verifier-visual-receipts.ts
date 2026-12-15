/** Offline: references, pre-edit and current proof stay citable through a long audit and one JSON repair. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  completionAuditVisionMessages, fallbackTaskRunContract, judgeTaskCompletion, verifierEvidence, type TaskEvidenceEntry,
} from "../core/agent/task-controller";
import { loadVisionAttachments } from "../core/media/vision-feed";
import { MockProvider } from "../core/providers/mock";
import { buildDesignLanguageRecord, extractDesignFacts } from "../core/research/design-language";

async function check(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clasp-audit-receipts-"));
  try {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    const file = (id: string) => path.join(root, id + (id === "E6" ? ".unsupported" : ".png"));
    const shot = (id: string, tool: string, target: string): TaskEvidenceEntry => {
      if (id !== "E4") fs.writeFileSync(file(id), id === "E6" ? "unreadable image" : png);
      return {
        id, tool, source: "visual", kind: "render", ok: id !== "E5", detail: target + " - captured",
        artifactRefs: [{ kind: "image", path: file(id), label: id === "E1" ? "before" : "current" }],
      };
    };
    const external = "https://studio.example/";
    const evidence = [
      shot("E1", "visual_before_capture", "index.html"),
      shot("E2", "research_page", external),
      shot("E3", "inspect_artifact", "index.html"),
      shot("E4", "inspect_artifact", "other.html"),
      shot("E5", "inspect_artifact", "failed.html"),
      shot("E6", "inspect_artifact", "unsupported.html"),
    ];
    for (let i = 7; i <= 61; i++) {
      evidence.push({ id: "E" + i, tool: "read_file", ok: true, source: "tool", detail: "file " + i + " " + "x".repeat(4096) });
    }
    const loaded = await loadVisionAttachments([file("E6"), file("E4"), file("E3")], root, 6, { withLabels: true });
    assert.equal(loaded.length, 1);
    assert.deepEqual(loaded.labels?.map(label => label.path), [file("E3")]);
    assert.ok(!JSON.stringify(loaded).includes(root));
    const designLanguage = buildDesignLanguageRecord([
      extractDesignFacts(external, { text: "", designProbe: "font-size: 15px;", evidenceId: "E2" }),
    ]);
    const task = "Inspect the current layout of index.html";
    const contract = fallbackTaskRunContract(task);
    const claimedIds = ["E1", "E2", "E3", "E4", "E5", "E6", "E61", "invented"];
    const reply = {
      pass: false, unmet: [], unsupportedClaims: [], materialUnsupportedClaims: [], rationale: "fixture", nextAction: "",
      criteria: [{ id: contract.criteria[0].id, status: "unverified", evidenceIds: claimedIds, rationale: "fixture" }],
    };
    let attempt = 0;
    const provider = new MockProvider([{ match: () => true, reply: () => ({
      text: ++attempt === 1 ? "invalid envelope" : JSON.stringify(reply),
    }) }]);
    const caps = provider.capabilities();
    provider.capabilities = () => ({ ...caps, vision: true });
    const schemas: string[][] = [];
    const fixtureChat = provider.chat.bind(provider);
    provider.chat = (messages, tools, opts) => {
      const schema = opts?.structured?.schema as {
        properties: { criteria: { items: { properties: { evidenceIds: { items: { enum: string[] } } } } } };
      };
      schemas.push(schema.properties.criteria.items.properties.evidenceIds.items.enum);
      return fixtureChat(messages, tools, opts);
    };
    const verdict = await judgeTaskCompletion({
      provider, designLanguage, task, contract, evidence, summary: "Review.", effort: "compact",
    });
    assert.equal(provider.calls.length, 2);
    assert.equal(schemas.length, 2);
    assert.deepEqual(verdict.criteria[0].evidenceIds, ["E1", "E2", "E3", "E61"]);
    assert.equal(verdict.pass, false);
    for (const [index, messages] of provider.calls.entries()) {
      const attachments = messages.filter(message => message.attachments?.length);
      assert.equal(attachments.length, 3);
      assert.match(attachments[0].content, /REFERENCE ONLY.*E2\b/);
      assert.match(attachments[1].content, /BEFORE PIXELS.*E1\b/);
      assert.match(attachments[2].content, /CURRENT PIXELS.*\(E3\)/);
      for (const id of ["E1", "E2", "E3", "E61"]) {
        assert.ok(schemas[index].includes(id), id);
        assert.ok(messages[1].content.includes(id + " OK "), id);
      }
      assert.equal(schemas[index].length, 48);
      for (const id of ["E4", "E5", "E6", "invented"]) assert.ok(!schemas[index].includes(id), id);
      assert.ok(messages[1].content.split("TOOL / ARTIFACT EVIDENCE:\n")[1].length <= (index ? 12_000 : 32_000));
    }
    // A reference or an unopenable capture alone cannot produce a current render panel.
    assert.deepEqual(await completionAuditVisionMessages({
      provider, designLanguage, evidence: evidence.filter(entry => entry.id !== "E3"),
    }), []);
    assert.ok(!verifierEvidence(evidence, 12_000).ids.has("E3"));
    assert.ok(!verifierEvidence(evidence, 12_000, 48, new Set(["E5"])).ids.has("E5"));
    console.log("PASS loaded image labels and citation alignment across initial and repair verifier envelopes");
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
}
void check().catch(err => { console.error(err); process.exitCode = 1; });
