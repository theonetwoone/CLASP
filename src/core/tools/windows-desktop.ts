import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { DesktopActionSchema, DesktopTargetSchema, desktopAvailable, desktopSession } from "../integrations/windows-desktop";
import { getExtraSecret } from "../secure-secrets";
import type { Registry, ToolContext, ToolResult } from "./registry";
import type { ChatContentPart } from "../providers/types";

const InspectSchema = z.object({
  windowId: z.string().min(1), target: DesktopTargetSchema.optional(),
  screenshot: z.boolean().optional(), continuation: z.string().optional(),
  query: z.string().trim().min(1).max(120).optional().describe("Find controls by name, automationId or control type. Space-separated words must all match. Omits control values."),
}).strict();
const OpenSchema = z.object({ appId: z.string().optional(), documentPath: z.string().optional(), purpose: z.string().min(1) }).strict();
const ActSchema = z.object({ action: DesktopActionSchema, purpose: z.string().min(1), impact: z.enum(["ordinary", "consequential"]), secretRef: z.string().regex(/^desktop:[a-f0-9-]{36}$/).optional() }).strict();
const WaitSchema = z.object({ windowId: z.string().min(1), condition: z.enum(["window_closed", "element_present", "element_absent", "value_equals"]),
  automationId: z.string().optional(), name: z.string().optional(), value: z.string().optional(), timeoutMs: z.number().int().min(1).max(30_000).default(10_000) }).strict();

async function authorize(ctx: ToolContext, windowId: string, consequential = false, summary = "Inspect/control application"): Promise<void> {
  if (!ctx.desktopEnabled) throw new Error("Windows control was not enabled by the user for this run");
  const session = desktopSession(ctx.runId), window = session.windows.get(windowId);
  if (!window) throw new Error("unknown application; use desktop_apps first");
  const key = `${window.processId}:${window.processStartedAt}`;
  if (!consequential && session.appGrants.has(key)) return;
  const decision = await ctx.approval({ tool: "desktop_access", summary: `${summary}: ${window.title || window.executable}`,
    args: { processId: window.processId, processStartedAt: window.processStartedAt, windowId },
    reason: consequential ? "Consequential application action requested." : "Allow this named application for this task, including visible content and ordinary interaction." });
  if (decision !== "allow" && decision !== "always") throw new Error("desktop application access denied");
  if (!ctx.desktopFullAccess) await session.call("grant", {}, ctx.signal);
  session.appGrants.add(key);
}

function resultContent(result: Record<string, unknown>, action: boolean): ToolResult {
  const screenshot = result.screenshot as Record<string, unknown> | undefined;
  const structured = { ...result }, parts: ChatContentPart[] = [];
  if (screenshot && typeof screenshot.data === "string") {
    structured.screenshot = { ...screenshot, data: undefined };
    parts.push({ type: "image", image: { mime: "image/png", data: screenshot.data, name: `desktop-${screenshot.ref}.png` } });
  }
  parts.unshift({ type: "text", text: JSON.stringify(structured) });
  return { ok: true, output: "", content: { parts, structuredContent: structured, evidenceRefs: [], interpretation: action ? "action-result" : "observation" } };
}

/** A bounded search of a single granted UI Automation snapshot. Keep the
 * element IDs from that snapshot so the next native action can address them.
 * Never match or return control values. Preserve a page token on partial scans. */
export async function inspectDesktopControls(
  args: z.infer<typeof InspectSchema>,
  known: Record<string, unknown>,
  inspect: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const { query, ...request } = args;
  const terms = query?.toLowerCase().split(/\s+/) ?? [];
  const matches: Record<string, unknown>[] = [];
  const deadline = Date.now() + 8_000;
  let page = await inspect(request);
  let snapshot = args.continuation;
  let scanned = 0, pages = 0, total = 0;
  let screenshot: unknown;
  while (true) {
    const target = DesktopTargetSchema.parse(page.target);
    if (target.windowId !== args.windowId || target.processId !== known.processId ||
        target.processStartedAt !== known.processStartedAt || (snapshot && snapshot !== target.snapshotId)) {
      throw new Error("application or snapshot changed; rediscover and renew its grant");
    }
    if (!terms.length) return page;
    snapshot = target.snapshotId;
    if (page.screenshot) screenshot = page.screenshot;
    pages++;
    if (!Array.isArray(page.elements)) throw new Error("missing controls in desktop response");
    for (const element of page.elements) {
      scanned++;
      if (!element || element.password || !element.elementId) continue;
      const label = [element.name, element.automationId, element.controlType].join(" ").toLowerCase();
      if (!terms.every(term => label.includes(term))) continue;
      total++;
      if (matches.length < 24) {
        const { elementId, name, automationId, controlType, enabled, offscreen, patterns, bounds } = element;
        matches.push({ elementId, name: String(name || "").slice(0, 180), automationId, controlType,
          enabled, offscreen, patterns, bounds });
      }
    }
    if (!page.continuation || matches.length >= 24 || pages >= 5 || Date.now() >= deadline) break;
    if (page.continuation !== snapshot) throw new Error("unexpected desktop continuation, inspect again");
    page = await inspect({ windowId: args.windowId, continuation: snapshot });
  }
  return {
    target: page.target, elements: matches, continuation: page.continuation ?? null,
    ...(screenshot ? { screenshot } : {}),
    search: { query, scanned, pages, matched: total, omitted: total - matches.length,
      complete: !page.continuation && total === matches.length,
      ...(total > matches.length ? { hint: "Narrow the query and start a fresh inspection." } : {}) },
  };
}

export function registerWindowsDesktopTools(registry: Registry): void {
  const add = (name: string, description: string, schema: z.ZodType, action: boolean,
    handler: (args: any, ctx: ToolContext) => Promise<ToolResult>) => {
    registry.register({ name, description, parameters: z.toJSONSchema(schema) as Record<string, unknown>, toolsets: ["windows-desktop"], tier: "shell",
      availability: desktopAvailable, mutates: action,
      semantics: { purpose: description, prerequisites: ["Windows x64 helper compiled", "user enabled Windows control", "task-scoped application grant"],
        authority: ["read", "process", ...(action ? ["approval" as const] : [])], sideEffects: action ? ["process"] : ["none"],
        evidenceType: name === "desktop_inspect" ? ["tool", "render"] : ["tool"], resultShape: "Typed observation/action receipt with target and snapshot identities, state and optional native image. Submission is not proof of task completion. Stale/uncertain actions must not be replayed." },
      handler: async (args, ctx) => {
        if (!ctx.desktopEnabled) return { ok: false, output: "", error: "Windows control not enabled for this run" };
        const parsed = schema.safeParse(args);
        if (!parsed.success) return { ok: false, output: "", error: `handler schema rejected: ${parsed.error.message}` };
        try { return await handler(parsed.data, ctx); }
        catch (error) { return { ok: false, output: "", error: error instanceof Error ? error.message : String(error) }; }
      },
    });
  };
  add("desktop_apps", "List running windows and installed Start Menu application references. No window content is read.", z.object({}).strict(), false, async (_, ctx) => {
    const session = desktopSession(ctx.runId);
    return resultContent({ ...await session.call("apps", {}, ctx.signal), applications: session.availableApplications() }, false);
  });
  add("desktop_open", "Open one discovered application or explicitly selected existing document; inspect afterward to establish actual state.", OpenSchema, true, async (args, ctx) => {
    if (!!args.appId === !!args.documentPath) throw new Error("provide exactly one appId or documentPath");
    const session = desktopSession(ctx.runId);
    const destination = args.appId ? session.applications.get(args.appId) : path.resolve(ctx.root, args.documentPath);
    if (!destination || !fs.statSync(destination).isFile()) throw new Error("application/document reference unavailable");
    const approval = await ctx.approval({ tool: "desktop_open", summary: `Open ${destination}: ${args.purpose}`, args: { path: destination }, reason: "Opens a Windows application/document." });
    if (approval !== "allow" && approval !== "always") throw new Error("launch denied");
    if (!ctx.desktopFullAccess) await session.call("grant", {}, ctx.signal);
    return resultContent(await session.call("open", { path: destination }, ctx.signal), true);
  });
  add("desktop_inspect", "Inspect a window/subtree. Use query to find a control across up to 5 pages, or omit it for a full page. Use continuation for more. Optional screenshot may contain sensitive content.", InspectSchema, false, async (args, ctx) => {
    await authorize(ctx, args.windowId);
    const session = desktopSession(ctx.runId);
    const result = await inspectDesktopControls(args, session.windows.get(args.windowId)!,
      request => session.call("inspect", request, ctx.signal));
    return resultContent(result, false);
  });
  add("desktop_act", "Perform one task-relevant action against an observed target. UIA patterns are preferred where suitable; pointer coordinates require its current screenshot. Label consequential actions honestly. Never replay an uncertain result.", ActSchema, true, async (args, ctx) => {
    await authorize(ctx, args.action.target.windowId, args.impact === "consequential" || !!args.secretRef, args.purpose);
    const session = desktopSession(ctx.runId), known = session.windows.get(args.action.target.windowId)!;
    if (args.action.target.processId !== known.processId || args.action.target.processStartedAt !== known.processStartedAt) throw new Error("application target identity mismatch");
    const action = { ...args.action };
    if (args.secretRef) {
      if (action.kind !== "set_text") throw new Error("secretRef only supports set_text");
      const secret = getExtraSecret(args.secretRef); if (!secret) throw new Error("selected desktop secret unavailable");
      action.text = secret;
    }
    if (action.kind === "pointer" && action.operation === "drag" && !action.to) throw new Error("drag requires a destination");
    let result: Record<string, unknown>;
    try { result = await session.call("act", action, ctx.signal); }
    catch (error) { if (args.secretRef) throw new Error("secret input failed; outcome uncertain; no secret value was logged"); throw error; }
    if (args.secretRef) delete result.observation;
    return resultContent(result, true);
  });
  add("desktop_wait", "Wait for an exact observable window/control state with a deadline; timeout is not success.", WaitSchema, false, async (args, ctx) => {
    await authorize(ctx, args.windowId);
    if (args.condition !== "window_closed" && !args.automationId && !args.name) throw new Error("control wait requires automationId or exact name");
    if (args.condition === "value_equals" && args.value === undefined) throw new Error("value_equals requires value");
    const session = desktopSession(ctx.runId), deadline = Date.now() + args.timeoutMs;
    do {
      ctx.signal?.throwIfAborted();
      const apps = await session.call("apps", {}, ctx.signal);
      const present = (apps.windows as any[]).some(w => w.windowId === args.windowId);
      if (args.condition === "window_closed" && !present) return resultContent({ status: "satisfied", condition: args.condition }, false);
      if (present && args.condition !== "window_closed") {
        let state = await session.call("inspect", { windowId: args.windowId }, ctx.signal);
        const elements = [...state.elements as any[]];
        while (state.continuation && Date.now() < deadline) {
          state = await session.call("inspect", { windowId: args.windowId, continuation: state.continuation }, ctx.signal);
          elements.push(...state.elements as any[]);
        }
        const matches = elements.filter(e => (!args.automationId || e.automationId === args.automationId) && (!args.name || e.name === args.name));
        const satisfied = args.condition === "element_present" ? matches.length > 0
          : args.condition === "element_absent" ? matches.length === 0 && !state.continuation
          : matches.length === 1 && matches[0].password !== true && matches[0].value === args.value;
        if (satisfied) return resultContent({ status: "satisfied", condition: args.condition, observation: state }, false);
      }
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(new Error("wait cancelled")); };
        const timer = setTimeout(() => { ctx.signal?.removeEventListener("abort", abort); resolve(); }, Math.min(300, Math.max(0, deadline-Date.now())));
        ctx.signal?.addEventListener("abort", abort, { once: true });
      });
    } while (Date.now() < deadline);
    return { ok: false, output: "", error: "desktop wait timed out; requested state unverified" };
  });
}
