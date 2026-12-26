/* audio.js — ฝั่งหน้าเว็บของเรื่องเสียง
   - ฟังว่าคนพูดเป็นชายหรือหญิง (จากระดับเสียงสูง-ต่ำ) ทั้งเสียงต้นฉบับและเสียงแปล
   - VoiceGuard: ถ้าเสียงแปลโดดสลับชาย/หญิงผิดจากคนพูด สั่งล็อกให้เอง
   - createSpeaker / createMic: ตัวเล่นเสียงแปลและตัวรับเสียง (งานหนักอยู่ใน worklets.js) */
(() => {
  "use strict";

  // ---------- ระดับเสียง (F0) จาก PCM16 ทำงานที่ 8 kHz เพื่อให้เบา
  const FS = 8000, WIN = 400, LAG_MIN = 18, LAG_MAX = 114, HOP = 320, NEED = WIN + LAG_MAX + 2;
  class PitchTracker {
    constructor(rate) { this.D = Math.round(rate / FS); this.buf = new Float32Array(NEED + 8000); this.n = 0; this.acc = 0; this.c = 0; this.lp = 0; this.hp = 0; this.floor = 0.02; }
    push(pcm) {                                  // Int16Array -> [{f0, voiced}] เฟรมละ 40 ms
      const out = [];
      for (let i = 0; i < pcm.length; i++) {
        this.acc += pcm[i]; this.c++;
        if (this.c === this.D) {
          const x = this.acc / this.D / 32768; this.acc = 0; this.c = 0;
          this.lp += (x - this.lp) * 0.62;       // ตัดเสียงแหลม
          this.hp += (this.lp - this.hp) * 0.04; // ตัดเสียงฮัม
          this.buf[this.n++] = this.lp - this.hp;
          if (this.n >= NEED) { out.push(this.frame()); this.buf.copyWithin(0, HOP, this.n); this.n -= HOP; }
        }
      }
      return out;
    }
    frame() {
      const x = this.buf; let e0 = 0;
      for (let i = 0; i < WIN; i++) e0 += x[i] * x[i];
      const rms = Math.sqrt(e0 / WIN);
      this.floor = Math.min(this.floor * 1.01 + 1e-6, Math.max(rms, 0.0004));
      if (rms < Math.max(0.0025, this.floor * 2.2)) return { f0: 0, voiced: false };
      const r = new Float32Array(LAG_MAX + 2); let top = 0;
      let e1 = 0; for (let i = LAG_MIN - 1; i < LAG_MIN - 1 + WIN; i++) e1 += x[i] * x[i];
      for (let L = LAG_MIN - 1; L <= LAG_MAX + 1; L++) {
        let c = 0; for (let i = 0; i < WIN; i++) c += x[i] * x[i + L];
        r[L] = 2 * c / (e0 + e1 + 1e-9);
        e1 += x[L + WIN] * x[L + WIN] - x[L] * x[L];
        if (L >= LAG_MIN && L <= LAG_MAX && r[L] > top) top = r[L];
      }
      if (top < 0.6) return { f0: 0, voiced: false };
      for (let L = LAG_MIN; L <= LAG_MAX; L++) {  // ยอดแรกที่สูงใกล้เคียงยอดสูงสุด = คาบเสียงจริง
        if (r[L] >= top * 0.88 && r[L] >= r[L - 1] && r[L] >= r[L + 1]) {
          const d = r[L - 1] - 2 * r[L] + r[L + 1], off = d ? 0.5 * (r[L - 1] - r[L + 1]) / d : 0;
          return { f0: FS / (L + off), voiced: true };
        }
      }
      return { f0: 0, voiced: false };
    }
  }

  // ---------- แบ่งเป็นวลี แล้วตัดสินว่าแต่ละวลีเป็นเสียงชายหรือหญิง
  const at = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  function judge(list) {                         // บวก = หญิง, ลบ = ชาย
    const raw = at([...list].sort((a, b) => a - b), 0.5);
    const s = list.map((f) => (f < raw * 0.62 ? f * 2 : f > raw * 1.65 ? f / 2 : f)).sort((a, b) => a - b);  // แก้ค่าที่เพี้ยนไปเท่าตัว
    const mid = at(s, 0.5), low = at(s, 0.25);
    return { score: 0.6 * Math.log2(mid / 163) + 0.4 * Math.log2(low / 143), f0: mid };
  }
  const CLEAR = 0.1;
  class VoiceSense {
    constructor(rate, onPhrase) { this.trk = new PitchTracker(rate); this.onPhrase = onPhrase; this.reset(); }
    reset() { this.f = []; this.still = 0; this.t = 0; this.phrases = []; }
    push(pcm) {
      for (const fr of this.trk.push(pcm)) {
        this.t += 0.04;
        if (fr.voiced) { this.f.push(fr.f0); this.still = 0; } else this.still++;
        if (this.f.length && (this.still > 8 || this.f.length >= 50)) this.close();
      }
    }
    close() {
      const n = this.f.length;
      if (n >= 8) {
        const { score, f0 } = judge(this.f);
        const g = score > CLEAR ? "f" : score < -CLEAR ? "m" : "";
        const p = { t: this.t, dur: n * 0.04, score, f0, g };
        this.phrases.push(p);
        while (this.phrases.length && this.phrases[0].t < this.t - 20) this.phrases.shift();
        if (this.onPhrase) this.onPhrase(p);
      }
      this.f = [];
    }
    /* คนพูดล่าสุด: g = ชาย/หญิง, run = พูดต่อเนื่องด้วยเสียงเพศนี้กี่วิ, mixed = คุยกันสลับชายหญิง */
    read() {
      const clear = this.phrases.filter((p) => p.g); let flips = 0, run = 0, f = 0, w = 0;
      for (let i = 1; i < clear.length; i++) if (clear[i].g !== clear[i - 1].g) flips++;
      const g = clear.length ? clear[clear.length - 1].g : "";
      for (let i = clear.length - 1; i >= 0 && clear[i].g === g; i--) { run += clear[i].dur; f += clear[i].f0 * clear[i].dur; w += clear[i].dur; }
      return { g, run, mixed: flips >= 2, f0: w ? f / w : 0 };
    }
  }

  // ---------- กันเสียงแปลโดดสลับเพศ
  class VoiceGuard {
    constructor(cb) {
      this.cb = cb; this.in = new VoiceSense(16000, () => this.heardPhrase()); this.out = new VoiceSense(24000, (p) => this.spokePhrase(p));
      this.reset();
    }
    reset() { this.in.reset(); this.out.reset(); this.speaker = ""; this.f0 = 0; this.mixed = false; this.locked = ""; this.recent = []; this.quietUntil = 0; }
    /* ระบบจับได้เองว่าเปลี่ยนคลิป (ช้ากว่าความจริงไม่กี่วิ): เชื่อเสียงที่เพิ่งได้ยินล่าสุด ไม่ต้องเริ่มฟังใหม่ */
    nextClip() {
      const r = this.in.read(); this.locked = ""; this.recent = []; this.mixed = false;
      this.speaker = r.run >= 1 ? r.g : ""; this.f0 = r.f0; this.quietUntil = this.in.t + 5;
    }
    heard(pcm) { this.in.push(pcm); }            // เสียงต้นฉบับ 16 kHz
    spoke(pcm) { this.out.push(pcm); }           // เสียงแปล 24 kHz
    heardPhrase() {
      const r = this.in.read(); this.mixed = r.mixed; this.f0 = r.f0;
      if (r.mixed) {                             // คุยกันหลายคน: ปล่อยให้เลียนเสียงตามคนพูดแต่ละคน
        if (this.locked) { this.locked = ""; this.recent = []; this.cb.onUnlock(""); }
        this.speaker = ""; return;
      }
      if (!r.g || r.run < 2 || r.g === this.speaker) return;
      this.speaker = r.g; this.recent = []; this.quietUntil = this.in.t + 5;    // เสียงแปลตามหลังอยู่ รอก่อนค่อยตัดสิน
      if (this.locked && this.locked !== r.g) { this.locked = ""; this.cb.onUnlock(r.g); }
      this.cb.onSpeaker(r.g, r.f0);
    }
    spokePhrase(p) {
      if (this.locked || !this.speaker || this.mixed || !p.g || p.dur < 0.5 || this.in.t < this.quietUntil) return;
      this.recent.push(p.g === this.speaker ? 0 : 1); if (this.recent.length > 4) this.recent.shift();
      if (this.recent.reduce((a, b) => a + b, 0) >= 2) { this.locked = this.speaker; this.recent = []; this.cb.onLock(this.speaker); }
    }
  }

  // ---------- โหลดงานเสียง (ครั้งเดียวต่อ AudioContext)
  const ready = new WeakMap();
  function loadWorklets(ctx) {
    if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") return Promise.reject(new Error("no worklet"));
    if (!ready.has(ctx)) ready.set(ctx, ctx.audioWorklet.addModule("/js/worklets.js"));
    return ready.get(ctx);
  }

  /* ตัวเล่นเสียงแปล: push(ArrayBuffer PCM16 24k), hold(วิ), setSpeed(1.0-1.5), flush() */
  async function createSpeaker(ctx, dest, onState) {
    const state = { on: false, left: 0, rate: 1, endedAt: -1e9 };
    const update = (d) => { Object.assign(state, d); onState(state); };
    try {
      await loadWorklets(ctx);
      const node = new AudioWorkletNode(ctx, "speaker", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
      node.connect(dest);
      node.port.onmessage = ({ data: m }) => {
        if (m.ev === "end") { state.endedAt = ctx.currentTime; update({ on: false, left: 0, rate: 1 }); }
        else update({ on: true, left: m.left, rate: m.rate });
      };
      return {
        state, setSpeed: (v) => node.port.postMessage({ base: v }), hold: (s) => node.port.postMessage({ hold: s }),
        push: (ab) => node.port.postMessage({ pcm: ab }, [ab]), flush: () => { state.left = 0; node.port.postMessage({ flush: 1 }); },
      };
    } catch (e) {                                // เบราว์เซอร์เก่า: เล่นต่อกันธรรมดา ไม่เร่งความเร็ว
      let next = 0, wait = 0; const live = new Set();
      return {
        state, setSpeed() {}, hold: (s) => { wait = s; },
        push(ab) {
          const n = ab.byteLength >> 1, v = new DataView(ab), b = ctx.createBuffer(1, n, 24000), ch = b.getChannelData(0);
          for (let i = 0; i < n; i++) ch[i] = v.getInt16(i * 2, true) / 32768;
          const now = ctx.currentTime;
          if (next < now + 0.02) { next = now + 0.18 + wait; wait = 0; }
          const s = ctx.createBufferSource(); s.buffer = b; s.connect(dest); s.start(next); next += b.duration; live.add(s);
          update({ on: true, left: next - now, rate: 1 });
          s.onended = () => { live.delete(s); if (!live.size) { state.endedAt = ctx.currentTime; update({ on: false, left: 0 }); } };
        },
        flush() { for (const s of live) { try { s.stop(); } catch {} } live.clear(); next = 0; },
      };
    }
  }

  /* ตัวรับเสียง: ต่อจากไมค์หรือคลิป แล้วส่ง PCM16 16 kHz ก้อนละ 100 ms ให้ onChunk */
  async function createTap(ctx, source, onChunk) {
    const sink = ctx.createGain(); sink.gain.value = 0; sink.connect(ctx.destination);
    let node;
    try {
      await loadWorklets(ctx);
      node = new AudioWorkletNode(ctx, "down16", { numberOfInputs: 1, numberOfOutputs: 1 });
      node.port.onmessage = (e) => onChunk(e.data);
    } catch (e) {
      node = ctx.createScriptProcessor(4096, 1, 1);
      const step = ctx.sampleRate / 16000; let pos = 0, acc = 0, c = 0, out = new Int16Array(1600), i = 0;
      node.onaudioprocess = (ev) => {
        for (const v of ev.inputBuffer.getChannelData(0)) {
          acc += v; c++; pos++;
          if (pos >= step) {
            pos -= step; const s = Math.max(-1, Math.min(1, acc / c)); acc = c = 0; out[i++] = s * 32767;
            if (i === 1600) { onChunk(out.buffer); out = new Int16Array(1600); i = 0; }
          }
        }
      };
    }
    source.connect(node); node.connect(sink);
    return { stop() { try { source.disconnect(node); } catch {} try { node.disconnect(); sink.disconnect(); } catch {} if (node.port) node.port.onmessage = null; else node.onaudioprocess = null; } };
  }

  const api = { PitchTracker, VoiceSense, VoiceGuard, createSpeaker, createTap };
  if (typeof window !== "undefined") window.LiveAudio = api;
  if (typeof module !== "undefined") module.exports = api;
})();
