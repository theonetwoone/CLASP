"""Create the optional Windows zip from tracked sources and a tested, independent worker build."""
import argparse,hashlib,json,subprocess,zipfile
import os,sys,tempfile,urllib.request
from pathlib import Path
src=Path(__file__).resolve().parent
repo=src.parent
args=argparse.ArgumentParser()
args.add_argument('worker', type=Path, help='Root of the clean worker build, with CLASP-Runtime and Clasped-Vision')
args.add_argument('output', type=Path)
args.add_argument('--desktop',action='store_true',help='Embed the private CPython interpreter and offline controller wheels')
args.add_argument('--python-package',type=Path,help='Cached Python 3.12.10 NuGet package (desktop)')
args.add_argument('--wheels',type=Path,help='Directory of cached CPython 3.12 controller wheels (desktop)')
config=args.parse_args()
if not config.desktop and (config.python_package or config.wheels):args.error('The Python package and wheels are for --desktop only.')
PYTHON_NUGET='https://api.nuget.org/v3-flatcontainer/python/3.12.10/python.3.12.10.nupkg'
PYTHON_SHA='0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8'

def write(z,name,data,store=False):
    # Keep the payload identity stable across identical source checkouts and build times.
    p=Path(name)
    if p.is_absolute() or p.drive or '..' in p.parts or ':' in name or '\\' in name or name in z.NameToInfo:
        raise ValueError('Unsafe or duplicate path: '+name)
    z.writestr(zipfile.ZipInfo(name),data,zipfile.ZIP_STORED if store else zipfile.ZIP_DEFLATED,compresslevel=7)

def desktop(z,tmp):
    package=config.python_package or tmp/'python.nupkg'
    if not config.python_package:
        with urllib.request.urlopen(PYTHON_NUGET,timeout=90) as r:
            data=r.read(15_000_000)
        package.write_bytes(data)
    if hashlib.sha256(package.read_bytes()).hexdigest()!=PYTHON_SHA:raise ValueError('Incorrect Python package')
    with zipfile.ZipFile(package) as py:
        for f in sorted(py.namelist()):
            if f.startswith('tools/') and not f.endswith('/'):
                write(z,'python/'+f[6:],py.read(f))
    lock=src/'build/wheels.lock.txt'
    wheelhouse=config.wheels or tmp/'wheels'
    if not config.wheels:
        subprocess.run([sys.executable,'-I','-m','pip','--isolated','--disable-pip-version-check','download',
            '--platform','win_amd64','--python-version','3.12','--implementation','cp','--abi','cp312',
            '--only-binary=:all:','--no-deps','--require-hashes','-r',str(lock),'-d',str(wheelhouse)],check=True)
    wanted={line.split('--hash=sha256:')[-1] for line in lock.read_text('utf8').splitlines() if '--hash=sha256:' in line}
    for path in sorted(wheelhouse.glob('*.whl')):
        if path.is_symlink():raise ValueError('Linked wheel')
        data=path.read_bytes()
        sha=hashlib.sha256(data).hexdigest()
        if sha not in wanted:continue
        wanted.remove(sha)
        write(z,'wheels/'+path.name,data,True)
    if wanted:raise ValueError(f'Missing {len(wanted)} pinned Windows wheels')
tracked=subprocess.check_output(['git','ls-files','-z','--','.'],cwd=src).decode().split('\0')
files={s:src/s for s in tracked if s and s not in ('CLASP-Runtime/profiles.json','.gitattributes','test_setup.py','test_tuning.py')}
files['LICENSE']=repo/'LICENSE'
for s in ('CLASP-Runtime/mobile_link.py','build/wheels.lock.txt','build/vision.lock.txt','build/licenses/safetensors.LICENSE'):
    files[s]=src/s
for s in ('CLASP-Runtime/native/clasp-host.exe','CLASP-Runtime/engines/qwengine/build/apps/clasp-qwengine.dll',
          'Clasped-Vision/local/clasp-vision.exe','Clasped-Vision/local/clasp-vision.dll','Clasped-Vision/local/desktop.json'):
    files[s]=config.worker/s
pins=json.loads(files['Clasped-Vision/local/desktop.json'].read_bytes())
for name in ('Clasped-Vision/encoder/encode.py','Clasped-Vision/local/clasp-vision.dll','Clasped-Vision/local/clasp-vision.exe'):
    if hashlib.sha256(files[name].read_bytes()).hexdigest()!=pins[Path(name).name]:raise ValueError('Unverified '+name)
for s in ('build/THIRD_PARTY_NOTICES.md','build/licenses/qwengine/NOTICE','build/licenses/qwengine/LICENSE','CLASP-Runtime/models.lock.json','Setup.cmd'):
    if s not in files:raise ValueError('Missing '+s)
if config.output.exists():raise FileExistsError(config.output)
with tempfile.TemporaryDirectory(dir=config.output.parent) as stage:
    tmp=Path(stage)
    archive=tmp/'Clasped.zip'
    with zipfile.ZipFile(archive,'x') as z:
        for s,path in sorted(files.items()):
            if path.suffix.lower() in ('.log','.gguf','.safetensors','.ninfer','.apk','.pyc','.pdb','.obj','.lnk','.whl') or path.is_symlink():raise ValueError(s)
            if path.suffix.lower() in ('.dll','.exe') and path.name not in pins and path.name not in ('clasp-host.exe','clasp-qwengine.dll'):raise ValueError(s)
            if config.desktop and s in ('Setup.cmd','Clasped.cmd','CLASP-Runtime/Clasped.pyw'):continue
            write(z,s,path.read_bytes())
        if config.desktop:desktop(z,tmp)
    with zipfile.ZipFile(archive) as z:
        if z.testzip() is not None:raise ValueError('Archive verification failed')
        count=len(z.namelist())
    if os.name=='nt':archive.rename(config.output)
    else:os.link(archive,config.output)
print('Verified',count,'entries',hashlib.sha256(config.output.read_bytes()).hexdigest())
