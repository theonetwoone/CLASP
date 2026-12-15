"""CPU-only geometry and numerical checks. Run with python -B test_encode.py."""
import os
os.environ["CUDA_VISIBLE_DEVICES"] = ""
for name in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
    os.environ[name] = "8"

import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import numpy as np
from PIL import Image
import torch
import torch.nn.functional as F
from safetensors import safe_open
import encode

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("CLASP_TEST_QWEN4", "../../CLASP-Runtime/models/abliterated"))
torch.set_num_threads(8)
torch.set_num_interop_threads(1)


def fixture():
    return Image.frombytes("RGB", (96, 64), bytes(
        v for y in range(64) for x in range(96)
        for v in (x * 2, y * 3, ((x // 16 + y // 16) % 2) * 255)
    ))


def reference(img):
    """Independent small-grid oracle with raster positions and explicit attention.

    The encoder packs before the first block. The oracle keeps a conventional
    raster until the final gather, and never uses its packing or RoPE helpers.
    """
    with safe_open(str(ROOT / "model-00001-of-00003.safetensors"), "pt", device="cpu") as src:
        def wt(name):
            return src.get_tensor("model.visual." + name).float()

        def pair(name):
            return wt(name + ".weight"), wt(name + ".bias")

        def norm(t, name):
            return F.layer_norm(t, (1152,), *pair(name), eps=1e-6)

        p = torch.tensor(np.asarray(img)).float().permute(2, 0, 1)
        p = (p / 127.5 - 1).bfloat16().float().unsqueeze(1).repeat(1, 2, 1, 1)
        h = F.conv3d(p[None], *pair("patch_embed.proj"), stride=(2, 16, 16))
        h = h[0, :, 0].flatten(1).T
        table = wt("pos_embed.weight").view(48, 48, 1152)
        pos = []
        angles = []
        for row in range(4):
            for col in range(6):
                y, x = row * 47 / 3, col * 47 / 5
                v, u = y - int(y), x - int(x)
                pos.append(sum(table[min(47, int(y)+dy), min(47, int(x)+dx)]
                               * (v if dy else 1-v) * (u if dx else 1-u)
                               for dy in (0, 1) for dx in (0, 1)))
                angles.append([coord / (10000 ** (i / 18)) for coord in (row, col) for i in range(18)])
        h = h + torch.stack(pos)
        angle = torch.tensor(angles).repeat(1, 2)[None]

        def spin(t):
            other = torch.cat((-t[..., 36:], t[..., :36]), dim=-1)
            return t * torch.cos(angle) + other * torch.sin(angle)

        for i in range(27):
            name = f"blocks.{i}."
            qkv = F.linear(norm(h, name + "norm1"), *pair(name + "attn.qkv"))
            q, k, v = qkv.reshape(24, 3, 16, 72).permute(1, 2, 0, 3)
            scores = torch.bmm(spin(q), spin(k).transpose(1, 2)) / math.sqrt(72)
            context = torch.bmm(scores.softmax(-1), v).transpose(0, 1).reshape(24, 1152)
            h = h + F.linear(context, *pair(name + "attn.proj"))
            up = F.linear(norm(h, name + "norm2"), *pair(name + "mlp.linear_fc1"))
            h = h + F.linear(F.gelu(up, approximate="tanh"), *pair(name + "mlp.linear_fc2"))

        raster = norm(h, "merger.norm").view(4, 6, 1152)
        merged = torch.stack([raster[y:y+2, x:x+2].flatten()
                              for y in range(0, 4, 2) for x in range(0, 6, 2)])
        up = F.linear(merged, *pair("merger.linear_fc1"))
        return F.linear(F.gelu(up), *pair("merger.linear_fc2")).bfloat16().float()


class Checks(unittest.TestCase):
    def test_sizes(self):
        for width, height in ((4096, 4096), (1, 1), (12, 2400), (904, 2316), (1920, 1080), (381, 512)):
            w, h, cw, ch = encode.canvas(width, height)
            self.assertLessEqual(cw * ch, 1024 * 1024)
            self.assertEqual((cw % 32, ch % 32), (0, 0))
            self.assertTrue(0 <= cw-w < 32 and 0 <= ch-h < 32)
            self.assertLessEqual(abs(w * height - h * width), max(width, height))
        self.assertEqual(encode.canvas(1024, 1024), (1024, 1024, 1024, 1024))
        for bad in ((-1, 10), (2000, 3), (12000, 12000)):
            with self.assertRaises(ValueError):
                encode.canvas(*bad)

    def test_grid(self):
        for gh, gw in ((4, 6), (6, 4), (2, 2), (64, 64)):
            y, x = encode.patch_grid(gh, gw)
            actual = list(zip(y.tolist(), x.tolist()))
            expected = [(a+dy, b+dx) for a in range(0, gh, 2) for b in range(0, gw, 2)
                        for dy in (0, 1) for dx in (0, 1)]
            self.assertEqual(actual, expected)
            learned = torch.arange(2304).float().view(-1, 1)
            absolute, cos, sin = encode.positions(learned, gh, gw, y, x)
            torch.testing.assert_close(absolute.flatten(), (y * 48 / (gh-1) + x / (gw-1)) * 47,
                                       rtol=2e-6, atol=1e-5)
            torch.testing.assert_close(cos[:, 0, 0], y.float().cos())
            torch.testing.assert_close(sin[:, 0, 18], x.float().sin())

    def test_cli_and_full_forward(self):
        with tempfile.TemporaryDirectory(dir=HERE) as folder:
            src = Path(folder) / "grid.png"
            out = Path(folder) / "tokens.bin"
            image = fixture()
            image.save(src)
            stdout = subprocess.check_output(
                [sys.executable, "-B", str(HERE / "encode.py"), str(ROOT), str(src), str(out)], text=True)
            self.assertEqual(len(stdout.splitlines()), 1)
            self.assertEqual(json.loads(stdout), dict(tokens=6, width=96, height=64, grid_h=4, grid_w=6))
            self.assertEqual(out.stat().st_size, 6 * 2048 * 2)
            result = torch.from_numpy(np.fromfile(out, dtype="<i2")).view(torch.bfloat16).float().view(6, 2048)
            expected = reference(image)
            cosine = F.cosine_similarity(result.double(), expected.double()).min().item()
            error = (torch.linalg.vector_norm(result-expected) / torch.linalg.vector_norm(expected)).item()
            print(f"Small-grid reference minimum cosine {cosine:.9f}, relative L2 {error:.8f}")
            self.assertGreater(cosine, 0.99999)
            self.assertLess(error, 0.003)
            self.assertFalse(torch.cuda.is_initialized())


if __name__ == "__main__":
    unittest.main()
