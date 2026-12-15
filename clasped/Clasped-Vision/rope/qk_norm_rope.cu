// Preserve the exact pinned kernels and their native HF frequency table.
// The macro is scoped to these two per-frequency calls in the included kernel.
#include "vision_rotary.cuh"
#define qsa_rope_sincos clasp_phase
#include "kernels/qsa/qk_norm_rope.cu"
#undef qsa_rope_sincos


void clasp_upload_kv_append(const clasped_mrope::Layout&);
void clasp_upload_indexer(const clasped_mrope::Layout&);

void clasp_set_visual_grid(const int* tokens, int n, const int* premerge_hw, int count) {
    const auto layout = clasped_mrope::make_layout(tokens, n, premerge_hw, count);
    upload_layout(layout);
    clasp_upload_kv_append(layout);
    clasp_upload_indexer(layout);
    // Small host-to-constant copies may stage asynchronously. Require them
    // visible before replay on the engine's non-blocking streams.
    CUDA_CHECK(cudaStreamSynchronize(nullptr));
}
