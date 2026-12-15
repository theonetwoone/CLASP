"""Single-image CPU encoder for CLASP's Qwen4 35B A3B Abliterated v3.

The local Transformers version predates this model. Geometry and numerics
follow NInfer's Qwen4 implementation, which shares qwen3_5/frontend/processor,
program/vision_control and execution/vision_cpu. No remote model code runs.
"""
import json
import math
import os
from pathlib import Path
import sys

if __name__ == "__main__":
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
        os.environ[key] = "8"

import numpy as np
from PIL import Image, ImageOps
from safetensors import safe_open
import torch
import torch.nn.functional as F

PATCH = 16
MERGE = 2
CELL = PATCH * MERGE
MAX_TOKENS = 1024
MAX_SOURCE_PIXELS = 32_000_000
HIDDEN, HEADS, OUT = 1152, 16, 2048
TOWER = {
    "model_type": "qwen4_moe_vision", "depth": 27, "hidden_size": HIDDEN,
    "hidden_act": "gelu_pytorch_tanh", "num_heads": HEADS, "intermediate_size": 4304,
    "in_channels": 3, "patch_size": PATCH, "temporal_patch_size": 2,
    "num_position_embeddings": 48 * 48, "out_hidden_size": OUT,
    "spatial_merge_size": MERGE, "deepstack_visual_indexes": [],
}


def canvas(width, height):
    """Fit uniformly into a patch-aligned canvas. Preserve thin lines and aspect."""
    if min(width, height) <= 0 or max(width, height) > 200 * min(width, height):
        raise ValueError("Invalid image dimensions or aspect ratio above 200")
    if width * height > MAX_SOURCE_PIXELS:
        raise ValueError("Image exceeds the decoded pixel limit")
    # Find the largest uniform scale under the token budget, keeping native
    # detail on already small images.
    limit = min(MAX_TOKENS, math.ceil(width / CELL))
    scale = max(
        min(1.0, c * CELL / width, (MAX_TOKENS // c) * CELL / height)
        for c in range(1, limit + 1)
    )
    w, h = max(1, round(width * scale)), max(1, round(height * scale))
    # Avoid gratuitous empty cells, even for an extreme panorama.
    return w, h, math.ceil(w / CELL) * CELL, math.ceil(h / CELL) * CELL


def prepare_image(filename):
    with Image.open(filename, formats=["PNG", "JPEG", "WEBP", "BMP", "GIF", "TIFF"]) as raw:
        if raw.width * raw.height > MAX_SOURCE_PIXELS:
            raise ValueError("Image exceeds the decoded pixel limit")
        image = ImageOps.exif_transpose(raw)
        w, h, width, height = canvas(*image.size)
        if "A" in image.getbands() or "transparency" in image.info:
            rgba = image.convert("RGBA")
            image = Image.new("RGB", image.size, "white")
            image.paste(rgba, mask=rgba.getchannel("A"))
        else:
            image = image.convert("RGB")
        if image.size != (w, h):
            image = image.resize((w, h), Image.Resampling.BICUBIC)
        # Replicate the edge so the input remains proportional, without
        # introducing large high-contrast borders at patch boundaries.
        top, left = (height - h) // 2, (width - w) // 2
        rgb = np.pad(np.asarray(image), ((top, height-h-top), (left, width-w-left), (0, 0)), mode="edge")
    pixels = torch.from_numpy(rgb).float().div_(127.5).sub_(1).bfloat16().float()
    gh, gw = height // PATCH, width // PATCH
    return pixels, dict(tokens=gh * gw // 4, width=width, height=height, grid_h=gh, grid_w=gw)


def patch_grid(gh, gw):
    """Order raw patches by merged token, then by row and column within it."""
    ids = torch.arange(gh * gw, device="cpu").reshape(gh // 2, 2, gw // 2, 2)
    ids = ids.transpose(1, 2).flatten()
    return ids // gw, ids % gw


def patch_input(pixels, y, x):
    # A still image provides both temporal planes. Flatten the same axes
    # as a stride-(2,16,16) Conv3d over RGB.
    h, w, _ = pixels.shape
    spatial = pixels.view(h // PATCH, PATCH, w // PATCH, PATCH, 3).permute(0, 2, 4, 1, 3)
    return spatial[y, x].unsqueeze(2).expand(-1, -1, 2, -1, -1).flatten(1)


def positions(table, gh, gw, y, x):
    # The learned 48x48 positions use bilinear interpolation at both endpoints.
    plane = table.T.reshape(1, -1, 48, 48)
    grid = F.interpolate(plane, size=(gh, gw), mode="bilinear", align_corners=True)
    absolute = grid[0].permute(1, 2, 0)[y, x]
    # Each 72-wide head rotates dimensions i and i+36, first rows then columns.
    freq = 10000.0 ** (-torch.arange(18, dtype=torch.float64, device="cpu") / 18)
    angle = (torch.stack((y, x), dim=1).unsqueeze(-1) * freq.float()).flatten(1)
    return absolute, angle.cos().unsqueeze(1), angle.sin().unsqueeze(1)


def rotate(t, cos, sin):
    first, second = t.chunk(2, dim=-1)
    return torch.cat((first * cos - second * sin, second * cos + first * sin), dim=-1)


def attention(qkv, cos, sin):
    q, k, v = qkv.view(-1, 3, HEADS, HIDDEN // HEADS).unbind(1)
    q = rotate(q, cos, sin).transpose(0, 1).unsqueeze(0)
    k = rotate(k, cos, sin).transpose(0, 1).unsqueeze(0)
    v = v.transpose(0, 1).unsqueeze(0)
    # Every query sees the entire image. Bound temporary storage even on
    # PyTorch builds without the fused CPU attention implementation.
    chunks = [F.scaled_dot_product_attention(part, k, v) for part in q.split(256, dim=2)]
    return torch.cat(chunks, dim=2)[0].transpose(0, 1).reshape(-1, HIDDEN)


def forward(source, pixels, info):
    def weight(name):
        # The file contains 10 GB of weights. Map only the named visual
        # tensors and promote operands to FP32 one operation at a time.
        tensor = source.get_tensor("model.visual." + name)
        if tensor.dtype != torch.bfloat16:
            raise ValueError(f"Expected BF16 visual weights for {name}")
        return tensor.float()

    def linear(t, name):
        return F.linear(t, weight(name + ".weight"), weight(name + ".bias"))

    def norm(t, name):
        return F.layer_norm(t, (HIDDEN,), weight(name + ".weight"), weight(name + ".bias"), 1e-6)

    gh, gw = info["grid_h"], info["grid_w"]
    y, x = patch_grid(gh, gw)
    absolute, cos, sin = positions(weight("pos_embed.weight"), gh, gw, y, x)
    hidden = F.linear(patch_input(pixels, y, x), weight("patch_embed.proj.weight").flatten(1),
                      weight("patch_embed.proj.bias")) + absolute
    del absolute
    for i in range(TOWER["depth"]):
        prefix = f"blocks.{i}."
        qkv = linear(norm(hidden, prefix + "norm1"), prefix + "attn.qkv")
        context = attention(qkv, cos, sin)
        del qkv
        hidden.add_(linear(context, prefix + "attn.proj"))
        del context
        expanded = linear(norm(hidden, prefix + "norm2"), prefix + "mlp.linear_fc1")
        expanded = F.gelu(expanded, approximate="tanh")
        hidden.add_(linear(expanded, prefix + "mlp.linear_fc2"))
        del expanded
    # Per-patch normalization precedes the 2x2 gather. The merger uses
    # exact GELU, unlike the approximate GELU inside each vision block.
    merged = norm(hidden, "merger.norm").view(-1, HIDDEN * 4)
    merged = F.gelu(linear(merged, "merger.linear_fc1"))
    return linear(merged, "merger.linear_fc2").bfloat16().contiguous()


@torch.inference_mode()
def encode(checkpoint_dir, input_image, out_file):
    if torch.get_num_threads() > 8:
        torch.set_num_threads(8)
    root = Path(checkpoint_dir)
    config = json.loads((root / "config.json").read_text(encoding="utf-8"))
    vision = config.get("vision_config", {})
    if any(vision.get(key) != value for key, value in TOWER.items()):
        raise ValueError("Expected Qwen4 35B A3B vision geometry")
    shard = root / "model-00001-of-00003.safetensors"
    destination = Path(out_file)
    if destination.resolve().is_relative_to(root.resolve()) or destination.resolve() == Path(input_image).resolve():
        raise ValueError("Output must be separate from the checkpoint and source image")
    pixels, info = prepare_image(input_image)
    with safe_open(str(shard), framework="pt", device="cpu") as source:
        if sum(k.startswith("model.visual.") for k in source.keys()) != 333:
            raise ValueError("Expected the complete Abliterated v3 vision tower in shard one")
        result = forward(source, pixels, info)
    if result.shape != (info["tokens"], OUT) or not torch.isfinite(result).all():
        raise ValueError("Vision output is incomplete or non-finite")
    # Opening exclusively prevents overwriting an earlier result or a link.
    with destination.open("xb") as stream:
        stream.write(result.view(torch.int16).numpy().astype("<i2", copy=False).tobytes())
    return info


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("usage: python -B encode.py <checkpoint_dir> <input_image> <out_file>")
    torch.set_num_threads(8)
    torch.set_num_interop_threads(1)
    print(json.dumps(encode(*sys.argv[1:]), separators=(",", ":")))
