"""Register additional local Qwen4 35B checkpoints after native format validation."""
from catalog import ROOT, catalog, data, path, inspect_model, require, ninfer, gguf
import argparse, json, os, re
def supported(p):
    f=p['path']
    if f.is_dir():return 'qwengine'
    if f.is_file():
        with f.open('rb') as h:magic=h.read(8)
        if magic.startswith(b'NINFER'):return 'ninfer'
        if magic.startswith(b'GGUF'):return 'llama'
        raise ValueError('Unsupported file format')
    if 'manifest' in p:return 'qwengine'
    return 'llama' if 'projector' in p else 'ninfer'
def specs(p):
    mode=supported(p)
    if mode=='qwengine':return ['none','mtp','lookup']+(['dflash2'] if 'draft' in p else [])
    if mode=='ninfer':
        c=ninfer(p['path'])[0]['components'] if p['path'].exists() else {}
        return ['none']+[s for s in ('mtp','dflash2') if s in c]
    return ['none','mtp'] if p['spec']=='mtp' else ['none']
def add(name,source,projector=None,table=None,draft=None):
    rows=data(ROOT/'profiles.json')
    require(re.fullmatch('qwen4-[a-z0-9-]{1,60}',name) and name not in rows and name!='qwen4-switchable','Choose a unique qwen4-… identifier')
    f=path(source)
    require(f.exists(),'File not found')
    k=supported({'path':f})
    default=rows.get(dict(qwengine='qwen4-abliterated',ninfer='qwen4-heretic',llama='qwen4-atomic')[k],
        dict(library=dict(qwengine='engines/qwengine/build/apps',ninfer='engines/ninfer/backends/cuda12',llama='engines/llama')[k],
             context=65536 if k=='qwengine' else 98304))
    entry=dict(label=name[:28],path=str(f),library=default['library'],context=default['context'],depth=1,vision=False,spec='none')
    if k=='llama':
        meta,_=gguf(f)
        if projector:entry.update(projector=str(path(projector)),vision=True)
        if meta.get(meta['general.architecture']+'.nextn_predict_layers')==1:entry['spec']='mtp'
    if k=='ninfer':
        c=ninfer(f)[0]['components']
        entry.update(vision='vision' in c,spec='dflash2' if 'dflash2' in c else 'mtp' if 'mtp' in c else 'none')
        if table:entry['table']=str(path(table))
    if k=='qwengine' and draft:entry.update(draft=str(path(draft)),spec='dflash2')
    p=dict(entry,id=name)
    for key in ('library','table','draft','path','projector'):
        if key in p:p[key]=path(p[key])
    print(inspect_model(p))
    rows[name]=entry
    tmp=ROOT/'profiles.new'
    with tmp.open('x',encoding='utf8') as out:json.dump(rows,out,ensure_ascii=False,indent=2)
    os.replace(tmp,ROOT/'profiles.json')
if __name__=='__main__':
    a=argparse.ArgumentParser(description=__doc__)
    a.add_argument('name')
    a.add_argument('source')
    for flag in ('projector','table','draft'):a.add_argument('--'+flag)
    add(**vars(a.parse_args()))
