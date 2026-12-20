"""Replay the compiled optional proposal step and its real parser on CPU.

python -B benchmarks/adaptive-quality/proposals.py ../quality-input ../quality-choices \
  --dist .adaptive-check --exe "$Runner" --weights "$Model"
"""
import argparse
import json
from pathlib import Path
import subprocess
import replay


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("captures", type=Path)
    parser.add_argument("output", type=Path)
    for arg in ("dist", "exe", "weights"):
        parser.add_argument("--"+arg, required=True, type=Path)
    args = parser.parse_args()
    module = args.dist.resolve()/"core/agent/creative-choice.js"
    module_hash = replay.digest(module)
    parser_hash = replay.digest(module.with_name("brain-judgment.js"))
    brief = replay.load_inputs(args.captures)["bare"][0]["content"]

    def invoke(payload):
        js = """
        const api = require(process.argv[1]);
        const request = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
        const value = request.brief ? api.creativeChoiceMessages(request.brief,"")
            : request.answers.map(text=>api.creativeChoice(text) ?? null);
        process.stdout.write(JSON.stringify(value));
        """
        if (replay.digest(module) != module_hash
                or replay.digest(module.with_name("brain-judgment.js")) != parser_hash):
            raise RuntimeError("The compiled messages or parser changed during evaluation")
        out = subprocess.check_output(["node", "-e", js, str(module)], input=json.dumps(payload).encode(),
                                      timeout=12, creationflags=subprocess.CREATE_NO_WINDOW)
        return json.loads(out)

    messages = invoke({"brief":brief})
    args.output = args.output.resolve()
    args.output.mkdir(parents=True, exist_ok=False)
    args.order = [(seed,"proposals") for seed in range(702,705)]
    replay.SAMPLING["max_tokens"] = 640
    replay.save(args.output/"settings.jsonl", dict(brief=brief, observation="", messages=messages,
        proposalHash=module_hash, parserHash=parser_hash, schedule=args.order, sampling=replay.SAMPLING))
    replay.cpu(args, {"proposals":messages})
    rows = [json.loads(line) for line in (args.output/"responses.jsonl").read_text("utf8").splitlines()]
    values = invoke({"answers":[r["text"] for r in rows]})
    for row, value in zip(rows, values, strict=True):
        replay.save(args.output/"parsed.jsonl", dict(seed=row["seedRequested"], stop=row["stop"],
                    accepted=value is not None, result=json.loads(value) if value is not None else None))
    print(sum(x is not None for x in values), "accepted out of", len(rows), "responses")


if __name__ == "__main__":
    main()
