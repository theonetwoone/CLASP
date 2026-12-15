"""Backend launch plans and request normalization. No prompt or task classification."""
import ctypes, os, psutil, subprocess
from catalog import ROOT,require
def headroom():
    query=subprocess.check_output(['nvidia-smi','--query-gpu=name,memory.free,utilization.gpu','--format=csv,noheader,nounits'],text=True,timeout=6,creationflags=subprocess.CREATE_NO_WINDOW)
    name,free,usage=query.strip().splitlines()[0].split(',')
    # Windows commit can run out before physical RAM.
    class MEMORY(ctypes.Structure):
        _fields_=[('size',ctypes.c_ulong),('load',ctypes.c_ulong)]+[(s,ctypes.c_uint64) for s in 'physical available page availablePage totalVirtual availableVirtual extended'.split()]
    m=MEMORY()
    m.size=ctypes.sizeof(m)
    require(ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)),'Windows memory query failed')
    return dict(gpu=name,free=int(free),utilization=int(usage),ram=min(m.available,m.availablePage)//2**20,
                commit_free_mib=m.availablePage//2**20, physical_mib=m.available//2**20)
def expert_mode(p,ram,commit=None):
    if commit is not None and commit<33524 and p['id'] in ('qwen4-heretic','qwen4-atomic-ninfer'):
        return 'disk'
    return 'host' if ram>=min(p['path'].stat().st_size/2**20,24400)+5500 else 'disk'
def launch(p,meta,resources,port,token):
    ctx=p['context']
    depth=p['depth']
    spec=p['spec']
    kind=meta['backend']
    free=resources['free']
    ram=resources['ram']
    require('4090' in resources['gpu'],'These profiles target a single RTX 4090')
    require(free>=18000 and ram>=9500,'Insufficient memory. Stop other local engines or GPU workloads first.')
    host=[ROOT/'native/clasp-host.exe',kind,p['library']]
    public=['--host','127.0.0.1','--port',port,'--api-key',token]
    if kind=='ninfer':
        size=p['path'].stat().st_size/2**20
        table=p['table'].stat().st_size/2**20 if 'table' in p else 0
        # An embedded table is mapped separately from routed experts.
        res=expert_mode(p,ram,resources.get('commit_free_mib'))
        memory='ram' if ram>=size+table+8192 else 'disk'
        cache=min(9000,max(4608,free-14500))
        if free>=22528: cache=9000
        elif free>=21800:cache=7680
        chunk=4096
        # Matched Qwen4 Heretic 204800-token trials. The 2K tile freed >1 GiB
        # even with 2.3 GiB more expert cache. Keep the 4K plan for other packs.
        if p['id']=='qwen4-heretic' and spec=='dflash2' and res=='host':
            chunk=2048
            cache=min(10000,max(4096,free-11500))
        # WDDM also charges allocations against Windows commit. Scale optional
        # caches first, preserving the actual model, precision and full input.
        commit=resources.get('commit_free_mib')
        host_cache=13000 if memory=='ram' else 2048
        if commit is not None and p['id'] in ('qwen4-heretic','qwen4-atomic-ninfer'):
            if res=='host':
                if commit<39500:chunk=512
                reserve=32500 if chunk==512 else 34600
                cache=min(cache, (commit-reserve)//512*512)
                if commit<50000:memory='disk'
            else:
                require(commit>=27000,'Not enough free Windows commit for disk-backed NInfer. Free system memory and retry.')
                if commit<33524:
                    chunk=512
                    cache=min(cache,4096)
                    memory='disk'
            host_cache=384 if commit<43000 else (13000 if memory=='ram' else 2048)
        args=[p['path'],*public,'--model-id',p['id'],'--max-context',ctx,'--max-concurrency',1,
              '--prefill-chunk',chunk,'--expert-residency',res,'--expert-cache-mib',cache,
              '--expert-dma-share','auto','--ngram-residency',memory,'--kv-dtype','int8',
              '--kv-resident',min(32768,ctx),'--host-cache-mib',host_cache,
              '--device-profile','auto','--cuda-graph','--structured-output','--spec',spec,
              '--default-max-tokens',min(16384,ctx//2),'--default-reasoning-effort','high']
        if 'table' in p:args+=['--ngram-table',p['table']]
        if spec=='dflash2':args+=['--draft-tokens',6,'--draft-min-p',0.6]
        if spec=='mtp':args+=['--draft-tokens',2]
        if p['vision']:args+=['--vision','--vision-residency','overlay','--vision-max-merged',1024]
        if depth>1:args+=['--loop-adapter',p['adapter'],'--loop-passes',depth]
    elif kind=='llama':
        cpu=12 if free>=22900 else 16 if free>=21200 else 20
        if p['id']=='qwen4-atomic' and ctx>131072:
            require(free>=20500 and ram>=24000,'Free GPU and system memory before loading the full AtomicChat window.')
            cpu=20
        args=['-m',p['path'],*public,'--alias',p['id'],'-c',ctx,'-np',1,'-ngl',99,'--n-cpu-moe',cpu,
              '-ot','per_layer_token_embd=CPU','--load-mode','mmap','--lazy-mode','on',
              '--cache-type-k','q8_0','--cache-type-v','q8_0','-fa','on','-t',16,'-ub',512,'-b',2048,
              '--jinja','--no-webui','--no-mmproj-auto','--no-reasoning-preserve','--reasoning-format','deepseek',
              '--cache-ram',2048,'--no-warmup','--fit','off']
        if p['id']=='qwen4-atomic' and ctx>131072:args+=['--no-context-shift']
        if p['vision']:args+=['--mmproj',p['projector'],'--image-min-tokens',1024]
        if spec=='mtp':args+=['--spec-type','draft-mtp','--spec-draft-n-max',2,'--spec-draft-p-min',0]
    else:
        require(ram>24000,'QWEngine requires free host memory for the mapped table and staging')
        # At 64K the measured recurrent state grows about 340 MiB per pass.
        # Budget for it before choosing the prefill tile. MTP keeps its own weights.
        extra=(depth-1)*((350*ctx+65535)//65536)+(320 if spec=='mtp' else 0)
        floor=(23300 if ctx>131072 else 22200 if ctx>65536 else 21500 if ctx>32768 else 21100)+extra
        if p['vision']:
            import clasp_vision
            require(p['id']==clasp_vision.NAME and ctx==204800 and depth==1 and spec=='dflash2','Invalid Clasped Vision launch')
            host[0]=clasp_vision.HOST
            require(resources.get('commit_free_mib',ram)>=30000,'Free 30,000 MiB of Windows commit capacity before loading Clasped Vision.')
            floor=21520  # Includes the elastic KV arena, 512-token prefill and graph capture.
        require(free>=floor,f'QWEngine needs about {floor} MiB free for this configuration ({free} available). Free GPU memory, reduce context or choose fewer passes.')
        chunk=512 if ctx>131072 else (1024 if free<22200+extra else 2048)
        args=['--model-dir',p['path'],*public,'--model-id',p['id'],'--ctx',ctx,'--prefill-chunk',chunk,
              '--dense','fp8','--kv','k8v8','--default-max-tokens',min(16384,ctx//2),
              '--spec','dflash' if spec=='dflash2' else spec]
        if spec=='dflash2':args+=['--dflash-dir',p['draft']]
        if depth>1:args+=['--loop',p['adapter'],'--loop-depth',depth]
    return [str(x) for x in host+args]
def normalize(body,p,kind):
    require(isinstance(body,dict) and isinstance(body.get('messages'),list) and body['messages'],'messages required')
    req={**body,'model':p['id']}
    req['messages']=[]
    for msg in body['messages']:
        require(isinstance(msg,dict),'Expected message object')
        normalized=dict(msg)
        req['messages'].append(normalized)
        if isinstance(msg.get('content'),list):
            normalized['content']=[]
            for part in msg['content']:
                require(isinstance(part,dict),'Expected content object')
                normalized['content'].append({**part,'type':'text'} if part.get('type')=='input_text' else part)
                if part.get('type') in ('text','input_text'):continue
                require(p['vision'] and part.get('type')=='image_url','Select a vision-capable profile for images')
                image=part.get('image_url')
                url=image.get('url') if isinstance(image,dict) else image
                require(isinstance(url,str) and url.startswith('data:image/'),'Only embedded image data is supported')
    kwargs=dict(req.get('chat_template_kwargs') or {})
    level=req.get('reasoning_effort',kwargs.get('reasoning_effort','high'))
    think=level not in ('off','none') and req.get('enable_thinking',kwargs.get('enable_thinking',True))
    level=('high' if level=='medium' else 'low' if level=='minimal' else level) if think else 'off'
    require(level in ('off','low','high','xhigh'),'Unsupported reasoning effort')
    if kind=='llama':
        kwargs.update(enable_thinking=bool(think),reasoning_effort=level,preserve_thinking=False)
        req['chat_template_kwargs']=kwargs
        req.pop('reasoning_effort',None)
        req.pop('enable_thinking',None)
    else:
        req['reasoning_effort']=level
        for key in ('reasoning_effort','enable_thinking'):kwargs.pop(key,None)
        if kwargs:req['chat_template_kwargs']=kwargs
        else:req.pop('chat_template_kwargs',None)
        if kind=='qwengine':req['enable_thinking']=bool(think)
        else:req.pop('enable_thinking',None)
    defaults=dict(temperature=1.0 if think else .7,top_p=.95 if think else .80,top_k=20,
                  min_p=0.,presence_penalty=0. if think or req.get('temperature')==0 else 1.5)
    for k,v in defaults.items():req.setdefault(k,v)
    if 'max_completion_tokens' in req:req.setdefault('max_tokens',req.pop('max_completion_tokens'))
    req.setdefault('max_tokens',min(16384,p['context']//2))
    require(type(req['max_tokens'])==int and 0<req['max_tokens']<p['context'],'Invalid output budget')
    if kind=='qwengine':
        require(1<=req['top_k']<=20,'This build of QWEngine supports top_k from 1 to 20')
        require((req.get('response_format') or {}).get('type','text')=='text','QWEngine does not support constrained response_format')
    return req
