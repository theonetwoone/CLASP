#pragma once
#include "core/device.h"
#include "kernels/qsa/qsa_common.cuh"
#include "vision_grid.h"

// The stock build links independent CUDA translation units (no -rdc).
// Give each module its own constant symbol so CUDA graph node parameters,
// captured pointers, the original launch ABI and device allocations are stable.
namespace {
__device__ __constant__ clasped_mrope::Layout clasp_grid;
__device__ __forceinline__ void clasp_phase(int p, int frequency, float* s, float* c) {
    const int phase = clasped_mrope::phase_position(clasp_grid, p, frequency);
    qwengine::kernels::qsa_rope_sincos(phase, frequency, s, c);
}
void upload_layout(const clasped_mrope::Layout& layout) {
    const auto bytes = offsetof(clasped_mrope::Layout, spans)
        + layout.count * sizeof(clasped_mrope::Span);
    CUDA_CHECK(cudaMemcpyToSymbol(clasp_grid, &layout, bytes));
}
}
