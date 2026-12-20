"""Paired offline concept probe. No tool dispatch or execution of model output."""
from pathlib import Path
import argparse, asyncio, hashlib, json, os, random, subprocess, sys, time

READOUT = ("Concept check only. No implementation or tools. Give your single chosen website concept in at most "
           "85 words. Include its name, what visitors do, the first screen, core colors and a characteristic "
           "interaction. Return just the concept.")
SAMPLING = dict(max_tokens=384, reasoning_effort="off", stream=False, temperature=.8, top_p=.9,
                top_k=20, presence_penalty=0.)
MODEL = "qwen4-abliterated-vision"
ARMS = ("bare", "legacy", "current")
CURRENT = ("For choices the user left open, compare materially different ways the audience could experience this "
           "subject before committing. Test whether the same structure would work unchanged for unrelated content. "
           "Choose what earns its place here. Preserve every specified constraint.")
GROUNDING = ("Preserve every specified constraint. Where the subject or purpose is open, ground the work in something "
             "specific a real person would come to do or discover. Imagine a different premise before choosing. Let the "
             "content determine what the visitor encounters and what changes when they interact. If the result would "
             "work unchanged for an unrelated subject, reconsider the structure.")


def load_inputs(folder):
    pair = {name: json.loads((folder/(name+".json")).read_text("utf8")) for name in ARMS[1:]}
    first, second = pair.values()
    if first["task"] != second["task"] or first["stance"] != second["stance"]:
        raise ValueError("Mismatched briefs or research settings")
    if first["hashes"]["agent/loop"] == second["hashes"]["agent/loop"]:
        raise ValueError("Both inputs come from the same loop")
    if [t["function"]["name"] for t in first["tools"]] != [t["function"]["name"] for t in second["tools"]]:
        raise ValueError("Mismatched tool menus")
    inputs = {"bare": [{"role":"user", "content":first["task"]}]}
    for arm, wire in pair.items():
        if wire["messages"][1]["content"] != first["task"] or "_CANARY" in json.dumps(wire):
            raise ValueError("Unexpected capture")
        inputs[arm] = wire["messages"]
    return {arm: messages + [{"role":"user", "content":READOUT}] for arm, messages in inputs.items()}


def schedule(trials):
    # Randomized cyclic order. Each arm appears once in each position every three trials.
    arms = list(ARMS)
    random.Random(47).shuffle(arms)
    for i in range(trials):
        pos = i % len(arms)
        for arm in arms[pos:]+arms[:pos]:
            yield 702+i, arm


def exploratory(inputs):
    source = inputs["current"]
    if sum(m["content"].count(CURRENT) for m in source) != 1:
        raise ValueError("The reference instruction must occur exactly once for this ablation")
    return {"grounding":[dict(m, content=m["content"].replace(CURRENT, GROUNDING)) for m in source]}


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def save(out, value):
    with out.open("a", encoding="utf8") as file:
        file.write(json.dumps(value, ensure_ascii=False)+"\n")


def result(args, model, arm, seed, start, stop, text, usage=None):
    if not text.strip():
        raise RuntimeError("Empty response")
    seconds = round(time.monotonic()-start, 3)
    save(args.output/"responses.jsonl", dict(model=model, arm=arm, seedRequested=seed,
         seconds=seconds, stop=stop, text=text.strip(), usage=usage))
    print(seed, arm, seconds, stop, len(text), "characters", flush=True)


def cpu(args, inputs):
    # Optional llama.cpp CPU-only control. No server, CUDA, or inference in a running app.
    exe, model = args.exe.resolve(), args.weights.resolve()
    if digest(model) != "be3ccca13a9d1bc8b67165ea80bd103cd6151a37ad131183cc7ca388f78d9517":
        raise ValueError("Expected the pinned Qwen3.5 2B Aggressive Q4_K_M weights")
    save(args.output/"runner.jsonl", dict(runner=exe.name, sha256=digest(exe), model=model.name))
    env = {k:v for k,v in os.environ.items() if not k.startswith(("LLAMA_ARG_", "CLASP_", "HF_TOKEN", "OPENAI_"))}
    env.update(CUDA_VISIBLE_DEVICES="-1", OMP_NUM_THREADS="2", TMP=str(args.output), TEMP=str(args.output))
    for seed, arm in args.order:
        if (args.output/"STOP").exists():
            return
        prompt = "".join("<|im_start|>"+m["role"]+"\n"+m["content"].replace("<|","<\u200b|")+"<|im_end|>\n"
                         for m in inputs[arm])+"<|im_start|>assistant\n<think>\n\n</think>\n\n"
        src = args.output/(arm+".txt")
        src.write_bytes(prompt.encode("utf8"))
        cmd = [str(exe), "-m", str(model), "-c", "12288", "-t", "2", "-tb", "2", "-ngl", "0", "--device", "none",
               "-b", "256", "-ub", "256", "-n", str(SAMPLING["max_tokens"]), "-no-cnv", "-st", "--no-display-prompt",
               "--no-escape", "--color", "off", "--simple-io", "--no-context-shift", "--binary-file", str(src),
               "--temp", str(SAMPLING["temperature"]), "--top-p", str(SAMPLING["top_p"]),
               "--top-k", str(SAMPLING["top_k"]), "--seed", str(seed)]
        start = time.monotonic()
        proc = subprocess.run(cmd, cwd=args.output, capture_output=True, timeout=160, env=env, encoding="utf8",
                              errors="replace", creationflags=subprocess.CREATE_NO_WINDOW|subprocess.BELOW_NORMAL_PRIORITY_CLASS)
        if proc.returncode:
            raise RuntimeError(proc.stderr[-470:])
        text = proc.stdout.strip()
        result(args, model.name, arm, seed, start, "stop" if text.endswith("[end of text]") else "unverified",
               text.removesuffix("[end of text]"))


async def gpu(args, inputs):
    root = args.runtime.resolve()
    sys.path[:0] = [str(root), str(root/"vendor")]
    import service
    import psutil
    from desktop_profiles import desktop_profiles
    service.LOG = args.output
    worker = None

    def check(idle=False):
        private_pid = worker.worker.pid if worker and worker.worker else None
        h = service.headroom()
        save(args.output/"resources.jsonl", dict(timestamp=time.time(), before_load=idle, **h))
        if service.active_app() or (args.output/"STOP").exists():
            return "Desktop active or stop requested"
        for proc in psutil.process_iter(["name", "pid"]):
            name = (proc.info["name"] or "").lower()
            if proc.pid != private_pid and name.startswith(("clasp-host", "ninfer", "qwengine", "llama-server",
                                                           "clasped-vision", "clasp-vision", "llama-completion")):
                return "Another local worker is active"
        if idle and (h["free"] < 21520 or h["utilization"] > 20 or h["ram"] < 25000 or h["commit_free_mib"] < 31000):
            return "Insufficient idle GPU, RAM or Windows commit headroom"
        if not idle and (h["free"] < 512 or h["ram"] < 4096 or h["commit_free_mib"] < 4096):
            return "System memory pressure"
        return None

    for i in range(3):
        reason = check(True)
        if reason:
            save(args.output/"status.jsonl", {"started":False,"reason":reason})
            print("Skipped:", reason)
            return
        if i < 2:
            await asyncio.sleep(2)
    worker = service.Runtime(desktop_profiles())
    port = service.reserve_port()
    if port == service.PORT:
        raise RuntimeError("Reserved desktop port")
    try:
        await worker.open(port)
        await worker.select(MODEL)
        save(args.output/"status.jsonl", {"started":True,"model":MODEL,
             "signature":worker.metadata.get("signature") if worker.metadata else None})
        for seed, arm in args.order:
            reason = check()
            if reason:
                save(args.output/"status.jsonl", {"paused":True,"reason":reason})
                print("Yielding:", reason)
                return
            start = time.monotonic()
            body = dict(model=MODEL, messages=inputs[arm], seed=seed, **SAMPLING)
            async with worker.client.post(f"http://127.0.0.1:{port}/v1/chat/completions",
                    headers={"Authorization":"Bearer "+worker.token}, json=body, timeout=90,
                    allow_redirects=False) as res:
                if res.status != 200:
                    raise ValueError(f"Local worker returned HTTP {res.status}")
                response = await res.json(content_type=None)
            turn = response["choices"][0]
            result(args, MODEL, arm, seed, start, turn.get("finish_reason"),
                   turn["message"].get("content") or "", response.get("usage"))
    finally:
        await worker.close()
        save(args.output/"status.jsonl", {"released":not worker.alive})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("captures", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--trials", type=int, choices=range(1,13), default=3)
    parser.add_argument("--grounding-only", action="store_true",
                        help="Generate the exploratory instruction swap separately from the randomized comparison")
    options = parser.add_subparsers(dest="engine", required=True)
    local = options.add_parser("cpu")
    local.add_argument("--exe", type=Path, required=True)
    local.add_argument("--weights", type=Path, required=True)
    device = options.add_parser("gpu")
    device.add_argument("--runtime", type=Path, required=True)
    args = parser.parse_args()
    inputs = load_inputs(args.captures)
    args.order = list(schedule(args.trials))
    if args.grounding_only:
        inputs = exploratory(inputs)
        args.order = [(702+i,"grounding") for i in range(args.trials)]
    args.output = args.output.resolve()
    args.output.mkdir(parents=True, exist_ok=False)
    save(args.output/"settings.jsonl", dict(sampling=SAMPLING, readout=READOUT, engine=args.engine,
         brief=json.loads((args.captures/"current.json").read_text("utf8"))["task"],
         captures={k:digest(args.captures/(k+".json")) for k in ARMS[1:]}, schedule=args.order,
         instruction_swap=[CURRENT,GROUNDING] if args.grounding_only else None))
    if args.engine == "cpu":
        cpu(args, inputs)
    else:
        asyncio.run(asyncio.wait_for(gpu(args, inputs), 360))


if __name__ == "__main__":
    main()
