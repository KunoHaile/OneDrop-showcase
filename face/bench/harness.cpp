// Runs OneDrop's DubFilterEngine (the plugin's dub filter node and core
// from the plugin source, which is not in this repo) on test signals and
// writes float32 raw files for compare.js.
//   c++ -O2 -std=c++17 -ffp-contract=off -I<plugin>/DspNetworks/ThirdParty/src \
//       -o harness harness.cpp && ./harness ref 48000 && ./harness ref 44100
//   node compare.js ref
//   harness <outdir> <fs>
#include <cstdio>
#include <cstdint>
#include <cmath>
#include <string>
#include <vector>
#include "DubFilterNode.h"

using namespace onedrop;

static void writeF (const std::string& p, const std::vector<float>& v)
{
    FILE* f = std::fopen (p.c_str(), "wb");
    std::fwrite (v.data(), sizeof (float), v.size(), f);
    std::fclose (f);
}

static std::vector<float> impulse (int n) { std::vector<float> v ((size_t) n, 0.0f); v[0] = 1.0f; return v; }

static std::vector<float> sweep (double fs, double secs)
{
    const int n = (int) (fs * secs);
    std::vector<float> v ((size_t) n);
    const double f0 = 20.0, f1 = 20000.0, k = std::log (f1 / f0);
    for (int i = 0; i < n; ++i)
    {
        const double t = i / fs;
        v[(size_t) i] = (float) (0.5 * std::sin (2.0 * M_PI * f0 * secs / k * (std::exp (t / secs * k) - 1.0)));
    }
    return v;
}

static std::vector<float> noise (int n)
{
    std::vector<float> v ((size_t) n);
    std::uint32_t s = 0x12345678u;
    for (int i = 0; i < n; ++i)
    {
        s ^= s << 13; s ^= s >> 17; s ^= s << 5;
        v[(size_t) i] = (float) (s / 4294967296.0 - 0.5);
    }
    return v;
}

struct Cfg { const char* name; int mode, res, phys; double pop; };

// detents: one per block range. sched[i] = {startSample, detent}
static std::vector<float> run (double fs, const Cfg& c, const std::vector<float>& in,
                               const std::vector<std::pair<int,int>>& sched)
{
    auto* e = new DubFilterEngine<1>();
    e->prepare (fs);
    e->setMode (c.mode);
    e->setResonance (c.res);
    e->setPeakAt (c.phys);
    e->setPop (c.pop);
    e->setAutoGain (1);
    std::vector<float> buf = in;
    const int bs = 128;
    size_t si = 0;
    for (int pos = 0; pos < (int) buf.size(); pos += bs)
    {
        while (si < sched.size() && sched[si].first <= pos) { e->setDetent (sched[si].second); ++si; }
        const int n = std::min (bs, (int) buf.size() - pos);
        float* ch[1] = { buf.data() + pos };
        e->process (ch, 1, n);
    }
    delete e;
    return buf;
}

int main (int argc, char** argv)
{
    const std::string dir = argv[1];
    const double fs = std::atof (argv[2]);
    const std::string tag = std::to_string ((int) fs);

    const Cfg cfgs[] = { { "bell", 1, 5, 1, 100.0 }, { "t600", 0, 0, 1, 0.0 } };
    struct Sig { const char* name; std::vector<float> v; };
    std::vector<Sig> sigs = { { "imp", impulse ((int) (fs * 0.25)) }, { "sweep", sweep (fs, 2.0) }, { "noise", noise ((int) fs) } };
    for (auto& s : sigs) writeF (dir + "/in_" + s.name + "_" + tag + ".f32", s.v);

    for (auto& c : cfgs)
    {
        for (int d = 0; d <= 10; ++d)
            for (auto& s : sigs)
                writeF (dir + "/out_" + c.name + "_" + s.name + "_d" + std::to_string (d) + "_" + tag + ".f32",
                        run (fs, c, s.v, { { 0, d } }));

        // Stepping: noise, detent walks 0..10..0 every 100 ms, plus two
        // fast flicks inside one block pair, to exercise pop and glide.
        std::vector<std::pair<int,int>> sched;
        int pos = 0;
        const int hop = ((int) (fs * 0.1) / 128) * 128;
        for (int d = 0; d <= 10; ++d) { sched.push_back ({ pos, d }); pos += hop; }
        for (int d = 9; d >= 0; --d) { sched.push_back ({ pos, d }); pos += hop; }
        sched.push_back ({ pos, 5 }); pos += 128;
        sched.push_back ({ pos, 9 }); pos += 128;
        sched.push_back ({ pos, 2 }); pos += hop;
        std::vector<float> nz = noise (pos + hop);
        writeF (dir + "/in_step_" + tag + ".f32", nz);
        writeF (dir + "/out_" + std::string (c.name) + "_step_" + tag + ".f32", run (fs, c, nz, sched));
    }
    std::printf ("ok %s\n", tag.c_str());
    return 0;
}
