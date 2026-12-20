"""Clasped model acquisition. Standard library only, no account, no model execution."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parent
LOCK = "models.lock.json"
LOCK_SHA256 = "3643ec0476c857d0a76ab2648378956b553bb5ea2d93025d38d405b77f9e0c37"
GROUPS = {"abliterated": ("model", "dflash2"), "heretic": ("heretic", "loop"), "atomic": ("atomic",)}
META = {
    "abliterated": ("Abliterated v3 · NVFP4", "engines/qwengine/build/apps", "clasp-qwengine.dll"),
    "heretic": ("Heretic V2 · IQ4_XS", "engines/ninfer/backends/cuda12", "ninfer-runtime.dll"),
    "atomic": ("AtomicChat 1.8 · AD Q4_K_M", "engines/llama", "llama-server-impl.dll"),
}
MIB = 1024 ** 2


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def manifest():
    data = json.loads((ROOT / LOCK).read_bytes())
    # Bind repositories, revisions, names and expected hashes to this release.
    if fingerprint(data) != LOCK_SHA256:
        raise ValueError("Unexpected model lock. Restore the matching trusted Clasped release.")
    return data


def assets(lock, key, folder):
    for group in GROUPS[key]:
        src = lock[group]
        base = f"https://huggingface.co/{src['repo_id']}/resolve/{src['revision']}/"
        for name, pin in src["files"].items():
            yield folder / src["subdirectory"] / name, pin, base + quote(name) + "?download=true"


def describe(lock, key):
    size = sum(pin["size"] for _, pin, _ in assets(lock, key, ROOT))
    print(f"{key}  {size:,} bytes  ({size / 1024**3:.2f} GiB)")
    for group in GROUPS[key]:
        src = lock[group]
        print(f"  {src['repo_id']}  {src['license']}  {src['license_url']}")


def check_local(path):
    """Reject links, junctions, special files and hard-linked partial targets."""
    if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
        raise ValueError(f"{path.name} is a link. Use a regular destination.")
    if path.exists() and not stat.S_ISREG(path.stat().st_mode):
        raise ValueError(f"{path.name} is not a regular file.")


def verify(path, pin, progress=None):
    check_local(path)
    if not path.is_file() or path.stat().st_size != pin["size"]:
        raise ValueError(f"{path.name} is missing or has the wrong size.")
    print("Checking", path.name, flush=True)
    with path.open("rb") as stream:
        sha=hashlib.sha256()
        last=time.monotonic()
        if progress:progress("verify",path.name,0,pin["size"])
        while chunk:=stream.read(4*MIB):
            sha.update(chunk)
            if progress and time.monotonic()-last>=0.5:
                progress("verify",path.name,stream.tell(),pin["size"])
                last=time.monotonic()
        if sha.hexdigest() != pin["sha256"]:
            raise ValueError(f"SHA-256 mismatch for {path.name}. Move that file aside before retrying.")
        if progress:progress("verify",path.name,pin["size"],pin["size"])


def partial(path, pin):
    return path.with_name(path.name + "." + pin["sha256"][:12] + ".part")


def pending(path, pin):
    check_local(path)
    if path.exists():
        if path.stat().st_size != pin["size"]:
            raise ValueError(f"Existing {path.name} has the wrong size. Move it aside before retrying.")
        return 0
    part = partial(path, pin)
    check_local(part)
    if not part.exists():
        return pin["size"]
    info = part.stat()
    if info.st_nlink != 1 or info.st_size > pin["size"]:
        raise ValueError(f"Invalid partial file {part.name}. Move it aside before retrying.")
    return pin["size"] - info.st_size


class PublicRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        host = url.hostname or ""
        if (url.scheme != "https" or url.username is not None or url.port not in (443, None)
                or not any(host == d or host.endswith("." + d) for d in ("huggingface.co", "hf.co"))):
            raise ValueError("Unexpected model host. No data was accepted.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def transfer(opener, url, part, total, progress=None):
    start = part.stat().st_size if part.exists() else 0
    if start == total:
        return
    if progress:progress("download",part.name,start,total)
    headers = {"Accept-Encoding": "identity", "User-Agent": "Clasped-Models/1"}
    if start:
        headers["Range"] = f"bytes={start}-"
    with opener.open(Request(url, headers=headers), timeout=90) as response:
        # Hugging Face may ignore Range for small Git-tracked JSON files.
        # Validate the prefix and append only missing bytes in that case.
        replay = response.status == 200 and start > 0 and total <= MIB
        if response.status == 206:
            if response.headers.get("Content-Range") != f"bytes {start}-{total-1}/{total}":
                raise ValueError("Server returned a different byte range. Partial file kept.")
        elif response.status != 200 or (start and not replay):
            raise ValueError("Server did not honor resume. Keep the partial file and retry later.")
        length = response.headers.get("Content-Length")
        if length is not None and int(length) != (total if replay else total - start):
            raise ValueError("Server returned the wrong content length.")
        if replay and response.read(start) != part.read_bytes():
            raise ValueError(f"Partial {part.name} differs from upstream. Move it aside before retrying.")
        with part.open("ab" if part.exists() else "xb") as target:
            if target.tell() != start or os.fstat(target.fileno()).st_nlink != 1:
                raise ValueError("Partial file changed. Stop other downloads before retrying.")
            report = time.monotonic()
            while target.tell() < total:
                chunk = response.read(min(4 * MIB, total - target.tell()))
                if not chunk:
                    raise http.client.IncompleteRead(b"")
                target.write(chunk)
                if time.monotonic() - report >= (0.5 if progress else 10):
                    if progress:progress("download",part.name,target.tell(),total)
                    else:print(f"  {target.tell()/total:.1%}  {target.tell()/MIB:.0f} MiB", flush=True)
                    report = time.monotonic()
            target.flush()
            os.fsync(target.fileno())
            if progress:progress("download",part.name,total,total)


def acquire(opener, path, pin, url, progress=None):
    if path.exists():
        verify(path, pin, progress)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    pending(path, pin)
    part = partial(path, pin)
    print("Fetching", path.name, flush=True)
    for attempt in range(4):
        try:
            transfer(opener, url, part, pin["size"], progress)
            break
        except HTTPError as exc:
            exc.close()
            if exc.code not in (408, 429, 500, 502, 503, 504) or attempt == 3:
                raise ValueError(f"HTTP {exc.code} on {path.name}. Partial data kept.") from None
        except (URLError, TimeoutError, ConnectionError, http.client.HTTPException):
            if attempt == 3:
                raise ValueError(f"Network interrupted on {path.name}. Rerun to resume.") from None
        time.sleep(2 ** attempt)
    verify(part, pin, progress)
    # Publish without replacing a pre-existing user file.
    if os.name == "nt":
        part.rename(path)
    else:
        os.link(part, path)
        part.unlink()


def portable(folder):
    folder = folder.resolve()
    # The normal install never stores an absolute user directory. A custom
    # folder on another volume stays local to the person's own profiles.json.
    if folder.is_relative_to(ROOT.parent):
        value = Path(os.path.relpath(folder, ROOT)).as_posix()
    elif folder.is_relative_to(Path.home()):
        prefix = "%USERPROFILE%" if os.name == "nt" else "$HOME"
        value = (Path(prefix) / folder.relative_to(Path.home())).as_posix()
    else:
        value = folder.as_posix()
    if (ROOT / os.path.expandvars(value)).resolve() != folder:
        raise ValueError("This folder contains ambiguous environment variables. Choose a different path.")
    return value


def profile(lock, key, folder):
    label, library, _ = META[key]
    base = Path(portable(folder))
    def file(group, prefix):
        names = [name for name in lock[group]["files"] if name.startswith(prefix)]
        if len(names) != 1:
            raise ValueError("Unexpected model filename in lock.")
        return (base / names[0]).as_posix()
    row = dict(label=label, library=library, context=65536, depth=1, spec="dflash2", vision=False)
    if key == "abliterated":
        row.update(path=base.as_posix(), draft=(base / "dflash2").as_posix(), manifest=LOCK)
    elif key == "heretic":
        row.update(path=file("heretic", "Qwen4-35B"), table=file("heretic", "Qwen4-Engram"),
                   adapter=file("loop", "Looped-"), context=204800, depth=2, vision=True)
    else:
        row.update(path=file("atomic", "Qwen4-35B"), projector=file("atomic", "mmproj-"),
                   context=98304, spec="mtp", vision=True)
    return row


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate key in profiles.json. Original file preserved.")
        result[key] = value
    return result


def registration(key, row, relocate):
    """Build a patch before downloading. Keep unrelated entries and tuning."""
    path = ROOT / "profiles.json"
    check_local(path)
    old = path.read_bytes() if path.exists() else None
    profiles = {} if old is None else json.loads(old, object_pairs_hook=unique_keys)
    if not isinstance(profiles, dict):
        raise ValueError("Invalid profiles.json. Original file preserved.")
    name = "qwen4-" + key
    fields = [k for k in ("path", "draft", "manifest", "table", "adapter", "projector") if k in row]
    locations = {k: row[k] for k in fields}
    if name in profiles:
        previous = profiles[name]
        if not isinstance(previous, dict):
            raise ValueError(f"{name} already exists. Existing profile preserved.")
        before = {k: previous.get(k) for k in fields}
        if before == locations:
            return None
        if not relocate or previous.get("_claspedModel") != fingerprint([name, before]):
            raise ValueError(f"{name} uses other paths. Existing profile preserved. "
                             "Use --relocate only for paths managed by this installer.")
        row = {**previous, **locations}
    profiles[name] = {**row, "_claspedModel": fingerprint([name, locations])}
    return path, old, json.dumps(profiles, ensure_ascii=False, indent=2, allow_nan=False) + "\n"


def publish(plan):
    if plan is None:
        print("Already registered. Existing settings kept.")
        return
    path, old, text = plan
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=ROOT, delete=False) as out:
            tmp = Path(out.name)
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
        check_local(path)
        if (path.read_bytes() if path.exists() else None) != old:
            raise ValueError("profiles.json changed. No profile was replaced. Run register again.")
        os.replace(tmp, path)
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)
    print("Registered. Restart Clasped to reload profiles.")


def run(args, prepare_backend=None, progress=None):
    lock = manifest()
    if args.command == "list":
        for key in GROUPS:
            describe(lock, key)
        return
    key = args.model
    folder = (args.directory or ROOT / "models" / key).expanduser().resolve()
    entries = list(assets(lock, key, folder))
    if any(not p.resolve().is_relative_to(folder) or p.parent.resolve() != p.parent for p, _, _ in entries):
        raise ValueError("A model path leaves the chosen folder or crosses a directory link.")
    if args.command == "verify":
        for path, pin, _ in entries:
            verify(path, pin, progress)
        print(f"Verified {len(entries)} pinned files. No changes.")
        return
    row = profile(lock, key, folder)
    plan = registration(key, row, args.relocate)
    describe(lock, key)
    print("Model folder", folder)
    fetch = args.command == "install"
    if fetch:
        needed = sum(pending(path, pin) for path, pin, _ in entries)
        print(f"Remaining download  {needed:,} bytes")
        volume = next(p for p in (folder, *folder.parents) if p.exists())
        if needed and shutil.disk_usage(volume).free < needed + 64 * MIB:
            raise ValueError("Insufficient free space. Choose another --directory.")
    action = ("Download missing files and register" if fetch else "Verify offline and register")
    if args.relocate:
        action += ", updating installer-managed model paths"
    if not args.yes and (not sys.stdin.isatty() or input(action + " under the listed terms? [y/N] ").strip().lower() not in ("y", "yes")):
        raise ValueError("Cancelled. No changes. Use --yes for explicit non-interactive approval.")
    if prepare_backend and fetch:prepare_backend(key)
    opener = build_opener(ProxyHandler({}), PublicRedirects()) if fetch else None
    for path, pin, url in entries:
        if fetch:
            acquire(opener, path, pin, url, progress)
        else:
            verify(path, pin, progress)
    if prepare_backend and not fetch:prepare_backend(key)
    publish(plan)
    if not (ROOT / row["library"] / META[key][2]).is_file():
        print("Model verified. Its engine must still be installed under", row["library"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list", help="show sizes, repositories and license links offline")
    for action in ("install", "verify", "register"):
        cmd = sub.add_parser(action)
        cmd.add_argument("model", choices=GROUPS)
        cmd.add_argument("--directory", type=Path, help="exact model folder, default models/<model> beside this script")
        if action != "verify":
            cmd.add_argument("--yes", action="store_true", help="approve this operation under the listed license terms")
            cmd.add_argument("--relocate", action="store_true", help="allow changing installer-managed model paths")
    try:
        run(parser.parse_args())
    except (ValueError, OSError, EOFError) as exc:
        parser.exit(1, f"Clasped: {exc}\n")
    except KeyboardInterrupt:
        parser.exit(130, "\nStopped. Run install again to resume.\n")


if __name__ == "__main__":
    main()
