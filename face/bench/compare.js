/* Runs the JS port on the bench's inputs and compares with the C++
 * engine's outputs (harness.cpp, same folder). node compare.js <refdir> */
"use strict";
const fs = require("fs");
const path = require("path");
const { DubFilterEngine } = require("../dubfilter.js");
const dir = process.argv[2];

const rd = (f) => { const b = fs.readFileSync(path.join(dir, f)); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };

function run(rate, cfg, input, sched) {
    const e = new DubFilterEngine(1);
    e.prepare(rate);
    e.setMode(cfg.mode); e.setResonance(cfg.res); e.setPeakAt(cfg.phys); e.setPop(cfg.pop); e.setAutoGain(1);
    const buf = Float32Array.from(input);
    let si = 0;
    for (let pos = 0; pos < buf.length; pos += 128) {
        while (si < sched.length && sched[si][0] <= pos) { e.setDetent(sched[si][1]); ++si; }
        const n = Math.min(128, buf.length - pos);
        e.process([buf.subarray(pos, pos + n)], n);
    }
    return buf;
}
function err(a, b) {
    let m = 0, peak = 0;
    for (let i = 0; i < a.length; ++i) { m = Math.max(m, Math.abs(a[i] - b[i])); peak = Math.max(peak, Math.abs(b[i])); }
    return [m, peak];
}
const cfgs = [{ name: "bell", mode: 1, res: 5, phys: 1, pop: 100 }, { name: "t600", mode: 0, res: 0, phys: 1, pop: 0 }];
const names = ["BYP", "70", "100", "150", "250", "500", "1K", "2K", "3K", "5K", "7.5K"];
let worst = 0;
for (const rate of [48000, 44100]) {
    for (const c of cfgs) {
        console.log(`\n${c.name} @ ${rate}   max |JS - C++| (peak |C++|)`);
        console.log("detent   impulse              sweep                noise");
        for (let d = 0; d <= 10; ++d) {
            const row = [];
            for (const s of ["imp", "sweep", "noise"]) {
                const out = run(rate, c, rd(`in_${s}_${rate}.f32`), [[0, d]]);
                const [m, pk] = err(out, rd(`out_${c.name}_${s}_d${d}_${rate}.f32`));
                worst = Math.max(worst, m);
                row.push(`${m.toExponential(2)} (${pk.toFixed(2)})`.padEnd(21));
            }
            console.log(names[d].padEnd(9) + row.join(""));
        }
        const hop = Math.floor(Math.floor(rate * 0.1) / 128) * 128;
        const sched = []; let pos = 0;
        for (let d = 0; d <= 10; ++d) { sched.push([pos, d]); pos += hop; }
        for (let d = 9; d >= 0; --d) { sched.push([pos, d]); pos += hop; }
        sched.push([pos, 5]); pos += 128; sched.push([pos, 9]); pos += 128; sched.push([pos, 2]); pos += hop;
        const [m, pk] = err(run(rate, c, rd(`in_step_${rate}.f32`), sched), rd(`out_${c.name}_step_${rate}.f32`));
        worst = Math.max(worst, m);
        console.log(`stepping 0..10..0 + flicks: ${m.toExponential(2)} (${pk.toFixed(2)})`);
    }
}
console.log(`\nworst ${worst.toExponential(2)}  ${worst < 1e-5 ? "PASS" : "FAIL"} (limit 1e-5)`);
process.exit(worst < 1e-5 ? 0 : 1);
