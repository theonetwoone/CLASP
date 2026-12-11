import * as crypto from "crypto";
import type { ModelRequestReceipt, PromptSection, ReasoningLevel } from "../kernel/contracts";

function sha256(text: string): string { return crypto.createHash("sha256").update(text).digest("hex"); }
function estimate(text: string): number { return Math.ceil(String(text || "").length / 4); }

export const HOST_EVIDENCE_LABEL = "Host evidence:";

export function labelHostEvidence(text: string): string {
  const body = String(text || "").trim();
  if (body.startsWith(HOST_EVIDENCE_LABEL)) return body;
  return `${HOST_EVIDENCE_LABEL} ${body}`;
}

export interface PromptSectionInput {
  id: string;
  owner: string;
  authority: PromptSection["authority"];
  activationReason: string;
  text: string;
  optional?: boolean;
  scope?: "run" | "turn" | "until-condition";
  expiresAfterTurns?: number;
  conditionKey?: string;
}

interface StoredSection extends PromptSectionInput {
  turnsHeld: number;
}

export class PromptAssembler {
  private readonly entries: StoredSection[] = [];
  add(input: PromptSectionInput): this {
    if (this.entries.some((entry) => entry.id === input.id)) throw new Error(`prompt section already registered: ${input.id}`);
    this.entries.push({ ...input, scope: input.scope || "run", turnsHeld: 0 });
    return this;
  }

  addOrReplace(input: PromptSectionInput): this {
    const next: StoredSection = { ...input, scope: input.scope || "run", turnsHeld: 0 };
    const index = this.entries.findIndex((entry) => entry.id === input.id);
    if (index >= 0) this.entries[index] = next;
    else this.entries.push(next);
    return this;
  }

  tickTurn(): this {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry.scope !== "turn") continue;
      entry.turnsHeld += 1;
      const limit = entry.expiresAfterTurns ?? 1;
      if (entry.turnsHeld >= limit) this.entries.splice(index, 1);
    }
    return this;
  }

  remove(ids: string[]): this {
    const unwanted = new Set(ids);
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (unwanted.has(this.entries[i].id)) this.entries.splice(i, 1);
    }
    return this;
  }

  clearCondition(conditionKey: string): this {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry.scope === "until-condition" && entry.conditionKey === conditionKey) this.entries.splice(index, 1);
    }
    return this;
  }

  assemble(opts?: { maxTokens?: number }): { text: string; sections: PromptSection[]; omittedOptional: string[] } {
    const locked = this.entries.filter((entry) => !entry.optional);
    const optional = this.entries.filter((entry) => entry.optional);
    const admitted = [...locked];
    const omittedOptional: string[] = [];
    let used = locked.reduce((sum, entry) => sum + estimate(entry.text), 0);
    for (const entry of optional) {
      const tokens = estimate(entry.text);
      if (opts?.maxTokens != null && used + tokens > opts.maxTokens) omittedOptional.push(entry.id);
      else { admitted.push(entry); used += tokens; }
    }
    const sections = admitted.map((entry) => ({
      id: entry.id,
      owner: entry.owner,
      authority: entry.authority,
      activationReason: entry.activationReason,
      text: entry.text,
      sha256: sha256(entry.text),
      tokens: estimate(entry.text),
    }));
    return { text: sections.map((section) => section.text).filter(Boolean).join("\n\n"), sections, omittedOptional };
  }

  receipt(input: {
    runId: string;
    provider: string;
    model: string;
    requestedReasoning: ReasoningLevel;
    resolvedReasoning: string;
    toolSchemas: Array<{ name: string; parameters: Record<string, unknown> }>;
    maxTokens?: number;
    opaqueFieldNames?: string[];
  }): ModelRequestReceipt {
    const assembled = this.assemble({ maxTokens: input.maxTokens });
    return {
      schemaVersion: 1,
      runId: input.runId,
      provider: input.provider,
      model: input.model,
      requestedReasoning: input.requestedReasoning,
      resolvedReasoning: input.resolvedReasoning,
      sections: assembled.sections,
      toolSchemaHashes: Object.fromEntries(input.toolSchemas.map((tool) => [tool.name, sha256(JSON.stringify(tool.parameters))])),
      contextTokens: assembled.sections.reduce((sum, section) => sum + section.tokens, 0),
      omittedOptionalContext: assembled.omittedOptional,
      opaqueFieldNames: input.opaqueFieldNames || [],
    };
  }
}
