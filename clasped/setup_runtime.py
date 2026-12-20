"""Install only the selected backend under this directory. No driver or global Python changes."""
import argparse, hashlib, json, os, shutil, subprocess, sys, tempfile, urllib.request, zipfile
from contextlib import contextmanager
from pathlib import Path
BASE=Path(__file__).resolve().parent
R=BASE/'CLASP-Runtime'
ENV=R/'.venv'
PY=ENV/'Scripts/python.exe'
Q=R/'engines/qwengine/build/apps'
sys.path.insert(0,str(R))
import get_models as models
def progress(phase,file='',completed=None,total=None):
    row=dict(phase=phase,file=file)
    if total is not None:row.update(completed=completed,total=total)
    print('CLASP_PROGRESS '+json.dumps(row,ensure_ascii=True),flush=True)

@contextmanager
def exclusive():
    # A kernel-held byte lock releases automatically on cancellation or process exit.
    import msvcrt
    lock=R/'.setup.lock'
    models.check_local(lock)
    with lock.open('a+b') as handle:
        handle.seek(0)
        try:msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
        except OSError:raise ValueError('Another Clasped setup is running. Wait for it to finish.') from None
        yield
N='https://github.com/spk-c/ninfer-all-rtx4090/releases/download/rtx4090-v0.1.20/'
L='https://github.com/ggml-org/llama.cpp/releases/download/b12977/'
PACKS={
 'heretic':[(N+'ninfer-windows-x64-cuda12.9-sm89-b0a2ab3382ea.zip',743317185,'91adf6916cb2f3fe0cd34950163383afdfdffc8249cbe212de74096071d71d7c')],
 'atomic':[(L+'llama-b12977-bin-win-cuda-13.5-x64.zip',234761095,'9498ee96fc0f1864422d0d9cc82edb0d5e604e3dc1b4dc80560d356a5d623a6e'),
           (L+'cudart-llama-bin-win-cuda-13.5-x64.zip',426314199,'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba')]}
def run(*args):
    subprocess.run([str(x) for x in args],cwd=R,check=True,env={**os.environ,'PIP_CONFIG_FILE':os.devnull})
def pip(*args):
    run(PY,'-I','-m','pip','--isolated','--disable-pip-version-check','install','--no-input','--progress-bar','off',
        '--only-binary=:all:','--require-hashes','--no-deps','--no-compile',*args)
def bootstrap():
    if not (R/'native/clasp-host.exe').is_file():raise ValueError('Missing Clasped worker. Repair the Windows installation.')
    progress('dependencies','Private Python environment')
    if not PY.exists() or not (ENV/'Lib/site-packages/pip/__main__.py').is_file():
        run(sys.executable,'-I','-m','venv',ENV)
    wheels=BASE/'wheels'
    bundled=(BASE/'python/python.exe').is_file()
    progress('dependencies','Clasped controller')
    pip(*(['--no-index','--find-links',str(wheels)] if bundled else []),'-r',BASE/'build/wheels.lock.txt')
    run(PY,'-I','-B','-c','import sys; sys.path.insert(0,sys.argv[1]); import service,gguf,desktop_profiles,desktop_bridge',R)

class SecureRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        if not newurl.startswith('https://'):raise ValueError('Insecure engine archive redirect')
        return super().redirect_request(req,fp,code,msg,headers,newurl)

def native_pack(name):
    target=R/'engines'/('ninfer' if name=='heretic' else 'llama')
    entry=Path('backends/cuda12/ninfer-runtime.dll' if name=='heretic' else 'llama-server-impl.dll')
    if (target/entry).is_file():
        print('Keeping existing backend',target)
        return
    if target.exists():raise ValueError('Move the incomplete engine folder aside before retrying: '+str(target))
    target.parent.mkdir(parents=True,exist_ok=True)
    cache=target.parent/'.downloads'
    cache.mkdir(exist_ok=True)
    opener=urllib.request.build_opener(SecureRedirect())
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        stage=Path(tmp)/'engine'
        stage.mkdir()
        for url,size,sha in PACKS[name]:
            path=cache/url.rsplit('/',1)[1]
            models.acquire(opener,path,dict(size=size,sha256=sha),url,progress)
            progress('dependencies','Unpacking '+path.name)
            with zipfile.ZipFile(path) as archive:
                files=[p for p in archive.infolist() if not p.is_dir()]
                for member in files:
                    rel=Path(member.filename)
                    if rel.is_absolute() or rel.drive or '..' in rel.parts or ':' in str(rel):raise ValueError('Invalid member')
                    out=stage/rel if name=='heretic' else stage/rel.name
                    if not out.resolve().is_relative_to(stage.resolve()):raise ValueError('Invalid archive path')
                    out.parent.mkdir(parents=True,exist_ok=True)
                    if out.exists():
                        if out.read_bytes()==archive.read(member):continue
                        if out.suffix.lower() not in ('.md','.txt',''):raise ValueError('Duplicate engine library')
                        out=stage/(path.stem+'-'+rel.name)
                    with archive.open(member) as src, out.open('xb') as dst:shutil.copyfileobj(src,dst)
        root=stage
        if not (root/entry).is_file():
            found=list(root.glob('*/'+entry.as_posix()))
            if len(found)!=1:raise ValueError('Unexpected engine archive layout')
            root=found[0].parents[len(entry.parts)-1]
        root.rename(target)
    for url,_,_ in PACKS[name]:
        try:(cache/url.rsplit('/',1)[1]).unlink(missing_ok=True)
        except OSError:pass # Keeping a verified archive is safe if a scanner has it open.
def dependencies(name):
    bootstrap()
    if name=='abliterated':
        if not (Q/'clasp-qwengine.dll').is_file():raise ValueError('Missing QWEngine host library')
        rows=[s for s in (BASE/'build/toolchain.txt').read_text('utf8').splitlines() if s.startswith(('nvidia-cublas==','nvidia-cuda-runtime==','nvidia-cuda-nvrtc=='))]
        if len(rows)!=3:raise ValueError('Incomplete CUDA dependency lock')
        lock=ENV/'cuda-runtime.txt'
        lock.write_text('\n'.join(rows)+'\n',encoding='utf8')
        progress('dependencies','CUDA and cuBLAS')
        pip('-r',lock)
        progress('dependencies','Image encoder libraries')
        # A URL requirement forces pip to fetch the 216 MB wheel even when the
        # matching CPU build is installed. A hash-pinned version allows reuse.
        pip('--extra-index-url','https://download.pytorch.org/whl/cpu','-r',BASE/'build/vision.lock.txt')
        bin_path=ENV/'Lib/site-packages/nvidia/cu13/bin/x86_64'
        nvrtc=[f.name for f in bin_path.glob('nvrtc*.dll')]
        if not nvrtc:raise ValueError('Incomplete NVIDIA RTC installation')
        for dll in ['cublas64_13.dll','cublasLt64_13.dll','cudart64_13.dll',*nvrtc]:
            file=bin_path/dll
            if (Q/dll).exists():
                def digest(f):
                    with f.open('rb') as h:return hashlib.file_digest(h,'sha256').digest()
                if digest(file)!=digest(Q/dll):raise ValueError('Different existing library. Check '+dll)
            else:
                with tempfile.TemporaryDirectory(dir=Q) as tmp:
                    copy=Path(tmp)/dll
                    shutil.copyfile(file,copy)
                    copy.rename(Q/dll)
        run(PY,'-I','-B','-c','import sys;sys.path.insert(0,sys.argv[1]);import torch,safetensors,clasp_vision as v;v.verify(v.profile(dict(manifest=True)))',R)
    else:native_pack(name)
    run(PY,'-I','-m','pip','--isolated','--disable-pip-version-check','check')
    _,lib,entry=models.META[name]
    if not (R/lib/entry).is_file():raise ValueError('Backend is missing '+entry)
def install(options):
    if not options.yes:raise ValueError('Explicit approval is required for this model and its dependencies.')
    if options.directory and (not options.directory.is_absolute() or options.directory.drive.startswith('\\')):
        raise ValueError('Choose an absolute folder on a local drive.')
    models.run(options,prepare_backend=dependencies,progress=progress)
    marker=R/'.configured'
    models.check_local(marker)
    if not marker.exists():marker.write_text('configured\n',encoding='ascii')
    progress('ready',options.model)

def main():
    if os.name!='nt' or sys.maxsize<2**32 or sys.version_info[:2]!=(3,12):raise ValueError('Use Python 3.12 x64 for Windows')
    if len(sys.argv)>1:
        for stream in (sys.stderr,sys.stdout):stream.reconfigure(encoding='utf-8')
        parser=argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
        sub=parser.add_subparsers(dest='command',required=True)
        sub.add_parser('bootstrap',help='Install the private controller only')
        for action in ('install','register'):
            cmd=sub.add_parser(action,allow_abbrev=False)
            cmd.add_argument('model',choices=models.GROUPS)
            cmd.add_argument('--directory',type=Path)
            cmd.add_argument('--yes',action='store_true',required=True)
            cmd.add_argument('--relocate',action='store_true')
        options=parser.parse_args()
        with exclusive():
            if options.command=='bootstrap':
                bootstrap()
                progress('ready','controller')
            else:install(options)
        return
    print('Clasped  /  Qwen4 35B A3B  /  RTX 4090\n',BASE)
    run(sys.executable,'-I','-B','get_models.py','list')
    name={'1':'abliterated','2':'heretic','3':'atomic'}.get(input('1 Abliterated + DFlash2, 2 Heretic + loop, 3 AtomicChat GGUF > ').strip())
    if not name:raise ValueError('Cancelled')
    folder=input('Model directory, including an existing download (Enter for the default) > ').strip().strip('"')
    directory=Path(folder).expanduser().resolve() if folder else None
    print('Install the isolated Python environment and selected runtime here. Allow about 3 GB before model files.')
    print('Third-party terms apply. See build/THIRD_PARTY_NOTICES.md, CLASP-Runtime/MODELS.md and https://docs.nvidia.com/cuda/eula/')
    if input('Download and install these dependencies? [y/N] ').strip().lower() not in ('y','yes'):return
    command='register' if input('Only verify existing local weights, without downloading missing model files? [y/N] ').strip().lower() in ('y','yes') else 'install'
    if input('Proceed with this model under the listed terms? [y/N] ').strip().lower() not in ('y','yes'):return
    with exclusive():
        install(argparse.Namespace(command=command,model=name,directory=directory,yes=True,relocate=False))
    print('Ready. Run Clasped.cmd.')
    if BASE==Path(os.environ['LOCALAPPDATA'])/'Clasped':
        print('Restart CLASP and select your model under Models for desktop integration.')
if __name__=='__main__':
    try:main()
    except subprocess.CalledProcessError as e:
        if 'pip' in e.cmd:
            sys.exit('Could not verify or install the selected backend dependencies. Check the connection and available disk space, then retry.')
        if 'venv' in e.cmd:
            sys.exit('Could not create the private Python environment. Check disk space and folder permissions.')
        sys.exit('Could not start the private runtime. Check the x64 Visual C++ runtime and retry.')
    except (OSError,ValueError,zipfile.BadZipFile) as e:sys.exit(str(e))
