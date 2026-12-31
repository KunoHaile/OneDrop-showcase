/* OneDrop DUB FILTER face. The knob draws like the plugin draws it
 * (LAF_Hardware.js, the chicken head): the turn layer rotates to even
 * 30 degree stops, BYP at -150 to 7.5K at +150, while the fixed layer
 * with the hub light and skirt highlight never turns. At BYP only the
 * unlit pair shows. The sound runs through dubfilter.js, the plugin's
 * filter ported line by line, in an AudioWorklet. The OSC key is
 * ../play/osc.js, loaded unchanged by index.html. */
"use strict";
(function () {
  var SPOKEN = ["Bypass", "70 Hz", "100 Hz", "150 Hz", "250 Hz", "500 Hz", "1 kHz", "2 kHz", "3 kHz", "5 kHz", "7.5 kHz"];
  var HUB_X = 464, HUB_Y = 129;      // stage pt, the knob's shaft
  var DRAG_PX = 14;                  // screen px a detent

  var $ = function (id) { return document.getElementById(id); };
  var stage = $("stage"), fit = $("fit"), knob = $("knob");
  var turnLit = $("turnLit"), turnUnlit = $("turnUnlit"), glow = $("glow");
  var lit = $("lit"), unlit = $("unlit"), readout = $("readout");
  var playBtn = $("play"), levelOut = $("breakOut"), sourceLine = $("source");

  var detent = 0, scale = 1, breakDb = -15;

  /* ---------- layout ---------- */
  function layout() {
    var w = document.documentElement.clientWidth || window.innerWidth;
    scale = Math.min(1, (w - 24) / 928);
    stage.style.transform = scale < 1 ? "scale(" + scale + ")" : "";
    fit.style.width = Math.round(928 * scale) + "px";
    fit.style.height = Math.round(256 * scale) + "px";
    // OSC key: grow its hit area so it stays 44 pt on screen (max 40 pt
    // of stage each side, which reaches only static art).
    $("key").style.setProperty("--hit", Math.min(40, Math.max(0, (44 / scale - 44) / 2)) + "px");
  }
  window.addEventListener("resize", layout);
  layout();

  /* ---------- drawing ---------- */
  function draw() {
    var t = "rotate(" + (-150 + 30 * detent) + "deg)";
    turnLit.style.transform = t;
    turnUnlit.style.transform = t;
    // The plugin's resting glow per detent (its flutter is left out).
    var gd = detent;
    var gDa = gd <= 5 ? 0.01 + 0.014 * gd : 0.08 + 0.014 * (gd - 5);
    var gO = 1.0 / (1.0 + 0.9 * gDa);
    var gK = gd < 6 ? 0.55 + 0.45 * Math.pow(gd / 6.0, 1.3) : 1.0;
    glow.style.opacity = Math.min(1, gO * gK).toFixed(3);
    glow.style.backgroundPosition = "0 " + (-79 * gd) + "px";
    lit.style.opacity = detent > 0 ? "1" : "0";
    unlit.style.opacity = detent > 0 ? "0" : "1";
    readout.textContent = detent > 0 ? SPOKEN[detent] : "BYP";
    knob.setAttribute("aria-valuenow", String(detent));
    knob.setAttribute("aria-valuetext", SPOKEN[detent]);
  }

  function setDetent(d) {
    d = Math.max(0, Math.min(10, d | 0));
    if (d === detent) return;
    detent = d;
    draw();
    if (audio.node) audio.node.port.postMessage({ detent: detent });
  }

  /* ---------- the knob under the hand ---------- */
  var drag = null;
  knob.addEventListener("pointerdown", function (e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    knob.focus({ preventScroll: true });
    knob.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, start: detent };
    startAudio(false);
  });
  knob.addEventListener("pointermove", function (e) {
    if (!drag || e.pointerId !== drag.id) return;
    var travel = (drag.y - e.clientY) + (e.clientX - drag.x);
    setDetent(drag.start + Math.round(travel / DRAG_PX));
  });
  function endDrag(e) { if (drag && e.pointerId === drag.id) drag = null; }
  knob.addEventListener("pointerup", endDrag);
  knob.addEventListener("pointercancel", endDrag);
  knob.addEventListener("dblclick", function () { setDetent(0); });   // DOUBLE-CLICK: DEFAULT
  knob.addEventListener("wheel", function (e) {
    e.preventDefault();
    if (Math.abs(e.deltaY) < 1) return;
    setDetent(detent + (e.deltaY < 0 ? 1 : -1));
  }, { passive: false });
  knob.addEventListener("keydown", function (e) {
    var k = e.key, d = detent;
    if (k === "ArrowUp" || k === "ArrowRight" || k === "PageUp") d++;
    else if (k === "ArrowDown" || k === "ArrowLeft" || k === "PageDown") d--;
    else if (k === "Home") d = 0;
    else if (k === "End") d = 10;
    else return;
    e.preventDefault();
    startAudio(false);
    setDetent(d);
  });

  /* A tap on a printed number or tick sets that detent: the even 30 deg
   * stops of the engraved scale, r 66 to 128 pt from the hub. */
  stage.addEventListener("pointerdown", function (e) {
    if (knob.contains(e.target) || $("key").contains(e.target)) return;
    var r = stage.getBoundingClientRect();
    var x = (e.clientX - r.left) / scale - HUB_X;
    var y = (e.clientY - r.top) / scale - HUB_Y;
    var dist = Math.sqrt(x * x + y * y);
    if (dist < 66 || dist > 128) return;
    var ang = Math.atan2(x, -y) * 180 / Math.PI;    // 0 up, clockwise
    var d = Math.round((ang + 150) / 30);
    if (d < 0 || d > 10 || Math.abs(ang - (-150 + 30 * d)) > 14) return;
    e.preventDefault();
    startAudio(false);
    setDetent(d);
  });

  /* ---------- audio ---------- */
  var audio = { ctx: null, node: null, gain: null, buffer: null, src: null, loop: null, ready: null, playing: false };

  function dbToGain(db) { return Math.pow(10, db / 20); }

  function startAudio(andPlay) {
    if (!audio.ready) audio.ready = init();
    else if (audio.ctx && audio.ctx.state !== "running") audio.ctx.resume();
    return audio.ready.then(function (ok) {
      if (!ok) return;
      if (audio.ctx.state !== "running") audio.ctx.resume();
      if (andPlay) play();
    });
  }

  function init() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || typeof AudioWorkletNode === "undefined") {
      sourceLine.textContent = "This browser cannot run the filter. Try a current Safari, Chrome or Firefox.";
      return Promise.resolve(false);
    }
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (e) {}
    var ctx = new AC({ latencyHint: "interactive" });
    audio.ctx = ctx;
    ctx.resume();
    return ctx.audioWorklet.addModule("dubfilter.js").then(function () {
      var node = new AudioWorkletNode(ctx, "onedrop-dub-filter",
        { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      var gain = ctx.createGain();
      gain.gain.value = dbToGain(breakDb);
      /* A safety limiter last, as the plugin keeps its MasterLimiter last.
       * It is the browser's compressor, not the plugin's limiter. */
      var lim = ctx.createDynamicsCompressor();
      lim.threshold.value = -3; lim.knee.value = 0; lim.ratio.value = 20;
      lim.attack.value = 0.002; lim.release.value = 0.12;
      node.connect(gain); gain.connect(lim); lim.connect(ctx.destination);
      node.port.postMessage({ detent: detent });
      audio.node = node; audio.gain = gain;
      return loadBreak(ctx);
    }).then(function () { return true; }, function (err) {
      sourceLine.textContent = "The audio could not start (" + (err && err.message ? err.message : "unknown error") + "). Reload the page to try again.";
      return false;
    });
  }

  /* The demo break when it is there (audio/demo-break.json + .m4a),
   * else the generated TEST loop. */
  function loadBreak(ctx) {
    return fetch("audio/demo-break.json").then(function (r) {
      if (!r.ok) throw new Error("no demo");
      return r.json();
    }).then(function (meta) {
      return fetch("audio/demo-break.m4a").then(function (r) {
        if (!r.ok) throw new Error("no demo");
        return r.arrayBuffer();
      }).then(function (ab) {
        return new Promise(function (res, rej) {
          var p = ctx.decodeAudioData(ab, res, rej);
          if (p && p.catch) p.catch(rej);
        });
      }).then(function (buf) {
        audio.buffer = buf;
        audio.loop = [meta.loopStart, meta.loopEnd];
        sourceLine.textContent = "Demo break: OneDrop playing its own drum samples, " + meta.bars + " bars at " + meta.bpm + " BPM.";
      });
    }).catch(function () {
      audio.buffer = makeTestLoop(ctx);
      audio.loop = [0, audio.buffer.duration];
      sourceLine.textContent = "TEST LOOP: a stand-in beat made in your browser, not OneDrop's samples.";
    });
  }

  function play() {
    if (audio.playing || !audio.buffer) return;
    var s = audio.ctx.createBufferSource();
    s.buffer = audio.buffer;
    s.loop = true;
    s.loopStart = audio.loop[0];
    s.loopEnd = audio.loop[1];
    s.connect(audio.node);
    s.start(0, audio.loop[0]);
    audio.src = s;
    audio.playing = true;
    playBtn.setAttribute("aria-pressed", "true");
  }
  function stop() {
    if (audio.src) { try { audio.src.stop(); } catch (e) {} audio.src.disconnect(); audio.src = null; }
    audio.playing = false;
    playBtn.setAttribute("aria-pressed", "false");
  }
  playBtn.addEventListener("click", function () {
    if (audio.playing) stop(); else startAudio(true);
  });

  /* Stepped levels, 3 dB a press, -36 up to max. */
  function stepper(down, up, max, get, set) {
    function upd() { down.disabled = get() <= -36; up.disabled = get() >= max; }
    down.addEventListener("click", function () { set(Math.max(-36, get() - 3)); upd(); });
    up.addEventListener("click", function () { set(Math.min(max, get() + 3)); upd(); });
    upd();
  }
  stepper($("breakDown"), $("breakUp"), 0, function () { return breakDb; }, function (db) {
    breakDb = db;
    levelOut.textContent = db + " dB";
    if (audio.gain) audio.gain.gain.setTargetAtTime(dbToGain(db), audio.ctx.currentTime, 0.02);
  });
  // The test OSC level: osc.js listens to the hidden #level input.
  // Top step -3: osc.js reads a 0 as its default -18 (Number(v) || -18).
  var oscIn = $("level");
  stepper($("oscDown"), $("oscUp"), -3, function () { return +oscIn.value; }, function (db) {
    oscIn.value = String(db);
    oscIn.dispatchEvent(new Event("input"));
  });

  /* TEST LOOP: two bars of a plain one drop at 76 BPM, made here: closed
   * hat eighths, kick and cross stick together on beat 3, a sub bass so
   * the low detents have something to cut. Events wrap, so it loops
   * without a seam. A stand-in only, until the demo break is rendered. */
  function makeTestLoop(ctx) {
    var fs = ctx.sampleRate, bpm = 76, beat = 60 / bpm, len = Math.round(fs * beat * 8);
    var buf = ctx.createBuffer(2, len, fs);
    var L = buf.getChannelData(0), R = buf.getChannelData(1);
    var seed = 22222;
    function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647 * 2 - 1; }
    function add(t0, n, fn, pan) {
      var s0 = Math.round(t0 * fs);
      for (var i = 0; i < n; i++) {
        var v = fn(i / fs), j = (s0 + i) % len;
        L[j] += v * (1 - pan); R[j] += v * (1 + pan);
      }
    }
    function hat(t0, acc) {
      var hp = 0;
      add(t0, Math.round(fs * 0.06), function (t) {
        var n = rnd(), y = n - hp; hp = n * 0.6;
        return acc * y * Math.exp(-t / 0.012);
      }, 0.25);
    }
    function bass(t0, f) {
      var ph = 0;
      add(t0, Math.round(fs * beat * 1.2), function (t) {
        ph += f / fs;
        var env = Math.min(1, t / 0.01) * Math.exp(-t / 0.6);
        return 0.3 * (Math.sin(2 * Math.PI * ph) + 0.15 * Math.sin(4 * Math.PI * ph)) * env;
      }, 0);
    }
    for (var bar = 0; bar < 2; bar++) {
      var b0 = bar * 4 * beat;
      for (var e8 = 0; e8 < 8; e8++) hat(b0 + e8 * beat / 2, e8 % 2 ? 0.11 : 0.07);
      var t3 = b0 + 2 * beat;
      add(t3, Math.round(fs * 0.5), function (t) {
        var f = 50 + 70 * Math.exp(-t / 0.03);
        return 0.55 * Math.sin(2 * Math.PI * f * t) * Math.exp(-t / 0.18);
      }, 0);
      add(t3, Math.round(fs * 0.05), function (t) {
        return 0.22 * (Math.sin(2 * Math.PI * 1750 * t) + 0.6 * rnd()) * Math.exp(-t / 0.008);
      }, -0.1);
      var notes = bar === 0 ? [[0, 55], [1.5, 65.4], [3, 73.4]] : [[0, 49], [1.5, 55], [3, 61.7]];
      for (var k = 0; k < notes.length; k++) bass(b0 + notes[k][0] * beat, notes[k][1]);
    }
    return buf;
  }

  /* #detent=N opens the page on that detent (a link can show 2K). */
  var m = /detent=(\d+)/.exec(location.hash);
  if (m) detent = Math.max(0, Math.min(10, +m[1]));
  draw();
})();
