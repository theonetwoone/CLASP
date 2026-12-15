"""Create the optional Windows zip from tracked sources and a tested, independent worker build."""
import argparse,hashlib,json,subprocess,zipfile
from pathlib import Path
src=Path(__file__).resolve().parent
repo=src.parent
args=argparse.ArgumentParser()
args.add_argument('worker', type=Path, help='Root of the clean worker build, with CLASP-Runtime and Clasped-Vision')
args.add_argument('output', type=Path)
config=args.parse_args()
tracked=subprocess.check_output(['git','ls-files','-z','--','.'],cwd=src).decode().split('\0')
files={s:src/s for s in tracked if s and s not in ('CLASP-Runtime/profiles.json','.gitattributes')}
files['LICENSE']=repo/'LICENSE'
for s in ('CLASP-Runtime/native/clasp-host.exe','CLASP-Runtime/engines/qwengine/build/apps/clasp-qwengine.dll',
          'Clasped-Vision/local/clasp-vision.exe','Clasped-Vision/local/clasp-vision.dll','Clasped-Vision/local/desktop.json'):
    files[s]=config.worker/s
pins=json.loads(files['Clasped-Vision/local/desktop.json'].read_bytes())
for name in ('Clasped-Vision/encoder/encode.py','Clasped-Vision/local/clasp-vision.dll','Clasped-Vision/local/clasp-vision.exe'):
    if hashlib.sha256(files[name].read_bytes()).hexdigest()!=pins[Path(name).name]:raise ValueError('Unverified '+name)
for s in ('build/THIRD_PARTY_NOTICES.md','build/licenses/qwengine/NOTICE','build/licenses/qwengine/LICENSE','CLASP-Runtime/models.lock.json','Setup.cmd'):
    if s not in files:raise ValueError('Missing '+s)
with zipfile.ZipFile(config.output,'x',zipfile.ZIP_DEFLATED,compresslevel=7) as z:
    for s,path in sorted(files.items()):
        if path.suffix.lower() in ('.log','.gguf','.safetensors','.ninfer','.apk','.pyc','.pdb','.obj','.lnk') or path.is_symlink():raise ValueError(s)
        if path.suffix.lower() in ('.dll','.exe') and path.name not in pins and path.name not in ('clasp-host.exe','clasp-qwengine.dll'):raise ValueError(s)
        z.write(path,s)
with zipfile.ZipFile(config.output) as z:
    if z.testzip() is not None:raise ValueError('Archive verification failed')
print('Verified',len(files),'entries',hashlib.sha256(config.output.read_bytes()).hexdigest())
