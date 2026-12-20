"""Materialize the pinned QWEngine sources, seal local link inputs and install Clasped Vision."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
BASE = HERE.parent
RUNTIME = BASE / "CLASP-Runtime"
VISION = BASE / "Clasped-Vision"
LAB = BASE / "Clasped-Lab/offload/local"
Q = RUNTIME / "engines/qwengine"
REPO = "https://github.com/satellitedown/qwengine.git"
REV = "c1a62a3a3608133bd67b91aabde4379273b08288"
TREE = "7d39567726b2fd9248c70f54917bffa2ebbc435b"
MAPPED = {
    "src/engine/engine.cpp": "cc91d5968a5b1c71a659ff86b25648a73ba8bdf648af6dc8862fd1fbeef03a18",
    "src/model/runtime.cpp": "7367eb3663707e69abb6a3475c36a169a59f87ab59c6e7014b8a5673856b9abc",
    "src/model/weights.cpp": "574a1240a8af9cb82938df0c6b3efb80e3b5c3455a65fcf82775bd46e44fe20c",
}
LIBS = [
    "src/serve/qwengine_serve", "src/serve/qwengine_serve_protocol", "src/engine/qwengine_engine",
    "src/text/qwengine_text", "third_party/llama-jinja/ninfer_jinja", "src/text/qwengine_unicode",
    "src/model/qwengine_model", "src/io/qwengine_io",
    *("src/kernels/" + k + "/qwengine_kernels_" + k for k in "linear gr gdn qsa ple moe mtp dflash head loop".split()),
    "src/core/qwengine_core", "third_party/spdlog/ninfer_third_party_spdlog", "src/engine/qwengine_speculation",
]


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def windows(raw):
    return raw.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")


def git(directory, *args):
    return subprocess.check_output(["git", "-c", "core.autocrlf=false", "-C", directory, *args])


def materialize(path, raw):
    """Never overwrite unrelated or locally edited source files."""
    if path.exists():
        require(path.is_file() and path.read_bytes() == raw,
                f"Different file at {path}. Keep local edits and build in a clean copy.")
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as f:
        f.write(raw)


def prepare(destination, lab, source, scratch):
    # Apply changes in a private checkout. The CMake tree receives pristine upstream files.
    repo = source.resolve(strict=True) if source else REPO
    git(scratch, "init", "--quiet")
    git(scratch, "fetch", "--quiet", "--no-tags", "--depth=1", str(repo), REV)
    require(git(scratch, "rev-parse", "FETCH_HEAD^{tree}").decode().strip() == TREE, "Unexpected QWEngine tree")
    git(scratch, "checkout", "--quiet", "--detach", REV)
    tracked = git(scratch, "ls-files", "-z").decode().rstrip("\0").split("\0")
    for rel in tracked:
        path = scratch / rel
        require(path.is_file() and not path.is_symlink(), f"Unexpected upstream entry: {rel}")
        data = path.read_bytes()
        if path.suffix in (".cpp", ".h", ".cu", ".cuh", ".bat", ".ps1"):
            data = windows(data)
        materialize(destination / rel, data)
    notices = HERE / "licenses/qwengine"
    for path in notices.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(notices)
        if rel.name == "fmt-LICENSE.txt":
            raw = (scratch / "third_party/spdlog/include/spdlog/fmt/bundled/format.h").read_bytes()
            raw = raw.split(b"*/", 1)[0] + b"*/\n"
        else:
            raw = (scratch / rel).read_bytes()
        require(windows(raw) == windows(path.read_bytes()), f"Notice mismatch: {rel}")
    for name in ("entry.cpp", "overlay.cmake"):
        materialize(destination / "clasp-native" / name, windows((HERE / "clasp-native" / name).read_bytes()))
    for rel, expected in MAPPED.items():
        name = Path(rel).name
        patch = HERE / "mapped" / (name + ".patch")
        subprocess.run(["git", "-C", scratch, "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"],
                       input=patch.read_bytes().replace(b"\r\n", b"\n"), check=True)
        data = windows((scratch / rel).read_bytes())
        require(hashlib.sha256(data).hexdigest() == expected, f"Mapped source mismatch: {name}")
        materialize(lab / name, data)
    materialize(lab / "host.cpp", windows((VISION / "host.cpp").read_bytes()))
    print(f"Verified QWEngine {REV}, {len(tracked)} source files, notices and three mapped translation units.")


def module(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def check_patches(q, lab, work):
    """Exercise all downstream transformations on disposable sources without CUDA."""
    work.mkdir()
    for name in ("engine.cpp", "runtime.cpp", "weights.cpp", "host.cpp"):
        shutil.copyfile(lab / name, work / name)
    inject = module(VISION / "native/inject.py")
    inject._LAB, inject._QWE = lab, q
    inject.apply(work)
    module(VISION / "elastic.py").apply(work, q)
    require((work / "host.cpp").read_text("utf8").count("lab-qwengine.dll") == 1, "Host DLL anchor changed")
    for name in ("state.cpp", "engine.cpp", "runtime.cpp", "weights.cpp", "progress_http.cpp"):
        require((work / name).stat().st_size > 0, f"Empty generated source: {name}")
    print("Verified vision, frontend and elastic transformations without a compiler or GPU.")


def inputs(q, lab):
    build = q / "build"
    paths = [build / "CMakeFiles/clasp-qwengine.dir/clasp-native/entry.cpp.obj"]
    paths += [build / (name + ".lib") for name in LIBS]
    paths += [lab / name for name in ("engine.cpp", "runtime.cpp", "weights.cpp", "host.cpp")]
    require((build / "apps/clasp-qwengine.dll").is_file(), "Missing text worker")
    hashes = {p.name: digest(p) for p in paths}
    for rel, expected in MAPPED.items():
        require(hashes[Path(rel).name] == expected, f"Unexpected mapped input: {rel}")
    (lab / "hashes.json").write_text(json.dumps(hashes, indent=2), encoding="utf8")
    print(f"Recorded {len(hashes)} local compiler inputs.")


def install():
    source, target = VISION / "elastic", VISION / "local"
    hashes = json.loads((source / "hashes.json").read_bytes())
    names = ("clasp-vision.dll", "clasp-vision.exe")
    for name in names:
        require(digest(source / name) == hashes[name], f"Build output changed: {name}")
    require((VISION / "encoder/encode.py").is_file(), "Missing visual encoder")
    target.mkdir(exist_ok=True)
    for name in names:
        shutil.copyfile(source / name, target / name)
        require(digest(target / name) == hashes[name], f"Install mismatch: {name}")
    subprocess.run([sys.executable, "-B", "-c", "import clasp_vision; clasp_vision.write_pin()"],
                   cwd=RUNTIME, check=True)
    pin = json.loads((target / "desktop.json").read_bytes())
    for path in [target / name for name in names] + [VISION / "encoder/encode.py"]:
        require(pin.get(path.name) == digest(path), f"Invalid installed pin for {path.name}")
    print("Installed both Clasped Vision binaries and verified the encoder and desktop pin.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=("check", "source", "inputs", "install"))
    parser.add_argument("--source", type=Path, help="Local Git repository containing the pinned commit")
    args = parser.parse_args()
    require(sys.version_info >= (3, 11), "Python 3.11+ required")
    if args.step in ("check", "source"):
        with tempfile.TemporaryDirectory(prefix="qw-", dir=HERE) as tmp:
            root = Path(tmp)
            q, lab = (root / "q", root / "lab") if args.step == "check" else (Q, LAB)
            checkout = root / "git"
            checkout.mkdir()
            prepare(q, lab, args.source, checkout)
            check_patches(q, lab, root / "check")
    elif args.step == "inputs":
        inputs(Q, LAB)
    else:
        install()


if __name__ == "__main__":
    main()
