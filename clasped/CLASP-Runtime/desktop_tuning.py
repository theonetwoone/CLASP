"""Per-selection limits for the private desktop bridge. Never modify the model registry."""
import json

from catalog import require
from registry import supported
from routing import launch


def _unique_pairs(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "Duplicate desktop tuning field.")
    return obj


def parse_selection(line):
    """Keep the original plain ID protocol. An explicit JSON reply echoes the accepted choices."""
    if not line.startswith("{"):
        return line, None
    data = json.loads(line, object_pairs_hook=_unique_pairs)
    require(isinstance(data, dict) and set(data) == {"id", "tuning"}
            and isinstance(data["id"], str) and isinstance(data["tuning"], dict),
            "Expected a model ID and its tuning options.")
    return data["id"], data["tuning"]


def desktop_profile(base, tuning):
    """Apply changes to the registered profile, never to the last reduced window."""
    if not tuning:
        return base
    require(tuning.keys() <= {"context", "expertCacheMiB", "cpuMoe"}
            and all(type(value) is int for value in tuning.values()),
            "Only integer context and supported memory options are accepted.")
    maximum = base["context"]
    ctx = tuning.get("context", maximum)
    step = 1024 if maximum % 1024 == 0 else 256
    require(8192 <= ctx <= maximum and (ctx == maximum or ctx % step == 0),
            f"Choose a context from 8192 to {maximum} tokens in steps of {step}.")
    require(base["id"] != "qwen4-abliterated-vision" or ctx == maximum,
            "Clasped Vision requires its registered context.")
    profile = dict(base, context=ctx)
    if "expertCacheMiB" in tuning:
        cap = tuning["expertCacheMiB"]
        require(supported(base) == "ninfer" and 1024 <= cap <= 10240 and cap % 512 == 0,
                "Choose a NInfer expert cache limit from 1024 to 10240 MiB in steps of 512.")
        profile["_desktop_cache_cap"] = cap
    if "cpuMoe" in tuning:
        count = tuning["cpuMoe"]
        require(supported(base) == "llama" and 12 <= count <= 40,
                "Choose 12 to 40 CPU expert layers for a GGUF profile.")
        profile["_desktop_cpu_floor"] = count
    return profile


def desktop_launch(profile, meta, resources, port, token):
    # Keep the native memory, commit, image, model and context preflights. A user
    # may only reduce residency further than the automatic placement allows.
    args = launch(profile, meta, resources, port, token)
    if "_desktop_cache_cap" in profile:
        require(meta["backend"] == "ninfer", "The model no longer supports a cache limit.")
        i = args.index("--expert-cache-mib") + 1
        args[i] = str(min(int(args[i]), profile["_desktop_cache_cap"]))
    if "_desktop_cpu_floor" in profile:
        require(meta["backend"] == "llama", "The model no longer supports CPU expert layers.")
        i = args.index("--n-cpu-moe") + 1
        args[i] = str(max(int(args[i]), profile["_desktop_cpu_floor"]))
    return args


async def select(runtime, registered, line):
    name, tuning = parse_selection(line)
    require(name in registered, "Select an installed Clasped profile.")
    candidate = desktop_profile(registered[name], tuning)
    previous = runtime.catalog[name]
    if candidate == previous:
        await runtime.select(name)
    else:
        # configure takes the desktop request lock, inspects before unloading,
        # and reloads a changed profile even when the model ID stays the same.
        try:
            await runtime.configure(candidate)
        except BaseException:
            # No await before restoring. A cold retry must see the previous plan.
            runtime.catalog[name] = previous
            raise
    plan = runtime.plan or {}
    event = dict(id=name, context=candidate["context"], vision=candidate["vision"],
                 session=runtime.token, expertCacheMiB=plan.get("expert_cache_mib"),
                 placement=plan.get("experts"))
    if "cpu_layers" in plan:
        event["cpuMoe"] = plan["cpu_layers"]
    if tuning is not None:
        event["tuning"] = tuning
    return event
