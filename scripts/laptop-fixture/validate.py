"""Validate mobile_link.py against a request from the desktop provider via the Windows host."""
from pathlib import Path
import json
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"clasped"/"CLASP-Runtime"))
from mobile_link import validate
request=json.load(sys.stdin)
current=dict(model="qwen4-abliterated-vision",generation="a"*64,vision=True,contextTokens=204800,
             maxOutputTokens=32768, extendedOutputTokens=204799)
out=validate(request,current)
assert out["stream"] is True
assert out["messages"][1]["content"][1]["type"]=="image_url"
if out["messages"][-1]["role"]=="tool":
    assert out["messages"][-1]["tool_call_id"]==out["messages"][-2]["tool_calls"][0]["id"]
