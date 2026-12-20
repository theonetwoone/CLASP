// Run after npm run build. A local SSE fixture requires no model or external account.
'use strict';
const assert=require('node:assert/strict');
const http=require('node:http');
const {setTimeout:delay}=require('node:timers/promises');
const {OpenAIProvider}=require('../dist/core/providers/openai');
const {ClaspedProgress}=require('../dist/core/providers/clasped-progress');
const {turnOutcome}=require('../dist/core/agent/loop');
async function main(){
  const rows=[], requests=[], headers=[], polls=[];
  const server=http.createServer(async(req,res)=>{
    const id=req.headers['x-clasp-request'];
    if(req.url==='/progress'){
      polls.push(id);
      res.setHeader('content-type','application/json');
      return res.end(JSON.stringify({phase:'prefill',depth:2,experts:'host',expert_cache_mib:4608,age_ms:80,prefill_tps:5172,raw:'never display'}));
    }
    let body='';
    for await(const part of req)body+=part;
    requests.push(JSON.parse(body));
    headers.push(id);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=data=>res.write('data: '+JSON.stringify(data)+'\n\n');
    const delta=delta=>send({choices:[{delta}]});
    if(requests.length===1){
      res.write(': keep-alive\n\n');
      delta({role:'assistant'});
      await delay(2400);
      delta({reasoning_content:'private thought'});
      res.write(': keep-alive\n\n');
      delta({content:'visible answer'});
      delta({tool_calls:[{index:0,id:'call_1',function:{name:'lookup',arguments:'{"q":"'}}]});
      delta({tool_calls:[{index:0,function:{arguments:'secret"}'}}]});
      send({choices:[{finish_reason:'tool_calls',delta:{}}]});
      send({choices:[],usage:{prompt_tokens:12000,prompt_tokens_details:{cached_tokens:4000}}});
      send({choices:[],usage:{completion_tokens:1024},timings:{predicted_per_second:135.72}});
    }else if(requests.length===3){
      send({prompt_progress:{total:36857,cache:36352,processed:36352,time_ms:0},choices:[{delta:{}}]});
      send({choices:[],timings:{prompt_n:505,cache_n:36352,predicted_n:90,predicted_ms:300,predicted_per_second:296.67}});
      delta({content:'done'});
      send({choices:[{delta:{},finish_reason:'stop'}],timings:{prompt_n:505,cache_n:36352,predicted_n:100,predicted_ms:330,predicted_per_second:300,draft_n:160,draft_n_accepted:48}});
    }else{
      delta({content:'ordinary'});
      send({choices:[{delta:{},finish_reason:'stop'}]});
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const baseUrl='http://127.0.0.1:'+server.address().port+'/v1';
    const model='qwen4-heretic';
    const config={provider:'openai',model,baseUrl,apiKey:'fixture',useServerDefaults:true,toolMode:'native'};
    const p=new OpenAIProvider(config,'clasp-runtime',undefined,true);
    const live=new ClaspedProgress(model,m=>rows.push(m));
    let result=null;
    live.begin(49,2,true);
    try{
      const tool={name:'lookup',description:'look up',parameters:{type:'object',properties:{q:{type:'string'}},required:['q']}};
      for await(const ev of p.streamChat([{role:'user',content:'private user data'}],[tool],{claspedProgress:live,timeoutMs:8000})){
        live.observe(ev);
        if(ev.type==='result') result=ev.result;
      }
    }finally{live.finish(result,false,!!result&&!turnOutcome(result,2048).complete)}
    assert.ok(polls.length>=1&&polls.every(x=>x===headers[0]&&typeof x==='string'));
    assert.equal(requests[0].stream_options.include_usage,true);
    assert.ok(!JSON.stringify(requests).includes(headers[0]));
    assert.equal(requests[0].temperature,undefined);
    assert.equal(result.usage.completion,1024);
    assert.equal(result.usage.prompt,12000);
    assert.deepEqual(result.toolCalls[0].arguments,{q:'secret'});
    for(const text of ['Awaiting output','Reading input','5,172 tok/s input','Thinking','Writing','Preparing lookup','argument chars','Response received','135.7 tok/s decode','12,000 in','1,024 out','4,000 cached']) assert.ok(rows.some(s=>s.includes(text)),text+JSON.stringify(rows));
    assert.ok(!rows.slice(rows.findIndex(s=>s.startsWith('Thinking'))).some(s=>s.startsWith('Awaiting')||s.includes('tok/s input')));
    assert.doesNotMatch(rows.join('\n'),/private|never display|secret|visible answer|call_1/);
    const normal=new OpenAIProvider(config,'openai',undefined,true);
    for await(const ev of normal.streamChat([{role:'user',content:'hello'}],[],{timeoutMs:2000})){}
    assert.equal(headers[1],undefined);
    assert.equal(requests[1].stream_options,undefined);
    const snapshots=[];
    const buffered=new ClaspedProgress('qwen4-abliterated-vision',(m,stats)=>snapshots.push(stats));
    buffered.begin(49,0,true);
    let response=null;
    for await(const ev of p.streamChat([{role:'user',content:'fast'}],[],{claspedProgress:buffered,timeoutMs:2000})){
      buffered.observe(ev);
      if(ev.type==='result')response=ev.result;
    }
    buffered.finish(response,false,false);
    assert.deepEqual(response.usage,{prompt:36857,completion:100,cacheHit:36352});
    assert.ok(snapshots.some(s=>s.phase==='Generating'&&s.decodeTps===296.67&&s.completion===90&&s.prompt===36857));
    assert.equal(snapshots.at(-1).decodeTps,300);
    assert.equal(snapshots.at(-1).draft,160);
    assert.equal(snapshots.at(-1).accepted,48);
    assert.equal(snapshots.at(-1).finished,true);
    const n=rows.length;
    const stopped=new ClaspedProgress(model,m=>rows.push(m));
    stopped.begin(1,0,false);
    stopped.observe({type:'keepalive'});
    stopped.finish(null,true,false);
    stopped.finish(null,false,false);
    stopped.observe({type:'token',text:'late'});
    await delay(1100);
    assert.equal(rows.length,n+2);
    assert.match(rows.at(-1),/^Cancelled/);
    console.log(rows.join('\n'));
    console.log('PASS correlated progress, actual stream events, native usage, privacy, cancellation and provider isolation');
  } finally {server.closeAllConnections();server.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
