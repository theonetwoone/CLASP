"""Generate a local script-free blind concept review from completed replay runs."""
from pathlib import Path
import argparse, html, json, random


def load(folder):
    settings = json.loads((folder/"settings.jsonl").read_text("utf8"))
    rows = [json.loads(x) for x in (folder/"responses.jsonl").read_text("utf8").splitlines()]
    if settings["schedule"] != [[r["seedRequested"],r["arm"]] for r in rows]:
        raise ValueError(f"{folder.name} is incomplete or contains unexpected rows")
    return settings, rows


def report(folder, extra=None, captures=None):
    cfg, rows = load(folder)
    brief = cfg.get("brief", "")
    if captures:
        import hashlib
        src = (captures/"current.json").read_bytes()
        if hashlib.sha256(src).hexdigest() != cfg["captures"]["current"]:
            raise ValueError("Unexpected capture")
        brief = json.loads(src)["task"]
    if extra:
        other, exploratory = load(extra)
        if (not other["instruction_swap"] or any(cfg[k] != other[k] for k in ("engine","sampling","readout","captures"))
                or set(r["seedRequested"] for r in exploratory) != set(r["seedRequested"] for r in rows)):
            raise ValueError("Mismatched exploratory arm")
        rows.extend(exploratory)
    if len(set(r["model"] for r in rows)) != 1:
        raise ValueError("Mismatched models")
    esc = html.escape
    content = ["""<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>CLASP · Matched concept review</title>
<style>
body{margin:4vw auto;max-width:74rem;padding:0 4vw;font:17px/1.53 system-ui;color:#201c18;background:#f7f5ef}
h1,h2{line-height:1.13;letter-spacing:-.03em}h2{border-top:2px solid;margin:2.5rem 0 1rem;padding-top:1rem}
p{max-width:49rem}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(25rem,100%),1fr));gap:1.1rem}
article{background:white;padding:1.2rem;border:1px solid #cbc6bd;overflow-wrap:anywhere}
div{white-space:pre-wrap}aside,summary,small{font:600 .85rem/1.6 system-ui;color:#644c34}
summary{cursor:pointer;padding:1rem 0}article aside{margin-bottom:1rem}strong{color:#982a0a}
</style>
<header><aside>CLASP · Windows message replay</aside><h1>What brings the visitor here?</h1>""",
        "<p>"+esc(rows[0]["model"])+"</p>",
        ("<blockquote>"+esc(brief)+"</blockquote>") if brief else "",
        "<p>"+esc(cfg["readout"])+"</p>",
        "<p>Compare the purpose, opening screen, colors and effect of an interaction. Which choices would still work if the subject changed? Look for repeated ideas even if the names differ. Open the key after recording your observations.</p>",
        "<p>Concepts only. No tools, research, rendered pages or live performance measurements. Each row uses the same requested seed. The order is shuffled independently in each row.</p></header>"]
    labels = {"bare":"Brief alone","legacy":"0.4.3","current":"Candidate","grounding":"Exploratory wording"}
    key = []
    for seed in sorted(set(r["seedRequested"] for r in rows)):
        subset = [r for r in rows if r["seedRequested"] == seed]
        random.Random(27391+seed).shuffle(subset)
        content.append(f"<h2>Seed {seed}</h2><section>")
        rowkey = []
        for i, record in enumerate(subset):
            name = chr(65+i)
            rowkey.append(name+" · "+labels[record["arm"]])
            warning = "" if record["stop"] == "stop" else "<strong>Completion unconfirmed</strong>"
            content.append(f'<article><aside>{name} {warning}</aside><div>{esc(record["text"])}</div></article>')
        content.append("</section>")
        key.append(f"<p>{seed} — "+" &nbsp; / &nbsp; ".join(rowkey)+"</p>")
    return "".join(content+["<details><summary>Reveal source key</summary>", *key, "</details></html>"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run",type=Path)
    parser.add_argument("output",type=Path)
    parser.add_argument("--exploratory",type=Path)
    parser.add_argument("--captures",type=Path)
    args = parser.parse_args()
    content = report(args.run, args.exploratory, args.captures)
    with args.output.open("x", encoding="utf8") as out:
        out.write(content)
