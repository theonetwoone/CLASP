#pragma once

#include <algorithm>
#include <cstddef>
#include <stdexcept>

namespace clasped_mrope {

// The language model sees one vector per merged 2x2 group. Only the rotary
// phase changes. Physical token, cache, convolution and indexer offsets stay
// untouched (including across partially filled groups on chunk boundaries).
constexpr int visionStart = 248053, imagePad = 248056, visionEnd = 248054;
constexpr int maxGrids = 1024;
struct Span {
    int first, end, base, columns, afterDelta;
};
struct Layout {
    int count;
    Span spans[maxGrids];
};
static_assert(sizeof(Layout) < 32768);

inline Layout make_layout(const int* tokens, int n, const int* premerge_hw, int count) {
    if (count < 0 || count > maxGrids || n < 0 || (count && (!tokens || !premerge_hw))) {
        throw std::invalid_argument("Clasped MRoPE: invalid grid count or input pointers.");
    }
    Layout layout{};
    if (count == 0) return layout;
    int delta = 0;
    for (int i = 0; i < n; ++i) {
        if (tokens[i] != imagePad) continue;
        const int idx = layout.count;
        if (idx >= count || i == 0 || tokens[i-1] != visionStart) {
            throw std::invalid_argument("Clasped MRoPE: unexpected image placeholder.");
        }
        const int h = premerge_hw[2 * idx], w = premerge_hw[2 * idx + 1];
        if (h <= 0 || w <= 0 || ((h | w) & 1)) {
            throw std::invalid_argument("Clasped MRoPE: grids must have positive even dimensions.");
        }
        const int rows = h/2, cols = w/2;
        const long long cells = static_cast<long long>(rows) * cols;
        if (cells >= n-i || tokens[i + cells] != visionEnd) {
            throw std::invalid_argument("Clasped MRoPE: image grid does not match prompt.");
        }
        const int end = i + static_cast<int>(cells);
        for (int j = i + 1; j < end; ++j) {
            if (tokens[j] != imagePad) throw std::invalid_argument("Clasped MRoPE: broken image span.");
        }
        const int base = i + delta;
        delta = base + (std::max)(rows, cols) - end;
        layout.spans[layout.count++] = {i, end, base, cols, delta};
        i = end;
    }
    if (layout.count != count) throw std::invalid_argument("Clasped MRoPE: missing image placeholders.");
    return layout;
}

#ifdef __CUDACC__
__host__ __device__ __forceinline__
#else
inline
#endif
int phase_position(const Layout& layout, int p, int pair) {
    const int count = layout.count;
    if (count == 0 || p < layout.spans[0].first) return p;
    const Span& last = layout.spans[count-1];
    if (p >= last.end) return p + last.afterDelta;
    // Last image that began at or before this physical position.
    int first = 0, end = count;
    while (first + 1 < end) {
        const int mid = (first + end) / 2;
        if (layout.spans[mid].first <= p) first = mid;
        else end = mid;
    }
    const Span& span = layout.spans[first];
    if (p >= span.end) return p + span.afterDelta;
    const int cell = p - span.first;
    // Exactly 32 NeoX pairs in Qwen4's 64 rotary dimensions. The
    // interleaved sections [11,11,10] mean axes T,H,W repeated, then T,H.
    const int row = cell / span.columns;
    const int col = cell - row * span.columns;
    return span.base + (pair % 3 == 1 ? row : pair % 3 == 2 ? col : 0);
}

} // namespace clasped_mrope

// C++ linkage. Called once per serialized request before enqueueing work.
// premerge_hw consists of count pairs in [patch_rows, patch_columns] order.
void clasp_set_visual_grid(const int* tokens, int n, const int* premerge_hw, int count);
