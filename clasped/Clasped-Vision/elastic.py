"""Switch NVFP4 placement only between requests. Never clip prompt or generation budget."""
import hashlib
def change(t,old,new):
    if t.count(old)!=1:raise RuntimeError('Unexpected source '+old)
    return t.replace(old,new)
def progress_source(out,q):
    # The worker may hold back all content while constructing a tool call.
    # Measure committed tokens at the engine event, independently of text deltas.
    src=(q/'src/serve/openai_chat_http.cpp').read_text(encoding='utf8')
    http=change(src, '.live_timings    = request.stream && request.timings_per_token,',
                '.live_timings    = request.stream && (request.timings_per_token || request.return_progress),')
    http=change(http, '                    StreamSink output;', '''                    StreamSink output;
                    std::uint32_t input = 0, cached = 0;
                    std::uint64_t next_sample_ns = 0;''')
    http=change(http, '                        encoder->note_start(start);', '''                        encoder->note_start(start);
                        input = start.prompt.prompt_tokens;
                        cached = start.reused_prompt_tokens;''')
    http=change(http,'                    if (timings_per_token) {',
                     '                    if (timings_per_token || return_progress) {')
    http=change(http,'                            encoder->note_timing(timing);',r'''                            if (timings_per_token) encoder->note_timing(timing);
                            // Clasped: this is metadata. Never emit model text or a partial tool call.
                            const auto ns = timing.generation_elapsed_ns;
                            const auto n = timing.generated_tokens;
                            if (!return_progress || timings_per_token || n == 0 || ns < next_sample_ns) return;
                            next_sample_ns = ns + 325000000ULL;
                            const double rate = (ns && n >= 8) ? double(n - 1) * 1e9 / double(ns) : 0.;
                            render_and_write(transport, [&] {
                                return std::string("data: {\"choices\":[],\"timings\":{\"prompt_n\":") +
                                    std::to_string(input - cached) + ",\"cache_n\":" + std::to_string(cached) +
                                    ",\"predicted_n\":" + std::to_string(n) +
                                    ",\"predicted_ms\":" + std::to_string(double(ns)/1e6) +
                                    ",\"predicted_per_second\":" + std::to_string(rate) + "}}\n\n";
                            });''')
    (out/'progress_http.cpp').write_text('// Modified for Clasped: bounded timing observations during buffered output.\n'+http,encoding='utf8')

def apply(out,q):
    progress_source(out,q)
    f=q/'src/model/state.cpp'
    if hashlib.sha256(f.read_bytes()).hexdigest()!='2d298a70a95fdad13e535ab1a910f0bd5c901fd0b1a6dba6372ec4fb084d53f9':raise ValueError('State source changed')
    state=f.read_text(encoding='utf8')
    # Reserve one contiguous region at the end of the layout. Persistent
    # state, indexer blocks and snapshot rings are outside this region.
    line='    l.kv[std::size_t(i)] = off;      off = align_up(off + l.kv_bytes);'
    state=change(state,line,'')
    state=change(state,'  l.total = off;', '  for(int i=0;i<l.num_qsa;++i){\n'+line+'\n  }\n  l.total = off;')
    state=change(state,'  return regions;', '''  std::sort(regions.begin(),regions.end(),[](auto& a,auto& b){return a.offset<b.offset;});
  return regions;''')
    state=change(state,'ModelState::ModelState(','''unsigned char* clasp_tail = nullptr;
std::size_t clasp_tail_bytes = 0;
int clasp_caches=0;
ModelState::ModelState(''')
    state=change(state,'    buffer_ = DeviceBuffer(l.total);','''    if (l.num_qsa!=10 || l.loop_passes!=1 || capacity_!=204800 || !options.has_dflash)
      throw std::invalid_argument("Clasped requires one 204800-token DFlash2 state");
    // Up to 208 MiB beyond the long-context cache. No allocation during switching.
    buffer_ = DeviceBuffer(l.total+(208ull<<20));''')
    state=change(state,'  auto* base = base_;','''  if(memory) throw std::invalid_argument("Clasped requires owned GPU state");
  clasp_tail=base_+l.kv[0];
  clasp_tail_bytes=buffer_.bytes-l.kv[0];
  clasp_caches=l.num_qsa;
  auto* base = base_;''')
    state=change(state, '    if (r.offset > at) CUDA_CHECK', '''    if(base_+r.offset >= clasp_tail){
      if(base_+at<clasp_tail) CUDA_CHECK(cudaMemsetAsync(base_+at,0,clasp_tail-(base_+at),stream));
      at=bytes_;
      break; // entire position-only suffix is overwritten before read
    }
    if (r.offset > at) CUDA_CHECK''')
    (out/'state.cpp').write_text("// Modified for Clasped Vision: dynamic state layout and elastic KV placement.\n"+state,encoding='utf8')
    f=out/'weights.cpp'
    s=f.read_text(encoding='utf8')
    s=change(s,'namespace qwengine::model {','''#include "model/state.h"
namespace qwengine::model {
static std::uint8_t *clasp_host=nullptr,*clasp_alias=nullptr;
extern unsigned char* clasp_tail;
extern std::size_t clasp_tail_bytes;
extern int clasp_caches;''')
    s=change(s,'                w.layers_[std::size_t(l)].experts = bind_experts(alias);','''                if(l==kLocal) {
                    clasp_host=reinterpret_cast<std::uint8_t*>(w.embed_.data())+off;
                    clasp_alias=alias;
                }
                w.layers_[std::size_t(l)].experts = bind_experts(alias);''')
    s=change(s,'}  // namespace qwengine::model',r'''
// Exactly one engine, one model, one active sequence in this private worker.
// All views and byte ranges are derived from the native layer layout.
// Split the same fixed arena at intermediate lengths. Leave at least 512
// positions beyond the validated request except at the full native capacity.
void clasp_place(ModelWeights& w,ModelState& st,int resident,cudaStream_t stream) {
    constexpr std::size_t layer=ExpertLayerBytes::kTotal;
    if(resident<0 || resident>4) throw std::logic_error("Invalid resident expert count");
    const int cap=resident ? 49152+(4-resident)*36864 : st.capacity();
    const auto stride=kernels::qsa_kv_layer_bytes(st.kv_format(),cap);
    const auto offset=std::size_t(clasp_caches)*stride;
    if(!clasp_tail||!clasp_alias||!clasp_host||clasp_caches!=10||stride%256||
       offset+resident*layer>clasp_tail_bytes) throw std::logic_error("Invalid Clasped KV layout");
    auto* experts=clasp_tail+offset;
    if(resident){
        CUDA_CHECK(cudaMemcpyAsync(experts,clasp_host,resident*layer,cudaMemcpyHostToDevice,stream));
        CUDA_CHECK(cudaStreamSynchronize(stream));
    }
    for(int i=0;i<clasp_caches;i++)
        const_cast<QsaLayerState&>(st.qsa(i)).kv=kernels::qsa_kv_cache_view(st.kv_format(),clasp_tail+stride*i,cap);
    for(int i=0;i<4;i++)
        const_cast<LayerWeights&>(w.layer(36+i)).experts=bind_experts((i<resident?experts:clasp_alias)+layer*i);
    spdlog::info("CLASP active device layers={} mapped={} KV={} maximum={}",36+resident,4-resident,cap,st.capacity());
}
}  // namespace qwengine::model''')
    f.write_text(s,encoding='utf8')
    f=out/'engine.cpp'
    s=f.read_text(encoding='utf8')
    s=change(s,'namespace qwengine {\n','''namespace qwengine::model { void clasp_place(ModelWeights&,ModelState&,int,cudaStream_t); }
namespace qwengine {
''')
    s=change(s,'    std::unique_ptr<model::StepRunner> runner_;','''    std::unique_ptr<model::StepRunner> runner_;
    int clasp_resident_ = 0;''')
    s=change(s,'    runner_->set_sampling(sampling);','''    // Reserve room for speculative lookahead and control tokens. The full
    // request has already been tokenized and the output limit validated.
    const auto needed=std::uint64_t(n)+std::uint64_t(effective)+512;
    int resident=4;
    while(resident>0 && needed>49152ull+(4-resident)*36864ull) --resident;
    if(resident!=clasp_resident_){
        if(cudaStreamSynchronize(rt_->stream())!=cudaSuccess)throw std::runtime_error("Clasped stream did not drain");
        runner_->reset_graphs();
        sessions_->clear();
        seq_.clear();
        model::clasp_place(rt_->mutable_weights(),rt_->state(),resident,rt_->stream());
        clasp_resident_=resident;
    }
    runner_->set_sampling(sampling);''')
    f.write_text(s,encoding='utf8')
