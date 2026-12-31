/* OneDrop OSC key, web version.
 *
 * Follows DubOscCore.h (DspNetworks/ThirdParty/src) with its defaults:
 *   tone      G#5, 830.609 Hz at A 440            (kFreqHz, line 107)
 *   table     H2..H8 linear re H1                 (kHarmDef, lines 113-115)
 *             -26.4 -20.3 -33.2 -38.6 -48.2 -43.4 -48.2 dB
 *   peak      the table is scaled to peak 1.0     (harmNorm, lines 412-423)
 *   level     -18 dBFS peak, range -36..0         (kLevelDb, line 106)
 *   gate      raised cosine from the current level, length scaled by the
 *             distance: attack 4 ms, release 20 ms (lines 117-118, 471-482)
 *   min hold  a tap shorter than 10 ms is held to 10 ms (line 119)
 *   HPF       30 Hz, 2nd order Butterworth        (lines 139-142)
 *   drift     slow reflected random walk, +-1.5 Hz at 1 kHz relative,
 *             two 1-poles at 0.7 Hz               (lines 122, 147-148, 437-444)
 *   lamp      1-pole on the gate, 40 ms rise, 130 ms decay (10..90 percent)
 *             (lines 120-121, 484-490, 499-504)
 * Left out: the 0.3 ms polish pole on the gate, the line amp (drive 0,
 * k 0.02, its 3rd under -90 dB), the 10 Hz DC trap and the hum (off).
 * The gate's raised cosine is drawn as short linear ramps.
 *
 * Spring. In the plugin the tone also goes to the spring send (DubOsc.h
 * Route default 5, master + spring) and DubSpring scales it by SPACE.
 * spring.wav is the impulse response of SpringSpaceCore.h rendered
 * offline at SPACE 0.20 (send s^2 = 0.04, T60 2.2 s at 1 kHz), 48 kHz,
 * cut where it falls 70 dB under its peak, stored at 24 kHz (the spring
 * has nothing above its 4.5 kHz output low pass) and normalised;
 * SPRING_GAIN puts the true level back. It runs beside the dry tone,
 * which is unchanged. No file (offline, file://): dry only.
 *
 * Key frames as in UI_Osc.js: while held the pressed frame alone; after
 * release the off frame with the lit one fading out with the lamp.
 */
(function () {
  "use strict";

  var F0 = 440 * Math.pow(2, (80 - 69) / 12);           // 830.609 Hz
  var H = [0, 0,
    0.047863009232263824, 0.09660508789898133, 0.021877616239495523,
    0.011748975549395297, 0.0038904514499428043, 0.006760829753919818,
    0.0038904514499428043];
  var ATTACK = 0.004, RELEASE = 0.020, MIN_HOLD = 0.010;
  var LAMP_RISE = 0.040, LAMP_DECAY = 0.130, LN9 = Math.log(9);
  var DRIFT_HZ_AT_1K = 1.5;
  var SPRING_GAIN = 1 / 229.75;    // undoes the normalisation of spring.wav

  var keyEl = document.getElementById("key");
  var litEl = keyEl.querySelector(".lit");
  var downEl = keyEl.querySelector(".down");
  var offEl = keyEl.querySelector(".off");
  var levelEl = document.getElementById("level");
  var levelOut = document.getElementById("levelOut");

  // ------------------------------------------------------------ the table

  function harmNorm() {
    var pk = 0;
    for (var i = 0; i < 1024; i++) {
      var ph = 2 * Math.PI * i / 1024;
      var v = Math.sin(ph);
      for (var n = 2; n < H.length; n++) v += H[n] * Math.sin(n * ph);
      pk = Math.max(pk, Math.abs(v));
    }
    return pk > 1e-6 ? 1 / pk : 1;
  }
  var G_NORM = harmNorm();

  function dbToLin(db) { return Math.pow(10, db / 20); }

  // ------------------------------------------------------------ audio

  var ctx = null, osc = null, gateGain = null, levelGain = null;

  function ensureAudio() {
    if (ctx) {
      if (ctx.state !== "running") ctx.resume();
      return ctx;
    }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    // iPhone: play even with the ring switch on silent (Safari 16.4+).
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (e) {}
    ctx = new AC();

    var real = new Float32Array(H.length);
    var imag = new Float32Array(H.length);
    imag[1] = 1;
    for (var n = 2; n < H.length; n++) imag[n] = H[n];
    var wave = ctx.createPeriodicWave(real, imag, { disableNormalization: true });

    osc = ctx.createOscillator();
    osc.setPeriodicWave(wave);
    osc.frequency.value = F0;

    gateGain = ctx.createGain();
    gateGain.gain.value = 0;

    var hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 30;
    hp.Q.value = Math.SQRT1_2;

    levelGain = ctx.createGain();
    levelGain.gain.value = G_NORM * dbToLin(levelDb());

    osc.connect(gateGain);
    gateGain.connect(hp);
    hp.connect(levelGain);
    levelGain.connect(ctx.destination);
    loadSpring(levelGain);
    osc.start();          // free running, like the core
    if (ctx.state !== "running") ctx.resume();
    startDrift();
    return ctx;
  }

  // The spring return, in parallel with the dry tone after the level trim.
  function loadSpring(src) {
    if (!window.fetch) return;
    fetch("spring.wav").then(function (r) {
      if (!r.ok) throw new Error("spring.wav " + r.status);
      return r.arrayBuffer();
    }).then(function (data) {
      return new Promise(function (ok, fail) {
        var p = ctx.decodeAudioData(data, ok, fail);   // callback form for older Safari
        if (p && p.catch) p.catch(fail);
      });
    }).then(function (ir) {
      var conv = ctx.createConvolver();
      conv.normalize = false;          // before the buffer, or it rescales
      conv.buffer = ir;
      var wet = ctx.createGain();
      wet.gain.value = SPRING_GAIN;
      src.connect(conv);
      conv.connect(wet);
      wet.connect(ctx.destination);
    }).catch(function () { /* dry only */ });
  }

  // ------------------------------------------------------------ gate model
  // Segments {t0, from, to, len}. The value at any time is known, so a
  // new edge starts from exactly where the gain is, as in setGate().

  var segs = [];
  var gateOn = false, openedAt = 0, releaseTimer = 0;

  function segValue(s, t) {
    if (s.len <= 0 || t >= s.t0 + s.len) return s.to;
    var p = Math.max(0, (t - s.t0) / s.len);
    return s.from + (s.to - s.from) * (0.5 - 0.5 * Math.cos(Math.PI * p));
  }
  function envAt(t) {
    for (var i = segs.length - 1; i >= 0; i--)
      if (segs[i].t0 <= t) return segValue(segs[i], t);
    return 0;
  }

  function scheduleGate(on, t) {
    while (segs.length && segs[segs.length - 1].t0 >= t) segs.pop();
    var from = envAt(t), to = on ? 1 : 0;
    var len = (on ? ATTACK : RELEASE) * Math.abs(to - from);
    var s = { t0: t, from: from, to: to, len: len };
    segs.push(s);
    if (segs.length > 8) segs.splice(0, segs.length - 8);

    var g = gateGain.gain;
    g.cancelScheduledValues(t);
    // Ramp (not jump) to the model's value at t: the last kept event can
    // sit up to one ramp step before t, so this stays continuous.
    if (segs.length > 1) g.linearRampToValueAtTime(from, t);
    else g.setValueAtTime(from, t);
    if (len * ctx.sampleRate < 1) { g.setValueAtTime(to, t); return; }
    var steps = Math.min(64, Math.max(6, Math.ceil(len / 0.0004)));
    for (var i = 1; i <= steps; i++) {
      var ti = t + len * i / steps;
      g.linearRampToValueAtTime(segValue(s, ti), ti);
    }
  }

  function now() { return ctx.currentTime + 0.002; }

  function openGate() {
    if (!ctx || ctx.state !== "running") return false;
    var t = now();
    clearTimeout(releaseTimer);
    gateOn = true;
    openedAt = t;
    scheduleGate(true, t);
    return true;
  }

  function closeGate() {
    if (!gateOn) return;
    gateOn = false;
    var t = Math.max(now(), openedAt + MIN_HOLD);
    scheduleGate(false, t);
  }

  // ------------------------------------------------------------ the key

  var held = false, waitingStart = false;

  function press() {
    if (held) return;
    held = true;
    keyEl.setAttribute("aria-pressed", "true");
    if (!ensureAudio()) return;
    if (!openGate()) {
      // First press: the context is still starting. Open as soon as it
      // runs; a tap that ended meanwhile still plays its 10 ms blip.
      waitingStart = true;
      ctx.resume().then(function () {
        if (!waitingStart) return;
        waitingStart = false;
        openGate();
        if (!held) closeGate();
      });
    }
    kick();
  }

  function release() {
    if (!held) return;
    held = false;
    keyEl.setAttribute("aria-pressed", "false");
    if (!waitingStart) closeGate();
    kick();
  }

  keyEl.addEventListener("pointerdown", function (e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    // Touch captures the pointer by default; release it so sliding off
    // the key closes the gate, like a drag off the key in the plugin.
    if (keyEl.hasPointerCapture && keyEl.hasPointerCapture(e.pointerId))
      keyEl.releasePointerCapture(e.pointerId);
    press();
  });
  keyEl.addEventListener("pointerleave", release);
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);
  window.addEventListener("blur", release);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) release();
  });
  // Older iPhone Safari unlocks audio only on touchend; resume there too.
  document.addEventListener("touchend", function () {
    if (ctx && ctx.state !== "running") ctx.resume();
  }, { passive: true });
  keyEl.addEventListener("contextmenu", function (e) { e.preventDefault(); });
  keyEl.addEventListener("click", function (e) { e.preventDefault(); });

  function isSpace(e) { return e.code === "Space" || e.key === " "; }
  document.addEventListener("keydown", function (e) {
    if (!isSpace(e) || e.target === levelEl) return;
    e.preventDefault();
    if (!e.repeat) press();
  });
  document.addEventListener("keyup", function (e) {
    if (!isSpace(e) || e.target === levelEl) return;
    e.preventDefault();
    release();
  });

  // ------------------------------------------------------------ level

  function levelDb() { return Math.max(-36, Math.min(0, (isFinite(parseFloat(levelEl.value)) ? parseFloat(levelEl.value) : -18))); }

  function onLevel() {
    var db = levelDb();
    var txt = db + " dBFS";
    levelOut.textContent = txt;
    levelEl.setAttribute("aria-valuetext", txt);
    if (!levelGain) return;
    var target = G_NORM * dbToLin(db);
    var t = ctx.currentTime;
    levelGain.gain.cancelScheduledValues(t);
    if (!gateOn && envAt(t) === 0) levelGain.gain.setValueAtTime(target, t);   // quiet: snap
    else levelGain.gain.setTargetAtTime(target, t, 0.020);                     // 20 ms, as the core
  }
  levelEl.addEventListener("input", onLevel);
  onLevel();

  // ------------------------------------------------------------ drift

  var rng = 0x0D0F2025, driftW = 0, driftA = 0, driftB = 0, driftTimer = 0;
  var CTRL = 50;                                           // Hz
  var DRIFT_STEP = 0.5 * Math.sqrt(3) / Math.sqrt(CTRL);
  var DRIFT_LP = 1 - Math.exp(-1 / ((1 / (2 * Math.PI * 0.7)) * CTRL));

  function rand01() {
    rng ^= rng << 13; rng >>>= 0;
    rng ^= rng >>> 17;
    rng ^= rng << 5; rng >>>= 0;
    return rng / 4294967295;
  }
  function startDrift() {
    driftTimer = setInterval(function () {
      if (!ctx || ctx.state !== "running") return;
      driftW += DRIFT_STEP * (2 * rand01() - 1);
      if (driftW > 1) driftW = 2 - driftW;
      if (driftW < -1) driftW = -2 - driftW;
      driftA += (driftW - driftA) * DRIFT_LP;
      driftB += (driftA - driftB) * DRIFT_LP;
      var f = F0 * (1 + driftB * DRIFT_HZ_AT_1K / 1000);
      osc.frequency.setTargetAtTime(f, ctx.currentTime, 0.02);
    }, 1000 / CTRL);
  }

  // ------------------------------------------------------------ lamp

  var lamp = 0, lastT = -1, raf = 0;

  function draw() {
    if (held) {
      downEl.style.opacity = 1;
      offEl.style.opacity = 0;
      litEl.style.opacity = 0;
    } else {
      downEl.style.opacity = 0;
      offEl.style.opacity = 1;
      litEl.style.opacity = lamp > 0.004 ? Math.min(1, lamp) : 0;
    }
  }

  function frame(ts) {
    var t = ts / 1000;
    var dt = lastT < 0 ? 0.016 : Math.min(0.25, Math.max(0, t - lastT));
    lastT = t;
    var target = ctx ? envAt(ctx.currentTime) : 0;
    if (held && (!ctx || waitingStart)) target = 1;
    var tau = (target > lamp ? LAMP_RISE : LAMP_DECAY) / LN9;
    lamp += (target - lamp) * (1 - Math.exp(-dt / tau));
    if (target === 0 && lamp < 0.004) lamp = 0;
    draw();
    if (held || lamp > 0 || target > 0) raf = requestAnimationFrame(frame);
    else { raf = 0; lastT = -1; }
  }

  function kick() {
    draw();
    if (!raf) raf = requestAnimationFrame(frame);
  }
})();
