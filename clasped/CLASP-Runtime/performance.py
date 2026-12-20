"""A common, content-free execution record for native Clasped backends."""
import asyncio, json, math, os, re, stat, time
from datetime import datetime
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

# NInfer prints one process-wide sample every five seconds. Never use a window
# overlapping an earlier request, a different worker, or the end of this call.
_PREFIX=rb'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})  INFO  '
_COUNT=rb'(?:[1-9]\d{0,2}(?:,\d{3}){0,4})'
_STARTED=re.compile(_PREFIX+rb'req#([1-9]\d{0,17}) started \| openai-chat (stream|non-stream) \| ('+
    _COUNT+rb') messages? \| max output ('+_COUNT+rb') \| thinking [a-z]+(?:[ ,|()\w.-]{0,192})')
_RATE=rb'(\d{1,6}(?:\.\d{1,3})?[kM]?) tok/s \(('+_COUNT+rb') tok\)'
_THROUGHPUT=re.compile(_PREFIX+rb'throughput \| (\d{1,2}\.\d)s'+
    rb'(?: \| prefill '+_RATE+rb')?(?: \| decode '+_RATE+rb')?'+
    rb' \| running 1 \((prefill|decode-ready) 1\)(?: \| batch 1\.00)?'+
    rb' \| host \d{1,3}(?:\.\d+)?% \(\d{1,4}(?:\.\d+)? ?(?:us|ms|s)\)')
_MAX_TAIL=65536

def _epoch(field):
    return datetime.fromisoformat(field.decode('ascii')).timestamp()

def _sample(raw,started,shape,now):
    # The worker is launched with --max-concurrency 1. Reject ambiguous logs
    # instead of forwarding arbitrary log text or guessing at token rates.
    if not raw or len(raw)>_MAX_TAIL or not raw.endswith(b'\n'):return None
    opened=latest=None
    for row in raw.split(b'\n')[:-1]:
        row=row.removesuffix(b'\r')
        if len(row)>1024:return None
        if b'req#' in row:
            m=_STARTED.fullmatch(row)
            if not m or opened is not None:return None  # includes done/cancelled/second request
            if (m[3]==b'stream',int(m[4].replace(b',',b'')),int(m[5].replace(b',',b'')))!=shape:return None
            opened=_epoch(m[1])
            if not started-.002<=opened<=now:return None
        elif b'throughput' in row:
            latest=_THROUGHPUT.fullmatch(row) if opened is not None else None
        elif row:return None
    if not latest:return None
    stamp=_epoch(latest[1])
    interval=float(latest[2])
    # Durations are printed with one decimal place, rounded to the nearest 0.1 s.
    if not (0<interval<=7 and 0<=now-stamp<=7 and stamp-opened>=interval+.051):return None
    values={}
    for key,index in (('prefill_tps',3),('decode_tps',5)):
        value=latest[index]
        if value is None:continue
        rate=float(value.rstrip(b'kM'))*{b'k':1000,b'M':1000000}.get(value[-1:],1)
        count=int(latest[index+1].replace(b',',b''))
        if not 0<rate<=1e7 or abs(rate*interval-count)>max(1,count*.03):return None
        values[key]=round(rate,3)
    prefill=latest[7]==b'prefill'
    if ('prefill_tps' if prefill else 'decode_tps') not in values:return None
    return stamp,('prefill' if prefill else 'generating'),values

def log_identity(file):
    # File descriptor identity, not merely a reusable model name or log path.
    try:
        s=os.fstat(file.fileno())
        if s.st_ino and stat.S_ISREG(s.st_mode):return s.st_dev,s.st_ino
    except (OSError,ValueError):pass

def _mark(path,identity):
    with path.open('rb',buffering=0) as src:
        if not identity or log_identity(src)!=identity:return None
        offset=src.seek(0,2)
        if offset:
            src.seek(offset-1)
            if src.read(1)!=b'\n':return None
        return path,identity,offset

def _read_sample(marker,started,shape,parser=_sample):
    path,identity,offset=marker
    with path.open('rb',buffering=0) as src:
        if log_identity(src)!=identity:return None
        if not offset<src.seek(0,2)<=offset+_MAX_TAIL:return None
        src.seek(offset)
        return parser(src.read(_MAX_TAIL+1),started,shape,time.time())

_QW_LINE=rb'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) info \[clasp-qwengine\] '
_QW_START=re.compile(_QW_LINE+rb'request [1-9]\d{0,17} start chat stream=(true|false) messages=(\d{1,6}) tools=\d{1,6} prompt_tokens=(\d{1,7}) max_tokens=(\d{1,7})')
_QW_RATE=re.compile(_QW_LINE+rb'stats prefill \d{1,7}\.\d tok/s decode (\d{1,6}\.\d) tok/s ple-lookups \d{1,20} waiting 0')
_QW_NOTICE=re.compile(rb'\[[\d :.-]{23}\] \[info\] (?:reused \d{1,7} tokens|CLASP active device layers=\d+ mapped=\d+ KV=\d+ maximum=\d+)')

def _qw_sample(raw,started,shape,now):
    # Older workers expose aggregate decode rates in their five-second stats
    # reporter. Accept only adjacent samples entirely within this one request.
    # Their prefill count can arrive in a single burst, so use SSE for prefill.
    if not raw or len(raw)>_MAX_TAIL or not raw.endswith(b'\n'):return None
    opened=stamp=prior=None
    for row in raw.split(b'\n')[:-1]:
        row=row.removesuffix(b'\r')
        if len(row)>1024:return None
        if not row or _QW_NOTICE.fullmatch(row):continue
        begin=_QW_START.fullmatch(row)
        if begin:
            if opened is not None or (begin[2]==b'true',int(begin[3]),int(begin[5]))!=shape:return None
            opened=_epoch(begin[1])
            total=int(begin[4])
            if not started-.002<=opened<=now or not 1<=total<=1_000_000:return None
            continue
        report=_QW_RATE.fullmatch(row)
        if not report:return None
        if opened is not None:
            prior,stamp=stamp,_epoch(report[1])
            rate=float(report[2])
    if (prior is not None and prior>=opened and 4.9<=stamp-prior<=5.2
            and 0<=now-stamp<=7 and rate>0):
        return stamp,'generating',dict(decode_tps=rate,prompt_tokens=total)
    return None

def _int(value,maximum=1_000_000):
    return type(value) is int and 0<=value<=maximum

def _ms(value):
    return type(value) in (float,int) and 0<=value<=86400000

class _QWStream:
    """Read cumulative native counters from this POST's own stream. Never count packets as tokens."""
    def __init__(self):
        self.counts={}
        self.last=None
        self.prompt_ms=self.decode_ms=0

    def observe(self,packet):
        prompt=packet.get('prompt_progress')
        timings=packet.get('timings')
        previous=self.counts
        if isinstance(prompt,dict):
            total,cached,n,ms=(prompt.get(k) for k in ('total','cache','processed','time_ms'))
            if not all(_int(x) for x in (cached,n,total)) or not _ms(ms):return
            if (not total or not cached<=n<=total or 'completion_tokens' in previous
                    or previous.get('prompt_tokens',total)!=total or previous.get('cache_n',cached)!=cached
                    or previous.get('processed_tokens',0)>n or self.prompt_ms>ms):return
            self.prompt_ms=ms
            previous.update(prompt_tokens=total,cache_n=cached,processed_tokens=n)
            rates={}
            if ms>=10 and n>cached:rates['prefill_tps']=round(1000*(n-cached)/ms,3)
            self.last=time.time(),'prefill' if n<total else 'processing',rates
        elif isinstance(timings,dict):
            n,ms=timings.get('predicted_n'),timings.get('predicted_ms')
            if not _int(n) or not n or n<previous.get('completion_tokens',0):return
            cached=timings.get('cache_n',previous.get('cache_n'))
            prompt_n=timings.get('prompt_n')
            if prompt_n is not None:
                if not _int(cached) or not _int(prompt_n) or not 0<cached+prompt_n<=1_000_000:return
                total=cached+prompt_n
                if previous.get('prompt_tokens',total)!=total or previous.get('cache_n',cached)!=cached:return
            if ms is not None and (not _ms(ms) or ms<self.decode_ms):return
            if ms is not None:self.decode_ms=ms
            if prompt_n is not None:previous.update(prompt_tokens=total,cache_n=cached)
            if 'prompt_tokens' in previous:previous['processed_tokens']=previous['prompt_tokens']
            previous['completion_tokens']=n
            rate=timings.get('predicted_per_second')
            # QWEngine measures intervals *after* the first output token.
            if rate is None and ms:rate=1000*(n-1)/ms
            rates={}
            if n>=8 and type(rate) in (float,int) and 0<rate<1e7:
                if ms is None or abs(rate*ms/1000-(n-1))<=max(1,n*.02):rates['decode_tps']=round(rate,3)
            self.last=time.time(),'generating',rates

def _observe_stream(progress,tail,data):
    # Inspect each complete line once. Reuse the meter's 16 KiB tail to
    # finish a fragmented line. Skip oversized tool arguments without parsing.
    if b'\n' not in data:return
    native=progress.native
    for index,line in enumerate(data.split(b'\n')[:-1]):
        if len(line)>16384:continue
        if index==0 and tail:line=tail[tail.rfind(b'\n')+1:]+line
        if len(line)>16384 or not line.startswith(b'data:'):continue
        if progress.phase=='generating' and b'"timings"' not in line:continue
        try:
            event=json.loads(line[5:])
            if not isinstance(event,dict):continue
            if native:
                native.observe(event)
                if native.counts.get('completion_tokens'):progress.phase='generating'
            # Ignore role announcements, empty deltas and keepalives.
            if progress.phase!='processing':continue
            for choice in event.get('choices',[]):
                delta=choice['delta']
                if any(delta.get(k) for k in ('content','reasoning_content','reasoning','tool_calls','function_call')):
                    progress.phase='generating'
                    if not native:return
                    break
        except (ValueError,TypeError,KeyError,AttributeError,OverflowError,RecursionError):pass

class Progress:
    """One optional request-scoped diagnostic. No messages, API keys or paths on the wire."""
    @staticmethod
    def key(headers):
        ids=headers.getall('X-Clasp-Request',[])
        if len(ids)==1 and re.fullmatch(r'[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}',ids[0],re.ASCII):
            return ids[0].lower()

    def __init__(self,key,profile,kind):
        self.id=key
        self.phase='loading'
        self.info=dict(profile=profile['id'],backend=kind,depth=profile['depth'],experts='unknown',expert_cache_mib=0)
        self.native=_QWStream() if kind=='qwengine' else None
        self.marker=self.pending=None
        self.next_read=0

    def loaded(self,plan):
        self.phase='processing'
        if not plan or plan.get('profile')!=self.info['profile'] or plan.get('backend')!=self.info['backend']:return
        if plan.get('experts') in ('device','host','disk','elastic'):self.info['experts']=plan['experts']
        cache=plan.get('expert_cache_mib')
        if type(cache) is int and cache>0:self.info['expert_cache_mib']=cache

    async def dispatch(self,body,path,identity):
        self.phase='processing'
        if self.native and body.get('stream') is True:
            # Request sparse cumulative counters only for explicitly tagged
            # desktop streams. Older engines can send a delta before the first
            # timing observation, so do not enable timings_per_token here.
            body.setdefault('return_progress',True)
            opts=body.setdefault('stream_options',{})
            if isinstance(opts,dict):opts.setdefault('include_usage',True)
        if self.info['backend'] in ('ninfer','qwengine') and identity and path:
            self.shape=(bool(body.get('stream')),len(body['messages']),body['max_tokens'])
            try:self.marker=await asyncio.wait_for(asyncio.to_thread(_mark,path,identity),.05)
            except (OSError,ValueError):pass
            self.started=time.time()

    async def snapshot(self):
        sample=None
        if self.marker and not (self.native and self.native.counts.get('completion_tokens')):
            # Coalesce simultaneous polls. File IO and parsing stay off the
            # inference event loop. Never wait for the next log line.
            at=time.monotonic()
            if self.pending is None or (self.pending.done() and at>=self.next_read):
                self.next_read=at+.2
                self.pending=asyncio.create_task(self._poll())
            try:sample=await asyncio.wait_for(asyncio.shield(self.pending),.05)
            except asyncio.TimeoutError:pass
        result=dict(self.info,phase=self.phase)
        if self.native:
            counts=self.native.counts
            result.update(counts)
            if sample and sample[2].get('prompt_tokens')!=counts.get('prompt_tokens',sample[2].get('prompt_tokens')):
                sample=None
            if counts.get('completion_tokens') or not sample:sample=self.native.last
        if sample:
            stamp,phase,rates=sample
            age=time.time()-stamp
            if 0<=age<=7 and (self.phase!='generating' or phase=='generating'):
                result.update(phase=phase,age_ms=round(age*1000),**rates)
        return result

    async def _poll(self):
        parser=_qw_sample if self.native else _sample
        try:return await asyncio.to_thread(_read_sample,self.marker,self.started,self.shape,parser)
        except (OSError,ValueError,OverflowError):return None

class Meter:
    """Observe the final provider counters without buffering or rewriting a response."""
    def __init__(self,progress=None):
        self.progress=progress
        self.start=time.perf_counter()
        self.tail=bytearray()
    def feed(self,data):
        if self.progress and (self.progress.native or self.progress.phase=='processing'):
            _observe_stream(self.progress,self.tail,data)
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
                # Do not interpret an intermediate telemetry-only packet from
                # an interrupted QWEngine request as the final usage report.
                if self.progress and self.progress.native and v.get('choices')==[] and not v.get('usage'):continue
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
