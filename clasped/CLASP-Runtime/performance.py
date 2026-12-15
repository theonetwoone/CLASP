"""A common, content-free execution record for native Clasped backends."""
import json, math, time
from routing import expert_mode

def execution_plan(p,args):
    # Whitelist fields, never persist the full command line, tokens or local paths.
    def value(flag):
        try:return args[args.index(flag)+1]
        except (ValueError,IndexError):return None
    kind=args[1]
    result=dict(backend=kind,profile=p['id'],context=p['context'],vision=p['vision'],
                depth=p['depth'],draft=p['spec'])
    for flag,key in [('--prefill-chunk','chunk'),('--expert-cache-mib','expert_cache_mib'),
                     ('--n-cpu-moe','cpu_layers'),('-ub','microbatch'),('--draft-tokens','draft_tokens')]:
        v=value(flag)
        if v is not None:result[key]=int(v)
    if kind=='ninfer':
        result.update(experts=value('--expert-residency'),table=value('--ngram-residency'))
    elif kind=='qwengine':
        result.update(experts='elastic' if p['id']=='qwen4-abliterated-vision' else 'device',table='mapped')
    return result

def placement_label(plan):
    if not plan:return ''
    if plan['backend']=='llama':return f"{plan.get('cpu_layers',0)} CPU MoE layers"
    if plan.get('experts')=='disk':return 'Disk experts • slow'
    if plan.get('experts')=='elastic':return '36–40 GPU layers • adaptive KV'
    return ('GPU experts' if plan.get('experts')=='device' else 'Host experts')+f" • {plan['chunk']} tile"

def launch_note(p,backend,resources):
    if backend!='ninfer' or not resources:return ''
    commit=resources.get('commit_free_mib')
    if commit is not None and commit<27000 and p['id'] in ('qwen4-heretic','qwen4-atomic-ninfer'):
        return 'Windows has too little free memory for this load. Free system memory first.'
    try:placement=expert_mode(p,resources['ram'],commit)
    except OSError:return ''
    return ('Low memory. This load will use disk experts and may be much slower.' if placement=='disk' else '')

class Meter:
    """Observe the final provider counters without buffering or rewriting a response."""
    def __init__(self):
        self.start=time.perf_counter()
        self.tail=bytearray()
    def feed(self,data):
        if len(data)>=16384:self.tail.clear()
        self.tail.extend(data[-16384:])
        if len(self.tail)>16384:del self.tail[:-16384]
    def finish(self,body=None):
        out={'wall_ms':round(1000*(time.perf_counter()-self.start),2)}
        # Do not let diagnostic failures interrupt inference. Only numbers leave the meter.
        try:
            if body is not None:
                rows=[body] if len(body)<=2**20 else []
            else:
                rows=[line[5:].strip() for line in reversed(self.tail.splitlines()) if line.startswith(b'data:') and (b'"timings"' in line or b'"usage"' in line)]
            for packet in rows:
                try:v=json.loads(packet)
                except (ValueError,RecursionError):continue
                if not isinstance(v,dict):continue
                for field,keys in [('usage',('prompt_tokens','completion_tokens')),('timings',('prompt_ms','predicted_ms','predicted_per_second','cache_n','draft_n','draft_n_accepted'))]:
                    src=v.get(field)
                    if isinstance(src,dict):
                        for k in keys:
                            n=src.get(k)
                            if type(n) in (float,int) and 0<=n<=1e12 and math.isfinite(n):out.setdefault(k,round(n,3))
                if 'predicted_per_second' in out and 'completion_tokens' in out:break
        except (ValueError,TypeError,OverflowError,RecursionError):pass
        finally:self.tail.clear()
        return out

def summary(stats):
    if not stats:return ''
    parts=[f"{stats['wall_ms']/1000:.2f}s total"]
    if stats.get('predicted_per_second') and stats.get('completion_tokens',0)>=8:
        parts.append(f"{stats['predicted_per_second']:.0f} tok/s decode")
    if 'cache_n' in stats and stats.get('prompt_tokens',0)>0 and stats['cache_n']<=stats['prompt_tokens']:
        parts.append(f"{stats['cache_n']/stats['prompt_tokens']:.0%} reuse")
    return ' • '.join(parts)
