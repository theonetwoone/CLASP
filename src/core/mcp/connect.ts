import type { McpClientManager } from "./client-runtime";
import { listMcpClientServers, mcpIdentity, newMcpClientId, parseMcpClientInput, upsertMcpClientServer, type McpClientScope, type McpClientServer } from "./client-store";

/** Shared by the agent and Settings; a failed handshake remains retryable. */
export async function connectMcpInput(input:{config:string;name?:string;scope:McpClientScope},root:string,manager:McpClientManager,options:{signal?:AbortSignal;authorize?:(url:string)=>Promise<void>}={}){
  const parsed=parseMcpClientInput(input.config,input.name);
  if(!parsed.ok||!parsed.drafts?.length)throw new Error(parsed.error||"No MCP server found");
  if(new Set(parsed.drafts.map(d=>d.name)).size!==parsed.drafts.length)throw new Error("MCP names collide after normalization; give each server a distinct name");
  const saved:Array<{name:string;scope:McpClientScope;status:string;tools:number;authenticationRequired:boolean;error?:string}>=[];
  for(const draft of parsed.drafts){
    options.signal?.throwIfAborted();
    const existing=(input.scope==="global"?listMcpClientServers():listMcpClientServers(root)).find(s=>s.name===draft.name&&s.scope===input.scope);
    let target:McpClientServer={...draft,id:existing?.id||newMcpClientId(),scope:input.scope,status:"pending",createdAt:existing?.createdAt||Date.now(),updatedAt:Date.now()};
    if(existing&&mcpIdentity(existing)===mcpIdentity(target))target={...target,env:draft.env??existing.env,envRefs:existing.envRefs,headers:draft.headers??existing.headers,headerRefs:existing.headerRefs};
    const persisted=upsertMcpClientServer(root,target);if(!persisted.ok||!persisted.server)throw new Error(persisted.error||"Could not save MCP connection");
    target=persisted.server;
    const probed=await manager.probe(target,{cwd:root,keepAlive:true,...options});
    const authenticationRequired=!probed.ok&&/authoriz|oauth|unauthorized|\b401\b/i.test(probed.error||"");
    const status=probed.ok?"enabled":"error";
    upsertMcpClientServer(root,{...target,status,tools:probed.tools,lastError:probed.error});
    saved.push({name:target.name,scope:target.scope,status,tools:probed.tools.length,authenticationRequired,...(probed.error?{error:probed.error}:{})});
  }
  return{ok:saved.every(s=>s.status==="enabled"),servers:saved};
}
