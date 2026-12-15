#include "vision_grid.h"
#include <array>
#include <cassert>
#include <iostream>
#include <random>
#include <vector>

using namespace clasped_mrope;

int main() {
    std::mt19937 rng(24951);
    std::uint64_t comparisons = 0;
    for (int trial = 0; trial < 240; ++trial) {
        std::vector<std::array<int,3>> positions;
        std::vector<int> tokens, grids;
        int pos = 0;
        auto put = [&](int id) {
            positions.push_back({pos,pos,pos});
            tokens.push_back(id);
            ++pos;
        };
        const int images = trial < 2 ? trial : trial == 2 ? maxGrids : rng()%10;
        if (trial == 3) for (int i=0; i<65530; ++i) put(102);
        for (int im=0; im<images; ++im) {
            for (int i=rng()%89; i>0; --i) put(375);
            int nh = trial == 2 ? 1 : 1 + rng()%32;
            int nw = trial == 2 ? 1 : 1 + rng()%32;
            grids.push_back(nh*2);
            grids.push_back(nw*2);
            put(visionStart);
            for (int h=0; h<nh; ++h) for (int w=0; w<nw; ++w) {
                positions.push_back({pos,pos+h,pos+w});
                tokens.push_back(imagePad);
            }
            pos += (std::max)(nh,nw);
            put(visionEnd);
        }
        const int length = static_cast<int>(tokens.size());
        const auto m = make_layout(tokens.data(), length, grids.data(), images);
        // Beyond the grid covers lookahead and decode, including keys
        // indexed by a block start in an earlier prefill chunk.
        for (int i=0;i<111;++i) put(556);
        for (int i=0; i<static_cast<int>(tokens.size()); ++i) {
            for (int f=0;f<32;++f) {
                int axis = 0;
                for (int k=1; k<33; k+=3) if (f==k) axis=1;
                for (int k=2; k<30; k+=3) if (f==k) axis=2;
                assert(phase_position(m,i,f)==positions[i][axis]);
                ++comparisons;
            }
        }
    }
    const int good[] = {visionStart,imagePad,imagePad,visionEnd};
    const int bad[] = {visionStart,imagePad,99,visionEnd};
    const int hw[] = {2,4}, odd[] = {1,8}, large[] = {2147483646,2147483646};
    auto reject = [](const int* ids,int n,const int* hw,int count) {
        try { (void)make_layout(ids,n,hw,count); }
        catch (const std::invalid_argument&) { return true; }
        return false;
    };
    assert(reject(nullptr,4,hw,1));
    assert(reject(good,4,nullptr,1));
    assert(reject(good,4,odd,1));
    assert(reject(good,4,large,1));
    assert(reject(good,4,hw,maxGrids+1));
    assert(reject(good,4,hw,2));
    assert(reject(good,3,hw,1));
    assert(reject(good+1,3,hw,1));
    assert(reject(bad,4,hw,1));
    const auto text_only = make_layout(nullptr,0,nullptr,0);
    for (int i=0;i<1048576;++i) assert(phase_position(text_only,i,i%32)==i);
    std::cout << comparisons << " rotary positions verified, including 240 prompts; "
              << "1048576 identity positions and 9 invalid grids passed.\n";
}
