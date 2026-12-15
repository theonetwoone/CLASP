"""Read-only weight inspection and common tensor directory. No model code execution."""
from pathlib import Path
import collections, functools, hashlib, json, os, re, struct, sys, mmap
ROOT=Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT/'vendor'))
def path(s):
    return (ROOT/Path(os.path.expandvars(s))).resolve()
def require(test,detail):
    if not test: raise ValueError(detail)
def catalog():
    if not (ROOT/'profiles.json').exists():return {}
    rows=json.loads((ROOT/'profiles.json').read_text('utf8'))
    for k,row in rows.items():
        require(re.fullmatch(r'qwen4-[a-z0-9-]{1,60}',k),'Expected qwen4-… identifier')
        row['id']=k
        for key in ('path','table','adapter','library','projector','draft','manifest'):
            if key in row: row[key]=path(row[key])
    return rows
def data(f,limit=96<<20):
    require(f.stat().st_size<=limit,'Oversized metadata')
    return json.loads(f.read_bytes())
def header(f,kind):
    with f.open('rb') as h:
        if kind=='ninfer':require(h.read(8)==b'NINFER\0\3','Expected NInfer v3')
        length=struct.unpack('<Q',h.read(8))[0]
        if kind=='ninfer':h.read(16)
        require(0<length<=96<<20 and length+h.tell()<=f.stat().st_size,'Invalid header size')
        buf=h.read(length)
        return json.loads(buf.rstrip(b'\0')),h.tell()
def shape(c):
    fields=dict(hidden_size=2048,num_hidden_layers=40,num_experts=256,num_experts_per_tok=8,vocab_size=248320)
    require(c.get('model_type') in ('qwen4_exp_text','qwen4_moe_text','qwen4_moe') and
            all(c.get(k)==v for k,v in fields.items()),'Expected Qwen4 35B A3B architecture and 8/256 experts')
def ninfer(f):
    m,base=header(f,'ninfer')
    require(len(m['files'])==1 and not m['files'][0].get('path') and
            m['files'][0]['payload_bytes']+base==f.stat().st_size,'Incomplete or external NInfer payload')
    return m,base
def tensors_ninfer(f,m,base):
    names={x.get('object'):k for k,x in m['bindings'].items()}
    for o in m['objects']:
        if o['kind']=='tensor':
            yield (names.get(o['id'],o['id']),o['format'],o['shape'],base+o['offset'],o['bytes'],f)
def gguf(f):
    # Skip token strings without allocating millions of numpy objects. GGML shapes
    # list the contiguous dimension first, which is reversed for this directory.
    from gguf import GGML_QUANT_SIZES,GGMLQuantizationType
    with f.open('rb') as src,mmap.mmap(src.fileno(),0,access=mmap.ACCESS_READ) as h:
        def take(fmt):
            return struct.unpack('<'+fmt,h.read(struct.calcsize('<'+fmt)))[0]
        def string(cap=8<<20):
            n=take('Q')
            require(n<=cap and h.tell()+n<=len(h),'Bad GGUF string')
            return h.read(n).decode()
        def value(t):
            codes='BbHhIif?xxQqd'
            if t==8:return string()
            if t!=9:return take(codes[t])
            kind,n=take('I'),take('Q')
            require(kind!=9 and n<=2000000,'Invalid array')
            if kind==8:
                for _ in range(n):
                    size=take('Q')
                    h.seek(size,1)
            else:h.seek(n*struct.calcsize('<'+codes[kind]),1)
        require(h.read(4)==b'GGUF' and take('I')==3,'Expected GGUF v3')
        count,kv=take('Q'),take('Q')
        require(0<count<=200000 and kv<100000,'Invalid GGUF counts')
        meta={}
        for _ in range(kv):
            k=string(2048)
            meta[k]=value(take('I'))
        rows=[]
        for _ in range(count):
            name=string(2048)
            dims=take('I')
            require(1<=dims<=4,'Invalid shape')
            sizes=[take('Q') for _ in range(dims)]
            t=GGMLQuantizationType(take('I'))
            block,nbytes=GGML_QUANT_SIZES[t]
            require(sizes[0]%block==0,'Unaligned tensor')
            for size in sizes:nbytes*=size
            rows.append((name,t.name,sizes[::-1],take('Q'),nbytes//block,f))
        align=meta.get('general.alignment',32)
        require(align in (16,32,64,128,256,512,4096),'Bad GGUF alignment')
        base=(h.tell()+align-1)//align*align
        return meta,[(n,t,s,o+base,b,f) for n,t,s,o,b,f in rows]
def safe(f):
    h,base=header(f,'safe')
    for k,d in h.items():
        if k=='__metadata__':continue
        lo,hi=d['data_offsets']
        require(0<=lo<hi,'Bad tensor offsets')
        yield k,d['dtype'],d['shape'],base+lo,hi-lo,f
def validate(rows):
    end={}
    bounds={}
    for n,t,s,o,b,f in sorted(rows,key=lambda a:(str(a[5]),a[3])):
        if f not in bounds:bounds[f]=f.stat().st_size
        require(b>0 and o>=end.get(f,0) and o+b<=bounds[f] and all(x>0 for x in s),'Overlapping or truncated tensor '+n)
        end[f]=o+b
    require(end,'Empty tensor directory')
def inspect_model(p,dump=None):
    f=p['path']
    if not f.exists():raise FileNotFoundError(f)
    spec=p['spec']
    depth=p['depth']
    ctx=p['context']
    require(isinstance(ctx,int) and 8192<=ctx<=262144 and ctx%256==0,'Context must be 8–256 Ki tokens, aligned to 256')
    require(depth in (1,2,3) and type(p['vision'])==bool,'Invalid loop or vision')
    files=[]
    if not f.is_dir():
        with f.open('rb') as h:magic=h.read(8)
    if f.is_dir():
        backend='qwengine'
        cfg=data(f/'config.json')
        shape(cfg['text_config'])
        layers=cfg['quantization_config']['quantized_layers']
        require(all(layers.get(f'model.language_model.layers.{i}.mlp.experts',{}).get('quant_algo')=='NVFP4' for i in range(40)),'Need ModelOpt NVFP4 routed experts')
        require(spec in ('none','mtp','dflash2','lookup'),'Invalid QWEngine speculator')
        files=[f/x for x in ('config.json','model.safetensors.index.json','tokenizer-compat/tokenizer.json','tokenizer-compat/chat_template.jinja','tokenizer-compat/tokenizer_config.json')]
        if p.get('manifest'):
            check_pins(p)
        weights=data(files[1])['weight_map']
        if p['vision']:
            import clasp_vision
            files.extend(clasp_vision.verify(p))
            v=cfg['vision_config']
            require((v['depth'],v['patch_size'],v['spatial_merge_size'],v['out_hidden_size'])==(27,16,2,2048)
                    and not v.get('deepstack_visual_indexes')
                    and (cfg['vision_start_token_id'],cfg['image_token_id'],cfg['vision_end_token_id'])==(248053,248056,248054)
                    and sum(n.startswith('model.visual.') for n in weights)==333,'Vision tower mismatch')
        rows=[]
        for name in sorted(set(weights.values())):
            require(Path(name).name==name and name.endswith('.safetensors'),'Invalid shard name')
            group=list(safe(f/name))
            require(all(weights.get(n)==name for n,*_ in group),'Shard index mismatch')
            rows.extend(group)
        require(len(weights)==len(rows) and len(weights)>100000,'Incomplete NVFP4 checkpoint')
        if spec=='dflash2':
            d=p['draft']
            dc=data(d/'config.json')
            require(dc['hidden_size']==2048 and dc['vocab_size']==248320 and dc['num_hidden_layers']==5,'Expected Qwen4 DFlash2')
            files.append(d/'config.json')
            rows.extend(safe(d/'model.safetensors'))
        if depth>1:
            a=p['adapter']
            require(a.is_dir() and p.get('adapter_depth')==depth,'Select an exact Open-Channel adapter and matching depth')
            files.extend([a/'loop_adapter_mlx.json',a/'loop_adapter_mlx.safetensors'])
            cfg=data(files[-2])
            require(cfg['num_passes']==depth and cfg.get('hidden_size',2048)==2048 and
                    cfg.get('core_start',12)==12 and cfg.get('core_end',28)==28 and cfg.get('hc_count',4)==4,
                    'Loop depth or architecture mismatch')
            if 'sha256' in cfg:
                with files[-1].open('rb') as raw:
                    require(hashlib.file_digest(raw,'sha256').hexdigest()==cfg['sha256'],'Adapter digest mismatch')
            validate(list(safe(files[-1])))
    elif magic.startswith(b'NINFER'):
        backend='ninfer'
        m,base=ninfer(f)
        c=m['components']
        shape(c['text']['config'])
        require(spec=='none' or spec in ('mtp','dflash2') and spec in c,'Missing native draft')
        require(not p['vision'] or 'vision' in c,'Vision tower missing')
        rows=list(tensors_ninfer(f,m,base))
        if p.get('table'):
            tbl,tbase=ninfer(p['table'])
            a=c['ngram']['config']
            b=tbl['components']['ngram']['config']
            require(a.get('table_sha256') and a['table_sha256']==b.get('table_sha256') and a['rows']==b['rows'] and a['row_width']==b['row_width'],'N-gram table mismatch')
            rows.extend(tensors_ninfer(p['table'],tbl,tbase))
        else:require('ngram/table' in m['bindings'],'External n-gram table required')
        if depth>1:
            a,ab=ninfer(p['adapter'])
            loop=a['components']['loop']['config']
            require(loop.get('architectures')==['LoopedQwen4ExpAdapter'] and loop['trained_passes']>=depth and loop['core_layers']==[12,28],'Incompatible loop adapter')
            rows.extend(tensors_ninfer(p['adapter'],a,ab))
    elif magic.startswith(b'GGUF'):
        backend='llama'
        require(depth==1 and spec in ('none','mtp'),'GGUF supports native MTP or none')
        meta,rows=gguf(f)
        ar=meta['general.architecture']
        require(ar in ('qwen4exp','qwen4moe','qwen4_moe') and meta[ar+'.expert_count']==256 and meta[ar+'.expert_used_count']==8 and meta[ar+'.embedding_length']==2048 and meta[ar+'.block_count']-meta.get(ar+'.nextn_predict_layers',0)==40,'Unsupported GGUF architecture')
        shards=meta.get('split.count',1)
        if shards>1:
            require(1<shards<=64 and meta.get('split.no')==0 and f'-00001-of-{shards:05}.gguf' in f.name,'Select the first GGUF shard')
            for i in range(2,shards+1):
                extra,g=gguf(f.with_name(f.name.replace('-00001-of-',f'-{i:05}-of-')))
                require(extra['split.no']==i-1 and extra['split.count']==shards,'GGUF shard mismatch')
                rows.extend(g)
        require(spec!='mtp' or any(n.startswith('blk.40.') for n,*_ in rows),'MTP block missing')
        require(any(n=='per_layer_token_embd.weight' and s==[160003584,128] for n,t,s,*_ in rows),'PLE missing')
        if p['vision']:
            mm,v=gguf(p['projector'])
            require(mm.get('general.architecture')=='clip' and mm.get('clip.vision.embedding_length')==1152,'Bad projector')
            rows.extend(v)
    else:raise ValueError('Unrecognized checkpoint magic')
    dll=p['library']/dict(llama='llama-server-impl.dll',ninfer='ninfer-runtime.dll',qwengine='clasp-qwengine.dll')[backend]
    files.extend([dll,ROOT/'native/clasp-host.exe'])
    validate(rows)
    files=sorted(set(files)|{row[-1] for row in rows})
    identity=hashlib.sha256(json.dumps(p,default=str,sort_keys=True).encode())
    for file in files:
        stat=file.stat()
        identity.update(str((file,stat.st_size,stat.st_mtime_ns)).encode())
        with file.open('rb') as h:identity.update(h.read(65536))
    if dump:
        with Path(dump).open('x',encoding='utf8') as out:
            for n,t,s,o,b,file in rows:
                out.write(json.dumps(dict(name=n,encoding=t,shape=s,offset=o,size=b,file=str(file)))+'\n')
    return dict(backend=backend,signature=identity.hexdigest(),tensors=len(rows),encodings=dict(collections.Counter(r[1] for r in rows)),bytes=sum(f.stat().st_size for f in files if f!=dll and f.suffix!='.exe'))
def check_pins(p,full=False):
    manifest=data(p['manifest'])
    for k in ['model']+(['dflash2'] if p['spec']=='dflash2' else []):
        base=p['path' if k=='model' else 'draft']
        for name,pin in manifest[k]['files'].items():
            f=base/name
            require(f.is_file() and f.stat().st_size==pin['size'],'Incomplete download: '+name)
            if full or pin['size']<20000000:
                with f.open('rb') as h:require(hashlib.file_digest(h,'sha256').hexdigest()==pin['sha256'],'SHA256 mismatch '+name)
if __name__=='__main__':
    for name,p in catalog().items():
        if len(sys.argv)>1 and name!=sys.argv[1]:continue
        try:print(name,inspect_model(p,sys.argv[2] if len(sys.argv)>2 else None))
        except Exception as e:
            if len(sys.argv)>1:raise
            print(name,str(e))
