# Abliterated v3 image encoder

Run in this directory with the existing Python 3.12 interpreter. Use a new output filename outside the checkpoint directory.

```powershell
python -B encode.py ..\..\CLASP-Runtime\models\abliterated input.png image.bf16
python -B test_encode.py
```

The CLI emits a single JSON record on standard output. The file is a row-major little-endian BF16 array shaped `[tokens, 2048]`, with exactly `tokens * 4096` bytes. The UTF-8 metadata reports the aligned canvas dimensions and the raw patch grid. The decoder takes one image placeholder per merged token in row-major order. Its spatial grid is `grid_h / 2` by `grid_w / 2`. Decoder-side position IDs, embedding replacement, and cache identity are separate responsibilities.

The CLI runs on up to eight CPU threads. It uses PyTorch 2.7.1, safetensors 0.4.5, Pillow 11.3.0, and NumPy 1.26.4 as installed locally. It reads all 333 BF16 visual tensors directly from the first Abliterated v3 shard. Their combined SHA-256, concatenating raw storage in ascending full tensor name order, was `47f867f2a556848a53dac895e3cb0ca065992c02367a0f52393f63b064d652de`. The loader checks model geometry, count, and dtype. The digest is an audit result.

The static image is EXIF oriented and proportionally fitted within 1,024 merged cells. Edge replication fills less than one cell per dimension. Width and height describe the resulting canvas. Each image supplies both temporal planes. The encoder uses the [Qwen4 vision implementation in NInfer](https://github.com/iamwavecut/ninfer-all/tree/5626d66a8c50b62eefc666c8281dfd193728f161/src/models/qwen3_5) as a local reference for patch order, learned absolute positions, rotary geometry, attention and the merger. The proportional padding choice differs from a resize that directly rounds both sides to multiples of 32.

The test compares a 96×64 fixture with a second implementation using a Conv3d patch projection, raster-order attention, direct bilinear lookup and a final 2×2 gather. The measured minimum token cosine was 0.999999995 and the relative L2 error was 0.00006354 after BF16 conversion. A separate 1024×1024 CPU test produced 1,024 rows in 9.72 seconds after Python startup and peaked at 1,597 MiB working set. These checks cover encoding. Decoder behavior needs its own end-to-end image tests.
