"""Offline desktop controller tests. No real weights, GPU, sockets or worker processes."""
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent / "CLASP-Runtime"))
import catalog
from desktop_tuning import desktop_launch, desktop_profile, parse_selection
from performance import execution_plan
from registry import supported
from routing import launch


class Tuning(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.resources = dict(gpu="RTX 4090", free=23500, ram=52000, commit_free_mib=52000)
        self.ninfer = dict(id="qwen4-heretic", path=self.root / "model.ninfer", library=self.root,
                           spec="dflash2", depth=2, vision=True, adapter=self.root / "loop", context=204800)
        self.ninfer["path"].write_bytes(b"NINFER\0\3")
        self.llama = dict(id="qwen4-atomic", path=self.root / "model.gguf", library=self.root,
                          spec="mtp", depth=1, vision=True, projector=self.root / "projector", context=204800)
        self.llama["path"].write_bytes(b"GGUF\0\0\0\0")
        self.qwe = dict(id="qwen4-abliterated", path=self.root, library=self.root, spec="dflash2",
                        draft=self.root / "draft", depth=1, vision=False, context=65536)

    def plan(self, base, tuning, **changes):
        p = desktop_profile(base, tuning)
        args = desktop_launch(p, {"backend":supported(p)}, {**self.resources, **changes}, 1234, "fixture")
        self.assertEqual(int(args[args.index({"ninfer":"--max-context", "llama":"-c",
                                              "qwengine":"--ctx"}[supported(p)]) + 1]), p["context"])
        return execution_plan(p, args)

    def test_default_arguments_unchanged(self):
        for p in (self.ninfer, self.llama, self.qwe):
            args = (p, {"backend":supported(p)}, self.resources, 1234, "fixture")
            self.assertEqual(desktop_launch(*args), launch(*args))

    def test_ninfer_cache_cap_respects_automatic_placement_and_long_context(self):
        for p in (self.ninfer, dict(self.ninfer, id="qwen4-atomic-ninfer", depth=1, spec="mtp")):
            plan = self.plan(p, dict(expertCacheMiB=2560))
            self.assertEqual((plan["context"], plan["expert_cache_mib"]), (204800, 2560))
            self.assertEqual(self.plan(p, dict(expertCacheMiB=1024))["expert_cache_mib"], 1024)
            self.assertEqual(self.plan(p, dict(expertCacheMiB=10240), commit_free_mib=33524)["expert_cache_mib"], 1024)
            self.assertEqual(self.plan(p, dict(context=8192))["context"], 8192)
            with self.assertRaisesRegex(ValueError, "Insufficient memory"):
                self.plan(p, dict(expertCacheMiB=1024), free=17000)

    def test_gguf_cpu_floor_and_guard(self):
        self.assertEqual(self.plan(self.llama, dict(cpuMoe=40))["cpu_layers"], 40)
        self.assertEqual(self.plan(self.llama, dict(cpuMoe=12))["cpu_layers"], 20)
        self.assertEqual(self.plan(self.llama, dict(cpuMoe=14, context=98304))["cpu_layers"], 14)
        with self.assertRaisesRegex(ValueError, "Free GPU"):
            self.plan(self.llama, dict(cpuMoe=40), free=20000)

    def test_context_limit_and_vision(self):
        self.assertEqual(self.plan(self.qwe, dict(context=32768))["context"], 32768)
        self.assertEqual(self.plan(dict(self.qwe, context=64768), dict(context=64512))["context"], 64512)
        vision = dict(self.qwe, id="qwen4-abliterated-vision", vision=True, context=204800)
        self.assertEqual(self.plan(vision, dict(context=204800))["context"], 204800)
        with self.assertRaisesRegex(ValueError, "Vision"):
            self.plan(vision, dict(context=65536))

    def test_reject_incompatible_inputs(self):
        bad = ((self.ninfer, dict(context=n)) for n in (False, 0, 7168, 8448, 205824, 16384.0, "8192"))
        for p, values in [*bad, (self.ninfer, {"path":"fake"}), (self.ninfer, dict(cpuMoe=20)),
                          (self.ninfer, dict(expertCacheMiB=1280)), (self.ninfer, dict(expertCacheMiB=10752)),
                          (self.qwe, dict(expertCacheMiB=2048)), (self.llama, dict(cpuMoe=11)),
                          (self.llama, dict(cpuMoe=41)), (self.llama, dict(expertCacheMiB=2048))]:
            with self.subTest(values=values), self.assertRaises(ValueError):
                desktop_profile(p, values)
        for line in ('{"id":"x","id":"y","tuning":{}}', '{"id":"x","tuning":null}',
                     '{"id":"x","tuning":{},"args":[]}', '{"id":"x","tuning":'):
            with self.assertRaises(ValueError):
                parse_selection(line)

    @unittest.skipUnless(sys.platform == "win32", "Windows desktop service")
    async def test_real_bridge_and_service(self):
        # Test the real lock, configure, ensure and reply path. Only the worker,
        # hardware probes and I/O operate on fixtures.
        with mock.patch.object(catalog, "ROOT", self.root):
            import desktop_bridge as bridge
            import service
        name = self.ninfer["id"]
        profiles = {name:self.ninfer, self.llama["id"]:self.llama}
        rt = service.Runtime(dict(profiles))
        api = mock.MagicMock()
        api.status = 200
        api.json = mock.AsyncMock(return_value={"data":[{"id":key} for key in profiles]})
        rt.client = mock.MagicMock()
        rt.client.get.return_value.__aenter__.return_value = api
        rt.client.close = mock.AsyncMock()
        process = mock.MagicMock()
        process.Popen.return_value.poll.return_value = None
        def metadata(p):
            return {"backend":supported(p)}
        self.enterContext(mock.patch.multiple(service,
            LOG=self.root, launch=launch, inspect_model=metadata, reserve_port=lambda:1234,
            win32api=mock.MagicMock(), win32job=mock.MagicMock(), job=mock.MagicMock(),
            subprocess=process, headroom=mock.Mock(side_effect=[self.resources, self.resources,
                dict(self.resources, free=17000), self.resources, self.resources])))
        rt.open = mock.AsyncMock()
        replies, snapshots = [], []
        def capture(**event):
            replies.append(event)
            snapshots.append(dict(rt.catalog[name]))
        choice = dict(context=131072, expertCacheMiB=2560)
        tuned = json.dumps(dict(id=name, tuning=choice))
        lines = [name, tuned, tuned, json.dumps(dict(id=name,tuning={"context":8448})),
                 json.dumps(dict(id=name, tuning={"context":8192})), tuned, name,
                 "x" * 1024 + name]
        with (mock.patch.object(service, "Runtime", return_value=rt),
              mock.patch.object(bridge, "desktop_profiles", return_value=profiles),
              mock.patch.object(bridge, "emit", side_effect=capture),
              mock.patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(("\n".join(lines)+"\n").encode())))):
            await bridge.run()
        self.assertEqual(len(replies), len(lines))
        self.assertNotIn("tuning", replies[0])
        self.assertEqual(replies[1]["tuning"], choice)
        self.assertEqual(replies[1]["expertCacheMiB"], 2560)
        self.assertEqual(replies[1]["context"], 131072)
        self.assertEqual(replies[2], replies[1])
        self.assertFalse(replies[3]["disconnected"])
        self.assertTrue(replies[4]["disconnected"])
        self.assertEqual(snapshots[4], snapshots[1])
        self.assertEqual(replies[5]["tuning"], choice)
        self.assertEqual(replies[6], replies[0])
        self.assertIn("error", replies[7])
        self.assertEqual(process.Popen.call_count, 4)
        self.assertEqual(rt.catalog[name], self.ninfer)
        self.assertEqual(self.ninfer["context"], 204800)


if __name__ == "__main__":
    unittest.main()
