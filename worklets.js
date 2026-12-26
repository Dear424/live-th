/* worklets.js — งานเสียงที่ทำบนเธรดเสียงของเบราว์เซอร์
   down16  : ไมค์/คลิป (44.1k หรือ 48k) -> PCM16 mono 16 kHz ก้อนละ 100 ms
   speaker : เสียงแปล PCM16 24 kHz -> ลำโพง เร่งความเร็วได้โดยเสียงไม่แหลม (WSOLA) + ตัดช่องว่างเงียบเมื่อตามไม่ทัน */
"use strict";

/* แปลงอัตราสุ่มแบบต่อเนื่อง (windowed-sinc) เสียงชัดกว่าการเฉลี่ยตัวอย่าง */
class Resampler {
  constructor(from, to, zeros = 10) {
    this.step = from / to;
    const cut = Math.min(1, to / from) * 0.95, half = Math.ceil(zeros / cut), P = 64;
    this.half = half; this.taps = half * 2; this.P = P;
    this.table = new Float32Array((P + 1) * this.taps);
    for (let p = 0; p <= P; p++) {
      let sum = 0;
      for (let k = 0; k < this.taps; k++) {
        const d = k - half + 1 - p / P, x = Math.PI * d * cut, w = d / half;
        const win = Math.abs(w) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * w) + 0.08 * Math.cos(2 * Math.PI * w);
        sum += this.table[p * this.taps + k] = (x === 0 ? 1 : Math.sin(x) / x) * win;
      }
      for (let k = 0; k < this.taps; k++) this.table[p * this.taps + k] /= sum;
    }
    this.buf = new Float32Array(8192); this.len = half - 1; this.pos = half - 1;
  }
  /* รับ Float32Array คืน Float32Array ที่แปลงแล้ว (จำเศษไว้ต่อก้อนถัดไป) */
  process(input) {
    if (this.len + input.length > this.buf.length) {
      const bigger = new Float32Array((this.len + input.length) * 2); bigger.set(this.buf.subarray(0, this.len)); this.buf = bigger;
    }
    this.buf.set(input, this.len); this.len += input.length;
    const { buf, table, taps, half, P } = this;
    const out = new Float32Array(Math.max(0, Math.ceil((this.len - half - this.pos) / this.step) + 1));
    let n = 0;
    for (;;) {
      const base = Math.floor(this.pos);
      if (base + half >= this.len) break;
      const f = (this.pos - base) * P, p = Math.floor(f), w = f - p, a = p * taps, s0 = base - half + 1;
      let v = 0;
      if (w < 1e-6) for (let k = 0; k < taps; k++) v += buf[s0 + k] * table[a + k];
      else for (let k = 0; k < taps; k++) v += buf[s0 + k] * (table[a + k] + (table[a + taps + k] - table[a + k]) * w);
      out[n++] = v;
      this.pos += this.step;
    }
    const cut = Math.floor(this.pos) - half + 1;
    if (cut > 0) { const c = Math.min(cut, this.len); buf.copyWithin(0, c, this.len); this.len -= c; this.pos -= c; }
    return out.subarray(0, n);
  }
}

/* เร่ง/ชะลอเสียงพูดโดยคงระดับเสียงเดิม: เล่นตามธรรมชาติไปเรื่อย ๆ
   พอเหลื่อมจากเวลาที่ควรเป็นมากพอ ค่อยกระโดดไปจุดที่คลื่นเสียงเหมือนกันที่สุดแล้วไขว้เสียงให้เนียน */
const RATE = 24000, HOP = 288, SEEK = 216, MATCH = 360, GAP = 2400;
class Stretcher {
  constructor() {
    this.buf = new Float32Array(RATE * 4); this.len = 0;
    this.nat = 0;      // ตำแหน่งที่เสียงต่อเนื่องธรรมชาติ
    this.nom = 0;      // ตำแหน่งที่ควรอยู่ตามความเร็ว
    this.peak = 0.1; this.out = new Float32Array(HOP); this.up = new Float32Array(HOP);
    for (let i = 0; i < HOP; i++) this.up[i] = 0.5 - 0.5 * Math.cos(Math.PI * (i + 0.5) / HOP);
  }
  get left() { return (this.len - this.nat) / RATE; }
  push(f32) {
    if (this.len + f32.length > this.buf.length) {
      const cut = Math.max(0, Math.min(this.nat, Math.floor(this.nom)) - SEEK * 2);
      if (cut) { this.buf.copyWithin(0, cut, this.len); this.len -= cut; this.nat -= cut; this.nom -= cut; }
      if (this.len + f32.length > this.buf.length) {
        const b = new Float32Array((this.len + f32.length) * 2); b.set(this.buf.subarray(0, this.len)); this.buf = b;
      }
    }
    this.buf.set(f32, this.len); this.len += f32.length;
  }
  quiet(from, n) {
    if (from + n > this.len) return false;
    const lim = Math.max(0.004, this.peak * 0.035);
    for (let i = from; i < from + n; i += 3) if (Math.abs(this.buf[i]) > lim) return false;
    return true;
  }
  match() {            // หาจุดกระโดดที่คลื่นเสียงต่อกันสนิทที่สุด (หยาบก่อน แล้วละเอียด)
    const x = this.buf, a = this.nat, n = Math.min(MATCH, this.len - a), mid = Math.round(this.nom);
    const score = (q, inc) => {
      let c = 0, e = 1e-6;
      for (let i = 0; i < n; i += inc) { c += x[a + i] * x[q + i]; e += x[q + i] * x[q + i]; }
      return c / Math.sqrt(e);
    };
    const lo = Math.max(0, mid - SEEK), hi = mid + SEEK;
    let best = mid, top = -Infinity;
    for (let q = lo; q <= hi; q += 4) { const s = score(q, 4); if (s > top) { top = s; best = q; } }
    const c = best; top = -Infinity;
    for (let q = Math.max(lo, c - 4); q <= Math.min(hi, c + 4); q++) { const s = score(q, 1); if (s > top) { top = s; best = q; } }
    return best;
  }
  /* คืนเสียง 12 ms ถัดไป (null = ข้อมูลหมด) */
  step(rate, trim) {
    const { nat, out, up, buf } = this;
    if (nat + HOP > this.len) return null;
    let q = nat;
    if (trim && this.quiet(nat, GAP + HOP * 4)) { q = nat + GAP; this.nom = q; }
    else if (Math.abs(nat - this.nom) > SEEK) {
      if (Math.round(this.nom) + SEEK + MATCH <= this.len) q = this.match();
      else this.nom = nat + Math.sign(this.nom - nat) * SEEK;       // ยังมองข้างหน้าไม่พอ: เล่นต่อไปก่อน
    }
    if (q === nat) out.set(buf.subarray(nat, nat + HOP));
    else for (let i = 0; i < HOP; i++) out[i] = buf[nat + i] + (buf[q + i] - buf[nat + i]) * up[i];
    let pk = 0; for (let i = 0; i < HOP; i += 4) pk = Math.max(pk, Math.abs(out[i]));
    this.peak = Math.max(pk, this.peak * 0.9985);
    this.nat = q + HOP; this.nom += rate * HOP;
    return out;
  }
  /* เศษท้ายประโยค ค่อย ๆ เบาลง กันเสียงแตก */
  tail() {
    const n = this.len - this.nat, t = this.buf.slice(this.nat, this.len);
    for (let i = 0; i < n; i++) t[i] *= 1 - (i + 1) / n;
    this.len = this.nat = this.nom = 0;
    return t;
  }
  clear() { this.len = this.nat = this.nom = 0; }
  jumpTo(sec) { this.nat = Math.max(this.nat, this.len - Math.floor(sec * RATE)); this.nom = this.nat; }
}

/* เลือกความเร็วจากคิวที่ค้าง: คิวน้อย = พูดปกติ, มีคิว = เร็วตามที่ตั้ง, ค้างเยอะ = เร่งเพิ่ม */
function pickRate(left, base) {
  if (left < 0.08) return 0.95;
  if (left < 0.35) return 1 + (base - 1) * (left - 0.08) / 0.27;
  if (left < 1.2) return base;
  return Math.min(1.8, base + 0.4, base + (left - 1.2) * 0.16);
}

if (typeof registerProcessor !== "undefined") {
  registerProcessor("down16", class extends AudioWorkletProcessor {
    constructor() { super(); this.rs = new Resampler(sampleRate, 16000); this.out = new Int16Array(1600); this.i = 0; }
    process(inputs) {
      const chs = inputs[0];
      if (!chs || !chs[0]) return true;
      let x = chs[0];
      if (chs.length > 1) { x = new Float32Array(x.length); for (const c of chs) for (let i = 0; i < x.length; i++) x[i] += c[i] / chs.length; }
      const y = this.rs.process(x);
      for (let k = 0; k < y.length; k++) {
        const s = Math.max(-1, Math.min(1, y[k]));
        this.out[this.i++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.i === 1600) { this.port.postMessage(this.out.buffer, [this.out.buffer]); this.out = new Int16Array(1600); this.i = 0; }
      }
      return true;
    }
  });

  const START = 0.16, WAIT = 0.3, MAX_LEFT = 14, KEEP = 5;
  registerProcessor("speaker", class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.st = new Stretcher(); this.rs = new Resampler(RATE, sampleRate);
      this.fifo = new Float32Array(4096); this.head = 0; this.fill = 0;
      this.base = 1.15; this.rate = 1; this.on = false; this.hold = 0; this.waited = 0; this.told = 0;
      this.hush = 0;                                       // ท้ายคิวเป็นความเงียบล้วน ๆ กี่ตัวอย่าง
      this.port.onmessage = ({ data: m }) => {
        if (m.pcm) this.take(m.pcm);
        if (m.base) this.base = m.base;
        if (m.hold) this.hold = m.hold;
        if (m.flush) { this.st.clear(); this.hush = 0; this.head = this.fill = 0; if (this.on) { this.on = false; this.tell("end"); } }
      };
    }
    take(ab) {
      const v = new DataView(ab), n = ab.byteLength >> 1, f = new Float32Array(n); let top = 0;
      for (let i = 0; i < n; i++) { f[i] = v.getInt16(i * 2, true) / 32768; if (f[i] > top) top = f[i]; else if (-f[i] > top) top = -f[i]; }
      if (top < 0.004) { if (!this.on && !this.st.len) return; this.hush += n; } else this.hush = 0;   // เงียบนำหน้า: ไม่ต้องเข้าคิว
      this.st.push(f);
      if (this.st.left > MAX_LEFT) { this.st.jumpTo(KEEP); this.tell("skip"); }
    }
    tell(ev) { this.port.postMessage({ ev, left: this.st.left, rate: this.rate }); }
    put(y) {
      if (this.head) { this.fifo.copyWithin(0, this.head, this.head + this.fill); this.head = 0; }
      if (this.fill + y.length > this.fifo.length) { const b = new Float32Array((this.fill + y.length) * 2); b.set(this.fifo.subarray(0, this.fill)); this.fifo = b; }
      this.fifo.set(y, this.fill); this.fill += y.length;
    }
    process(_in, outputs) {
      const out = outputs[0][0], n = out.length, dt = n / sampleRate, left = this.st.left;
      if (!this.on) {
        if (this.hold > 0) this.hold -= dt;
        if (left > 0) this.waited += dt;
        if (this.hold <= 0 && (left >= START || (left > 0 && this.waited > WAIT))) { this.on = true; this.waited = 0; this.rate = 1; this.tell("start"); }
      }
      while (this.on && this.fill < n) {
        const l = this.st.left;
        if (this.hush > RATE * 0.35 && l * RATE <= this.hush) this.st.clear();    // เหลือแต่ความเงียบ: ถือว่าจบประโยค
        this.rate += (pickRate(l, this.base) - this.rate) * 0.12;
        const block = this.st.step(this.rate, l > 0.6 && this.base > 1);
        if (block) this.put(this.rs.process(block));
        else {
          this.put(this.rs.process(this.st.tail())); this.put(this.rs.process(new Float32Array(48)));
          this.on = false; this.tell("end");
        }
      }
      const k = Math.min(n, this.fill);
      out.set(this.fifo.subarray(this.head, this.head + k)); this.head += k; this.fill -= k;
      this.told += dt;
      if (this.on && this.told > 0.25) { this.told = 0; this.tell("play"); }
      return true;
    }
  });
}
if (typeof module !== "undefined") module.exports = { Resampler, Stretcher, pickRate, RATE, HOP };
