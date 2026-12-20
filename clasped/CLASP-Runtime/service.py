"""CLASP Runtime. One authenticated localhost endpoint, one native GPU worker at a time."""
from pathlib import Path
import asyncio, json, os, secrets, socket, subprocess, time, sys, re, contextlib, argparse, hmac
import aiohttp, psutil, win32api, win32job
from aiohttp import web
from catalog import ROOT, catalog, inspect_model, require
from routing import launch,normalize,headroom
from performance import execution_plan,Meter,Progress,log_identity
HOST='127.0.0.1'
PORT=18084
SHARED_CONTEXT=98_304
LOG=ROOT/'logs'
LOG.mkdir(exist_ok=True)
def reserve_port():
    with socket.socket() as sock:
        sock.bind((HOST,0))
        return sock.getsockname()[1]
def job():
    j=win32job.CreateJobObject(None,'')
    info=win32job.QueryInformationJobObject(j,win32job.JobObjectExtendedLimitInformation)
    info['BasicLimitInformation']['LimitFlags']|=win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(j,win32job.JobObjectExtendedLimitInformation,info)
    return j
def api_error(status,msg):
    return web.json_response({'error':{'message':str(msg),'type':'clasp_runtime_error'}},status=status)
def desktop_env(p,token):
    return dict(os.environ,CLASP_RUNTIME_PROFILE=p['id'],CLASP_RUNTIME_CONTEXT=str(p['context']),
                CLASP_RUNTIME_VISION=str(int(p['vision'])),CLASP_RUNTIME_SESSION=token)
def check_session(profile,session):
    if session:
        require(profile['context']>=session['context'],
                f"Switchable sessions require at least {session['context']:,} tokens. Choose another model or use Full profile.")
        require(not session['vision'] or profile['vision'],'Choose a TEXT + IMAGES profile for this switchable session.')
def active_app():
    return any((proc.info['name'] or '').lower()=='clasp.exe' for proc in psutil.process_iter(['name']))
class Runtime:
    def __init__(self,profiles=None,token=None):
        self.catalog=profiles or catalog()
        self.token=token or secrets.token_hex(24)
        self.lock=asyncio.Lock()
        self.desktop_pending=0
        self.worker=self.current=self.metadata=self.job=self.runner=None
        self.last=time.monotonic()
        self.phase='Idle'
        self.pinned=None
        self.last_args=[]
        self.plan=self.metrics=None
        self.shared=None
        self.selection=None
        self.proc=None
        self.images=None
        self.progress=self.log_identity=self.logfile=None
        self.link=None
        self.link_instance=None
    async def open(self,port=PORT):
        app=web.Application(client_max_size=40<<20)
        app.router.add_route('*','/{tail:.*}',self.handle)
        self.runner=web.AppRunner(app,access_log=None,handler_cancellation=True,shutdown_timeout=3)
        await self.runner.setup()
        try:await web.TCPSite(self.runner,HOST,port).start()
        except BaseException:
            await self.runner.cleanup()
            raise
        self.client=aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None,sock_connect=5,sock_read=900),trust_env=False)
        self.port=port
        self.reaper=asyncio.create_task(self.reap())
        # Isolated benchmark instances never participate in CLASP Link.
        if port==PORT:
            from mobile_link import MobileLink
            self.link=MobileLink(self)
            self.link.start()
    async def reap(self):
        while True:
            await asyncio.sleep(10)
            if not self.lock.locked() and self.current and (not self.alive or time.monotonic()-self.last>900):
                async with self.lock:
                    if not self.alive or time.monotonic()-self.last>900:self.unload()
    @property
    def alive(self):
        return self.worker is not None and self.worker.poll() is None
    def unload(self):
        if self.worker:
            if self.alive:self.worker.terminate()
            self.worker.wait(timeout=10)
        if self.job:self.job.Close()
        if self.images:
            self.images.close()
            self.images=None
        self.worker=self.current=self.metadata=self.job=None
        self.log_identity=None
        self.plan=self.metrics=None
        self.phase='Idle'
    async def close(self):
        if self.link:
            await self.link.close()
            self.link=None
        if self.runner:await self.runner.cleanup()
        if hasattr(self,'reaper'):
            self.reaper.cancel()
            with contextlib.suppress(asyncio.CancelledError):await self.reaper
        self.unload()
        if hasattr(self,'client'):await self.client.close()
    async def ensure(self,name):
        require(name in self.catalog,'Unknown profile')
        require(not self.pinned or self.pinned==name,'This desktop session is pinned to '+str(self.pinned))
        p=self.catalog[name]
        check_session(p,self.shared)
        self.last=time.monotonic()
        if self.alive and name==self.current:return
        # Reject absent or incompatible weights before releasing a healthy model.
        meta=await asyncio.to_thread(inspect_model,p)
        if self.worker:
            self.unload()
            await asyncio.sleep(1.0)
        self.phase='Loading '+name
        try:
            self.private=secrets.token_urlsafe(27)
            port=reserve_port()
            self.base='http://127.0.0.1:'+str(port)
            self.headers={'Authorization':'Bearer '+self.private}
            self.resources=await asyncio.to_thread(headroom)
            cmd=launch(p,meta,self.resources,port,self.private)
            self.last_args=['[private]' if a==self.private else a for a in cmd]
            prepared=execution_plan(p,cmd)
            self.job=job()
            self.logfile=LOG/(name+'.log')
            # The worker may also emit phase, timing and warning lines after load.
            env={k:v for k,v in os.environ.items() if not k.startswith(('LLAMA_ARG_','NINFER_','CLASP_','QWENGINE_','HF_TOKEN','OPENAI_'))}
            if name=='qwen4-abliterated-vision':
                import clasp_vision
                self.images=clasp_vision.Images()
                env.update(self.images.env())
            with self.logfile.open('wb') as out:
                self.log_identity=log_identity(out) if prepared['backend'] in ('ninfer','qwengine') else None
                self.worker=subprocess.Popen(cmd,stdout=out,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL,
                  env=env,cwd=ROOT,creationflags=subprocess.CREATE_NO_WINDOW)
                with contextlib.closing(win32api.OpenProcess(0x101 | 0x4,False,self.worker.pid)) as handle:
                    win32job.AssignProcessToJobObject(self.job,handle)
            start=time.monotonic()
            while self.alive and time.monotonic()-start<360:
                try:
                    async with self.client.get(self.base+'/v1/models',headers=self.headers,timeout=aiohttp.ClientTimeout(total=2),allow_redirects=False) as res:
                        if res.status==200:
                            models=(await res.json(content_type=None)).get('data',[])
                            if any(m.get('id')==name for m in models):
                                self.current,self.metadata=name,meta
                                self.link_instance=secrets.token_hex(16)
                                self.plan={**prepared,'startup_s':round(time.monotonic()-start,2)}
                                self.metrics=None
                                self.phase='Ready'
                                self.last=time.monotonic()
                                return
                            raise RuntimeError('Model ID mismatch')
                        if res.status in (401,403):raise RuntimeError('Worker authentication failed')
                except (aiohttp.ClientError,asyncio.TimeoutError):pass
                await asyncio.sleep(.35)
            raise RuntimeError(f'{name} failed to load ({self.worker.poll()}). See {self.logfile}')
        except BaseException:
            self.unload()
            raise
    @contextlib.asynccontextmanager
    async def desktop_request(self):
        # A queued desktop operation gets the next turn. Let an in-flight
        # phone request finish, but never start another one ahead of it.
        self.desktop_pending+=1
        try:
            async with self.lock:
                yield
        finally:
            self.desktop_pending-=1
    async def select(self,name):
        async with self.desktop_request():await self.ensure(name)
    async def handle(self,r):
        if (r.host!=f'{HOST}:{self.port}' or r.headers.get('Origin') or
            not hmac.compare_digest(r.headers.get('Authorization','').encode(),('Bearer '+self.token).encode())):
            return api_error(401,'Local runtime session required')
        route=r.path
        if route=='/progress' and r.method=='GET':
            active=self.progress
            headers={'Cache-Control':'no-store'}
            if active and active.id==Progress.key(r.headers):
                snapshot=await active.snapshot()
                # The POST may have completed or been cancelled while reading.
                if self.progress is active:return web.json_response(snapshot,headers=headers)
            return web.Response(status=204,headers=headers)
        if route=='/health' and r.method=='GET':
            return web.json_response({'phase':self.phase,'active':self.current if self.alive else None,'metadata':self.metadata,'session':self.shared,
                'execution':self.plan if self.alive else None,'last_response':self.metrics if self.alive else None})
        if route=='/v1/models' and r.method=='GET':
            rows={self.shared['id']:self.shared} if self.shared else self.catalog
            return web.json_response({'object':'list','data':[dict(id=k,object='model',owned_by='local',context_window=p['context'],vision=p['vision']) for k,p in rows.items() if not self.pinned or k==self.pinned]})
        if r.method!='POST' or route not in ('/v1/chat/completions','/load','/unload'):return api_error(404,'Unknown endpoint')
        try:
            b=await r.json()
            require(isinstance(b,dict),'Expected a JSON object')
            async with self.desktop_request():
                if route=='/unload':
                    self.unload()
                    return web.json_response({'unloaded':True})
                n=b.get('model')
                if self.shared and route=='/v1/chat/completions':
                    require(n==self.shared['id'],'Use the active switchable session ID')
                    n=self.selection
                    require(n in self.catalog,'Select a profile in the runtime window')
                require(isinstance(n,str) and n in self.catalog,'Choose a registered model')
                if route=='/load':
                    await self.ensure(n)
                    self.selection=n
                    return web.json_response(self.metadata)
                profile=self.catalog[n]
                if self.shared:profile={**profile,'context':self.shared['context'],'vision':self.shared['vision']}
                # Validate unsupported media and output requests before a cold switch.
                from registry import supported
                kind=supported(profile)
                body=normalize(b,profile,kind)
                key=Progress.key(r.headers)
                active=self.progress=Progress(key,profile,kind) if key else None
                try:
                    await self.ensure(n)
                except BaseException:
                    self.progress=None
                    raise
                try:
                    self.phase='Generating'
                    meter=Meter(active)
                    self.metrics=None
                    if active:active.loaded(self.plan)
                    if self.images:
                        self.phase='Encoding images'
                        if active and any(part.get('type')=='image_url' for msg in body['messages']
                                          if isinstance(msg.get('content'),list) for part in msg['content']):
                            active.phase='encoding'
                        await self.images.prepare(profile,body)
                        self.phase='Generating'
                    if active:await active.dispatch(body,self.logfile,self.log_identity)
                    async with self.client.post(self.base+route,json=body,headers=self.headers,allow_redirects=False) as res:
                        if res.status!=200:
                            msg=(await res.content.read(2048)).decode(errors='replace').replace(self.private,'[private]')
                            if self.images and res.status>=500:self.unload()
                            return api_error(res.status if res.status>=400 else 502,msg)
                        if not body.get('stream'):
                            payload=await res.read()
                            self.metrics=meter.finish(payload)
                            return web.Response(body=payload,content_type='application/json')
                        stream=web.StreamResponse(headers={'Content-Type':'text/event-stream','Cache-Control':'no-store'})
                        await stream.prepare(r)
                        try:
                            async for chunk in res.content.iter_any():
                                await stream.write(chunk)
                                meter.feed(chunk)
                            self.metrics=meter.finish()
                            await stream.write_eof()
                        except (ConnectionError,aiohttp.ClientError,asyncio.TimeoutError):
                            stream.force_close()
                            if self.images:self.unload()
                        return stream
                except (asyncio.CancelledError,ConnectionError,aiohttp.ClientError,asyncio.TimeoutError):
                    if self.images:self.unload()
                    raise
                finally:
                    self.progress=None
                    if self.images:self.images.clear()
                    self.phase='Ready' if self.alive else 'Stopped'
                    self.last=time.monotonic()
        except (ValueError,TypeError,KeyError,FileNotFoundError) as e:return api_error(400,e)
        except (RuntimeError,OSError,aiohttp.ClientError,asyncio.TimeoutError) as e:return api_error(503,e)
    async def configure(self,p):
        async with self.desktop_request():
            name=p['id']
            # Reject an incompatible choice before replacing an active profile.
            check_session(p,self.shared)
            if p!=self.catalog[name]:
                await asyncio.to_thread(inspect_model,p)
                if self.current==name:self.unload()
                self.catalog[name]=p
            await self.ensure(name)
            self.selection=name
    def desktop(self,share='fixed'):
        require(share in ('fixed','vision','text'),'Unknown session mode')
        require(self.current and self.alive and self.port==PORT,'Load a model first')
        require(not active_app(),'Close CLASP normally before opening a runtime session.')
        profile=self.catalog[self.current]
        if share!='fixed':
            profile=dict(id='qwen4-switchable',context=SHARED_CONTEXT,vision=share=='vision')
            check_session(self.catalog[self.current],profile)
        exe=Path(os.environ['LOCALAPPDATA'])/'Programs/CLASP/CLASP.exe'
        proc=subprocess.Popen([exe],cwd=exe.parent,env=desktop_env(profile,self.token))
        self.selection=self.current
        if share=='fixed':self.pinned=self.current
        else:self.shared=profile
        self.proc=proc
        return proc
async def main():
    from desktop_profiles import desktop_profiles
    profiles=desktop_profiles()
    parser=argparse.ArgumentParser()
    parser.add_argument('--load',choices=profiles.keys())
    parser.add_argument('--desktop',action='store_true')
    args=parser.parse_args()
    if not profiles:parser.error('Run Setup.cmd or register a model first.')
    runtime=Runtime(profiles,token=os.environ.get('CLASP_RUNTIME_SESSION'))
    await runtime.open()
    try:
        if args.load:await runtime.select(args.load)
        if args.desktop:
            proc=runtime.desktop()
            await asyncio.to_thread(proc.wait)
        else:
            print(f'http://{HOST}:{PORT}/v1\nSession token: {runtime.token}',flush=True)
            await asyncio.Event().wait()
    finally:await runtime.close()
if __name__=='__main__':
    try:asyncio.run(main())
    except KeyboardInterrupt:pass
