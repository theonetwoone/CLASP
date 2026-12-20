// No network. A prompt edit can never stand in for the work requested by that prompt.
const assert=require("node:assert/strict");
const {enhancePrompt}=require("../dist/core/agent/prompt-enhance");
const original="Build a site with motion. Do not fetch anything. Keep the existing colors.";
let reply;
const provider={name:"offline",chat:async(messages,tools,opts)=>{
  assert.deepEqual(tools,[]);
  assert.equal(opts.structured.name,"prompt_edit");
  assert.notEqual(messages[1].content,original);
  assert(messages[1].content.includes(JSON.stringify({original_request:original})));
  return {toolCalls:[],usage:{},...reply};
}};
const run=r=>{reply=r;return enhancePrompt(provider,original);};
(async()=>{
  const text=JSON.stringify({edited_prompt:original});
  assert.equal((await run({text})).text,original);
  for(const item of [{text:"<!DOCTYPE html><body>Answer</body>"},{text:"{}"},{text:""},
    {text,providerMeta:{finish_reason:"length"}},{text,toolCalls:[{name:"write_file"}]},
    {text:JSON.stringify({edited_prompt:"New sections. ".repeat(120)})},
    {text:JSON.stringify({edited_prompt:original,answer:"Done"})}]) {
    const result=await run(item);
    assert(!result.ok&&!result.text);
    assert.match(result.error,/original prompt is unchanged/);
  }
  console.log("PASS isolated prompt editor, intact approved text, incomplete and oversized edits rejected");
})().catch(error=>{console.error(error);process.exitCode=1;});
