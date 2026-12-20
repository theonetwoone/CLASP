"""Link the verified Lab mapped sources with Clasped vision and the existing QWEngine libraries."""
import sys,shutil,hashlib,subprocess,json
from pathlib import Path
src=Path(__file__).resolve().parent
lab=src.parent/'Clasped-Lab/offload/local'
runtime=src.parent/'CLASP-Runtime'
q=runtime/'engines/qwengine'
b=q/'build'
cu=q/'.toolchain/Lib/site-packages/nvidia/cu13'
elastic_mode='--elastic' in sys.argv
burst_mode=elastic_mode
out=src/('elastic' if elastic_mode else 'baseline')
out.mkdir(exist_ok=True)
sys.path.insert(0,str(src/'native'))
import inject
def sha(f):
    with open(f,'rb') as h:return hashlib.file_digest(h,'sha256').hexdigest()
original=json.loads((lab/'hashes.json').read_bytes())
def run(*cmd):subprocess.run(list(map(str,cmd)),check=True,cwd=out)
for f in ['engine.cpp','runtime.cpp','weights.cpp','host.cpp']:
    if sha(lab/f)!=original[f]:raise ValueError('Lab build changed '+f)
    shutil.copyfile(lab/f,out/f)
inject.apply(out)
if elastic_mode:
    import elastic
    elastic.apply(out,q)
host=out/'host.cpp'
assert host.read_text(encoding='utf8').count('lab-qwengine.dll')==1
host.write_text(host.read_text(encoding='utf8').replace('lab-qwengine.dll','clasp-vision.dll'),encoding='utf8')
flags = '/nologo /std:c++20 /utf-8 /EHsc /O2 /Ob2 /DNDEBUG /MD /Zc:preprocessor /Zc:__cplusplus /bigobj /permissive-'.split()
defines = 'WIN32 _WINDOWS NOMINMAX QWENGINE_ENABLE_FP8_MMA=1 QWENGINE_ENABLE_SM90_FEATURES=0 QWENGINE_HAS_PRE_SM90=1 SPDLOG_COMPILED_LIB UTF8PROC_STATIC WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS _USE_MATH_DEFINES'.split()
includes = [q/'include',q/'src',q/'third_party/llama-jinja',q/'third_party',cu/'include',cu/'include/cccl',q/'third_party/spdlog/include']
run('cl',*flags,*['/D'+s for s in defines],*['/I'+str(p) for p in includes],'/c','engine.cpp','runtime.cpp','weights.cpp',*(['state.cpp'] if burst_mode else []))
run('cl','/nologo','/std:c++20','/utf-8','/EHsc','/O2','/MT','/guard:cf','host.cpp','/Feclasp-vision.exe','/link','/DYNAMICBASE','/NXCOMPAT')
libs = ['src/serve/qwengine_serve','src/serve/qwengine_serve_protocol','src/engine/qwengine_engine',
        'src/text/qwengine_text','third_party/llama-jinja/ninfer_jinja','src/text/qwengine_unicode',
        'src/model/qwengine_model','src/io/qwengine_io']
libs += ['src/kernels/'+k+'/qwengine_kernels_'+k for k in 'linear gr gdn qsa ple moe mtp dflash head loop'.split()]
libs += ['src/core/qwengine_core','third_party/spdlog/ninfer_third_party_spdlog','src/engine/qwengine_speculation']
objs = [b/'CMakeFiles/clasp-qwengine.dir/clasp-native/entry.cpp.obj']+[b/(s+'.lib') for s in libs]
for f in objs:
    if sha(f)!=original[f.name]:raise ValueError(f.name+' changed')
for name in ['indexer','kv_append','qk_norm_rope']:
    found=list((src/'rope').rglob(name+'.cu.obj'))
    if len(found)!=1:raise RuntimeError('No unique patched object for '+name)
    objs.insert(0,found[0])
if burst_mode:
    run('cl',*flags,*['/D'+s for s in defines],*['/I'+str(p) for p in includes],'/I'+str(q/'third_party/cpp-httplib'),'/c','progress_http.cpp')
    objs.insert(0,out/'state.obj')
    objs.insert(0,out/'progress_http.obj')
run('link','/NOLOGO','/DLL','/MACHINE:X64','/INCREMENTAL:NO','/OUT:clasp-vision.dll','engine.obj','runtime.obj','weights.obj',
    *objs,'/LIBPATH:'+str(cu/'lib/x64'),*('cublasLt.lib cudadevrt.lib cudart.lib kernel32.lib user32.lib gdi32.lib '
    'winspool.lib shell32.lib ole32.lib oleaut32.lib uuid.lib comdlg32.lib advapi32.lib').split())
files = objs + [out/name for name in ['clasp-vision.exe','clasp-vision.dll','engine.cpp','runtime.cpp','weights.cpp','host.cpp']]
(out/'hashes.json').write_text(json.dumps({f.name:sha(f) for f in files},indent=2))
print('Verified linked source set for Clasped Vision')
