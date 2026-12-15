"""Controller for the Clasped NVFP4 vision worker. A single model and one serialized request."""
from pathlib import Path
import asyncio,base64,os,sys,subprocess,hashlib,struct,json,tempfile,collections,binascii,contextlib
from catalog import ROOT,require
NAME='qwen4-abliterated-vision'
BASE=ROOT.parent/'Clasped-Vision'
HOST=BASE/'local/clasp-vision.exe'
DLL=BASE/'local/clasp-vision.dll'
ENCODER=BASE/'encoder/encode.py'
PIN=BASE/'local/desktop.json'
TOKENS=('<|vision_start|>','<|image_pad|>','<|vision_end|>','<|video_pad|>')
def digest(path):
    with path.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def ready():
    return all(f.is_file() for f in (HOST,DLL,ENCODER,PIN))
def profile(base):
    p=dict(base,id=NAME,vision=True,context=204800,label='Abliterated v3 · Clasped Vision',depth=1,spec='dflash2')
    p.pop('adapters',None)
    return p
def verify(p):
    require(p['id']==NAME and p['vision'] and p['context']==204800 and p['spec']=='dflash2'
            and p['depth']==1 and p.get('manifest'),'Invalid Clasped Vision profile')
    pins=json.loads(PIN.read_bytes())
    for f in (HOST,DLL,ENCODER):
        require(pins.get(f.name)==digest(f),'Clasped Vision build changed. Verify before loading.')
    return [HOST,DLL,ENCODER,PIN]
def write_pin():
    PIN.write_text(json.dumps({f.name:digest(f) for f in (HOST,DLL,ENCODER)},indent=2))
class Images:
    def __init__(self):
        self.temp=tempfile.TemporaryDirectory(prefix='Clasped-vision-',ignore_cleanup_errors=True)
        self.root=Path(self.temp.name)
        self.path=self.root/'embeddings.bin'
        self.cache=collections.OrderedDict()
    def env(self):
        return dict(CLASP_VISION_INPUT=str(self.path),LAB_ALIGNED='1',QWENGINE_EMBED_VRAM='0',
                    QWENGINE_DFLASH_CODEBOOK_VRAM='0',QWENGINE_PLE_VRAM='0')
    def clear(self):self.path.unlink(missing_ok=True)
    def close(self):
        self.cache.clear()
        self.temp.cleanup()
    async def encode(self,p,url):
        require(isinstance(url,str) and len(url)<18000000,'Expected bounded inline image')
        prefix,sep,encoded=url.partition(',')
        require(sep and prefix.lower() in ('data:image/png;base64','data:image/jpg;base64','data:image/jpeg;base64','data:image/webp;base64'),'Use inline PNG, JPEG or WebP')
        try:pixel=base64.b64decode(encoded,validate=True)
        except (ValueError,binascii.Error):raise ValueError('Invalid base64 image')
        key=hashlib.sha256(pixel).digest()
        if key in self.cache:
            self.cache.move_to_end(key)
            return self.cache[key]
        source=self.root/'source.img'
        out=self.root/'tower.bf16'
        source.write_bytes(pixel)
        out.unlink(missing_ok=True)
        env={k:v for k,v in os.environ.items() if not k.startswith(('CLASP_','NINFER_','QWENGINE_','HF_TOKEN','OPENAI_'))}
        env.update(CUDA_VISIBLE_DEVICES='-1',OMP_NUM_THREADS='8',MKL_NUM_THREADS='8',HF_HUB_OFFLINE='1')
        try:
            proc=await asyncio.create_subprocess_exec(sys.executable,'-I','-B',str(ENCODER),str(p['path']),str(source),str(out),
              stdin=subprocess.DEVNULL,stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE,
              cwd=self.root,env=env,creationflags=subprocess.CREATE_NO_WINDOW)
            try:
                stdout,stderr=await asyncio.wait_for(proc.communicate(),timeout=120)
            finally:
                if proc.returncode is None:
                    with contextlib.suppress(ProcessLookupError):proc.kill()
                    await proc.wait()
            if proc.returncode:raise ValueError('Clasped image encoder failed. '+stderr.decode('utf8','replace')[-360:])
            info=json.loads(stdout)
            h,w,n=info['grid_h'],info['grid_w'],info['tokens']
            require(all(type(v) is int and v>0 for v in (h,w,n)) and h%2==w%2==0 and 4*n==w*h and n<=1024 and out.stat().st_size==4096*n,'Invalid vision grid')
            block=struct.pack('<III',h,w,n)+out.read_bytes()
            value=(TOKENS[0]+TOKENS[1]*n+TOKENS[2],block)
            self.cache[key]=value
            if len(self.cache)>8:self.cache.popitem(last=False)
            return value
        finally:
            source.unlink(missing_ok=True)
            out.unlink(missing_ok=True)
    async def prepare(self,p,body):
        self.clear()
        # A text message cannot supply its own vision token sequence.
        for msg in body['messages']:
            c=msg.get('content')
            parts=c if isinstance(c,list) else [dict(type='text',text=c)]
            for item in parts:
                if item.get('type')=='text' and isinstance(item.get('text'),str):
                    require(not any(t in item['text'] for t in TOKENS),'Reserved media marker in text')
        blocks=[]
        for msg in body['messages']:
            c=msg.get('content')
            if not isinstance(c,list):continue
            parts=[]
            for item in c:
                if item.get('type')!='image_url':
                    parts.append(item)
                    continue
                require(msg.get('role')=='user','Image parts must be on user messages')
                require(len(blocks)<16,'Split a request with more than 16 image parts')
                data=item['image_url']
                marker,block=await self.encode(p,data.get('url') if isinstance(data,dict) else data)
                blocks.append(block)
                parts.append(dict(type='text',text=marker))
            msg['content']=parts
        if blocks:
            with self.path.open('xb') as f:
                f.write(struct.pack('<4sI',b'CV01',len(blocks)))
                for block in blocks:f.write(block)
        return len(blocks)
