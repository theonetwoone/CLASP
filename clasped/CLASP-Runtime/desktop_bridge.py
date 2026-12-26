"""Owned by the CLASP desktop process. Only the private pipes carry session credentials."""
import asyncio, json, sys
from pathlib import Path
directory=Path(__file__).resolve().parent
if (directory/'catalog.py').is_file():
    sys.path.insert(0,str(directory))
import service
from desktop_profiles import desktop_profiles
from desktop_tuning import desktop_launch, select

def emit(**event):
    print(json.dumps(event,ensure_ascii=True),flush=True)

async def run():
    # Only this private desktop process uses the additional placement limits.
    service.launch=desktop_launch
    registered=desktop_profiles()
    for profile in registered.values():
        profile.pop('_desktop_cache_cap',None)
        profile.pop('_desktop_cpu_floor',None)
    runtime=service.Runtime(dict(registered))
    try:
        try:
            await runtime.open()
        except OSError:
            emit(error="Clasped's port is busy. Close the other Clasped controller normally and retry.")
            return
        while True:
            line=await asyncio.to_thread(sys.stdin.buffer.readline, 1024)
            if not line: break
            try:
                if not line.endswith(b'\n'):
                    while line and not line.endswith(b'\n'):
                        line=await asyncio.to_thread(sys.stdin.buffer.readline,1024)
                    raise ValueError('Incomplete desktop model selection.')
                emit(**await select(runtime,registered,line.decode('ascii').strip()))
            except Exception as exc:
                emit(error=str(exc).replace(runtime.token,'[local]')[:450],
                     disconnected=not runtime.alive)
    finally:
        await runtime.close()

if __name__=='__main__':
    try: asyncio.run(run())
    except (BrokenPipeError,KeyboardInterrupt): pass
