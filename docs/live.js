/* live.js — แปลเสียงสดโดยต่อ Gemini ตรงจากเบราว์เซอร์ (แทน server.py)
   LiveSocket หน้าตาเหมือน WebSocket ของเซิร์ฟเวอร์เดิม: ส่ง PCM16 16 kHz + คำสั่ง JSON เข้าไป ได้ซับ + เสียง 24 kHz กลับมา
   เปลี่ยน session แบบไม่สะดุด: เปิดเส้นใหม่ให้พร้อมก่อน รอจังหวะเงียบค่อยสลับ แล้วให้เส้นเก่าพูดจนจบ */
(() => {
  "use strict";
  const G = window.LiveGemini, CFG = window.LiveConfig, MODEL = CFG.liveModel;
  const URL_WS = `wss://${G.HOST}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=`;
  const LANGS = { th: ["ไทย", "Thai"], lo: ["ลาว", "Lao"], en: ["อังกฤษ", "English"], ja: ["ญี่ปุ่น", "Japanese"], ko: ["เกาหลี", "Korean"], "zh-Hans": ["จีน", "Mandarin Chinese"],
    vi: ["เวียดนาม", "Vietnamese"], my: ["พม่า", "Burmese"], km: ["เขมร", "Khmer"], id: ["อินโดนีเซีย", "Indonesian"], ms: ["มาเลย์", "Malay"], hi: ["ฮินดี", "Hindi"],
    ar: ["อาหรับ", "Arabic"], ru: ["รัสเซีย", "Russian"], de: ["เยอรมัน", "German"], fr: ["ฝรั่งเศส", "French"], es: ["สเปน", "Spanish"] };
  const VOICE_SAFE = { m: "Puck", f: "Kore" };              // ใช้เมื่อเสียงที่ตั้งไว้ใช้ไม่ได้
  const QUEUE_CHUNKS = 60;                                  // เก็บเสียงเข้าไว้สูงสุด ~6 วิ แล้วทิ้งของเก่า
  const OPEN_TIMEOUT = 15, DRAIN_IDLE = 2, DRAIN_MAX = 12;  // วินาที
  const PAUSE_REFRESH = 80;                                 // เงียบต่อเนื่องกี่ก้อน (x100 ms) ถึงเปิด session ใหม่ กันเสียงเพี้ยนหลังหยุดนาน
  const RETRY_WAIT = [0.5, 1, 2, 4, 6, 8];                  // เน็ตมือถือหลุดบ่อย: ลองต่อใหม่รวมราว 20 วิ
  const STALL_BYTES = 80000;                                // ข้อมูลค้างส่งเกินนี้ติดกันนาน ๆ = เส้นตายแล้ว

  const caps = { system: true }, badVoices = new Set();     // จำว่าโมเดลไม่รับอะไร จะได้ไม่ต้องลองซ้ำ
  const now = () => performance.now() / 1000, sleep = (s) => new Promise((ok) => setTimeout(ok, s * 1000));

  // ---------- base64 <-> เสียง
  function toB64(buf) {
    const a = new Uint8Array(buf); let s = "";
    for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode.apply(null, a.subarray(i, i + 8192));
    return btoa(s);
  }
  function fromB64(b64) {
    const s = atob(b64.replace(/-/g, "+").replace(/_/g, "/")), a = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
    return a.buffer;
  }
  function peakOf(buf, step = 8) {
    const a = new Int16Array(buf, 0, buf.byteLength >> 1); let top = 0;
    for (let i = 0; i < a.length; i += step) { const v = Math.abs(a[i]); if (v > top) top = v; }
    return top;
  }

  // ---------- เสียงและสไตล์คำแปล
  function readVoice(o) {
    const gender = o.gender === "m" || o.gender === "f" ? o.gender : "", lock = o.mode === "lock" && !!gender, name = String(o.name || "");
    return { mode: lock ? "lock" : "auto", gender, name: lock && /^[A-Za-z0-9][\w .-]{0,60}$/.test(name) ? name : "" };
  }
  const sameVoice = (a, b) => a.mode === b.mode && a.gender === b.gender && a.name === b.name;

  /* บอกสไตล์คำแปล: พูดธรรมชาติ สั้นกระชับ (จะได้ตามทัน) และใช้คำลงท้ายให้ตรงเพศคนพูด */
  function instruction(lang, gender) {
    const lines = [
      `Interpret into natural, everyday spoken ${LANGS[lang][1]}, the way a native speaker would really say it, not word for word.`,
      "Be compact: the translation must not take longer to say than the original. Drop filler words, stutters and false starts.",
      "Keep the attitude: jokes stay funny, slang stays casual, anger stays sharp, politeness stays polite.",
      "Keep names, brands, numbers, prices and units exact.",
    ];
    if (lang === "th") {
      lines.push({
        m: "The speaker is a man: use ผม and ครับ wherever a pronoun or polite particle is needed. Never use ค่ะ, คะ, ดิฉัน or หนู for him.",
        f: "The speaker is a woman: use ฉัน and ค่ะ/คะ wherever a pronoun or polite particle is needed. Never use ครับ or ผม for her.",
      }[gender] || "Match pronouns and polite particles to the speaker's voice: ผม/ครับ for a man, ฉัน/ค่ะ/คะ for a woman. Keep the same choice for the same speaker; never mix them.");
    } else {
      if (lang === "lo") lines.push("Use Lao as spoken in Vientiane, with Lao words rather than Thai words.");
      const who = { m: "The speaker is a man", f: "The speaker is a woman" }[gender];
      lines.push((who ? who + ": " : "Match the speaker's gender by voice: ") + "keep any gendered wording consistent with that throughout.");
    }
    return lines.join("\n");
  }
  function setupMessage(lang, voice, [name, useSystem]) {
    const setup = {
      model: "models/" + MODEL,
      generationConfig: { responseModalities: ["AUDIO"], translationConfig: { targetLanguageCode: lang, echoTargetLanguage: false } },
      inputAudioTranscription: {}, outputAudioTranscription: {},        // ไม่ระบุภาษา = ตรวจเองทุกภาษา
    };
    if (useSystem) setup.systemInstruction = { parts: [{ text: instruction(lang, voice.gender) }] };
    if (name) setup.generationConfig.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: name } } };   // ไม่ใส่ = เลียนเสียงคนพูด
    return { setup };
  }
  /* ลำดับที่จะลองเปิด session: แบบเต็มก่อน ถ้าโมเดลไม่รับตัวเลือกไหนค่อยถอยทีละขั้น */
  function configPlan(voice) {
    let names = [null];
    if (voice.mode === "lock") names = [...new Set([voice.name, CFG.voices[voice.gender], VOICE_SAFE[voice.gender]])].filter((n) => n && !badVoices.has(n)).concat(null);
    return names.flatMap((n) => (caps.system ? [true, false] : [false]).map((s) => [n, s]));
  }
  function learn(failed, ok) {
    if (!ok[1] && failed.some(([n, s]) => n === ok[0] && s)) caps.system = false;
    for (const [n] of failed) if (n && n !== ok[0]) badVoices.add(n);
  }
  function liveError(e) {                                   // [ข้อความ, ควรลองต่อใหม่ไหม]
    const kind = G.errKind(e);
    if (kind === "key") return ["Gemini API key ใช้ไม่ได้ เช็กคีย์ใน ⚙️ ตั้งค่า", false];
    if (kind === "quota") return ["โควตา Gemini เต็มหรือเรียกถี่เกินไป รอสักครู่แล้วเริ่มใหม่", false];
    if (kind === "missing") return [`คีย์นี้ใช้โมเดล ${MODEL} ไม่ได้ (เช็กชื่อโมเดลใน config.js)`, false];
    if (kind === "config") return ["Gemini ไม่รับค่าที่ตั้งไว้ (เช็ก config.js)", false];
    return [kind === "net" ? "เน็ตสะดุด" : "การเชื่อมต่อ Gemini สะดุด", true];
  }

  // ---------- หาจังหวะเงียบจากเสียงเข้า
  class Meter {
    constructor() { this.speech = 1600; this.quietRun = 0; this.loud = 0; }
    feed(buf) {
      const peak = peakOf(buf);
      this.speech = Math.max(peak, this.speech * 0.997, 800);
      if (peak < Math.max(260, this.speech * 0.16)) this.quietRun++; else { this.quietRun = 0; this.loud++; }
    }
  }

  // ---------- 1 เส้น = 1 session กับ Gemini
  class Link {
    constructor(bridge, voice, reason) {
      Object.assign(this, { bridge, voice, reason, sock: null, open: false, usedVoice: null, ended: false, finishing: false, error: null,
        queue: [], got: 0, openedAt: 0, lastOut: 0, turnDone: false, cut: false, draining: false });
      this.ready = new Promise((ok) => { this.setReady = ok; });      // เปิดได้แล้ว หรือพังไปแล้ว
      this.run();
    }
    async run() {
      try { await this.openAndReceive(); } catch (e) { this.error = this.error || e; }
      this.open = false; this.ended = true; this.setReady();
      this.bridge.linkEnded(this); this.bridge.wake();
    }
    async openAndReceive() {
      const failed = []; let lastErr = null;
      for (const plan of configPlan(this.voice)) {
        if (this.finishing) return;
        this.openedAt = 0;
        try { await this.session(plan, failed); return; } catch (e) {
          this.open = false;
          const early = !this.openedAt || (!this.got && now() - this.openedAt < 4);
          if (G.errKind(e) !== "config" || !early || this.finishing) throw e;
          failed.push(plan); lastErr = e;
          console.warn("setup rejected", plan, String(e.message).slice(0, 200));
        }
      }
      throw lastErr || new Error("no config to try");
    }
    session(plan, failed) {                                 // จบเงียบ ๆ = ปิดปกติ, throw = หลุด
      return new Promise((done, bad) => {
        const sock = (this.sock = new WebSocket(URL_WS + encodeURIComponent(G.getKey())));
        const decoder = new TextDecoder(); let opened = false;
        sock.binaryType = "arraybuffer";
        this.closeNow = () => { sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null; try { sock.close(1000); } catch {} done(); };
        sock.onopen = () => { opened = true; sock.send(JSON.stringify(setupMessage(this.bridge.lang, this.voice, plan))); };
        sock.onmessage = (ev) => {
          let m; try { m = JSON.parse(typeof ev.data === "string" ? ev.data : decoder.decode(ev.data)); } catch { return; }
          if (m.setupComplete && !this.open) {
            this.open = true; this.openedAt = now(); this.usedVoice = plan[0];
            if (failed.length) learn(failed, plan);
            this.setReady(); this.bridge.wake(); this.bridge.pump();
          }
          this.got += m.setupComplete ? 0 : 1; this.handle(m);
        };
        sock.onclose = async (ev) => {
          this.open = false;
          if (this.finishing || ev.code === 1000) return done();
          if (this.error) return bad(this.error);
          if (!opened) {                                    // เบราว์เซอร์ไม่บอกว่าโดนปฏิเสธเพราะอะไร: ถามผ่าน REST แทน
            const why = navigator.onLine === false ? null : await G.checkKey();
            return bad(why || new G.GeminiError("connect failed", { net: true }));
          }
          bad(new G.GeminiError(`${ev.code} ${ev.reason}`, { code: ev.code, net: ev.code === 1006 }));
        };
      });
    }
    handle(m) {
      if (m.goAway && this.bridge.active === this) this.bridge.requestSwitch("goaway", 20);
      const sc = m.serverContent; if (!sc) return;
      const out = []; let talking = false;
      const src = sc.inputTranscription, tgt = sc.outputTranscription;
      if (src && src.text) out.push({ type: "src", text: src.text, lang: src.languageCode || "" });
      if (tgt && tgt.text) { out.push({ type: "tgt", text: tgt.text }); talking = true; }
      for (const p of (sc.modelTurn && sc.modelTurn.parts) || []) {
        if (!p.inlineData || !p.inlineData.data) continue;
        const pcm = fromB64(p.inlineData.data); if (pcm.byteLength <= 4) continue;      // PCM16 24 kHz
        out.push(pcm); talking = talking || peakOf(pcm, 16) > 160;                      // เสียงเงียบไม่นับว่ายังพูดอยู่
      }
      if (sc.turnComplete) { this.turnDone = true; out.push({ type: "turn" }); }
      if (talking) this.lastOut = now();
      if (out.length) this.bridge.emitFrom(this, out);
    }
    send(buf) { this.sock.send(JSON.stringify({ realtimeInput: { audio: { data: toB64(buf), mimeType: "audio/pcm;rate=16000" } } })); }
    finish() { if (this.finishing || this.ended) return; this.finishing = true; this.open = false; if (this.closeNow) this.closeNow(); }
    break(e) { if (this.ended || this.finishing) return; this.error = this.error || e; this.open = false; if (this.closeNow) this.closeNow(); }
    /* เลิกส่งเสียงเข้าเส้นนี้ แต่รอให้พูดคำแปลที่ค้างจนจบก่อนปิด */
    async drain() {
      if (this.draining || this.ended) return;
      this.draining = true; this.turnDone = false; const start = now();
      try { if (this.open) this.sock.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch {}
      while (!this.ended) {
        await sleep(0.1);
        const quiet = now() - Math.max(this.lastOut, start);
        if ((this.turnDone && quiet > 0.4) || quiet > DRAIN_IDLE || now() - start > DRAIN_MAX) break;
      }
      this.finish();
    }
  }

  // ---------- 1 การฟัง = 1 LiveSocket
  class LiveSocket {
    constructor({ lang, voice }) {
      Object.assign(this, { lang: LANGS[lang] ? lang : "th", voice: readVoice(voice), readyState: 0, onopen: null, onmessage: null, onclose: null,
        stopped: false, audio: [], order: [], active: null, next: null, latest: null, swapBy: 0, want: null, switching: null, meter: new Meter(),
        lastInput: now(), stalled: 0, wakeUp: () => {}, awake: false, offline: false });
      this.onNet = (ev) => {                                // เปลี่ยน Wi-Fi/4G: เส้นเดิมมักตายเงียบ ๆ ให้ต่อใหม่ทันที
        if (ev.type === "offline") { this.offline = true; return; }
        if (this.offline && this.active) this.active.break(new G.GeminiError("network changed", { net: true }));
        this.offline = false; this.wake();
      };
      window.addEventListener("offline", this.onNet); window.addEventListener("online", this.onNet);
      this.watch = setInterval(() => this.watchdog(), 5000);
      setTimeout(() => { if (this.stopped) return; this.readyState = 1; if (this.onopen) this.onopen(); this.guard(); }, 0);
    }
    // ---------- หน้าตาแบบ WebSocket ให้ app.js ใช้
    get bufferedAmount() { const s = this.active && this.active.open && this.active.sock; return s ? s.bufferedAmount * 0.72 : 0; }   // คิดกลับเป็นขนาดก่อนแปลง base64
    send(data) { if (this.stopped) return; if (typeof data === "string") this.command(JSON.parse(data)); else this.pushAudio(data); }
    close() { this.end(); }
    out(data) { if (!this.stopped && this.onmessage) this.onmessage({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) }); }
    status(state, msg = "") { this.out({ type: "status", state, msg }); }
    end() {
      if (this.stopped) return;
      this.status("stopped", "หยุดแล้ว"); this.stopped = true; this.readyState = 3;
      clearInterval(this.watch); window.removeEventListener("offline", this.onNet); window.removeEventListener("online", this.onNet);
      for (const k of new Set([...this.order, this.active, this.next, this.latest])) if (k) k.finish();
      this.order = []; this.audio = []; this.wake();
      setTimeout(() => { if (this.onclose) this.onclose({ code: 1000 }); }, 0);
    }
    async guard() {
      try { await this.supervisor(); } catch (e) { console.error(e); this.out({ type: "error", msg: "เกิดข้อผิดพลาด: " + String(e.message || e).slice(0, 160) }); }
      this.end();
    }

    // ---------- ส่งผลออกทีละเส้น ไม่ให้เสียงสองเส้นปนกัน
    emitFrom(link, items) {
      if (this.order[0] === link) for (const it of items) this.out(it);
      else if (this.order.includes(link)) link.queue.push(...items);
    }
    linkEnded(link) {
      const i = this.order.indexOf(link); if (i < 0) return;
      this.order.splice(i, 1);
      while (i === 0 && this.order.length) {                // เส้นถัดไปพูดต่อ: ปล่อยผลที่ค้างไว้
        const head = this.order[0];
        for (const it of head.queue.splice(0)) this.out(it);
        if (!head.ended) break;
        this.order.shift();
      }
    }

    // ---------- คำสั่งจากหน้าเว็บ
    command(o) {
      if (o.type === "stop") this.end();
      else if (o.type === "voice") {                        // เปลี่ยนเสียง: เลียนเสียง / ล็อกชาย / ล็อกหญิง
        const v = readVoice(o); if (!sameVoice(v, this.voice)) { this.voice = v; this.requestSwitch("voice", 2.5); }
      } else if (o.type === "speaker") {                    // ฟังออกว่าคนพูดเป็นชาย/หญิง
        const g = o.gender;
        if (this.voice.mode === "auto" && (g === "m" || g === "f") && g !== this.voice.gender) {
          const known = this.latest ? this.latest.voice.gender : "";
          this.voice = { ...this.voice, gender: g };
          if (known && known !== g) this.requestSwitch("speaker", 4);                   // คำลงท้ายที่สั่งไว้ผิดเพศแล้ว
        }
      } else if (o.type === "fresh") {                      // คลิปใหม่: ลืมเสียง ภาษา และเรื่องเดิม
        const manual = o.reason === "manual"; this.voice = readVoice(o);
        this.requestSwitch("fresh", manual ? 1.2 : 12, !manual, manual);
      }
    }
    watchdog() {
      const idle = now() - this.lastInput;
      if (idle > CFG.idleSeconds) { this.status("idle", `ไม่มีเสียงเข้ามา ${Math.floor(idle)} วิ ปิดให้ก่อนเพื่อประหยัดโควตา`); this.end(); return; }
      const a = this.active;                                // ข้อมูลค้างส่งไม่ลดลงเลย 10 วิ = เส้นตายแล้ว
      this.stalled = a && a.open && a.sock.bufferedAmount > STALL_BYTES ? this.stalled + 1 : 0;
      if (this.stalled >= 2) { this.stalled = 0; a.break(new G.GeminiError("send stalled", { net: true })); }
    }

    // ---------- เปิด / สลับ / ต่อใหม่
    wake() { this.awake = true; this.wakeUp(); }
    async rest(sec) {                                       // รอจนกว่าจะมีอะไรเปลี่ยน หรือครบเวลา
      if (!this.awake) await Promise.race([new Promise((ok) => { this.wakeUp = ok; }), ...(sec ? [sleep(sec)] : [])]);
      this.awake = false;
    }
    async pause(sec) { const until = now() + sec; while (!this.stopped && now() < until) await sleep(0.05); }
    requestSwitch(reason, maxWait, optional = false, cut = false) {
      const prev = this.want || this.switching;
      if (prev) { optional = optional && prev.optional; cut = cut || prev.cut; }        // มีคำขอเดิมค้างอยู่: รวมกัน ไม่ให้คำขอสำคัญหาย
      this.want = { reason, maxWait, optional, cut }; this.wake();
    }
    activate(link) {
      const old = this.active; this.active = link; this.next = this.switching = null; this.meter.loud = 0;
      if (old && old !== link) { if (link.cut) { this.order = []; old.finish(); } else old.drain(); }
      this.order.push(link);
      link.ready.then(() => { if (!link.ended) this.out({ type: "voice", mode: link.usedVoice ? "lock" : "auto", gender: link.voice.gender, name: link.usedVoice || "", reason: link.reason }); });
    }
    async waitReady(link) {
      let late = false;
      await Promise.race([link.ready, sleep(OPEN_TIMEOUT).then(() => { late = true; })]);
      if (late && !link.open && !link.ended) { link.break(new G.GeminiError("open timeout", { net: true })); await link.ready; }
      return !link.ended;
    }
    async supervisor() {
      if (!G.getKey()) { this.out({ type: "error", msg: G.NO_KEY }); return; }
      let failures = 0, reason = "start";
      while (!this.stopped) {
        // 1) ยังไม่มีเส้น หรือเส้นหลุด -> เปิดใหม่
        if (!this.active || this.active.ended) {
          const dead = this.active;
          if (this.next && !this.next.ended) { this.activate(this.next); this.pump(); continue; }        // มีเส้นสำรองเปิดรออยู่พอดี
          if (dead && dead.error) {
            const lived = dead.openedAt ? now() - dead.openedAt : 0; failures = lived > 8 ? 1 : failures + 1;
            const [text, retry] = liveError(dead.error);
            console.warn("link lost:", String(dead.error.message).slice(0, 300));
            if (!retry || failures > RETRY_WAIT.length) { this.out({ type: "error", msg: retry ? text + " กดเริ่มฟังใหม่อีกครั้ง" : text }); return; }
            this.status("reconnecting", `${text} กำลังต่อใหม่ (${failures}/${RETRY_WAIT.length})`);
            await this.pause(RETRY_WAIT[failures - 1]); if (this.stopped) return;
          } else if (dead) {
            failures = now() - dead.openedAt < 5 ? failures + 1 : 0;
            if (failures >= 5) { this.out({ type: "error", msg: "Gemini ปิดการเชื่อมต่อซ้ำ ๆ ลองเริ่มใหม่ภายหลัง" }); return; }
          }
          const link = (this.latest = new Link(this, this.voice, reason));
          this.active = null; this.activate(link);
          if (!(await this.waitReady(link)) || this.stopped) continue;
          reason = "reconnect"; this.pump();
          this.status("live", `กำลังฟัง แปลเป็น${LANGS[this.lang][0]}`);
          continue;
        }
        // 2) มีคำขอเปลี่ยน session -> เปิดเส้นใหม่รอไว้ (เส้นเดิมยังทำงานอยู่)
        if (this.want) {
          const want = (this.switching = this.want); this.want = null;
          if (this.next) { this.next.finish(); this.next = null; }
          const link = (this.latest = new Link(this, this.voice, want.reason)); link.cut = want.cut;
          const ok = await this.waitReady(link); if (this.stopped) { link.finish(); return; }
          if (ok && !this.want) {
            this.swapBy = now() + want.maxWait; this.next = link;
            if (want.optional) sleep(Math.max(0, want.maxWait - 0.3)).then(() => {      // หาจังหวะเงียบไม่ได้ในเวลาที่กำหนด ก็ไม่ต้องสลับ
              if (this.next === link) { this.next = this.switching = null; link.finish(); }
            });
          } else {                                          // เปิดไม่ได้ หรือมีคำขอใหม่กว่าแทรก
            this.switching = null; if (link.error) console.warn("switch failed:", String(link.error.message).slice(0, 200));
            link.finish();
          }
          continue;
        }
        // 3) ไม่มีอะไรทำ รอ
        await this.rest();
      }
    }

    // ---------- ป้อนเสียงเข้า Gemini
    pushAudio(buf) {
      this.lastInput = now();
      if (this.audio.length >= QUEUE_CHUNKS) this.audio.shift();                        // เน็ตช้า: ทิ้งของเก่า ไม่ให้ดีเลย์สะสม
      this.audio.push(buf); this.pump();
    }
    pump() {
      while (this.audio.length && !this.stopped) {
        if (!this.active || !this.active.open) return;      // ระหว่างต่อใหม่ เสียงรอในคิว ไม่หาย
        const buf = this.audio.shift(), m = this.meter; m.feed(buf);
        if (this.next && this.next.open && (m.quietRun >= 2 || now() >= this.swapBy)) this.activate(this.next);
        else if (m.quietRun === PAUSE_REFRESH && m.loud > 100 && !this.next && !this.want && !this.switching) this.requestSwitch("pause", 6, true);
        try { this.active.send(buf); } catch (e) { this.active.break(e); }
      }
    }
  }

  // ---------- รายชื่อเสียงให้เลือก (โหมดล็อกชาย/หญิง)
  const CLASSIC = {
    f: [["Aoede", "โปร่ง สบาย ๆ"], ["Kore", "หนักแน่น"], ["Sulafat", "อบอุ่น"], ["Leda", "วัยรุ่น"], ["Achernar", "นุ่ม"], ["Callirrhoe", "เป็นกันเอง"], ["Despina", "ลื่นหู"], ["Vindemiatrix", "อ่อนโยน"], ["Zephyr", "สดใส"]],
    m: [["Charon", "เล่าเรื่องชัด"], ["Puck", "ร่าเริง"], ["Achird", "เป็นมิตร"], ["Algieba", "ลื่นหู"], ["Orus", "หนักแน่น"], ["Umbriel", "สบาย ๆ"], ["Enceladus", "เสียงลม นุ่ม"], ["Iapetus", "ชัด"], ["Algenib", "แหบ ทุ้ม"]],
  };
  const REGION = { th: "th-TH", lo: "lo-LA", en: "en-US", ja: "ja-JP", ko: "ko-KR", vi: "vi-VN" };
  async function listVoices(lang, gender) {                 // เสียงมาตรฐาน + เสียงเจ้าของภาษาจากคลังของ Google (ถ้าคีย์นี้เรียกดูได้)
    let found = [];
    if (G.getKey() && REGION[lang]) {
      const q = new URLSearchParams([["type", "prebuilt"], ["gender", gender === "m" ? "male" : "female"], ["language_code", REGION[lang]], ["language_code", lang], ["page_size", "40"]]);
      try {
        const j = await G.call("voices?" + q, { timeout: 10 });
        found = (j.voices || []).filter((v) => /^[A-Za-z0-9][\w .-]{0,60}$/.test(v.id || ""))
          .map((v) => ({ id: v.id, label: G.clip(v.display_name || v.id, 40), note: G.clip(v.persona || v.description, 60), native: true }));
      } catch (e) { console.warn("voice list unavailable"); }
    }
    const have = new Set(found.map((v) => v.id));
    const voices = [...found, ...CLASSIC[gender].filter(([n]) => !have.has(n)).map(([n, d]) => ({ id: n, label: n, note: d, native: false }))];
    return { default: CFG.voices[gender], voices: voices.filter((v) => !badVoices.has(v.id)) };
  }

  window.LiveDirect = { LiveSocket, listVoices, _test: { instruction, configPlan, setupMessage, readVoice, toB64, fromB64, badVoices, caps } };
})();
