// Run after tsc: node scripts/check-laptop-link.cjs
// Alternative on recent Node: node --experimental-transform-types scripts/check-laptop-link.cjs --source
// Generates an ephemeral test certificate in memory. All sockets are loopback.
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const {join} = require('node:path');
const {once} = require('node:events');
const {execFileSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {LaptopLink, laptopAddress} = process.argv.includes('--source')
  ? require('../src/core/integrations/laptop-link.ts') : require('../dist/core/integrations/laptop-link.js');

function certificate() {
  const gitSsl = join(process.env.ProgramFiles || 'C:/Program Files','Git','usr','bin','openssl.exe');
  const pem = execFileSync(fs.existsSync(gitSsl) ? gitSsl : 'openssl',
    ['req','-x509','-newkey','rsa:2048','-keyout','-','-out','-','-nodes','-days','1',
      '-subj','/CN=CLASP Link','-addext','subjectAltName=IP:127.0.0.1'],
    {encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','ignore']});
  const cert = pem.match(/-----BEGIN CERTIFICATE-----[^]+?-----END CERTIFICATE-----/)[0];
  const key = pem.match(/-----BEGIN PRIVATE KEY-----[^]+?-----END PRIVATE KEY-----/)[0];
  return {cert,key,pin:new crypto.X509Certificate(cert).raw};
}
function storage(path) {
  // Test substitute for Electron safeStorage. The key is ephemeral, and the
  // on-disk fixture never contains the test private key in plaintext.
  const key = crypto.randomBytes(32);
  return {
    path, testLoopback:true,
    encode(text) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm',key,iv);
      return Buffer.concat([iv,c.update(text),c.final(),c.getAuthTag()]);
    },
    decode(data) {
      const c = crypto.createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
      c.setAuthTag(data.subarray(-16));
      return Buffer.concat([c.update(data.subarray(12,-16)), c.final()]).toString();
    },
  };
}

async function main() {
  const tls = certificate();
  const pin = crypto.createHash('sha256').update(tls.pin).digest('base64url');
  const nonce = () => crypto.randomBytes(32).toString('base64url');
  const pass = nonce();
  const code = (address, port, hash=pin) => ['CLASP2',address,port,hash,pass].join('|');
  for (const address of ['10.0.0.1','172.16.0.2','172.31.255.1','192.168.3.12']) {
    assert.equal(laptopAddress(code(address,4567)),address);
  }
  for (const address of ['8.8.8.8','172.32.0.1','127.0.0.1','169.254.169.254','100.128.0.1','0.0.0.0',
    '::1','localhost','10.1','012.1.1.1','192.168.0.1/','192.168.0.1\r\nX-Header: 1']) {
    assert.throws(()=>laptopAddress(code(address,4567)));
  }
  for (const port of ['0','+80','65536','443/','100\n']) assert.throws(()=>laptopAddress(code('10.0.0.1',port)));
  assert.throws(()=>laptopAddress(code('10.0.0.1',443).replace('CLASP2','CLASP1')));
  console.log('PASS private IPv4 syntax, malformed ports, hostnames, public addresses and production loopback blocked');

  const model = {model:'qwen4-heretic',binding:'a'.repeat(32),vision:true,contextTokens:204800,maxOutputTokens:204799};
  const requests = [];
  let publicKey,challenge,token,scenario='',received=0,onPair,streamClosed,fixtureError;
  const server = https.createServer({key:tls.key,cert:tls.cert}, (req,res)=>{
    (async()=>{
      assert.equal(req.method,'POST');
      let text='';
      for await (const chunk of req) text+=chunk;
      const body=JSON.parse(text);
      const send=data=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
      requests.push([req.url,body]);
      const info={laptop:true,remembered:true,ok:true,inference:model};
      const valid=(purpose,nonce)=>crypto.verify('sha256',
        Buffer.from(['CLASP2',purpose,pin,nonce].join('\n')),publicKey,Buffer.from(body.proof,'base64'));
      if (req.url==='/v1/challenge') {
        assert.equal(req.headers.authorization,undefined);
        challenge=nonce();
        return send({ok:true,challenge});
      }
      if (req.url==='/v1/pair'||req.url==='/v1/reconnect') {
        assert.equal(body.laptop,true);assert.equal(body.untilStopped,true);
        if (req.url==='/v1/pair') {
          assert.equal(typeof body.remember,'boolean');
          assert.equal(req.headers.authorization,'Bearer '+pass);
          publicKey=crypto.createPublicKey({type:'spki',format:'der',key:Buffer.from(body.key,'base64')});
          assert.equal(publicKey.asymmetricKeyDetails.namedCurve,'prime256v1');
          assert.ok(valid('pair',pass));
          if (scenario==='redirect') {
            res.writeHead(307,{Location:'/never'});res.end();return;
          }
          if (scenario==='pending') {onPair();return;}
        } else {
          assert.equal(req.headers.authorization,undefined);assert.ok(challenge&&valid('resume',challenge));challenge=null;
        }
        token=nonce();
        return send({...info,name:'Fixture',untilStopped:true,token,workspace:'Model only',
          tools:scenario==='folder'?['read']:[],laptop:scenario!=='phone',
          remembered:scenario!=='temporary' && (req.url==='/v1/reconnect'||body.remember)});
      }
      assert.equal(req.headers.authorization,'Bearer '+token);
      if (req.url==='/v1/model') {
        if (scenario==='expired') {res.writeHead(401);res.end();return;}
        return send({...info,busy:scenario==='busy'});
      }
      if (req.url==='/v1/disconnect') return send({ok:true});
      assert.equal(req.url,'/v1/infer');
      assert.equal(body.binding,model.binding);
      if (scenario==='error') return send({ok:false,error:'private host details '+token});
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'});
      if (scenario==='hold') res.once('close',streamClosed);
      res.write('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n');
      if (scenario!=='hold') res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    })().catch(error=>{fixtureError=error;res.destroy();});
  });
  server.on('secureConnection',socket=>socket.on('data',data=>{received+=data.length;}));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const x = server.address();
  const dir=fs.mkdtempSync(join(os.tmpdir(),'clasp-link-test-'));
  const vault=storage(join(dir,'sealed'));
  let link=new LaptopLink(vault);
  const local=code('127.0.0.1',x.port);
  try {
    await assert.rejects(new LaptopLink({...vault,testLoopback:false}).pair(local,true),/private IPv4/);
    await assert.rejects(link.pair(code('127.0.0.1',x.port,nonce()),true),/certificate/);
    await delay(25);
    assert.equal(received,0); assert.equal(requests.length,0);
    scenario='redirect';await assert.rejects(link.pair(local,true),/rejected/);
    assert.deepEqual(requests.map(r=>r[0]),['/v1/pair']);
    for (scenario of ['phone','folder']) {
      await assert.rejects(link.pair(local,true),/Invalid CLASP Link/);
      assert.equal(link.status().connected,false);assert.equal(fs.existsSync(vault.path),false);
    }
    scenario='pending';
    const started=new Promise(resolve=>{onPair=resolve;});
    const pairing=link.pair(local,true);
    await started;
    await assert.rejects(link.pair(local,true),/already in progress/);
    link.cancelPending(); await assert.rejects(pairing,{name:'AbortError'});
    assert.equal(link.status().connected,false);
    console.log('PASS zero HTTP bytes on pin mismatch, redirects, file grants, non-laptop grants and pending cancellation');

    scenario='temporary';
    assert.equal((await link.pair(local,true)).remembered,false);
    assert.equal(requests.at(-1)[1].remember,true);
    await link.disconnect();assert.equal(fs.existsSync(vault.path),false);
    scenario='';
    assert.equal((await link.pair(local,false)).remembered,false);
    assert.equal(requests.at(-1)[1].remember,false);
    await link.disconnect();
    assert.equal((await link.pair(local,true)).remembered,true);
    assert.equal(requests.at(-1)[1].remember,true);
    assert.equal(link.status().model,model.model);
    const sealed=fs.readFileSync(vault.path);
    const stored=JSON.parse(vault.decode(sealed));
    assert.deepEqual(Object.keys(stored).sort(),['address','pin','port','privateKey','version']);
    assert.ok(!sealed.includes(stored.privateKey));
    for(const secret of [pass,token]) {
      assert.ok(!JSON.stringify(stored).includes(secret));assert.ok(!JSON.stringify(link.status()).includes(secret));
    }
    await link.disconnect();
    const count=requests.length;
    link=new LaptopLink(vault);
    assert.deepEqual(link.status(),{connected:false,remembered:true,address:'127.0.0.1'});
    assert.equal(requests.length,count);
    const resumed=await link.reconnect();
    assert.equal(resumed.connected,true);
    assert.equal((await link.refresh()).binding,model.binding);
    console.log('PASS P-256 DER proof, temporary grant, no saved bearer or code, offline cold-start address, reconnect challenge');

    const body={model:model.model,messages:[{role:'user',content:'hi'}],max_tokens:512,stream:true,
      tools:[{type:'function',function:{name:'example',parameters:{type:'object',properties:{}}}}],
      tool_choice:'auto',reasoning_effort:'high',temperature:0.6,stream_options:{include_usage:true},
      chat_template:'must not cross',provider:'must not cross',authorization:'must not cross'};
    const reply=await link.infer(resumed.binding,body);
    assert.match(await reply.text(),/data: \[DONE\]/);
    const input=requests.at(-1)[1];
    assert.deepEqual(input.tools,body.tools);assert.equal(input.reasoning_effort,'high');
    assert.doesNotMatch(JSON.stringify(input),/must not cross/);
    const sent=requests.filter(r=>r[0]==='/v1/infer').length;
    await assert.rejects(link.infer(resumed.binding,{...body,max_tokens:1000000}),/budget/);
    await assert.rejects(link.infer(resumed.binding,{...body,messages:[{role:'user',content:[
      {type:'image_url',image_url:{url:'file:///never'}}]}]}),/embedded images/);
    scenario='busy';await assert.rejects(link.infer(resumed.binding,body),/busy/);
    scenario='';model.binding='b'.repeat(32);
    await assert.rejects(link.infer(resumed.binding,body),/model changed/);
    assert.equal(link.status().binding,model.binding);
    assert.equal(requests.filter(r=>r[0]==='/v1/infer').length,sent);
    scenario='error';
    await assert.rejects(link.infer(model.binding,body),e=>!e.message.includes(token)&&!e.message.includes('private host'));
    console.log('PASS bound model, preflight before dispatch, SSE, laptop-only option allowlist and redacted host errors');

    scenario='hold';
    const closed=new Promise(resolve=>{streamClosed=resolve;});
    const controller=new AbortController();
    const response=await link.infer(model.binding,body,controller.signal);
    const reader=response.body.getReader();
    assert.equal((await reader.read()).done,false);
    controller.abort();await assert.rejects(reader.read());
    await closed;
    scenario='expired';
    await assert.rejects(link.refresh(),/rejected/);assert.equal(link.status().connected,false);
    fs.writeFileSync(vault.path,Buffer.from('damaged'));
    await assert.rejects(link.reconnect(),/saved connection/);
    await link.forget();assert.equal(fs.existsSync(vault.path),false);
    console.log('PASS stream cancellation, revoked session, invalid protected data and forget');
  } finally {
    await link.forget(); server.closeAllConnections();server.close();fs.rmdirSync(dir);
    if(fixtureError) throw fixtureError;
  }
}
const watchdog=setTimeout(()=>{console.error('Laptop transport checks timed out.');process.exit(1);},25000);
main().catch(error=>{ console.error(error);process.exitCode=1; }).finally(()=>clearTimeout(watchdog));
