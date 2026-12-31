/* OneDrop DUB FILTER, ported line by line from the plugin's C++ core
 * (the plugin's dub filter core: SteppedHighPass,
 * BellLadder, SwitchPop, DubFilterChannel; DubFilterNode.h: the manual
 * detent path of DubFilterEngine, AUTO left out) and the parts of
 * chowdsp_wdf the ladder uses (BSD 3-Clause, Copyright (c) 2022,
 * Chowdhury-DSP; full licence in face/LICENSE-chowdsp_wdf.txt). Same arithmetic order, doubles where the
 * C++ uses double, Math.fround where it casts to float, so the bench can
 * compare it sample by sample (face/bench/compare.js).
 *
 * One file for both places: the browser loads it as an AudioWorklet
 * module (registerProcessor at the bottom), node requires it for the
 * bench. Plain JS, no dependencies. */
"use strict";

const f32 = Math.fround;

/* ---- dub filter core constants ---- */
const kNumDetents = 11;
const kDetentHz = [0, 70, 100, 150, 250, 500, 1000, 2000, 3000, 5000, 7500];
const kNumResonanceSteps = 6;
const kBellSourceOhms = 50.0;
const kBellLoadOhms = [595.5, 843.6, 1195.6, 1745.9, 2707.9, 4759.0];
const kLadderR = 600.0;
const kRampSeconds = 0.003;
const kGlideSeconds = 0.030;
const kBellRampSeconds = kGlideSeconds;
const kModeFadeSeconds = 0.030;
const ClickMode = { Clean: 0, Authentic: 1, Exaggerated: 2 };
const DubMode = { Terminated600: 0, Bell: 1 };

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function bellDcr(henry) { return 20.0 * Math.sqrt(henry / 0.0955); }

/* ---- chowdsp_wdf, the element and adaptor types the ladder uses ---- */
class Resistor {
    constructor(value) { this.Rv = value; this.R = 1.0e-9; this.G = 1.0 / this.R; this.a = 0; this.b = 0; this.calc(); }
    set(v) { this.Rv = v; this.calc(); }
    calc() { this.R = this.Rv; this.G = 1.0 / this.R; }
    incident(x) { this.a = x; }
    reflected() { this.b = 0.0; return this.b; }
}
class Capacitor {
    constructor(value) { this.Cv = value; this.fs = 48000.0; this.z = 0; this.R = 1.0e-9; this.G = 1.0 / this.R; this.a = 0; this.b = 0; this.calc(); }
    prepare(fs) { this.fs = fs; this.calc(); this.z = 0.0; }
    reset() { this.z = 0.0; }
    set(v) { this.Cv = v; this.calc(); }
    calc() { this.R = 1.0 / (2.0 * this.Cv * this.fs); this.G = 1.0 / this.R; }
    incident(x) { this.a = x; this.z = this.a; }
    reflected() { this.b = this.z; return this.b; }
}
class Inductor {
    constructor(value) { this.Lv = value; this.fs = 48000.0; this.z = 0; this.R = 1.0e-9; this.G = 1.0 / this.R; this.a = 0; this.b = 0; this.calc(); }
    prepare(fs) { this.fs = fs; this.calc(); this.z = 0.0; }
    reset() { this.z = 0.0; }
    set(v) { this.Lv = v; this.calc(); }
    calc() { this.R = 2.0 * this.Lv * this.fs; this.G = 1.0 / this.R; }
    incident(x) { this.a = x; this.z = this.a; }
    reflected() { this.b = -this.z; return this.b; }
}
class Series {
    constructor(p1, p2) { this.p1 = p1; this.p2 = p2; this.R = 1.0e-9; this.G = 1.0 / this.R; this.a = 0; this.b = 0; this.p1Reflect = 1.0; this.calc(); }
    calc() { this.R = this.p1.R + this.p2.R; this.G = 1.0 / this.R; this.p1Reflect = this.p1.R / this.R; }
    incident(x) {
        const b1 = this.p1.b - this.p1Reflect * (x + this.p1.b + this.p2.b);
        this.p1.incident(b1);
        this.p2.incident(-(x + b1));
        this.a = x;
    }
    reflected() { this.b = -(this.p1.reflected() + this.p2.reflected()); return this.b; }
}
class Parallel {
    constructor(p1, p2) { this.p1 = p1; this.p2 = p2; this.R = 1.0e-9; this.G = 1.0 / this.R; this.a = 0; this.b = 0; this.p1Reflect = 1.0; this.bDiff = 0.0; this.calc(); }
    calc() { this.G = this.p1.G + this.p2.G; this.R = 1.0 / this.G; this.p1Reflect = this.p1.G / this.G; }
    incident(x) {
        const b2 = this.b - this.p2.b + x;
        this.p1.incident(b2 + this.bDiff);
        this.p2.incident(b2);
        this.a = x;
    }
    reflected() {
        this.p1.reflected();
        this.p2.reflected();
        this.bDiff = this.p2.b - this.p1.b;
        this.b = this.p2.b - this.p1Reflect * this.bDiff;
        return this.b;
    }
}
class IdealVoltageSource {
    constructor() { this.Vs = 0.0; this.a = 0; this.b = 0; }
    setVoltage(v) { this.Vs = v; }
    incident(x) { this.a = x; }
    reflected() { this.b = -this.a + 2.0 * this.Vs; return this.b; }
}

/* ---- SteppedHighPass (the 600 mode engine) ---- */
class SteppedHighPass {
    constructor() {
        this.fs = 48000.0; this.g = 0.0; this.target = 0.0; this.wet = 0.0; this.damping = 1.0; this.divider = 0.5;
        this.z = 0.0; this.bp = 0.0; this.lp = 0.0; this.drive = 0.0; this.amount = 0.0; this.rampSeconds = 0.003;
        this.noiseG = 0.0; this.noiseBP = 0.0; this.noiseLP = 0.0;
        this.step = 0; this.remaining = 0; this.burst = 0; this.age = 0;
        this.seed = 0; this.started = false; this.makeup = false; this.mode = ClickMode.Clean;
        this.sv = { b: 0, l: 0 };
    }
    prepare(rate) { this.fs = rate; this.noiseG = Math.tan(Math.PI * 2400.0 / this.fs); this.reset(); }
    reset() {
        this.z = this.bp = this.lp = 0.0;
        this.g = this.target;
        this.wet = this.step ? 1.0 : 0.0;
        this.remaining = this.burst = 0;
        this.started = false;
    }
    setStep(index) {
        index = clamp(index, 0, kNumDetents - 1);
        if (index === this.step && this.started) return;
        this.step = index;
        if (this.step)
            this.target = Math.tan(Math.PI * Math.min(0.45, f32(kDetentHz[this.step]) / this.fs));
        if (this.started && this.mode === ClickMode.Clean) {
            if (this.wet === 0.0) this.g = this.target;
            this.remaining = Math.max(1, Math.trunc(this.fs * this.rampSeconds));
        } else {
            this.g = this.target;
            this.wet = this.step ? 1.0 : 0.0;
            this.remaining = 0;
            if (this.started && this.amount > 0.0) {
                this.burst = Math.round(0.015 * this.fs);
                this.age = 0;
                this.noiseBP = this.noiseLP = 0.0;
                this.seed = 0x4d595df4;
            }
        }
    }
    setLoad(ohms) {
        const ratio = clamp(ohms, 600.0, 10000.0) / 600.0;
        this.damping = 1.0 / (1.0 + 0.88 * Math.log(ratio));
        this.divider = ratio / (1.0 + ratio);
    }
    setClickMode(v) { this.mode = v; if (this.mode === ClickMode.Clean) this.burst = 0; }
    setClickAmount(p) { this.amount = clamp(p, 0.0, 100.0) * 0.01; }
    setDrive(v) { this.drive = clamp(v, 0.0, 1.0); }
    setAutoGain(on) { this.makeup = on; }
    setRampSeconds(s) { this.rampSeconds = clamp(s, 0.0005, 0.1); }

    process(input) {                       // input is a float; returns a float
        this.started = true;
        if (this.remaining) {
            this.g += (this.target - this.g) / this.remaining;
            this.wet += ((this.step ? 1.0 : 0.0) - this.wet) / this.remaining;
            --this.remaining;
        }
        let out = input;
        if (this.g > 0.0) {
            const source = this.wet > 0.0 ? input : 0.0;
            const x = this.drive > 0.0 ? Math.tanh(this.drive * source) / this.drive : source;
            const high = (x - this.z) / (1.0 + this.g);
            this.z += 2.0 * this.g * high;
            this.sv.b = this.bp; this.sv.l = this.lp;
            const filtered = SteppedHighPass.svf(high, this.g, this.damping, this.sv);
            this.bp = this.sv.b; this.lp = this.sv.l;
            if (this.wet > 0.0) out += this.wet * (filtered * (this.makeup ? 1.0 : this.divider) - out);
        }
        if (this.burst) out += this.click();
        return f32(out);
    }
    static svf(x, g, k, s) {
        const h = (x - (k + g) * s.b - s.l) / (1.0 + g * (k + g));
        const v = s.b + g * h;
        s.b += 2.0 * g * h;
        s.l += 2.0 * g * v;
        return h;
    }
    click() {
        const t = this.age / this.fs;
        let y = this.age === 0 ? 1.0 : 0.0;
        if (t < 0.003) {
            let s = this.seed >>> 0;
            s = (s ^ (s << 13)) >>> 0; s = (s ^ (s >>> 17)) >>> 0; s = (s ^ (s << 5)) >>> 0;
            this.seed = s;
            const prev = this.noiseBP;
            this.sv.b = this.noiseBP; this.sv.l = this.noiseLP;
            SteppedHighPass.svf(s / 2147483648.0 - 1.0, this.noiseG, 0.4, this.sv);
            this.noiseBP = this.sv.b; this.noiseLP = this.sv.l;
            y += 0.2 * (prev + this.noiseBP);
        }
        y += 0.25 * Math.sin(2.0 * Math.PI * 95.0 * t);
        ++this.age;
        --this.burst;
        return this.amount * (this.mode === ClickMode.Authentic ? 0.5 : 1.0) * y * Math.exp(-t / 0.004);
    }
}

/* ---- BellLadder (the resonant T as a wave digital tree) ---- */
class BellLadder {
    constructor() {
        this.fs = 48000.0; this.tgtW = Math.log(2.0 * Math.PI * 500.0); this.curW = this.tgtW;
        this.tgtRl = Math.log(600.0); this.curRl = this.tgtRl; this.loadOhms = 600.0;
        this.sourceOhms = kBellSourceOhms; this.trim = 1.0;
        this.rampLeft = 0; this.autoGain = true; this.useDcr = true; this.primed = false;

        this.Rl = new Resistor(600.0);
        this.C2 = new Capacitor(1.0e-7);
        this.S2 = new Series(this.C2, this.Rl);
        this.L = new Inductor(0.1);
        this.Rdcr = new Resistor(1.0);
        this.SL = new Series(this.L, this.Rdcr);
        this.P1 = new Parallel(this.SL, this.S2);
        this.C1 = new Capacitor(1.0e-7);
        this.S1 = new Series(this.C1, this.P1);
        this.Rs = new Resistor(kBellSourceOhms);
        this.S0 = new Series(this.Rs, this.S1);
        this.Vin = new IdealVoltageSource();
    }
    prepare(rate) {
        this.fs = rate;
        // each prepare propagates up its branch (chowdsp prepare)
        this.C1.prepare(this.fs); this.S1.calc(); this.S0.calc();
        this.L.prepare(this.fs); this.SL.calc(); this.P1.calc(); this.S1.calc(); this.S0.calc();
        this.C2.prepare(this.fs); this.S2.calc(); this.P1.calc(); this.S1.calc(); this.S0.calc();
        this.rampLeft = 0;
        this.curW = this.tgtW;
        this.curRl = this.tgtRl;
        this.recompute(this.curW, this.curRl);
        this.reset();
    }
    reset() { this.C1.reset(); this.L.reset(); this.C2.reset(); }

    setTarget(fc, step, physical, snap) {
        step = clamp(step, 0, kNumResonanceSteps - 1);
        const rootTwo = Math.sqrt(2.0);
        let fr = fc * (physical ? rootTwo : 1.0);
        fr = Math.min(fr, 0.45 * this.fs);
        const wr = 2.0 * this.fs * Math.tan(Math.PI * fr / this.fs);
        this.sourceOhms = kBellSourceOhms;
        this.useDcr = true;
        this.tgtW = Math.log(wr / rootTwo);
        this.tgtRl = Math.log(kBellLoadOhms[step]);
        if (snap || !this.primed) {
            this.curW = this.tgtW;
            this.curRl = this.tgtRl;
            this.rampLeft = 0;
            this.recompute(this.curW, this.curRl);
            this.primed = true;
        } else
            this.rampLeft = Math.max(1, Math.round(kBellRampSeconds * this.fs));
    }
    setAutoGain(on) { this.autoGain = on; this.updateTrim(); }

    process(x) {
        if (this.rampLeft > 0) {
            this.curW += (this.tgtW - this.curW) / this.rampLeft;
            this.curRl += (this.tgtRl - this.curRl) / this.rampLeft;
            this.recompute(this.curW, this.curRl);
            --this.rampLeft;
        }
        this.Vin.setVoltage(x);
        this.Vin.incident(this.S0.reflected());
        this.S0.incident(this.Vin.reflected());
        return -this.trim * ((this.Rl.a + this.Rl.b) * 0.5);
    }
    recompute(logW, logRl) {
        const w = Math.exp(logW);
        const rl = Math.exp(logRl);
        const c = 1.0 / (w * kLadderR);
        const l = kLadderR / (2.0 * w);
        // ScopedDeferImpedancePropagation: leaves first, then S2 SL P1 S1 S0
        this.C1.set(c);
        this.C2.set(c);
        this.L.set(l);
        this.Rdcr.set(this.useDcr ? bellDcr(l) : 1.0e-9);
        this.Rl.set(rl);
        this.Rs.set(this.sourceOhms);
        this.S2.calc(); this.SL.calc(); this.P1.calc(); this.S1.calc(); this.S0.calc();
        this.loadOhms = rl;
        this.updateTrim();
    }
    updateTrim() { this.trim = this.autoGain ? (this.sourceOhms + this.loadOhms) / this.loadOhms : 1.0; }
}

/* ---- SwitchPop (into the network, rings at the new cutoff) ---- */
class SwitchPop {
    constructor() { this.fs = 48000.0; this.noiseG = 0.0; this.amp = 0.0; this.bp = 0.0; this.lp = 0.0; this.length = 720; this.left = 0; this.age = 0; this.seed = 0; }
    prepare(rate) { this.fs = rate; this.noiseG = Math.tan(Math.PI * 2400.0 / this.fs); this.length = Math.round(0.015 * this.fs); this.left = 0; }
    trigger(level, sign) {
        if (level <= 0.0) return;
        this.amp = 0.5 * level * (sign < 0 ? -1.0 : 1.0);
        this.left = this.length;
        this.age = 0;
        this.bp = this.lp = 0.0;
        this.seed = 0x4d595df4;
    }
    stop() { this.left = 0; }
    active() { return this.left > 0; }
    next() {
        if (this.left <= 0) return 0.0;
        const t = this.age / this.fs;
        let y = this.age === 0 ? 1.0 : 0.0;
        if (t < 0.003) {
            let s = this.seed >>> 0;
            s = (s ^ (s << 13)) >>> 0; s = (s ^ (s >>> 17)) >>> 0; s = (s ^ (s << 5)) >>> 0;
            this.seed = s;
            const prev = this.bp;
            const x = s / 2147483648.0 - 1.0;
            const g = this.noiseG;
            const h = (x - (0.4 + g) * this.bp - this.lp) / (1.0 + g * (0.4 + g));
            const v = this.bp + g * h;
            this.bp += 2.0 * g * h;
            this.lp += 2.0 * g * v;
            y += 0.2 * (prev + this.bp);
        }
        ++this.age;
        --this.left;
        return this.amp * y * Math.exp(-t / 0.004);
    }
}

/* ---- DubFilterChannel ---- */
class DubFilterChannel {
    constructor() {
        this.hp = new SteppedHighPass(); this.bell = new BellLadder(); this.pop = new SwitchPop();
        this.fs = 48000.0; this.wet = 0.0; this.wetTarget = 0.0; this.mix = 0.0; this.mixTarget = 0.0; this.popLevel = 0.0;
        this.detent = 0; this.step = 0; this.wetLeft = 0; this.mixLeft = 0; this.rampLen = 144; this.fadeLen = 240;
        this.mode = DubMode.Terminated600; this.physical = true; this.autoGain = true;
    }
    prepare(rate) {
        this.fs = rate;
        this.hp.prepare(this.fs);
        this.hp.setLoad(kLadderR);
        this.hp.setClickAmount(0.0);
        this.hp.setRampSeconds(kGlideSeconds);
        this.hp.setAutoGain(this.autoGain);
        this.bell.prepare(this.fs);
        this.bell.setAutoGain(this.autoGain);
        this.pop.prepare(this.fs);
        this.rampLen = Math.max(1, Math.round(kRampSeconds * this.fs));
        this.fadeLen = Math.max(1, Math.round(kModeFadeSeconds * this.fs));
        this.reset();
    }
    reset() {
        this.hp.reset();
        this.bell.reset();
        this.pop.stop();
        this.wet = this.wetTarget = this.detent > 0 ? 1.0 : 0.0;
        this.wetLeft = 0;
        this.mix = this.mixTarget = (this.mode === DubMode.Bell) ? 1.0 : 0.0;
        this.mixLeft = 0;
        if (this.detent > 0) this.loadEngines(true);
    }
    set(newDetent, newMode, newStep, newPhysical, popPercent, newAutoGain, quiet) {
        newDetent = clamp(newDetent, 0, kNumDetents - 1);
        const m = newMode >= 1 ? DubMode.Bell : DubMode.Terminated600;
        newStep = clamp(newStep, 0, kNumResonanceSteps - 1);
        this.popLevel = clamp(popPercent, 0.0, 100.0) * 0.01;
        const snap = this.popLevel > 0.0;

        if (newAutoGain !== this.autoGain) {
            this.autoGain = newAutoGain;
            this.hp.setAutoGain(this.autoGain);
            this.bell.setAutoGain(this.autoGain);
        }
        const idle = this.wet === 0.0 && this.wetTarget === 0.0;
        let reload = false;

        if (m !== this.mode) {
            this.mode = m;
            this.mixTarget = this.mode === DubMode.Bell ? 1.0 : 0.0;
            reload = true;
            if (idle || snap) { this.mix = this.mixTarget; this.mixLeft = 0; }
            else this.mixLeft = this.fadeLen;
        }
        if (newStep !== this.step || newPhysical !== this.physical) {
            this.step = newStep;
            this.physical = newPhysical;
            reload = true;
        }
        if (newDetent !== this.detent) {
            const from = this.detent;
            this.detent = newDetent;
            if (this.detent === 0) {
                this.wetTarget = 0.0;
                if (snap) { this.wet = 0.0; this.wetLeft = 0; this.pop.stop(); }
                else this.wetLeft = this.rampLen;
                return;
            }
            if (from === 0) {
                this.hp.reset();
                this.bell.reset();
                this.loadEngines(true);
                this.mix = this.mixTarget;
                this.mixLeft = 0;
            } else
                this.loadEngines(snap);
            this.wetTarget = 1.0;
            if (snap) { this.wet = 1.0; this.wetLeft = 0; }
            else if (this.wet < 1.0) this.wetLeft = this.rampLen;
            if (!quiet)
                this.pop.trigger(this.popLevel, this.detent > from ? 1 : -1);
            return;
        }
        if (reload && this.detent > 0)
            this.loadEngines(snap || idle);
    }
    isIdle() { return this.wet === 0.0 && this.wetTarget === 0.0; }

    processBlock(x, start, n) {           // x: Float32Array, in place
        if (this.isIdle()) return;
        for (let i = start; i < start + n; ++i) x[i] = this.processSample(x[i]);
    }
    processSample(input) {
        if (this.isIdle()) return input;
        let inp = input;
        if (this.pop.active()) inp += this.pop.next();
        if (this.wetLeft > 0) { this.wet += (this.wetTarget - this.wet) / this.wetLeft; if (--this.wetLeft === 0) this.wet = this.wetTarget; }
        if (this.mixLeft > 0) { this.mix += (this.mixTarget - this.mix) / this.mixLeft; if (--this.mixLeft === 0) this.mix = this.mixTarget; }
        const a = this.hp.process(f32(inp));
        const b = this.bell.process(inp);
        const mix = this.mix;
        const y = mix <= 0.0 ? a : (mix >= 1.0 ? b : (1.0 - mix) * a + mix * b);
        if (this.wet >= 1.0) return f32(y);
        return f32(input + this.wet * (y - input));
    }
    loadEngines(snap) {
        if (this.detent <= 0) return;
        this.hp.setClickMode(snap ? ClickMode.Authentic : ClickMode.Clean);
        this.hp.setStep(this.detent);
        this.bell.setTarget(f32(kDetentHz[this.detent]), this.step, this.physical, snap);
    }
}

/* ---- DubFilterEngine, manual detent only (AUTO off) ----
 * Parameters are published at any time and handed to every channel
 * together at the start of the next block, as the node does. */
class DubFilterEngine {
    constructor(numCh) {
        this.channels = [];
        for (let i = 0; i < numCh; ++i) this.channels.push(new DubFilterChannel());
        // the live panel's settings (UI_Chassis.js dubNodeDefaults with
        // odDubRes 1, odDubPop 1): BELL, resonance 5, Physical, Pop 100
        this.p = { detent: 0, mode: 1, resonance: 5, peakAt: 1, pop: 100, autoGain: 1 };
        this.dirty = true;
    }
    prepare(fs) {
        for (const c of this.channels) c.prepare(fs);
        this.dirty = true;
        this.apply();
    }
    publish(key, v, lo, hi, round) {
        if (!isFinite(v)) return;
        v = round ? Math.round(v) : v;
        this.p[key] = f32(clamp(v, lo, hi));
        this.dirty = true;
    }
    setDetent(v)    { this.publish("detent", v, 0, kNumDetents - 1, true); }
    setMode(v)      { this.publish("mode", v, 0, 1, true); }
    setResonance(v) { this.publish("resonance", v, 0, kNumResonanceSteps - 1, true); }
    setPeakAt(v)    { this.publish("peakAt", v, 0, 1, true); }
    setPop(v)       { this.publish("pop", v, 0, 100, false); }
    setAutoGain(v)  { this.publish("autoGain", v, 0, 1, true); }
    apply() {
        if (!this.dirty) return;
        this.dirty = false;
        const p = this.p;
        for (const c of this.channels)
            c.set(Math.trunc(p.detent), Math.trunc(p.mode), Math.trunc(p.resonance), p.peakAt > 0.5, p.pop, p.autoGain > 0.5, false);
    }
    process(data, n) {                    // data: array of Float32Array
        this.apply();
        const m = Math.min(data.length, this.channels.length);
        for (let ch = 0; ch < m; ++ch) this.channels[ch].processBlock(data[ch], 0, n);
    }
}

if (typeof module !== "undefined" && module.exports)
    module.exports = { DubFilterEngine, DubFilterChannel, kDetentHz };

/* ---- the AudioWorklet ---- */
if (typeof registerProcessor === "function") {
    class DubFilterProcessor extends AudioWorkletProcessor {
        constructor(options) {
            super();
            this.engine = new DubFilterEngine(2);
            this.engine.prepare(sampleRate);
            const po = options && options.processorOptions;
            if (po && typeof po.detent === "number") this.engine.setDetent(po.detent);
            this.port.onmessage = (e) => {
                const d = e.data;
                if (d && typeof d.detent === "number") this.engine.setDetent(d.detent);
            };
        }
        process(inputs, outputs) {
            const inp = inputs[0], out = outputs[0];
            if (!out || out.length === 0) return true;
            const n = out[0].length;
            for (let ch = 0; ch < out.length; ++ch) {
                const src = inp && inp.length ? inp[Math.min(ch, inp.length - 1)] : null;
                if (src) out[ch].set(src); else out[ch].fill(0);
            }
            this.engine.process(out, n);
            return true;
        }
    }
    registerProcessor("onedrop-dub-filter", DubFilterProcessor);
}
