// Preserve the exact pinned kernels and their native HF frequency table.
// The macro is scoped to these two per-frequency calls in the included kernel.
#include "vision_rotary.cuh"
#define qsa_rope_sincos clasp_phase
#include "kernels/qsa/kv_append.cu"
#undef qsa_rope_sincos

void clasp_upload_kv_append(const clasped_mrope::Layout& layout) { upload_layout(layout); }
