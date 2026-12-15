// Stateless Responses API bridge. The caller gates model + official endpoint.
// Only a completed response is authoritative for calls. Partials are UI
// progress and are never executable. Keep opaque encrypted reasoning local
// to this adapter's replay field, never in the answer or the reasoning UI.
import { postSse } from "./http";
import { guardToolBatch, parseNativeToolArguments, resolveToolCallsFromResponse } from "./toolparse";
import type { ChatMessage, ChatResult, StreamEvent, ChatOpts, ToolSpec, ParsedToolCall } from "./types";
import type { StructuredConstraintReport } from "./structured";
type Row = Record<string, unknown>;
type WireMessage = { role:string; content:string | null | Row[]; tool_call_id?:string; tool_calls?:unknown[] };

export function responsesModel(id: string): boolean {
  return /^(?:gpt-6(?:\.\d+)?(?:-astra|-sol)?|gpt-5(?:\.\d+)?-codex(?:-mini|-max)?)(?:-\d{4}-\d{2}-\d{2})?$/i.test(id);
}

export function asResponses(body: Row, history: ChatMessage[], effort: string, report?: StructuredConstraintReport): Row {
  const input: Row[] = [];
  let pos = 0;
  for (const msg of body.messages as WireMessage[]) {
    if (msg.role === "tool") {
      input.push({type:"function_call_output", call_id:msg.tool_call_id, output:msg.content || ""});
      continue;
    }
    if (msg.role === "assistant") {
      // chatCompletionContent can add user image messages after tool results.
      // Assistant ordering remains stable, so match by role rather than offset.
      while (pos < history.length && history[pos].role !== "assistant") pos++;
      const saved = history[pos++]?.reasoningMeta as Row | undefined;
      const calls = new Map((msg.tool_calls || []).map(raw => {
        const call = raw as Row, fn = call.function as Row;
        return [call.id, {type:"function_call", call_id:call.id, name:fn.name, arguments:fn.arguments}] as const;
      }));
      // Reconstruct from the current host history. Never resurrect compacted
      // text or rejected calls just because their positions were retained.
      const content = String(msg.content || "");
      const layout = saved && saved.responsesModel === body.model && Array.isArray(saved.items) ? saved.items : [];
      const fit = layout.reduce((n,it) => n + (it.type === "message" ? it.length : 0), 0) === content.length;
      let offset = 0;
      if (fit) for (const item of layout) {
        if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
          input.push({type:"reasoning", id:item.id, encrypted_content:item.encrypted_content, summary:item.summary || []});
        } else if (item.type === "message" && item.length) {
          input.push({role:"assistant",content:content.slice(offset,offset+item.length),
            ...(item.phase ? {phase:item.phase} : {})});
          offset += item.length;
        } else if (item.type === "function_call" && calls.has(item.call_id)) {
          input.push(calls.get(item.call_id)!);
          calls.delete(item.call_id);
        }
      }
      if (!fit && content) input.push({role:"assistant",content});
      input.push(...calls.values());
    } else {
      const content = Array.isArray(msg.content) ? msg.content.map(p => p.type === "image_url"
        ? {type:"input_image", image_url:(p.image_url as Row).url, detail:"auto"}
        : {type:"input_text", text:p.text}) : msg.content;
      input.push({role:msg.role, content});
    }
  }
  const out:Row = {model:body.model, stream:body.stream, store:false, input, reasoning:{effort}, include:["reasoning.encrypted_content"]};
  if (body.max_tokens != null) out.max_output_tokens = body.max_tokens;
  if (Array.isArray(body.tools)) out.tools = body.tools.map(tool => ({
    type:"function", ...tool.function, strict:tool.function.strict === true,
  }));
  const format = body.response_format as Row | undefined;
  if (format) out.text = {format:format.type === "json_schema" ? {type:format.type, ...(format.json_schema as Row)} : format};
  if (report?.toolFields.length) report.toolFields = ["tools[].strict"];
  if (report?.envelopeFields.length) report.envelopeFields = ["text.format"];
  return out;
}

export function responsesResult(data: Row, tools: ToolSpec[], native: boolean): ChatResult {
  const incomplete = data.status === "incomplete" && (data.incomplete_details as Row)?.reason === "max_output_tokens";
  if (data.error || (!incomplete && data.status !== "completed") || !Array.isArray(data.output)) {
    throw new Error("OpenAI response failed or ended without a usable result. No calls were dispatched.");
  }
  const calls: ParsedToolCall[] = [];
  const layout: Row[] = [];
  const output: string[] = [];
  for (const item of data.output) {
    if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
      layout.push({type:"reasoning", id:item.id, encrypted_content:item.encrypted_content, summary:item.summary || []});
    } else if (item.type === "message" && Array.isArray(item.content)) {
      const start = output.length;
      for (const p of item.content) {
        if (p.type === "output_text") output.push(String(p.text || ""));
        if (p.type === "refusal") output.push(String(p.refusal || ""));
      }
      layout.push({type:"message",length:output.slice(start).join("").length,phase:item.phase});
    } else if (item.type === "function_call") {
      if (incomplete && (typeof item.call_id !== "string" || !item.call_id.trim() ||
          typeof item.name !== "string" || !item.name.trim())) continue;
      if (!native || typeof item.call_id !== "string" || !item.call_id.trim() ||
          typeof item.name !== "string" || !item.name.trim() || (!incomplete && item.status && item.status !== "completed")) {
        throw new Error("OpenAI returned an incomplete or unsolicited function call. No calls were dispatched.");
      }
      calls.push(parseNativeToolArguments({provider:"OpenAI", id:item.call_id, name:item.name, raw:item.arguments}));
      layout.push({type:"function_call",call_id:item.call_id});
    }
  }
  const visible = output.join("");
  const resolved = !native && tools.length && !incomplete
    ? resolveToolCallsFromResponse({content:visible,toolNames:tools.map(t=>t.name),allowReasoningCalls:false})
    : undefined;
  const toolCalls = guardToolBatch(resolved?.toolCalls ?? calls, incomplete ? "length" : "stop");
  const text = resolved?.text ?? visible;
  const usage = (data.usage || {}) as Row;
  const prompt = Number(usage.input_tokens) || 0;
  const cached = (usage.input_tokens_details as Row)?.cached_tokens;
  const thought = (usage.output_tokens_details as Row)?.reasoning_tokens;
  return {
    text, toolCalls, toolTransport:toolCalls.length ? (native ? "native" : "text") : undefined,
    textToolParse:resolved?.textToolParse,
    usage:{prompt, completion:Number(usage.output_tokens) || 0,
      ...(typeof cached === "number" && cached >= 0 && cached <= prompt ? {cacheHit:cached, cacheMiss:prompt-cached} : {}),
      ...(typeof thought === "number" ? {reasoning:thought} : {})},
    ...(layout.length ? {reasoningMeta:{responsesModel:data.model, items:layout}} : {}),
    providerMeta:{finish_reason:incomplete ? "length" : toolCalls.length ? "tool_calls" : "stop",
      ...(incomplete && data.output.some(item=>item.type==="function_call") ? {incompleteToolCalls:true} : {})},
    parts:[...(text ? [{type:"text" as const, text}] : []), ...toolCalls.map(call=>({type:"tool_call" as const, call}))],
  };
}

export async function* responsesStream(url:string, headers:Record<string,string>, body:Row, tools:ToolSpec[],
    native:boolean, structured?:StructuredConstraintReport, opts?:ChatOpts):AsyncGenerator<StreamEvent> {
  const pending = new Map<number, {id:string; name:string; size:number}>();
  const completedReasoning = new Map<number, Row>();
  for await (const packet of postSse(url,headers,body,opts?.signal,opts?.timeoutMs)) {
    const event=packet as Row;
    if (event.error || event.type === "error" || event.type === "response.failed") {
      throw new Error("OpenAI reported a generation error during streaming.");
    }
    const idx=Number(event.output_index);
    if (typeof event.__sseComment === "string") yield {type:"keepalive"};
    if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
      yield {type:"token", text:String(event.delta || "")};
    }
    if (event.type === "response.output_item.added") {
      const item=event.item as Row;
      if (item?.type === "function_call") pending.set(idx,{id:String(item.call_id||""),name:String(item.name||""),size:0});
    }
    if (event.type === "response.function_call_arguments.delta") {
      const slot=pending.get(idx);
      if (slot) {
        slot.size+=String(event.delta||"").length;
        yield {type:"tool_progress",id:slot.id,name:slot.name,argumentCharacters:slot.size};
      }
    }
    if (event.type === "response.output_item.done") {
      const item=event.item as Row;
      if (item?.type === "reasoning" && item.id && item.encrypted_content) completedReasoning.set(idx,item);
    }
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const final:Row={...event.response as Row,model:body.model};
      if (final.status !== (event.type === "response.completed" ? "completed" : "incomplete")) {
        throw new Error("OpenAI stream returned conflicting terminal states. No calls were dispatched.");
      }
      if (Array.isArray(final.output)) final.output=final.output.map((item,i)=>{
        const complete=completedReasoning.get(i);
        return complete && item.type==="reasoning" && complete.id===item.id ? complete : item;
      });
      const result=responsesResult(final,tools,native);
      if (event.type === "response.incomplete" && pending.size) {
        result.providerMeta = { ...(result.providerMeta as Row), incompleteToolCalls:true };
      }
      if (structured) result.structured=structured;
      yield {type:"result",result};
      return;
    }
  }
  throw Object.assign(new Error("OpenAI stream ended before the terminal response. No calls were dispatched."),
    {code:"CLASP_INCOMPLETE_STREAM"});
}
