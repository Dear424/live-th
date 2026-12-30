/* app.js — ตัวควบคุมหน้าเว็บ: โหมด ปุ่ม การเชื่อมต่อ ซับ และเสียง */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const MAX_PARAS = 40;
  const ui = {};
  for (const id of ["status", "statusText", "lang", "voice", "speed", "url", "btnStart", "btnStop", "btnNew", "btnPick", "goRow", "now", "timer", "meter",
    "nHeard", "nWho", "nVoice", "nSpeed", "settings", "key", "keyState", "speak", "vol", "orig", "origRow", "pickM", "pickF", "tgt", "src", "tgtLang", "srcLang",
    "voiceBox", "paneYt", "paneFile", "file", "fileScreen", "video", "toast", "version"]) ui[id] = $(id);

  // ---------- ค่าที่จำไว้ในเครื่อง
  const store = {
    get(k, d) { try { const v = localStorage.getItem("liveth_" + k); return v === null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem("liveth_" + k, v); } catch {} },
  };
  const restore = (el, key, d) => { const v = store.get(key, d); el.value = v; if (el.value !== v) el.value = d; };
  restore(ui.lang, "lang", "th"); restore(ui.voice, "voice", "lock"); restore(ui.speed, "speed", "1.15");
  restore(ui.vol, "vol", "1"); restore(ui.orig, "orig", "0.2");
  ui.key.value = store.get("key", "");
  ui.speak.checked = store.get("speak", "1") === "1";
  let fontSize = parseInt(store.get("fs", "26"), 10) || 26;
  const applyFs = () => { document.documentElement.style.setProperty("--fs", fontSize + "px"); store.set("fs", String(fontSize)); };
  applyFs();

  // ---------- ชื่อภาษา
  const FLAG = { th: "🇹🇭", lo: "🇱🇦", en: "🇺🇸", ja: "🇯🇵", ko: "🇰🇷", zh: "🇨🇳", vi: "🇻🇳", my: "🇲🇲", km: "🇰🇭", id: "🇮🇩", ms: "🇲🇾", hi: "🇮🇳", ar: "🇸🇦",
    ru: "🇷🇺", de: "🇩🇪", fr: "🇫🇷", es: "🇪🇸", pt: "🇧🇷", it: "🇮🇹", tr: "🇹🇷", nl: "🇳🇱", pl: "🇵🇱", uk: "🇺🇦", fil: "🇵🇭", sv: "🇸🇪", bn: "🇧🇩", ta: "🇮🇳", ur: "🇵🇰", fa: "🇮🇷", he: "🇮🇱", el: "🇬🇷" };
  let names = null; try { names = new Intl.DisplayNames(["th"], { type: "language" }); } catch {}
  function langName(code) {
    const base = String(code || "").split(/[-_]/)[0].toLowerCase();
    if (!/^[a-z]{2,3}$/.test(base)) return "";
    let n = base; try { n = (names && names.of(base)) || base; } catch {}
    return ((FLAG[base] || "🌐") + " " + n).trim();
  }
  /* เผื่อ Gemini ไม่บอกรหัสภาษา: ดูจากตัวอักษร */
  const SCRIPTS = [["ja", /[\u3040-\u30ff]/g], ["ko", /[\uac00-\ud7af]/g], ["th", /[\u0e00-\u0e7f]/g], ["lo", /[\u0e80-\u0eff]/g], ["my", /[\u1000-\u109f]/g],
    ["km", /[\u1780-\u17ff]/g], ["ru", /[\u0400-\u04ff]/g], ["ar", /[\u0600-\u06ff]/g], ["hi", /[\u0900-\u097f]/g], ["he", /[\u0590-\u05ff]/g], ["el", /[\u0370-\u03ff]/g], ["zh", /[\u4e00-\u9fff]/g]];
  function guessLang(text) {
    for (const [code, re] of SCRIPTS) if ((text.match(re) || []).length >= Math.max(2, text.length * 0.12)) return code;
    return "";
  }

  // ---------- สถานะ
  let ctx = null, gainOut = null, speaker = null;
  let ws = null, mode = "mic", running = false, userStopped = false, fatal = false, retry = 0, retryTimer = 0;
  let tap = null, micStream = null, micNode = null, fileNode = null, origGain = null, fileReady = false;
  let wakeLock = null, t0 = 0, timerId = 0, mutedUntil = 0, heard = "", srcTail = "";

  function setStatus(text, kind = "") { ui.statusText.textContent = text; ui.status.className = "pill " + kind; }
  let toastTimer = 0;
  function toast(text, ms = 4200) {
    ui.toast.textContent = text; ui.toast.classList.add("on");
    clearTimeout(toastTimer); toastTimer = setTimeout(() => ui.toast.classList.remove("on"), ms);
  }

  // ---------- เสียงแปลเป็นเสียงใคร
  const WHO = { m: "👨 ผู้ชาย", f: "👩 ผู้หญิง" };
  const pickName = (g) => store.get("voice_" + g, "");
  let lockG = "";                                          // โหมดล็อกตามคนพูด: เพศที่ล็อกไว้ของคลิปนี้
  const guard = new LiveAudio.VoiceGuard({
    onSpeaker(g) {
      if (ui.voice.value === "lock" && !lockG) { lockG = g; send({ type: "voice", ...voiceSpec() }); toast(`🔒 ล็อกเสียงแปลเป็น${g === "m" ? "ผู้ชาย" : "ผู้หญิง"}ทั้งคลิปแล้ว`); }
      showVoice(); if (ui.voice.value === "auto") send({ type: "speaker", gender: g }); },
    onLock(g) {
      if (ui.voice.value !== "auto") return;
      send({ type: "voice", ...voiceSpec() }); showVoice();
      toast(`🔒 เสียงแปลเริ่มโดดสลับชาย-หญิง เลยล็อกเป็นเสียง${g === "m" ? "ผู้ชาย" : "ผู้หญิง"}ให้แล้ว`);
    },
    onUnlock() { if (ui.voice.value === "auto") send({ type: "voice", ...voiceSpec() }); showVoice(); },
  });
  function voiceSpec() {
    const v = ui.voice.value, g = v === "auto" ? guard.locked : v === "lock" ? lockG : v;
    return g ? { mode: "lock", gender: g, name: pickName(g) } : { mode: "auto", gender: guard.speaker };
  }
  function showVoice(live) {
    if (live) showVoice.live = live;
    const v = showVoice.live, s = voiceSpec();
    ui.nWho.textContent = guard.mixed ? "👥 หลายคน" : WHO[guard.speaker] || "กำลังฟัง";
    ui.nVoice.textContent = s.mode === "lock" ? `🔒 ${WHO[s.gender]}` + (v && v.mode === "lock" && v.name ? ` (${v.name})` : "") : ui.voice.value === "lock" ? "🔒 รอฟังว่าชายหรือหญิง" : "🪞 เหมือนคนพูด";
  }

  // ---------- เริ่มระบบเสียง (ต้องเรียกจากการแตะจอ บน iPhone/iPad)
  async function ensureAudio() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC({ latencyHint: "interactive" });
      window.__liveAudioCtx = ctx;
      gainOut = ctx.createGain(); gainOut.connect(ctx.destination);
      applyVolume();
    }
    if (ctx.state !== "running") await ctx.resume();
    const b = ctx.createBuffer(1, 1, ctx.sampleRate), s = ctx.createBufferSource();   // ปลดล็อกลำโพง iOS
    s.buffer = b; s.connect(ctx.destination); s.start();
    if (!speaker) {
      speaker = await LiveAudio.createSpeaker(ctx, gainOut, showSpeed);
      speaker.setSpeed(parseFloat(ui.speed.value));
    }
  }
  function applyVolume() {
    if (gainOut) gainOut.gain.value = ui.speak.checked ? parseFloat(ui.vol.value) : 0;
    if (origGain) origGain.gain.value = parseFloat(ui.orig.value);
  }
  function showSpeed(s) {                                   // สีเหลือง = กำลังเร่งให้ทัน
    ui.nSpeed.textContent = s.on ? s.rate.toFixed(2) + "x" : ""; ui.nSpeed.classList.toggle("late", s.on && s.left > 1.2);
  }

  function playPcm(ab) {
    if (!speaker || ab.byteLength < 2 || Date.now() < mutedUntil) return;
    if (ui.voice.value === "auto") guard.spoke(new Int16Array(ab.slice(0, ab.byteLength & ~1)));
    if (!ui.speak.checked) return;
    if (!speaker.state.on && !speaker.state.left && window.LiveInsights) {
      const d = window.LiveInsights.onSpeechStart(ctx, ctx.currentTime - speaker.state.endedAt);
      if (d) speaker.hold(d);
      speaker.state.left = 0.01;                          // กันเรียกซ้ำก่อนเริ่มเล่นจริง
    }
    speaker.push(ab);
  }

  // ---------- เสียงเข้า
  function onChunk(buf) {
    const a = new Int16Array(buf); let sum = 0;
    for (let k = 0; k < a.length; k += 8) sum += a[k] * a[k];
    ui.meter.style.width = Math.min(100, Math.sqrt(sum / (a.length / 8)) / 32768 * 400) + "%";
    if (ui.voice.value === "auto" || ui.voice.value === "lock") guard.heard(a);
    if (ws && ws.readyState === 1 && ws.bufferedAmount < 64000) ws.send(buf);   // เน็ตช้า: ทิ้งก้อน ไม่ให้ดีเลย์สะสม
  }
  async function startMic() {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, video: false,
    });
    micNode = ctx.createMediaStreamSource(micStream);
    tap = await LiveAudio.createTap(ctx, micNode, onChunk);
    micStream.getAudioTracks()[0].addEventListener("ended", () => {
      if (running && mode === "mic") { stop(false); setStatus("ไมค์ถูกปิด (สลับแอปหรือล็อกจอ) กดเริ่มฟังใหม่", "err"); }
    });
  }
  async function startFile() {
    if (!fileNode) {
      fileNode = ctx.createMediaElementSource(ui.video);
      origGain = ctx.createGain(); fileNode.connect(origGain); origGain.connect(ctx.destination);
    }
    applyVolume();
    tap = await LiveAudio.createTap(ctx, fileNode, onChunk);
  }
  function stopInput() {
    if (tap) { tap.stop(); tap = null; }
    if (micNode) { try { micNode.disconnect(); } catch {} micNode = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    if (mode === "file") ui.video.pause();
    ui.meter.style.width = "0%";
  }

  // ---------- ซับ
  const subs = { tgt: { el: ui.tgt, cur: null }, src: { el: ui.src, cur: null } };
  function addNode(which, node) {
    const { el } = subs[which], ph = el.querySelector(".placeholder"); if (ph) ph.remove();
    el.appendChild(node);
    while (el.children.length > MAX_PARAS) el.removeChild(el.firstChild);
  }
  function appendSub(which, text) {
    const s = subs[which], el = s.el, stick = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (!s.cur || (s.cur.textContent.length > 220 && /[\s.!?。…ๆ]$/.test(s.cur.textContent))) {
      s.cur = document.createElement("p"); s.cur.className = "para"; addNode(which, s.cur); text = text.replace(/^\s+/, "");
    }
    s.cur.textContent += text;
    if (stick) el.scrollTop = el.scrollHeight;
  }
  const breakSubs = () => { subs.tgt.cur = subs.src.cur = null; };
  function cutSubs(label) {
    for (const which of ["tgt", "src"]) {
      const s = subs[which]; s.cur = null;
      const last = s.el.lastElementChild;
      if (!last || last.className !== "para") continue;
      const d = document.createElement("div"); d.className = "cut"; d.textContent = label; addNode(which, d); s.el.scrollTop = s.el.scrollHeight;
    }
  }
  function clearSubs() { ui.tgt.innerHTML = ui.src.innerHTML = ""; breakSubs(); }

  function showHeard(code, name) {
    if (code) heard = code;
    const label = name || langName(heard);
    if (label) { ui.nHeard.textContent = label; ui.srcLang.textContent = label; }
  }

  /* คลิปใหม่: ลืมเรื่องเดิมทั้งบริบท เสียง และภาษา */
  function newClip(reason, info) {
    if (reason === "manual") guard.reset(); else guard.nextClip();
    lockG = guard.speaker;
    srcTail = "";
    if (reason === "manual") { heard = ""; ui.nHeard.textContent = "กำลังฟัง"; ui.srcLang.textContent = "ตรวจภาษาเอง"; }
    cutSubs(info ? `เรื่องใหม่: ${info}` : "คลิปใหม่"); showVoice();
    if (reason === "manual") {
      if (speaker) speaker.flush();
      if (ws) mutedUntil = Date.now() + 3500;              // ทิ้งคำแปลของคลิปเก่าที่ยังค้างอยู่
      if (window.LiveInsights) window.LiveInsights.newClip("manual");
      toast("🆕 เริ่มคลิปใหม่แล้ว บริบทเดิมเก็บไว้ในรายการคลิป");
    } else if (info) toast(`🆕 เปลี่ยนเรื่องแล้ว: ${info}`);
    send({ type: "fresh", reason, ...voiceSpec() });
  }

  // ---------- เชื่อมต่อ Gemini ตรงจากเครื่องนี้ (ดู live.js)
  const send = (obj) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  function openSocket() {
    return new Promise((resolve) => {
      const sock = new LiveDirect.LiveSocket({ lang: ui.lang.value, voice: voiceSpec() });
      sock.onopen = () => resolve(sock);
      sock.onmessage = (ev) => {
        if (sock !== ws && ws) return;
        if (typeof ev.data !== "string") return playPcm(ev.data);
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        handle(m);
      };
      sock.onclose = () => {
        if (ws !== sock) return;
        ws = null;
        if (!running || userStopped) return;
        if (fatal) { stop(false); if (!ui.status.classList.contains("err") && ui.status.classList.contains("live")) setStatus("หยุดแล้ว"); return; }
        reconnect();
      };
    });
  }
  function reconnect() {                                    // เน็ตสะดุด: ไมค์ยังเปิดอยู่ ต่อกลับให้เอง
    if (!running || userStopped) return;
    if (retry >= 6) { stop(false); setStatus("เน็ตหลุด กดเริ่มฟังใหม่อีกครั้ง", "err"); return; }
    retry++;
    setStatus(`เน็ตสะดุด กำลังต่อใหม่ (${retry}/6)`, "busy");
    clearTimeout(retryTimer);
    retryTimer = setTimeout(async () => {
      if (!running || userStopped) return;
      try { ws = await openSocket(); breakSubs(); } catch { reconnect(); }
    }, [400, 1000, 2000, 4000, 6000, 8000][retry - 1]);
  }

  function handle(m) {
    switch (m.type) {
      case "src": case "tgt": {
        if (Date.now() < mutedUntil) return;
        appendSub(m.type, m.text);
        if (m.type === "src") {
          srcTail = (srcTail + m.text).slice(-80);
          const code = m.lang || guessLang(srcTail);
          if (code && code !== "und") showHeard(code);
        }
        if (window.LiveInsights) window.LiveInsights.onText(m.type, m.text, heard);
        break;
      }
      case "turn": breakSubs(); break;
      case "voice":
        if (m.reason === "fresh") mutedUntil = 0;
        showVoice(m); break;
      case "error": fatal = true; setStatus("⚠️ " + m.msg, "err"); break;
      case "status":
        if (m.state === "live") { retry = 0; setStatus(m.msg, "live"); }
        else if (m.state === "idle") { fatal = true; setStatus(m.msg, ""); }
        else if (m.state === "stopped") fatal = true;
        else setStatus(m.msg || m.state, "busy");
    }
  }

  // ---------- เริ่ม / หยุด
  function setRunning(on) {
    running = on;
    ui.btnStart.hidden = on; ui.btnStop.hidden = !on; ui.btnNew.hidden = !on || mode === "file"; ui.now.hidden = !on;
    ui.btnPick.hidden = on || mode !== "file" || !fileReady;
    document.querySelectorAll(".tabs button").forEach((b) => { b.disabled = on; });
    if (window.LiveInsights) window.LiveInsights.onRunning(on);
    clearInterval(timerId);
    if (on) {
      t0 = Date.now(); ui.timer.textContent = "00:00";
      timerId = setInterval(() => {
        const s = Math.floor((Date.now() - t0) / 1000), h = Math.floor(s / 3600), p = (n) => String(n).padStart(2, "0");
        ui.timer.textContent = (h ? h + ":" : "") + p(Math.floor(s / 60) % 60) + ":" + p(s % 60);
      }, 1000);
    }
  }
  async function start() {
    if (running) return;
    if (!LiveGemini.getKey()) { needKey(); return; }
    if (mode === "file" && !fileReady) { ui.file.click(); return; }
    userStopped = fatal = false; retry = 0; mutedUntil = 0; heard = srcTail = "";
    guard.reset(); lockG = ""; showVoice({ mode: "auto" }); ui.nHeard.textContent = "กำลังฟัง";
    setRunning(true); setStatus("กำลังเริ่ม", "busy");
    try {
      await ensureAudio();
      if (mode === "mic") await startMic(); else await startFile();
      ws = await openSocket(); breakSubs();
      if (mode === "file") await ui.video.play().catch(() => toast("กดเล่นที่ตัววิดีโอได้เลย"));
      keepAwake();
    } catch (e) {
      const msg = e && e.name === "NotAllowedError" ? "ยังไม่ได้อนุญาตไมโครโฟน (ต้องเปิดผ่านลิงก์ https แล้วกดอนุญาต)" : (e && e.message) || String(e);
      stop(false); setStatus("⚠️ " + msg, "err");
    }
  }
  function stop(byUser = true) {
    userStopped = byUser || userStopped;
    clearTimeout(retryTimer);
    if (ws) { const s = ws; send({ type: "stop" }); ws = null; setTimeout(() => { try { s.close(1000); } catch {} }, 150); }
    stopInput(); if (speaker) speaker.flush();
    if (wakeLock) { try { wakeLock.release(); } catch {} wakeLock = null; }
    if (running) setRunning(false);
    if (byUser) setStatus("หยุดแล้ว");
  }
  async function keepAwake() { try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request("screen"); } catch {} }

  // ---------- โหมด
  function setMode(m) {
    if (running) return;
    if (mode === "yt" && m !== "yt" && window.LiveYouTube) window.LiveYouTube.close();
    mode = m;
    document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === m)));
    ui.voiceBox.hidden = m === "yt"; ui.paneYt.hidden = m !== "yt"; ui.paneFile.hidden = m !== "file"; ui.goRow.hidden = m === "yt"; ui.origRow.hidden = m !== "file";
    ui.btnStart.textContent = m === "mic" ? "🎙️ เริ่มฟัง" : fileReady ? "▶️ เล่นและแปล" : "🎬 เลือกคลิปในเครื่อง";
    ui.btnPick.hidden = m !== "file" || !fileReady;
  }
  ui.file.addEventListener("change", () => {
    const f = ui.file.files[0]; if (!f) return;
    if (ui.video.src) URL.revokeObjectURL(ui.video.src);
    ui.video.src = URL.createObjectURL(f); ui.fileScreen.hidden = false; fileReady = true;
    ui.btnStart.textContent = "▶️ เล่นและแปล"; ui.btnPick.hidden = false;
    if (window.LiveInsights) window.LiveInsights.newClip("file");
    ui.file.value = "";
  });
  ui.video.addEventListener("seeking", () => { if (speaker) speaker.flush(); });
  ui.video.addEventListener("ended", () => {
    if (running && mode === "file") { setStatus("คลิปจบแล้ว รอคำแปลท้ายสุด", "busy"); setTimeout(() => { if (running && ui.video.ended) { stop(false); setStatus("คลิปจบแล้ว"); } }, 7000); }
  });

  // ---------- คีย์ (เก็บในเครื่องนี้เท่านั้น ส่งให้ Google ที่เดียว)
  function showKey(text, kind = "") { ui.keyState.textContent = text; ui.keyState.className = "hint " + kind; }
  function needKey() { ui.settings.open = true; ui.key.scrollIntoView({ block: "center" }); ui.key.focus(); setStatus("ใส่ Gemini API key ก่อน", "busy"); }
  async function saveKey() {
    const key = LiveGemini.getKey(); store.set("key", key); voicesFor = ""; if (ui.settings.open) loadVoices();
    if (!key) { showKey(""); return; }
    showKey("กำลังเช็กคีย์");
    const err = await LiveGemini.checkKey(); if (key !== LiveGemini.getKey()) return;
    if (err) { showKey("⚠️ " + LiveGemini.friendly(err), "bad"); return; }
    if (store.get("key", "") === key) showKey("✅ คีย์ใช้ได้ จำไว้ในเครื่องนี้แล้ว", "good");
    else showKey("✅ คีย์ใช้ได้ แต่เบราว์เซอร์นี้ไม่ยอมให้จำ (โหมดส่วนตัว?) ต้องใส่ใหม่ทุกครั้ง", "good");
    if (!running) setStatus("พร้อม");
  }

  // ---------- รายชื่อเสียง (โหลดเมื่อเปิดตั้งค่า)
  let voicesFor = "";
  async function loadVoices() {
    const lang = ui.lang.value; if (voicesFor === lang) return;
    voicesFor = lang;
    for (const [g, el] of [["m", ui.pickM], ["f", ui.pickF]]) {
      try {
        const j = await LiveDirect.listVoices(lang, g);
        if (voicesFor !== lang) return;
        const keep = pickName(g); el.innerHTML = "";
        const opt = (v, t) => { const o = document.createElement("option"); o.value = v; o.textContent = t; return o; };
        el.appendChild(opt("", `อัตโนมัติ (${j.default})`));
        for (const v of j.voices) el.appendChild(opt(v.id, (v.native ? FLAG[lang] + " " : "") + v.label + (v.note ? ` · ${v.note}` : "")));
        el.value = keep; if (el.value !== keep) el.value = "";
      } catch { voicesFor = ""; return; }
    }
  }

  // ---------- ปุ่มและตัวเลือก
  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  ui.btnStart.addEventListener("click", start);
  ui.btnStop.addEventListener("click", () => stop(true));
  ui.btnNew.addEventListener("click", () => newClip("manual"));
  ui.btnPick.addEventListener("click", () => ui.file.click());
  ui.lang.addEventListener("change", () => {
    store.set("lang", ui.lang.value); showLang(); if (ui.settings.open) loadVoices();
    if (running) { const s = ws; ws = null; retry = 0; if (speaker) speaker.flush(); if (s) s.close(1000); setStatus("กำลังเปลี่ยนภาษา", "busy"); openSocket().then((n) => { ws = n; breakSubs(); }, reconnect); }
  });
  ui.voice.addEventListener("change", () => {
    store.set("voice", ui.voice.value); guard.reset(); lockG = ""; send({ type: "voice", ...voiceSpec() }); showVoice();
    if (running) toast(ui.voice.value === "auto" ? "🪞 เสียงแปลจะเลียนแบบคนพูด" : ui.voice.value === "lock" ? "🔒 จะล็อกเสียงให้ตรงกับคนพูดคนแรก" : `🔒 ใช้เสียง${ui.voice.value === "m" ? "ผู้ชาย" : "ผู้หญิง"}ตลอด`);
  });
  for (const [g, el] of [["m", ui.pickM], ["f", ui.pickF]]) el.addEventListener("change", () => {
    store.set("voice_" + g, el.value); const s = voiceSpec(); if (s.mode === "lock" && s.gender === g) send({ type: "voice", ...s });
  });
  ui.speed.addEventListener("change", () => { store.set("speed", ui.speed.value); if (speaker) speaker.setSpeed(parseFloat(ui.speed.value)); });
  ui.key.addEventListener("change", saveKey);
  $("keyForget").addEventListener("click", () => { ui.key.value = ""; saveKey(); toast("ลบคีย์ออกจากเครื่องนี้แล้ว"); });
  ui.speak.addEventListener("change", () => { store.set("speak", ui.speak.checked ? "1" : "0"); applyVolume(); if (!ui.speak.checked && speaker) speaker.flush(); });
  ui.vol.addEventListener("input", () => { store.set("vol", ui.vol.value); applyVolume(); });
  ui.orig.addEventListener("input", () => { store.set("orig", ui.orig.value); applyVolume(); });
  ui.settings.addEventListener("toggle", () => { if (ui.settings.open) loadVoices(); });
  $("fsPlus").addEventListener("click", () => { fontSize = Math.min(48, fontSize + 2); applyFs(); });
  $("fsMinus").addEventListener("click", () => { fontSize = Math.max(16, fontSize - 2); applyFs(); });
  $("btnClear").addEventListener("click", () => { clearSubs(); if (window.LiveInsights) window.LiveInsights.clearAll(); });

  function showLang() { ui.tgtLang.textContent = ui.lang.selectedOptions[0].textContent.trim(); }
  showLang(); showVoice(); setMode("mic");

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || !running) return;
    try { if (ctx && ctx.state !== "running") await ctx.resume(); } catch {}
    if (!wakeLock || wakeLock.released) keepAwake();
  });
  window.addEventListener("pagehide", () => stop(true));

  if (!window.isSecureContext) setStatus("ต้องเปิดผ่านลิงก์ https ถึงจะใช้ไมค์ได้", "err");
  if (!ui.key.value) { ui.settings.open = true; setStatus("ใส่ Gemini API key ก่อน", "busy"); }

  window.LiveApp = { newClip, toast, setStatus, clearSubs, appendSub, breakSubs, cutSubs, langName, showHeard, store,
    lang: () => ui.lang.value, speed: () => parseFloat(ui.speed.value) || 1, mode: () => mode };
})();
