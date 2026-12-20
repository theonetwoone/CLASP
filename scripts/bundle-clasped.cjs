'use strict';
// Fail the Windows build if it cannot include a complete, verified desktop kit.
// Include only the reviewed runtime sources and native files allowed by the packer.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),cp=require('node:child_process');
const root=path.resolve(__dirname,'..');
function bundle(context) {
 if(context.electronPlatformName!=='win32')return;
 const build=path.join(root,'build','desktop');
 fs.mkdirSync(build,{recursive:true});
 cp.execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
   path.join(root,'scripts','bundle-phone-link.ps1')],{cwd:root,stdio:'inherit',windowsHide:true});
 const zip=path.join(build,'clasped-runtime.zip'),temp=zip+'.'+process.pid+'.tmp';
 const worker=path.resolve(process.env.CLASPED_WORKER_ROOT||path.join(root,'clasped'));
 if(!fs.existsSync(path.join(worker,'CLASP-Runtime','native','clasp-host.exe')))
  throw Error('Build the Clasped native workers first or set CLASPED_WORKER_ROOT to the checked Windows worker build. See clasped/build/README.md.');
 const args=['-3.12','clasped/package_runtime.py',worker,temp,'--desktop'];
 for(const [name,flag] of [['CLASPED_PYTHON_PACKAGE','--python-package'],['CLASPED_WHEELS','--wheels']]){
  if(process.env[name])args.push(flag,path.resolve(process.env[name]));
 }
 try {
  cp.execFileSync('py.exe',args,{cwd:root,stdio:'inherit',windowsHide:true});
  const lock=JSON.parse(fs.readFileSync(path.join(root,'clasped/CLASP-Runtime/models.lock.json'),'utf8'));
  const catalog=[
    ['abliterated','Abliterated v3',['model','dflash2'],['qwen4-abliterated-vision','qwen4-abliterated']],
    ['heretic','Heretic V2',['heretic','loop'],['qwen4-heretic']],
    ['atomic','AtomicChat Q4_K_M',['atomic'],['qwen4-atomic']]
  ].map(([key,label,groups,profiles])=>{
   const sources=groups.map(id=>({repo:lock[id].repo_id,license:lock[id].license,url:lock[id].license_url||'https://huggingface.co/'+lock[id].repo_id}));
   const bytes=groups.flatMap(id=>Object.values(lock[id].files)).reduce((n,f)=>n+f.size,0);
   if(!Number.isSafeInteger(bytes)||bytes<1||sources.some(s=>!s.license||!s.url.startsWith('https://huggingface.co/')))throw Error('Invalid model metadata');
   return {key,label,sources,bytes,profiles};
  });
  const sha256=crypto.createHash('sha256').update(fs.readFileSync(temp)).digest('hex');
  const speeds=JSON.parse(fs.readFileSync(path.join(root,'build','clasped-speeds.json'),'utf8')).profiles;
  fs.renameSync(temp,zip);
  fs.writeFileSync(path.join(root,'dist','core','integrations','clasped-bundle.json'),JSON.stringify({sha256,catalog,speeds}));
  console.log('Verified desktop runtime '+sha256+' with '+catalog.length+' optional checkpoints.');
 } finally {fs.rmSync(temp,{force:true})}
}
module.exports=bundle;
if(require.main===module)bundle({electronPlatformName:'win32'});
