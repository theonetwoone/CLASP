"""Owned by the CLASP desktop process. Only the private pipes carry session credentials."""
import asyncio, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from service import Runtime
from desktop_profiles import desktop_profiles

def emit(**event):
    print(json.dumps(event,ensure_ascii=True),flush=True)

async def run():
    runtime=Runtime(desktop_profiles())
    try:
        try:
            await runtime.open()
        except OSError:
            emit(error="Clasped's port is busy. Close the other Clasped controller normally and retry.")
            return
        while True:
            line=await asyncio.to_thread(sys.stdin.buffer.readline, 256)
            if not line: break
            name=line.decode('ascii').strip()
            if name not in runtime.catalog:
                emit(error='Select an installed Clasped profile.')
                continue
            try:
                await runtime.select(name)
                p=runtime.catalog[name]
                emit(id=name,context=p['context'],vision=p['vision'],session=runtime.token,
                     expertCacheMiB=runtime.plan.get('expert_cache_mib') if runtime.plan else None,
                     placement=runtime.plan.get('experts') if runtime.plan else None)
            except Exception as exc:
                emit(error=str(exc).replace(runtime.token,'[local]')[:450])
    finally:
        await runtime.close()

if __name__=='__main__':
    try: asyncio.run(run())
    except (BrokenPipeError,KeyboardInterrupt): pass
