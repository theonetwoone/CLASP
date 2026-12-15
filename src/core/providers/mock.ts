// Deterministic offline provider driven by a script of match → reply rules.
// Rules are tried in order against the last user/tool message; the default
// reply calls finish so a run always terminates. Every call is recorded for
// test assertions. This is what makes the smoke harness fully offline.

import {
  ChatMessage,
  ChatOpts,
  ChatResult,
  estimateTokens,
  Provider,
  ProviderCapabilities,
  StreamEvent,
  TextToolParseInfo,
  ToolSpec,
} from "./types";

export interface MockReply {
  text?: string;
  toolCalls?: Array<{ name: string; arguments?: Record<string, unknown> }>;
  /** Simulate a text-mode tool-call parse failure (loop counts these). */
  textToolParse?: TextToolParseInfo;
  /** Simulate a reasoning-only turn (e.g. DeepSeek reasoning_content with empty text). */
  reasoningText?: string;
  /** Override the estimated usage (e.g. completion equal to the turn's allowance). */
  usage?: {
    prompt?: number;
    completion?: number;
    reasoning?: number;
    cacheHit?: number;
    cacheMiss?: number;
  };
  /** Raw provider response (e.g. `{ choices: [{ finish_reason: "length" }] }`). */
  raw?: unknown;
}

/** match receives the last user/tool message; return true to fire the rule. */
export type MockMatcher = (msg: ChatMessage, all: ChatMessage[]) => boolean;

export interface MockRule {
  match: MockMatcher | RegExp;
  reply: MockReply | ((msg: ChatMessage, all: ChatMessage[]) => MockReply);
  /** Only fire when the request advertises tools (`any`) or when it is tool-free (`none`). */
  toolBound?: "any" | "none";
}

function quotedIds(text: string): string[] {
  return [...new Set([...String(text || "").matchAll(/"id"\s*:\s*"([^"]+)"/g)].map((match) => match[1]))];
}

function evidenceIdsFromPrompt(text: string): string[] {
  const ids = [
    ...quotedIds(text).filter((id) => /^(?:E\d+|E_[a-f0-9]{8,}|capsule-consistency)$/i.test(id)),
    ...[...String(text || "").matchAll(/\b(E\d+)\b/g)].map((match) => match[1]),
    ...[...String(text || "").matchAll(/evidence:\/\/[a-zA-Z0-9._/-]+/g)].map((match) => match[0]),
  ];
  return [...new Set(ids)].slice(0, 16);
}

function jsonReply(value: unknown): MockReply {
  return { text: JSON.stringify(value) };
}

function kernelJsonReply(messages: ChatMessage[]): MockReply | null {
  const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
  const user = messages.filter((message) => message.role === "user").map((message) => message.content).join("\n");
  const ids = evidenceIdsFromPrompt(user);
  if (system.includes("You maintain CLASP's public evidence-backed working record")) {
    return jsonReply({
      decision: "edit",
      rationale: "continue the scripted mock work from recorded evidence",
      evidenceRefs: ids,
    });
  }
  if (system.includes("optional adaptive task controller")) {
    return jsonReply({
      objective: "Complete the user's stated task",
      deliverables: ["The user's stated outcome"],
      preserve: [],
      constraints: [],
      exclusions: [],
      sourceReferences: [],
      artifactTargets: [],
      unknowns: [],
      verification: ["Matching tool/artifact evidence"],
      researchQuestions: [],
      researchNeed: "unknown",
      researchNeedRationale: "scripted mock contract",
      workspaceDelivery: "unknown",
      workspaceDeliveryRationale: "scripted mock contract",
      criteria: [{
        kind: "deliverable",
        statement: "The user's stated outcome",
        origin: "user",
        required: true,
        evidenceRequired: ["tool evidence"],
        acceptableEvidence: ["tool", "code"],
      }],
      finishConditions: ["Required user criteria are evidenced"],
      blockedConditions: ["A required criterion needs unavailable authority"],
      risk: "medium",
      firstMove: "Act on the user ask with the smallest useful tool call",
    });
  }
  if (system.includes("optional task-completion verifier")) {
    return jsonReply({
      pass: true,
      unmet: [],
      unsupportedClaims: [],
      nextAction: "",
      rationale: "scripted mock evidence matches the user ask",
      criteria: ids.length
        ? [{ id: "C1", status: "met", evidenceIds: ids.slice(0, 8), rationale: "recorded tool evidence" }]
        : [],
    });
  }
  if (system.includes("fresh source-grounded claim auditor")) {
    return jsonReply({
      pass: false,
      unsupportedClaims: ["scripted mock claim auditor requires an explicit per-test reply"],
      rationale: "no scripted claim-auditor rule matched this packet",
      checks: [],
    });
  }
  if (system.includes("recovery planner")) {
    return jsonReply({
      criterionIds: [],
      hypothesis: "scripted mock recovery",
      experiment: "Inspect the current evidence and continue the smallest useful observation",
      expectedEvidence: ["a new observation for the unmet criterion"],
      stopIf: "the named criterion has direct supporting evidence",
      blockedIf: "closing the criterion requires missing user authority or unavailable external state",
      avoid: ["unrelated work"],
      toolCalls: [],
    });
  }
  if (system.includes("isolated source researcher") || system.includes("archival scratchpad writer")) {
    const sourceId = ids[0] || quotedIds(user)[0];
    if (!sourceId) return null;
    return jsonReply({
      observations: [{
        kind: "concept",
        statement: "The supplied source pack is retained as reconstructive evidence.",
        sourceRefs: [sourceId],
      }],
      relations: [],
      capabilityCandidates: [],
      unresolved: [],
      passSynthesis: "The current pack is recorded for later reconstruction.",
      cumulativeSynthesis: "The current pack is recorded for later reconstruction.",
      placement: {
        sourceSchema: "concept",
        domainFacets: [],
        groupKey: "source",
        groupTitle: "source",
        coalitionRole: "spine",
        responsibilities: {},
      },
    });
  }
  if (system.includes("independent ingest-notebook auditor")) {
    return jsonReply({
      decision: "PASS",
      missing: [],
      unsupported: [],
      relationshipGaps: [],
      rationale: "scripted mock ingest audit accepted the grounded observations",
    });
  }
  if (system.includes("Repair citation fields only")) {
    return jsonReply({ corrections: [] });
  }
  if (system.includes("source-contract architect")) {
    return { text: "Mock source contract: preserve the retained evidence meaning, procedures, constraints, exceptions, and unresolved gaps." };
  }
  if (system.includes("Select relevant and potentially contradicting evidence") || system.includes("selectedIds")) {
    const selected = quotedIds(user).filter((id) => id !== "responsibility");
    return jsonReply({
      selectedIds: selected.length ? selected : ids,
      rationale: "scripted mock selects the retained inventory page",
    });
  }
  if (system.includes("design capsule-only reconstruction probes")) {
    const slice = ids[0] || quotedIds(user)[0] || "capsule-consistency";
    return jsonReply({
      probes: [{
        id: "mock-probe-1",
        kind: "application",
        claimedCapability: "scripted mock reconstruction",
        instruction: "Reconstruct the claimed meaning from the capsule bands only.",
        sourceSliceIds: [slice],
        executionRequired: false,
        executionReason: "tool-free mock evaluation",
      }],
    });
  }
  if (system.includes("fresh capsule receiver")) {
    return { text: "The capsule bands reconstruct the claimed meaning for this scripted mock probe." };
  }
  if (system.includes("independent source-aware reconstruction auditor")) {
    return jsonReply({
      decision: "PASS",
      rationale: "scripted mock reconstruction matched the retained evidence",
      deficientBands: [],
      deficientEdges: [],
      missingEdges: [],
      missing: [],
      successfulBehaviors: ["reconstructed the claimed meaning"],
      limitations: [],
      deficientCapsules: [],
    });
  }
  if (system.includes("post-run learning reviewer")) {
    const verified = /VERIFIED CLAIM:\n(?!\(none\))/.test(user);
    const served = quotedIds(user).filter((id) => /^cap[_-]/i.test(id) || id.startsWith("cap"));
    const fromPacket = [...String(user || "").matchAll(/"id"\s*:\s*"(cap[^"]+)"/g)].map((m) => m[1]);
    const helpful = verified ? [...new Set([...served, ...fromPacket])].slice(0, 8) : [];
    return jsonReply({
      decision: "none",
      resolved: true,
      helpfulIds: helpful,
      unhelpfulIds: [],
      attributionRationale: verified
        ? "scripted mock attributes served capsules when verification evidence is present"
        : "scripted mock does not credit capsules without a verified claim",
      rationale: "scripted mock learning review",
    });
  }
  if (system.includes("nonRegressive")) {
    return jsonReply({ nonRegressive: true, rationale: "scripted mock reconstruction did not regress" });
  }
  return null;
}

export class MockProvider implements Provider {
  readonly name = "mock";
  /** Every message array passed to chat/streamChat, in order. */
  readonly calls: ChatMessage[][] = [];
  /** Tool names advertised on each chat/streamChat call, in order. */
  readonly offeredTools: string[][] = [];
  /** `maxTokens` each chat/streamChat call was given, in order (0 = provider default). */
  readonly allowances: number[] = [];
  private seq = 0;

  constructor(
    private readonly rules: MockRule[] = [],
    private readonly defaultReply: MockReply = {
      toolCalls: [{
        name: "finish",
        arguments: {
          summary: "mock default: nothing else to do",
          noWorkspaceChange: true,
        },
      }],
    },
  ) {}

  capabilities(): ProviderCapabilities {
    return {
      streaming: true,
      nativeTools: true,
      vision: false,
      contextWindow: 128_000,
      maxOutputTokens: 32_000,
      reasoning: "none",
      samplingWhileThinking: true,
    };
  }

  estimateTokens(text: string): number {
    return estimateTokens(text);
  }

  private lastTestMessage(messages: ChatMessage[]): ChatMessage {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "user" && m.role !== "tool") continue;
      const content = String(m.content || "");
      if (m.role === "user" && (
        content.includes("[CLASP_WORKING_SET_UPDATE_V1]") ||
        content.startsWith("Host evidence:")
      )) continue;
      return m;
    }
    return messages[messages.length - 1] ?? { role: "user", content: "" };
  }

  private pickReply(messages: ChatMessage[], tools: ToolSpec[]): MockReply {
    const last = this.lastTestMessage(messages);
    const jsonOnly = !tools.length;
    for (const rule of this.rules) {
      const hit =
        typeof rule.match === "function"
          ? rule.match(last, messages)
          : rule.match.test(`${last.role}:${last.name ?? ""}:${last.content}`);
      if (!hit) continue;
      if (rule.toolBound === "any" && !tools.length) continue;
      if (rule.toolBound === "none" && tools.length) continue;
      const reply = typeof rule.reply === "function" ? rule.reply(last, messages) : rule.reply;
      // JSON-only kernel packets (progress, auditor, recovery) must not reuse
      // scripted tool-call rules that matched because the original task text
      // was quoted into the user packet.
      if (jsonOnly && (reply.toolCalls?.length ?? 0) > 0) continue;
      return reply;
    }
    if (jsonOnly) {
      const canned = kernelJsonReply(messages);
      if (canned) return canned;
      return jsonReply({
        decision: "edit",
        rationale: "continue from recorded evidence",
        pass: true,
        unmet: [],
        unsupportedClaims: [],
        nextAction: "",
      });
    }
    return this.defaultReply;
  }

  private toResult(reply: MockReply, messages: ChatMessage[]): ChatResult {
    this.seq += 1;
    const toolCalls = (reply.toolCalls ?? []).map((tc, i) => ({
      id: `mock_call_${this.seq}_${i}`,
      name: tc.name,
      arguments: tc.arguments ?? {},
    }));
    return {
      text: reply.text ?? "",
      toolCalls,
      ...(reply.reasoningText ? { reasoningText: reply.reasoningText } : {}),
      usage: {
        prompt: estimateTokens(messages.map((m) => m.content).join("\n")),
        completion: estimateTokens((reply.text ?? "") + JSON.stringify(toolCalls)),
        ...(reply.usage ?? {}),
      },
      ...(reply.textToolParse ? { textToolParse: reply.textToolParse } : {}),
      ...(reply.raw !== undefined ? { raw: reply.raw } : {}),
    };
  }

  chat(messages: ChatMessage[], tools: ToolSpec[], _opts?: ChatOpts): Promise<ChatResult> {
    this.calls.push(messages.slice());
    this.offeredTools.push(tools.map((tool) => tool.name));
    this.allowances.push(_opts?.maxTokens ?? 0);
    return Promise.resolve(this.toResult(this.pickReply(messages, tools), messages));
  }

  async *streamChat(
    messages: ChatMessage[],
    tools: ToolSpec[],
    _opts?: ChatOpts,
  ): AsyncIterable<StreamEvent> {
    this.calls.push(messages.slice());
    this.offeredTools.push(tools.map((tool) => tool.name));
    this.allowances.push(_opts?.maxTokens ?? 0);
    const result = this.toResult(this.pickReply(messages, tools), messages);
    // Stream the prose in small chunks so token-event plumbing gets exercised.
    const chunkSize = 7;
    for (let i = 0; i < result.text.length; i += chunkSize) {
      yield { type: "token", text: result.text.slice(i, i + chunkSize) };
    }
    yield { type: "result", result };
  }
}
