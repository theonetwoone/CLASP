"""Patch a fresh, private copy of the Clasped Lab mapped worker. No live edits."""
from hashlib import sha256
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]
_LAB = _ROOT / 'Clasped-Lab/offload/local'
_QWE = _ROOT / 'CLASP-Runtime/engines/qwengine'
_ENGINE = 'cc91d5968a5b1c71a659ff86b25648a73ba8bdf648af6dc8862fd1fbeef03a18'
_RUNTIME = '7367eb3663707e69abb6a3475c36a169a59f87ab59c6e7014b8a5673856b9abc'
_FRONTEND = 'ec50227d7a9c7c9bf57cb0555f6c5b1a2788e012404187de81761f393f7832b7'

# Defined on the same device worker by the mRoPE translation unit.
_CPP = r'''
#include <bit>
#include <cstdint>
#include <fstream>
#include <cstring>
#include "text/byte_span.h"

void clasp_set_visual_grid(const int* tokens, int n, const int* premerge_hw, int count);

namespace clasp_vision {
static_assert(std::endian::native == std::endian::little && sizeof(float) == 4);
static_assert(qwengine::dims::kHidden == 2048 && qwengine::dims::kStreams == 4);
constexpr int start_id = 248053, end_id = 248054, patch_id = 248056;
constexpr int width = 2048, streams = 4;
constexpr std::string_view start_text = "<|vision_start|>", patch_text = "<|image_pad|>",
                           end_text = "<|vision_end|>";

static std::filesystem::path input_path() {
    const auto* path = _wgetenv(L"CLASP_VISION_INPUT");
    return (path && *path) ? std::filesystem::path(path) : std::filesystem::path();
}
static bool present(const std::filesystem::path& path) {
    return !path.empty() && std::filesystem::is_regular_file(path);
}

// Stock Jinja marks user, tool, and quoted content as literal bytes. Only open a hole
// around a complete run of visual sentinels in the controller's serialized request.
// Every other protected span remains intact, including adjacent control strings.
static std::vector<qwengine::text::ByteSpan> literal_regions(
    std::string_view text, const std::vector<qwengine::text::ByteSpan>& spans) {
    if (text.find(start_text) == std::string_view::npos || !present(input_path())) return spans;
    std::vector<qwengine::text::ByteSpan> kept;
    for (const auto& region : spans) {
        auto cursor = region.begin;
        const auto limit = region.end;
        const auto block = text.substr(0, limit);
        for (auto begin = block.find(start_text, cursor); begin != std::string_view::npos;
             begin = block.find(start_text, cursor)) {
            auto pos = begin + start_text.size();
            if (!block.substr(pos).starts_with(patch_text))
                throw std::invalid_argument("Clasped vision needs contiguous image pads");
            while (block.substr(pos).starts_with(patch_text)) pos += patch_text.size();
            if (!block.substr(pos).starts_with(end_text))
                throw std::invalid_argument("Clasped vision needs a matching end marker");
            if (cursor < begin) kept.push_back({cursor, begin});
            cursor = pos + end_text.size();
        }
        if (cursor < limit) kept.push_back({cursor, limit});
    }
    return kept;
}

struct Image {
    int begin, end; // absolute token positions, excluding sentinels
    std::vector<std::uint16_t> bf16;
};
static thread_local const std::vector<Image>* active = nullptr;

static void read_exact(std::ifstream& in, void* dest, std::size_t bytes) {
    if (!in.read(static_cast<char*>(dest), static_cast<std::streamsize>(bytes)))
        throw std::invalid_argument("Truncated Clasped vision input");
}

struct Request {
    std::vector<std::int32_t>& sequence;
    std::vector<Image> images;
    std::vector<int> hw;
    bool visual = false;

    explicit Request(std::vector<std::int32_t>& seq) : sequence(seq) {}
    Request(const Request&) = delete;
    ~Request() {
        active = nullptr;
        // No snapshots are taken during visual work. Also clear token history on
        // early returns, cancellation, validation errors and device failures.
        if (visual) sequence.clear();
    }
    void prepare(const std::vector<std::int32_t>& tokens, qwengine::engine::SessionStore& sessions) {
        const auto path = input_path();
        const int n = static_cast<int>(tokens.size());
        const bool available = present(path);
        visual = available || std::any_of(tokens.begin(), tokens.end(), [](int id) {
            return id == start_id || id == patch_id || id == end_id;
        });
        if (!visual) {
            clasp_set_visual_grid(tokens.data(), n, nullptr, 0);
            return;
        }
        sequence.clear();
        sessions.clear();
        if (!available) throw std::invalid_argument("Missing authorized Clasped vision input");
        for (int i = 0; i < n; ++i) {
            if (tokens[i] == end_id || tokens[i] == patch_id)
                throw std::invalid_argument("Unexpected Clasped vision token");
            if (tokens[i] != start_id) continue;
            const int begin = ++i;
            while (i < n && tokens[i] == patch_id) ++i;
            if (begin == i || i == n || tokens[i] != end_id)
                throw std::invalid_argument("Malformed Clasped vision span");
            images.push_back({begin, i, {}});
        }
        std::ifstream in(path, std::ios::binary);
        char magic[4];
        std::uint32_t count;
        read_exact(in, magic, sizeof(magic));
        read_exact(in, &count, sizeof(count));
        if (std::memcmp(magic, "CV01", 4) != 0 || !count || count != images.size())
            throw std::invalid_argument("Clasped vision header or image count mismatch");
        for (auto& image : images) {
            std::uint32_t info[3];
            read_exact(in, info, sizeof(info));
            const auto h = info[0], w = info[1], rows = info[2];
            if (!h || !w || (h & 1u) || (w & 1u) ||
                std::uint64_t(h / 2) * (w / 2) != rows ||
                rows != static_cast<std::uint32_t>(image.end - image.begin))
                throw std::invalid_argument("Clasped vision grid or row count mismatch");
            hw.push_back(static_cast<int>(h));
            hw.push_back(static_cast<int>(w));
            image.bf16.resize(std::size_t(rows) * width);
            read_exact(in, image.bf16.data(), image.bf16.size() * sizeof(std::uint16_t));
            for (auto v : image.bf16) if ((v & 0x7f80u) == 0x7f80u)
                throw std::invalid_argument("Non-finite Clasped vision embedding");
        }
        if (in.peek() != std::char_traits<char>::eof() || in.bad())
            throw std::invalid_argument("Unexpected bytes after Clasped vision input");
        clasp_set_visual_grid(tokens.data(), n, hw.data(), static_cast<int>(count));
        active = &images;
    }
};

// The plain embedding gather replicates each hidden vector across four FP32 streams.
// Copy only the overlap of each image with this prefill tile. Leave input IDs and
// physical positions untouched for PLE, causal indexing and DFlash history.
void copy_rows(float* x, int p0, int length, cudaStream_t stream) {
    if (!active) return;
    for (const Image& image : *active) {
        if (image.begin >= p0 + length) break;
        const int first = std::max(p0, image.begin), last = std::min(p0 + length, image.end);
        if (first >= last) continue;
        std::vector<std::uint32_t> expanded(std::size_t(last - first) * width * streams);
        for (int pos = first; pos < last; ++pos) {
            auto* dst = expanded.data() + std::size_t(pos - first) * width * streams;
            const auto* src = image.bf16.data() + std::size_t(pos - image.begin) * width;
            for (int j = 0; j < width; ++j) dst[j] = std::uint32_t(src[j]) << 16;
            for (int s = 1; s < streams; ++s) std::memcpy(dst + s*width, dst, width*sizeof(float));
        }
        auto rc = cudaMemcpyAsync(x + std::size_t(first - p0)*width*streams, expanded.data(),
                                  expanded.size()*sizeof(float), cudaMemcpyHostToDevice, stream);
        if (rc == cudaSuccess) rc = cudaStreamSynchronize(stream);
        if (rc != cudaSuccess) throw std::runtime_error("Clasped vision transfer failed");
    }
}
} // namespace clasp_vision
'''

def _read(path, digest):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError(f'Unexpected revision of {path.name}. Start from fresh Lab offload sources.')
    return raw.decode('utf8').replace('\r\n','\n')

def _replace(source, original, replacement, count=1):
    if source.count(original) != count:
        raise ValueError(f'Expected {count} occurrences of {original!r}')
    return source.replace(original,replacement)

def apply(out):
    """Call after copying engine.cpp and runtime.cpp, before compiling the two objects."""
    out = Path(out).resolve(strict=True)
    for name in ('runtime.cpp','engine.cpp'):
        f = out / name
        if f.resolve().parent != out or f.samefile(_LAB/name) or f.stat().st_nlink != 1:
            raise ValueError('Expected independent copies of Lab sources')
    runtime = _read(out/'runtime.cpp', _RUNTIME)
    engine = _read(out/'engine.cpp', _ENGINE)
    frontend = _read(_QWE/'src/text/frontend.cpp', _FRONTEND)
    frontend = _replace(frontend, 'EncodeOptions{.max_tokens = max_tokens}, rendered.literal_spans);',
                        'EncodeOptions{.max_tokens = max_tokens},\n'
                        '            clasp_vision::literal_regions(rendered.text, rendered.literal_spans));')
    # Include the single patched frontend translation unit in engine.obj. The original
    # frontend.obj in the static qwengine_text archive therefore need not be extracted.
    engine = _replace(engine, 'namespace qwengine {\nnamespace {', _CPP+'\nnamespace qwengine {\nnamespace {')
    engine += '\n// Clasped image-aware tokenization for both count and prepare.\n'+frontend
    engine = _replace(engine, '    // Session reuse.',
                       '    clasp_vision::Request visual_request(seq_);\n'
                       '    visual_request.prepare(prompt, *sessions_);\n'
                       '    // Session reuse.')
    engine = _replace(engine, 'if (rq.prompt.allow_prefix_reuse &&',
                       'if (!visual_request.visual && rq.prompt.allow_prefix_reuse &&')
    engine = _replace(engine, 'sessions_->take(*rt_);',
                       'if (!visual_request.visual) sessions_->take(*rt_);',3)
    runtime = _replace(runtime,'namespace qwengine::model {\nnamespace {',
                         'namespace clasp_vision { void copy_rows(float*, int, int, cudaStream_t); }\n'
                         'namespace qwengine::model {\nnamespace {')
    runtime = _replace(runtime,'    forward_->embed(io, stream_);',
                         '    forward_->embed(io, stream_);\n'
                         '    clasp_vision::copy_rows(w.X, p0, T, stream_);')
    for name,code in [('engine.cpp',engine),('runtime.cpp',runtime)]:
        (out/name).write_text(code,encoding='utf8',newline='\n')
