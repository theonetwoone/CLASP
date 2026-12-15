"""Install only the selected backend under this directory. No driver or global Python changes."""
import hashlib, os, shutil, subprocess, sys, tempfile, urllib.request, zipfile
from pathlib import Path
BASE=Path(__file__).resolve().parent
R=BASE/'CLASP-Runtime'
ENV=R/'.venv'
PY=ENV/'Scripts/python.exe'
Q=R/'engines/qwengine/build/apps'
N='https://github.com/spk-c/ninfer-all-rtx4090/releases/download/rtx4090-v0.1.20/'
L='https://github.com/ggml-org/llama.cpp/releases/download/b12977/'
PACKS={
 'heretic':[(N+'ninfer-windows-x64-cuda12.9-sm89-b0a2ab3382ea.zip',743317185,'91adf6916cb2f3fe0cd34950163383afdfdffc8249cbe212de74096071d71d7c')],
 'atomic':[(L+'llama-b12977-bin-win-cuda-13.5-x64.zip',234761095,'9498ee96fc0f1864422d0d9cc82edb0d5e604e3dc1b4dc80560d356a5d623a6e'),
           (L+'cudart-llama-bin-win-cuda-13.5-x64.zip',426314199,'c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba')]}
def run(*args):
    subprocess.run([str(x) for x in args],cwd=R,check=True)
def pip(*args):
    run(PY,'-I','-m','pip','--disable-pip-version-check','install','--only-binary=:all:',*args)
def native_pack(name):
    target=R/'engines'/('ninfer' if name=='heretic' else 'llama')
    entry=Path('backends/cuda12/ninfer-runtime.dll' if name=='heretic' else 'llama-server-impl.dll')
    if (target/entry).is_file():
        print('Keeping existing backend',target)
        return
    if target.exists():raise ValueError('Move the incomplete engine folder aside before retrying: '+str(target))
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        stage=Path(tmp)/'engine'
        stage.mkdir()
        for url,size,sha in PACKS[name]:
            path=Path(tmp)/url.rsplit('/',1)[1]
            print('Fetching',url,flush=True)
            with urllib.request.urlopen(url,timeout=90) as res, path.open('xb') as f:
                if not res.url.startswith('https://'):raise ValueError('Insecure download')
                while part:=res.read(2**20):
                    f.write(part)
                    if f.tell()>size:raise ValueError('Archive too large')
            with path.open('rb') as f:
                if path.stat().st_size!=size or hashlib.file_digest(f,'sha256').hexdigest()!=sha:
                    raise ValueError('Engine archive verification failed')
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
def dependencies(name):
    if not (R/'native/clasp-host.exe').is_file():raise ValueError('Use the Clasped Windows release ZIP or run build/build.ps1 first.')
    if not PY.exists():run(sys.executable,'-I','-m','venv',ENV)
    pip('-r','requirements.txt')
    if name=='abliterated':
        if not (Q/'clasp-qwengine.dll').is_file():raise ValueError('Missing QWEngine host library')
        rows=[s for s in (BASE/'build/toolchain.txt').read_text('utf8').splitlines() if s.startswith(('nvidia-cublas==','nvidia-cuda-runtime=='))]
        if len(rows)!=2:raise ValueError('Incomplete CUDA dependency lock')
        lock=ENV/'cuda-runtime.txt'
        lock.write_text('\n'.join(rows)+'\n',encoding='utf8')
        pip('--require-hashes','--no-deps','-r',lock)
        pip('--extra-index-url','https://download.pytorch.org/whl/cpu','torch==2.7.1+cpu')
        for dll in ['cublas64_13.dll','cublasLt64_13.dll','cudart64_13.dll']:
            file=ENV/'Lib/site-packages/nvidia/cu13/bin/x86_64'/dll
            if (Q/dll).exists():
                def digest(f):
                    with f.open('rb') as h:return hashlib.file_digest(h,'sha256').digest()
                if digest(file)!=digest(Q/dll):raise ValueError('Different existing library. Check '+dll)
            else:shutil.copyfile(file,Q/dll)
        run(PY,'-B','-c','import torch,safetensors,clasp_vision as v; v.verify(v.profile(dict(manifest=True)))')
    else:native_pack(name)
    run(PY,'-B','-c','import service,gguf,desktop_profiles')
def main():
    if os.name!='nt' or sys.maxsize<2**32 or sys.version_info[:2]!=(3,12):raise ValueError('Use Python 3.12 x64 for Windows')
    print('Clasped  /  Qwen4 35B A3B  /  RTX 4090\n',BASE)
    run(sys.executable,'-I','-B','get_models.py','list')
    name={'1':'abliterated','2':'heretic','3':'atomic'}.get(input('1 Abliterated + DFlash2, 2 Heretic + loop, 3 AtomicChat GGUF > ').strip())
    if not name:raise ValueError('Cancelled')
    folder=input('Model directory, including an existing download (Enter for the default) > ').strip().strip('"')
    args=['--directory',str(Path(folder).expanduser().resolve())] if folder else []
    print('Install the isolated Python environment and selected runtime here. Allow about 3 GB before model files.')
    print('Third-party terms apply. See build/THIRD_PARTY_NOTICES.md, CLASP-Runtime/MODELS.md and https://docs.nvidia.com/cuda/eula/')
    if input('Download and install these dependencies? [y/N] ').strip().lower() not in ('y','yes'):return
    dependencies(name)
    command='register' if input('Only verify existing local weights, without downloading missing model files? [y/N] ').strip().lower() in ('y','yes') else 'install'
    run(PY,'-I','-B','get_models.py',command,name,*args)
    (R/'.configured').write_text('0.4.0\n',encoding='ascii')
    print('Ready. Run Clasped.cmd.')
    if BASE==Path(os.environ['LOCALAPPDATA'])/'Clasped':
        print('Restart CLASP and select your model under Models for desktop integration.')
if __name__=='__main__':
    try:main()
    except (OSError,ValueError,subprocess.CalledProcessError,zipfile.BadZipFile) as e:sys.exit(str(e))
