# Clasped Vision on one RTX 4090

The first Clasped Vision build kept four of Qwen4’s 40 expert layers in system memory to leave room for a long conversation. Even a one-line question paid for that decision. In 0.4.0, a short request can keep all 40 layers on the GPU. The worker moves four back to system memory when the request needs more room for its attention cache.

## How long did 256 tokens take?

Same model, same JavaScript prompt, same PC. We changed how the worker used memory. Each row gives the median of four requests after a warm-up. The last column includes the wait for the first token.

| Development build | Streamed output | First token | Whole request |
| --- | ---: | ---: | ---: |
| Four expert layers always in system memory | 141.46 tok/s | 124 ms | 1.932 s |
| Attention cache in pinned system memory | 533.23 tok/s | 31 ms | 0.514 s |
| **Adaptive placement in 0.4.0** | **566.39 tok/s** | **31 ms** | **0.485 s** |

The 4.0× speedup compares our first and last **Clasped Vision development builds**. It says nothing about a speedup over CLASP 0.3.0 or upstream QWEngine. All 12 replies reached the 256-token cap and had the same output fingerprint. We measured generation speed here. We didn’t run the returned JavaScript or score its quality.

[Download the 12 measurements as CSV](clasped-0.4.0-runs.csv)

## Longer prompts and screenshots

These were separate checks on the adaptive worker. It had a 204,800-token window, shared between input, tools, images and output. The 566 tok/s test used only 43 input tokens. The worker switches to 36 GPU layers when the input, requested output allowance and a 512-token reserve together exceed 49,152 tokens.

| Task | Result |
| --- | --- |
| Retrieve short codes from a 7,215-token prompt | 3 of 3 requests passed. Median time to first text was 1.01 s. |
| Repeat at 36,652–36,655 input tokens | Both requests passed. First text arrived in 5.06 s and 5.08 s. |
| Retrieve three codes near the start, middle and end of 203,688 input tokens | All three correct in one request. 17 output tokens in 96.59 s total. |
| Read a 1,234 × 810 screenshot of the model picker | Identified both model names and the recommended one in 12.78 s, including CPU image encoding. |

Between retrieval requests we varied the calendar number in the coding prompt. The three resulting rates were 560.18, 476.79 and 535.76 tok/s.

A second image with the same dimensions and different colors produced the right new colors. We also sent both images together, then repeated the first. After the longest prompt, the worker answered a short text question and an image question correctly again. The picture tests used the checkpoint’s own vision encoder.

The retrieval test checks that distant pieces of information were still accessible. It can’t tell you how well the model will reason over a whole repository. An agent run also spends time reading files, running tools and checking the result.

## Test conditions

- Windows, RTX 4090, i9-13900KF, 64 GB system RAM. Before each load the GPU reported 21,417–21,739 MiB free and 6–8% utilization. These are starting readings.
- Qwen4 35B-A3B Abliterated v3 NVFP4, DFlash2, FP8 dense weights and K8V8 cache. One pass. The model was already loaded when timing began. Loading took 34.3, 29.1 and 28.9 seconds respectively.
- One user message through the local Clasped streaming endpoint, reasoning off, temperature 0, top_p 1, top_k 20, both penalties 0 and a 256-token output limit. These settings make the comparison repeatable. They aren’t a recommendation for creative work.

> Write a JavaScript function with tests for merging overlapping date intervals for calendar 0. Return code only.

We used the completion count reported by the worker. The streamed rate divides that count minus one by the seconds from the first to the last output event. Events can contain multiple tokens. In the CSV, `ttft` and `elapsed` are seconds from submission to first output and stream completion. `wall_rate` divides the full token count by elapsed seconds. The `payload` and `generated` fields are the first 16 hex characters of SHA-256 over the normalized request and the pair of reasoning and response strings, respectively, serialized with Python’s `json.dumps(..., ensure_ascii=False, sort_keys=True)`.

To compare on your own hardware, use the [standalone controller](../clasped/README.md), choose **Abliterated v3 · Clasped Vision**, and open **API access** for the session endpoint. Send the prompt once to warm up, then time four repeats with the same settings. Only the adaptive worker ships as Clasped Vision in 0.4.0.
