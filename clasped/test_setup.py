"""Offline tests for selected-only installs. No production model paths or providers."""
import argparse
import contextlib
import copy
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import setup_runtime as setup

m = setup.models


class FixtureResponse(io.BytesIO):
    def __init__(self, data, start):
        super().__init__(data[start:])
        self.status = 206 if start else 200
        self.headers = {"Content-Length": str(len(data)-start),
                        "Content-Range": f"bytes {start}-{len(data)-1}/{len(data)}"}


class ModelSetup(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.directory = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.root = self.directory / "Private" / "CLASP-Runtime"
        self.root.mkdir(parents=True)
        self.lock = copy.deepcopy(m.manifest())
        self.contents = {}
        self.requests = []
        self.backends = []
        self.logs = self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        for groups in m.GROUPS.values():
            for group in groups:
                for name, pin in self.lock[group]["files"].items():
                    content = ("test " + group + " " + name).encode()
                    pin.update(size=len(content), sha256=hashlib.sha256(content).hexdigest())
                    self.contents[pin["sha256"]] = content
        for instance, attr, value in [(setup, 'R', self.root), (m, 'ROOT', self.root),
                                      (m, 'manifest', lambda:self.lock),
                                      (setup, 'dependencies', self.backends.append),
                                      (m, 'build_opener', lambda *args:self)]:
            self.stack.enter_context(mock.patch.object(instance, attr, value))
        self.urls = {url:self.contents[pin["sha256"]] for key in m.GROUPS for _,pin,url in self.entries(key)}

    def entries(self, key):
        return list(m.assets(self.lock, key, self.directory / "models" / key))

    def open(self, request, timeout):
        offset = int(request.get_header("Range", "bytes=0-")[6:-1])
        self.requests.append((request.full_url, offset))
        return FixtureResponse(self.urls[request.full_url], offset)

    def run_setup(self, key, command='install', yes=True):
        setup.install(argparse.Namespace(command=command, model=key, directory=self.directory / "models" / key,
                                         yes=yes, relocate=False))

    def test_explicit_approval(self):
        with self.assertRaises(ValueError):
            self.run_setup("atomic", yes=False)
        self.assertFalse(self.backends or self.requests or (self.root / '.configured').exists())

    def test_missing_local_file(self):
        with self.assertRaisesRegex(ValueError, "missing"):
            self.run_setup("heretic","register")
        self.assertFalse(self.backends or self.requests or (self.root / 'profiles.json').exists())

    def test_exact_families_and_reuse(self):
        for key in ("atomic","abliterated","heretic"):
            self.requests.clear()
            self.run_setup(key)
            self.assertEqual(self.requests, [(url,0) for _,_,url in self.entries(key)])
            self.assertTrue((self.root / '.configured').exists())
            config = self.root / 'profiles.json'
            registered = json.loads(config.read_text('utf8'))
            self.assertEqual(set(registered), {'qwen4-'+k for k in self.backends})
            registered['qwen4-'+key]['tuning'] = 'personal'
            config.write_text(json.dumps(registered), encoding='utf8')
            self.requests.clear()
            self.run_setup(key, "register")
            self.run_setup(key)
            self.assertEqual(self.requests, [])
            self.assertEqual(registered, json.loads(config.read_text('utf8')))
        events = [json.loads(line.split(' ',1)[1]) for line in self.logs.getvalue().splitlines()
                  if line.startswith("CLASP_PROGRESS ")]
        self.assertIn('verify',{e['phase'] for e in events})
        self.assertIn('download',{e['phase'] for e in events})
        self.assertEqual(events[-1], {'phase':'ready','file':'heretic'})

    def test_resume_and_tamper(self):
        model, pin, url = self.entries('atomic')[0]
        model.parent.mkdir(parents=True)
        part = m.partial(model,pin)
        part.write_bytes(self.urls[url][:5])
        self.run_setup('atomic')
        self.assertEqual(self.requests[0], (url,5))
        self.assertFalse(part.exists())
        self.assertEqual(model.read_bytes(), self.urls[url])
        original = (self.root / 'profiles.json').read_bytes()
        model.write_bytes(b'!'*pin['size'])
        with self.assertRaisesRegex(ValueError,'SHA-256'):
            self.run_setup('atomic','register')
        self.assertEqual((self.root / 'profiles.json').read_bytes(), original)
        self.assertEqual(model.read_bytes(), b'!'*pin['size'])

    def test_backend_failure(self):
        with mock.patch.object(setup,'dependencies',side_effect=RuntimeError('test error')):
            with self.assertRaisesRegex(RuntimeError,'test error'):
                self.run_setup('abliterated')
        self.assertFalse(self.requests or (self.root / 'profiles.json').exists() or (self.root / '.configured').exists())

    def test_preexisting_wrong_size(self):
        model, _, _ = self.entries('atomic')[0]
        model.parent.mkdir(parents=True)
        model.write_text("personal data",encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'wrong size'):
            self.run_setup('atomic')
        self.assertFalse(self.backends or self.requests)
        self.assertEqual(model.read_text('utf8'),"personal data")


if __name__ == "__main__":
    unittest.main()
