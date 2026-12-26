"""Offline phone/laptop contract tests. Run with py -3.12 -I -B scripts/check-laptop-host.py."""
import asyncio
import json
from pathlib import Path
import struct
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "clasped" / "CLASP-Runtime"))
import mobile_link as link


def runtime():
    model = "qwen4-fixture"
    return SimpleNamespace(
        alive=True, current=model, link_instance="example", shared=None,
        catalog={model: dict(id=model, context=204800, vision=True)},
        desktop_pending=0, lock=asyncio.Lock(), phase="Ready", last=0,
        base="http://127.0.0.1:12345", headers={"Authorization":"local-only"}, images=None)


def request(rt, op="laptop"):
    return dict(op=op, generation=link.profile(rt)["generation"], model=rt.current,
                messages=[dict(role="user",content="Test")], max_tokens=50000, stream=True)


def event(delta=None, end=None):
    return {"choices":[dict(delta=delta or {}, finish_reason=end)]}


class Frames:
    def __init__(self):
        self.items = []

    def write(self, data):
        size, = struct.unpack("<I", data[:4])
        assert size == len(data)-4
        self.items.append(json.loads(data[4:]))

    async def drain(self):
        pass


class FakeWorker:
    status = 200
    def __init__(self, *events):
        self.events = events

    def post(self, url, **kwargs):
        self.url = url
        self.options = kwargs
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    @property
    async def content(self):
        for row in self.events:
            yield b"data: " + json.dumps(row).encode() + b"\n"
        yield b"data: [DONE]\n"


class Host(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.rt = runtime()
        self.status = link.profile(self.rt)
        self.writer = Frames()
        self.tools = [dict(type="function",function=dict(name="list_files",
            description="List a project",parameters={"type":"object","properties":{}}))]

    async def test_capabilities_and_busy_model(self):
        await link.serve(self.rt, {"op":"status"}, self.writer)
        info = self.writer.items[0]
        self.assertTrue(info["laptop"] and self.rt.last)
        self.assertEqual((info["maxOutputTokens"],info["extendedOutputTokens"]), (32768,204799))
        self.rt.desktop_pending = 1
        with self.assertRaises(link.LinkError):
            await link.serve(self.rt, request(self.rt), self.writer)

    async def test_forward_and_reply(self):
        req = request(self.rt)
        req.update(tools=self.tools, tool_choice="auto", reasoning_effort="xhigh",
                   stream_options={"include_usage":True}, temperature=0.1, top_k=20)
        fn = dict(name="list_files",arguments="{}")
        call = dict(type="function", id="call-1", function=fn)
        req["messages"] += [dict(role="assistant",content=None,reasoning_content="Issued request",tool_calls=[call]),
                            dict(role="tool",name="list_files",tool_call_id="call-1",content="empty")]
        self.rt.client = FakeWorker(
            event(dict(reasoning_content="Plan", internal="hidden")),
            event(dict(tool_calls=[dict(call,index=0)])), event(end="tool_calls"),
            {"choices":[],"usage":{"completion_tokens":12,"private":"hidden",
             "prompt_tokens_details":{"cached_tokens":8,"raw":"hidden"}}})
        modules = {"registry":SimpleNamespace(supported=lambda p:"fake"),
                   "routing":SimpleNamespace(normalize=lambda b,p,k:b)}
        with patch.dict(sys.modules, modules):
            await link.serve(self.rt, req, self.writer)
        worker = self.rt.client
        self.assertEqual(worker.url, self.rt.base+"/v1/chat/completions")
        self.assertFalse(worker.options["allow_redirects"])
        self.assertEqual(worker.options["headers"],self.rt.headers)
        self.assertEqual(worker.options["json"],{k:v for k,v in req.items() if k not in ("op","generation","model")})
        self.assertFalse(self.rt.lock.locked())
        self.assertEqual(self.rt.phase,"Ready")
        items = self.writer.items
        self.assertEqual(items[1]["choices"][0]["delta"],{"reasoning_content":"Plan"})
        self.assertEqual(items[2]["choices"][0]["delta"]["tool_calls"][0]["function"],fn)
        self.assertEqual(items[-2]["usage"],{"completion_tokens":12,"prompt_tokens_details":{"cached_tokens":8}})
        self.assertEqual(items[-1]["choices"][0]["finish_reason"],"tool_calls")
        self.assertNotIn("hidden",json.dumps(items))

    async def test_phone_keeps_text_contract(self):
        req = request(self.rt,"infer")
        for extra in (dict(tools=self.tools),dict(reasoning_effort="low"),
                      dict(messages=[dict(role="tool",content="text",tool_call_id="x")])):
            with self.assertRaises(link.LinkError):
                link.validate({**req,**extra},self.status)
        worker = FakeWorker(event(dict(reasoning_content="ignored")),event(dict(content="Hi"),"stop"))
        await link.stream_events(worker,self.writer)
        self.assertEqual(self.writer.items,[{"ok":True},event(dict(content="Hi"),"stop")])

    def test_strict_request(self):
        req = request(self.rt)
        for extra in (dict(path="/status"),dict(headers={}),dict(chat_template_kwargs={}),
                      dict(max_tokens=204800),dict(generation="stale"),dict(model="other"),
                      dict(temperature=float("nan")),dict(top_k=True),dict(tool_choice="all"),
                      dict(tools=[dict(type="remote",url="file:///example")]),
                      dict(tools=[dict(type="function",function=dict(name="f",parameters={"$ref":"file:///example"}))]),
                      dict(messages=[dict(role="user", content=[dict(type="image_url",image_url={"url":"file:///example"})])]),
                      dict(messages=[dict(role="tool",content="invalid")])):
            with self.subTest(extra=extra), self.assertRaises(link.LinkError):
                link.validate({**req,**extra},self.status)

    async def test_worker_failure_cannot_finish_call(self):
        for events in ((event(dict(content="partial")),),
                       (event(end="tool_calls"),{"error":{"message":"hidden"}}),
                       (event(end="stop"),event(end="stop"))):
            with self.assertRaises(link.LinkError):
                await link.stream_events(FakeWorker(*events),self.writer,True)
        self.assertFalse(any(c["finish_reason"] for e in self.writer.items for c in e.get("choices",[])))


if __name__ == "__main__":
    unittest.main()
