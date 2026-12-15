"""Clasped desktop controller. The loop stays on the UI thread. Backend work is asynchronous."""
import tkinter as tk
from tkinter import ttk,messagebox
from pathlib import Path
import asyncio,ctypes,json,os,traceback,sys,time
from service import Runtime,ROOT,LOG,active_app,SHARED_CONTEXT
from catalog import inspect_model,require
from desktop_profiles import desktop_profiles as catalog
from routing import headroom
from performance import launch_note,placement_label,summary
from registry import supported,specs
BG='#0c0e0e'; SURFACE='#151812'; LINE='#373c31'; INK='#f6f4ea'; DIM='#a6ab9d'; LIME='#ceff00'; WARN='#ff8857'
RECOMMENDED='qwen4-heretic'
def inputs(images):
    return 'TEXT + IMAGES' if images else 'TEXT ONLY'
def read_speeds(path):
    """Local observations are optional. Ignore missing, malformed or unscoped results."""
    try:
        rows=json.loads(path.read_text('utf8')).get('profiles')
    except (OSError,ValueError,AttributeError,RecursionError):
        return {}
    if not isinstance(rows,dict):return {}
    valid={}
    for key,row in rows.items():
        if not isinstance(row,dict):continue
        if not all(type(row.get(field)) is int and row[field]>0 for field in ('context','depth','samples')):continue
        if not isinstance(row.get('draft'),str) or not row['draft'].isalnum() or len(row['draft'])>12:continue
        if row['context']>262144 or row['depth']>3 or row['samples']>1000000:continue
        rate=row.get('output')
        if type(rate) not in (int,float) or not 0<rate<10000:continue
        valid[key]=row
    return valid
PROFILE_SPEEDS=read_speeds(Path(__file__).with_name('profile-speeds.json'))
def first_text(seconds):
    if type(seconds) not in (float,int) or not 0<seconds<3600:return '—'
    return f'{seconds:.2f}s'
def warm_trial(row):
    """Keep the repeated short JavaScript test separate from the mixed sample."""
    trial=row.get('warm')
    if not isinstance(trial,dict):return None
    rate=trial.get('output')
    if type(rate) not in (float,int) or not 0<rate<10000:return None
    if type(trial.get('context')) is not int or not 0<trial['context']<=262144:return None
    if type(trial.get('samples')) is not int or not 0<trial['samples']<=1000000:return None
    return trial
def model_speed(row,engine,trial,winner_count,starts_first):
    if not row:return f'     {engine:<9}  No coding measurements yet'
    line=(f'     {engine:<9} Mixed {row["output"]:>4.0f} tok/s  7k {first_text(row.get("first")):>5}  '
          f'37k {first_text(row.get("long")):>5}  CTX {row["context"]:>7,}'+
          ('  Best 7k start' if starts_first else ''))
    if trial:
        n=trial['samples']
        sample=f'T{row["depth"]}  /  {n} run{"s" if n!=1 else ""}'
        if all(type(trial.get(k)) is int and 0<trial[k]<65536 for k in ('cache','compact','compactCache')):
            return (line+f'\n     Warm JS T{row["depth"]}    {trial["output"]} tok/s at {trial["cache"]:,} MiB   /   '
                    f'{trial["compact"]} tok/s at {trial["compactCache"]:,} MiB cache')
        line+=(f'\n     Short JS  Warm  {trial["output"]:>4.0f} tok/s  {sample:<19}  CTX {trial["context"]:>7,}'+
               ('  Top within 2%' if winner_count<0 else f'  Fastest of {winner_count}' if winner_count else ''))
    return line
class Panel:
    def __init__(self,root,rt):
        self.root=root
        self.rt=rt
        self.options=catalog()
        self.stats=None
        self.backends={k:supported(p) for k,p in self.options.items()}
        self.pending=None
        self.closing=False
        self.attached=False
        root.title('Clasped  /  CLASP Runtime')
        icon=Path(os.environ['LOCALAPPDATA'])/'Programs/CLASP/assets/icon.ico'
        if icon.is_file():root.iconbitmap(str(icon))
        root.configure(bg=BG)
        root.resizable(False,False)
        root.protocol('WM_DELETE_WINDOW',self.close)
        root.bind('<Escape>',lambda e:self.close())
        root.option_add('*Font',('Segoe UI',10))
        root.option_add('*TCombobox*Listbox.background',SURFACE)
        root.option_add('*TCombobox*Listbox.foreground',INK)
        root.option_add('*TCombobox*Listbox.selectBackground',LIME)
        root.option_add('*TCombobox*Listbox.selectForeground',BG)
        style=ttk.Style()
        style.theme_use('clam')
        style.configure('TCombobox',fieldbackground=BG,foreground=INK,padding=7,bordercolor=LINE,arrowcolor=INK,background=LINE)
        style.map('TCombobox',fieldbackground=[('readonly',BG)],foreground=[('readonly',INK),('disabled',DIM)],selectbackground=[('readonly',BG)],selectforeground=[('readonly',INK)])
        identity=tk.Frame(root,bg=LIME)
        identity.pack(fill='x')
        self.text(identity,'  CLASPED  /  04',BG,14,True).pack(side='left',padx=8,pady=5)
        self.text(identity,'QWEN4   35B • A3B   /   LOCAL',BG,10,True).pack(side='right',padx=17)
        body=tk.Frame(root,bg=BG)
        body.pack(padx=22,pady=7,fill='both')
        top=tk.Frame(body,bg=BG)
        top.pack(fill='x')
        self.text(top,'Choose a model',INK,19).pack(side='left')
        self.memory=self.text(top,'',DIM,9,True)
        self.memory.pack(side='right')
        self.cards={}
        self.name=RECOMMENDED if RECOMMENDED in self.options else next(iter(self.options))
        speeds={k:PROFILE_SPEEDS[k] for k in self.options if k in PROFILE_SPEEDS}
        warm={k:trial for k,r in speeds.items() if (trial:=warm_trial(r))}
        rates=[t['output'] for t in warm.values()]
        winner=max(rates) if len(rates)>1 and rates.count(max(rates))==1 else None
        starts=[r['first'] for r in speeds.values() if first_text(r.get('first'))!='—']
        first=min(starts) if len(starts)==len(self.options)>1 and starts.count(min(starts))==1 else None
        heading=('MAX CTX   /   MEDIAN CODING SPEED   /   FIRST TEXT AT 7K AND 37K   /   ALT + NUMBER'
                 if speeds else 'MODEL PROFILES    /    INPUTS AND MAXIMUM CONTEXT    /    ALT + NUMBER TO SELECT')
        self.text(body,heading,DIM,9,True).pack(anchor='w',pady=(6,0))
        for k,p in self.options.items():
            n=len(self.cards)+1
            engine=dict(ninfer='NInfer',llama='llama.cpp',qwengine='QWEngine')[self.backends[k]]
            if k=='qwen4-abliterated-vision':engine='Elastic'
            badge='  Recommended' if k==RECOMMENDED and p['vision'] and p['context']>100000 else '  Short tasks' if p['context']<SHARED_CONTEXT else ''
            line=f' {n:02d}  {p["label"]:<28} {inputs(p["vision"]):<13}  {p["context"]:>7,}{badge}'
            if speeds:
                row=speeds.get(k)
                trial=warm.get(k)
                winner_count=len(rates) if trial and trial['output']==winner else 0
                if trial and len(rates)>1 and trial['output']>=max(rates)*.98 and sum(r>=max(rates)*.98 for r in rates)>1:winner_count=-1
                line+='\n'+model_speed(row,engine,trial,winner_count,row and first and row.get('first')==first)
            else:
                line=f' {n:02d}  {p["label"]:<28} {engine:<10} {inputs(p["vision"]):<13}  {p["context"]:>7,}{badge}'
            card=tk.Button(body,text=line,anchor='w',justify='left',font=('Consolas',10),fg=INK,bg=SURFACE,bd=0,highlightthickness=1,
                           highlightcolor=LIME,activeforeground=BG,activebackground=LIME,cursor='hand2',pady=3 if warm else 5 if speeds else 8,padx=6,
                           disabledforeground=DIM,command=lambda key=k:self.choose(key))
            card.pack(fill='x',pady=(3,0))
            if n<=9:root.bind(f'<Alt-KeyPress-{n}>',lambda event,b=card:b.invoke())
            self.cards[k]=card
        self.benchmark=self.text(body,'',DIM,9,True)
        if speeds:self.benchmark.pack(anchor='w',pady=(6,0))
        row=tk.Frame(body,bg=BG)
        row.pack(fill='x',pady=(6,2))
        self.widgets=[]
        def pick(label,items,width):
            cell=tk.Frame(row,bg=BG)
            cell.pack(side='left',fill='x',expand=True,padx=(0,5))
            self.text(cell,label,DIM,9,True).pack(anchor='w')
            c=ttk.Combobox(cell,width=width,values=items,state='readonly',font=('Segoe UI',10))
            c.pack(fill='x',pady=(4,0));self.widgets.append(c)
            c.bind('<<ComboboxSelected>>',lambda e:self.refresh())
            if items:c.current(0)
            return c
        self.session=pick('DESKTOP SESSION',['Full profile','Switchable · text only','Switchable · text + images'],24)
        self.spec=pick('DRAFT',[],9)
        self.depth=pick('PASSES',[],5)
        self.context=pick('MODEL CTX',[],8)
        self.desc=self.text(body,'',DIM,10)
        self.desc.configure(justify='left',anchor='nw',height=2)
        self.desc.pack(anchor='w',fill='x',pady=(6,10))
        actions=tk.Frame(body,bg=BG);actions.pack(fill='x')
        def button(frame,title,cmd,primary=False):
            b=tk.Button(frame,text=title,bg=LIME if primary else LINE,fg=BG if primary else INK,font=('Segoe UI',10,'bold'),
                        disabledforeground='#7a7f74',bd=0,activebackground=INK,activeforeground=BG,cursor='hand2',padx=15,pady=9,command=cmd)
            b.pack(side='right',padx=(8,0))
            return b
        self.go=button(actions,'Open CLASP  ↗',lambda:self.launch(True))
        self.load=button(actions,'Load model',lambda:self.launch(False),True)
        self.api=button(actions,'API access',self.access)
        self.stop=button(actions,'Unload',self.unload)
        self.folder=tk.Button(actions,text='Logs  ↗',command=lambda:os.startfile(LOG),bg=BG,fg=DIM,bd=0,cursor='hand2',activebackground=BG,activeforeground=LIME)
        self.folder.pack(side='left')
        foot=tk.Frame(root,bg=SURFACE)
        foot.pack(fill='x')
        self.status=self.text(foot,'',LIME,9,True)
        self.status.configure(height=2,anchor='w',justify='left')
        self.status.pack(fill='x',padx=22,pady=8)
        self.note=''
        self.failed=False
        self.choose(self.name)
        root.update_idletasks()
        # main() builds the panel withdrawn, when winfo_width can still be one pixel.
        wrap=body.winfo_reqwidth()-6
        self.status.config(wraplength=wrap)
        self.desc.config(wraplength=wrap)
        self.refresh()
        self.update()
    def text(self,parent,text,color,size,mono=False):
        return tk.Label(parent,bg=parent['bg'],fg=color,text=text,font=('Consolas' if mono else 'Segoe UI',size,'bold' if size>12 else 'normal'),borderwidth=0,padx=0)
    def choose(self,k):
        self.name=k
        p=self.options[k]
        for key,b in self.cards.items():b.config(bg=LINE if k==key else SURFACE,fg=LIME if k==key else INK,highlightbackground=LIME if k==key else SURFACE)
        self.spec['values']=['dflash2'] if k=='qwen4-abliterated-vision' else specs(p)
        self.spec.set(p['spec'])
        self.depth['values']=([1,2,3] if 'adapter' in p or 'adapters' in p else [1])
        self.depth.set(p['depth'])
        self.full_context=p['context']
        self.context_mode=None
        self.failed=False
        self.note=''
        self.refresh()
    def refresh(self):
        p=self.options[self.name]
        self.mode=('fixed','text','vision')[self.session.current()]
        full=self.mode=='fixed'
        if self.context_mode!=full:
            if self.context_mode is True:self.full_context=int(self.context.get())
            sizes={32768,65536,SHARED_CONTEXT,131072,204800,262144,p['context']}
            if self.name=='qwen4-abliterated-vision':sizes={p['context']}
            choices=[str(v) for v in sorted(sizes) if v<=p['context'] and (full or v>=SHARED_CONTEXT)]
            self.context['values']=choices
            self.context.set(self.full_context if full else choices[0] if choices else 'N/A')
            self.context_mode=full
        model_context=int(self.context.get()) if self.context.current()>=0 else 0
        row=PROFILE_SPEEDS.get(self.name)
        if row:
            differs=(row['context'],row['draft'],str(row['depth']))!=(model_context,self.spec.get(),self.depth.get())
            trial=warm_trial(row)
            if trial and trial['context']!=model_context:differs=True
            n=row['samples']
            self.benchmark.config(text=f'This PC  /  {n} mixed run{"s" if n!=1 else ""}  /  {row["draft"].upper()} T{row["depth"]}  /  '
                                  f'{row["context"]:,} tested CTX'+('  /  Settings differ' if differs else ''))
        else:self.benchmark.config(text='No local coding comparison for this profile.')
        self.allowed=model_context>0 and (full or (model_context>=SHARED_CONTEXT and (self.mode!='vision' or p['vision'])))
        if self.allowed:
            limit=model_context if full else SHARED_CONTEXT
            capability=inputs(p['vision'] if full else self.mode=='vision')
            detail=('Close CLASP before switching models. Your saved provider stays unchanged.' if full else
                    'Switch between turns. Desktop context stays fixed even at higher model settings.')
            can_see=p['vision'] if full else self.mode=='vision'
            if self.name=='qwen4-abliterated-vision' and full:detail='CPU image encoding. Long requests move four expert layers to RAM.'
            scope='' if can_see else '  /  No screenshot review'
            self.desc.config(text=f'CLASP  /  {capability}  /  {limit:,} tokens of context{scope}\n{detail}',fg=INK)
        else:
            issue=('Choose a TEXT + IMAGES profile or change the desktop session.'
                   if self.mode=='vision' and not p['vision'] else
                   f'Choose a model with {SHARED_CONTEXT:,} tokens or use Full profile.')
            self.desc.config(text=f'Switchable  /  {inputs(self.mode=="vision")}  /  {SHARED_CONTEXT:,} tokens\n{issue}',fg=WARN)
        self.ready=p['path'].exists() and (not p.get('manifest') or all((p['path']/f'model-{i:05}-of-00003.safetensors').exists() for i in [1,2,3]) and (p['path']/'model-fp8-mtp-ple.safetensors').is_file())
        self.draw()
    def draw(self):
        busy=bool(self.pending)
        fixed=self.attached and self.mode=='fixed'
        disabled=busy or fixed or not self.ready or not self.allowed
        can_open=not (disabled or self.attached) and (Path(os.environ['LOCALAPPDATA'])/'Programs/CLASP/CLASP.exe').is_file()
        self.go.config(state='normal' if can_open else 'disabled',bg=LINE)
        self.api.config(state='normal' if self.rt.alive and not busy and not self.attached else 'disabled')
        self.stop.config(state='normal' if self.rt.alive and not busy and not self.attached else 'disabled')
        self.load.config(text='Switch model' if self.attached else 'Load model',state='disabled' if disabled else 'normal')
        for widget in self.widgets:widget.config(state='disabled' if busy or fixed or (self.attached and widget==self.session) else 'readonly')
        if not self.context['values']:self.context.config(state='disabled')
        for key,b in self.cards.items():b.config(state='disabled' if busy or fixed else 'normal')
        active=self.rt.current if self.rt.alive else None
        first=self.rt.phase.upper()+('   /   '+active if active else '')
        detail=self.note
        if not busy and not self.failed:
            if not self.ready:detail='Waiting for the local files to finish downloading and verifying.'
            elif not self.allowed:detail='This profile and desktop session are incompatible.'
            elif self.attached:detail='Desktop connected. Keep Clasped open during this session.'
            elif not detail:detail='One model in memory. Idle models unload after 15 minutes.'
        alert=False
        if not busy and not self.failed and self.ready and self.allowed:
            if active and active==self.name:
                plan=self.rt.plan
                first+='   /   '+placement_label(plan)
                if plan and plan.get('expert_cache_mib'):first+=f" · {plan['expert_cache_mib']:,} MiB"
                alert=bool(plan and plan.get('experts')=='disk')
                if self.rt.metrics:detail=summary(self.rt.metrics)
                elif alert:detail='Disk experts are active. Free system memory, then unload and reload for speed.'
                elif plan:detail=f"Loaded in {plan['startup_s']:.1f}s • {plan['draft']} • {plan['depth']} pass{'es' if plan['depth'] != 1 else ''} • {plan['context']:,} context"
            elif not active:
                warning=launch_note(self.options[self.name],self.backends[self.name],self.stats)
                if warning:detail=warning;alert=True
        self.status.config(text=first+'\n'+detail[:152],fg=WARN if self.failed or alert else LIME)
    def update(self):
        if self.pending and self.pending.done():
            try:self.pending.result()
            except Exception as e:
                self.failed=True;self.note=str(e)
                with (LOG/'launcher.log').open('a') as h:traceback.print_exc(file=h)
            self.pending=None
        if self.attached and self.rt.proc.poll()!=None and not active_app():
            self.rt.pinned=self.rt.shared=self.rt.proc=None
            self.attached=False
        self.refresh()
        if not self.closing:self.root.after(500,self.update)
    async def diagnostics(self):
        while True:
            try:
                stats=await asyncio.to_thread(headroom)
                self.stats=stats
                self.memory.config(text=f"Free  •  GPU {stats['free']/1024:.1f}  /  Host {stats['ram']/1024:.1f} GiB")
            except Exception:self.memory.config(text='GPU status unavailable')
            await asyncio.sleep(6)
    def access(self):
        if not self.rt.alive or self.attached:return
        url=f'http://127.0.0.1:{self.rt.port}/v1'
        if messagebox.askyesno('Local API',f'Base URL  {url}\nModel  {self.rt.current}\n\nCopy the private bearer token for this session?\nAnyone with this token on this PC can load and query your local models.'):
            self.root.clipboard_clear()
            self.root.clipboard_append(self.rt.token)
    def launch(self,desktop):
        if self.pending:return
        self.refresh()
        if not self.allowed or not self.ready:return
        if self.attached:
            if self.rt.lock.locked():
                self.failed=True;self.note='Wait for the current response to finish before changing models.'
                return
            if not messagebox.askokcancel('Switch model?', 'Confirm CLASP has finished its tools and reply. The next request will use the selected model.'):return
        p=dict(self.options[self.name],spec=self.spec.get(),depth=int(self.depth.get()),context=int(self.context.get()))
        if 'adapters' in p and p['depth']>1:
            p.update(adapter=ROOT/p['adapters'][str(p['depth'])],adapter_depth=p['depth'])
        async def change():
            if desktop and active_app():raise ValueError('Close CLASP normally before starting a new desktop session.')
            self.note='Waiting for any current request to finish. Checking local weights…'
            await self.rt.configure(p)
            if desktop:
                self.rt.desktop(self.mode)
                self.attached=True
                self.root.iconify()
            self.note=''
        self.failed=False
        self.pending=asyncio.create_task(change())
        self.draw()
    def unload(self):
        async def release():
            async with self.rt.lock:self.rt.unload()
        self.pending=asyncio.create_task(release())
        self.note='';self.failed=False
    def close(self):
        if self.attached and not messagebox.askyesno('Close Clasped?','CLASP will lose this local connection. Close the runtime anyway?'):return
        if self.pending:self.pending.cancel()
        self.closing=True
        self.root.withdraw()
async def main():
    ctypes.windll.user32.SetProcessDPIAware()
    root=tk.Tk()
    root.withdraw()
    profiles=catalog()
    if not profiles:
        messagebox.showinfo("Set up Clasped","Run Setup.cmd and select a model first. You can also register a verified download using get_models.py.")
        root.destroy()
        return
    rt=Runtime(profiles)
    try:
        await rt.open()
        panel=Panel(root,rt)
        poll=asyncio.create_task(panel.diagnostics())
        if '--check' in sys.argv:
            for k in panel.options:panel.choose(k)
            root.update()
            assert panel.go.winfo_reqwidth()>20
            print('UI OK',root.winfo_reqwidth(),root.winfo_reqheight(),len(panel.cards))
            panel.close()
        else:root.deiconify()
        while not panel.closing:
            root.update()
            await asyncio.sleep(.035)
        poll.cancel()
        if panel.pending:await asyncio.gather(panel.pending,return_exceptions=True)
    finally:
        await rt.close()
        root.destroy()
if __name__=='__main__':
    try:asyncio.run(main())
    except Exception as exc:
        if '--check' in sys.argv:raise
        with (LOG/'launcher.log').open('a') as f:traceback.print_exc(file=f)
        messagebox.showerror('Clasped',f'{exc}\n\nCheck whether another Clasped window is already open.')
