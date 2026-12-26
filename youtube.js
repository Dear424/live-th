/* youtube.js — 📺 เปิดคลิป YouTube ในหน้านี้ พร้อมซับแปลที่ขึ้นตรงเวลา
   Gemini เป็นคนเปิดลิงก์ดูเอง (ดู youtube.py) เซิร์ฟเวอร์จึงไม่โดน YouTube บล็อก */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const STEP = 150, AHEAD = 70;                            // ขอซับทีละ 2 นาทีครึ่ง และเตรียมล่วงหน้า 70 วิ
  const el = {}; for (const id of ["url", "btnYt", "ytArea", "ytFrame", "ytCaption", "ytRecap", "ytRead", "ytInfo"]) el[id] = $(id);
  const app = window.LiveApp;
  let link = "", player = null, apiReady = null, run = 0, parts = new Map(), busy = false, timer = 0, shownKey = "", spoken = -1, playing = false, failed = 0, nextTry = 0;

  function videoId(url) {
    url = url.trim(); if (/^[\w-]{11}$/.test(url)) return url;
    const m = url.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/|embed\/|v\/))([\w-]{11})/i);
    return m ? m[1] : "";
  }
  function loadApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (!apiReady) apiReady = new Promise((ok, bad) => {
      window.onYouTubeIframeAPIReady = ok;
      const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api";
      s.onerror = () => { apiReady = null; bad(new Error("โหลดเครื่องเล่น YouTube ไม่ได้")); }; document.head.appendChild(s);
    });
    return apiReady;
  }
  const caption = (text, dim) => { el.ytCaption.textContent = text; el.ytCaption.classList.toggle("dim", !!dim); };
  const now = () => (player && player.getCurrentTime ? player.getCurrentTime() || 0 : 0);
  const total = () => (player && player.getDuration ? player.getDuration() || 0 : 0);
  const mmss = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
  async function post(path, body) {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Access-Token": app.token() }, body: JSON.stringify(body) });
    try { return await r.json(); } catch { throw new Error("เซิร์ฟเวอร์ตอบผิดปกติ (" + r.status + ")"); }
  }

  async function open() {
    const id = videoId(el.url.value);
    if (!id) { app.setStatus("ใส่ลิงก์ YouTube เท่านั้น คลิปจากที่อื่นใช้โหมดไมค์หรือไฟล์", "err"); return; }
    close(); const me = ++run;
    link = "https://www.youtube.com/watch?v=" + id;
    el.ytArea.hidden = false; caption("Gemini กำลังดูคลิปและเตรียมซับ รอประมาณครึ่งนาที", true); app.setStatus("กำลังเตรียมซับ", "busy");
    app.clearSubs(); if (window.LiveInsights) window.LiveInsights.newClip();
    fill(0, me);
    try {
      await loadApi(); if (me !== run) return;
      const box = $("ytFrame") || document.querySelector(".screen.yt").appendChild(Object.assign(document.createElement("div"), { id: "ytFrame" }));
      player = new window.YT.Player(box, {
        videoId: id, width: "100%", height: "100%", playerVars: { playsinline: 1, rel: 0, origin: location.origin },
        events: {
          onStateChange: (e) => { playing = e.data === 1; if (window.LiveInsights) window.LiveInsights.onRunning(playing); if (!playing && window.speechSynthesis) speechSynthesis.cancel(); },
          onError: (e) => { app.setStatus([101, 150, 153].includes(e.data) ? "เจ้าของคลิปไม่ให้เล่นนอก YouTube แต่กดสรุปทั้งคลิปได้" : "เปิดคลิปนี้ไม่ได้", "err"); },
        },
      });
    } catch (e) { app.setStatus("⚠️ " + e.message, "err"); }
    clearInterval(timer); timer = setInterval(tick, 200);
  }
  function close() {
    run++; clearInterval(timer); playing = false; parts = new Map(); busy = false; shownKey = ""; spoken = -1; failed = 0; nextTry = 0;
    if (window.LiveInsights && window.LiveInsights._state.running) window.LiveInsights.onRunning(false);
    if (window.speechSynthesis) speechSynthesis.cancel();
    if (player) { try { player.destroy(); } catch {} player = null; }
    el.ytArea.hidden = true; el.ytInfo.textContent = "";
  }

  // ---------- ขอซับทีละช่วง
  async function fill(i, me) {
    if (busy || parts.has(i) || Date.now() < nextTry) return;
    const start = i * STEP, len = total(); if (len && start >= len - 1) { parts.set(i, []); return; }
    busy = true;
    const before = (parts.get(i - 1) || []).slice(-6).map((l) => l.x).join("\n");
    el.ytInfo.textContent = "กำลังเตรียมซับช่วง " + mmss(start);
    try {
      const j = await post("/api/yt/subs", { url: link, lang: app.lang(), start, end: Math.round(len ? Math.min(len, start + STEP) : start + STEP), before });
      if (me !== run) return;
      if (!j.ok) throw new Error(j.error);
      parts.set(i, j.lines); failed = 0;
      if (j.language) app.showHeard(j.language);
      el.ytInfo.textContent = "ซับพร้อมถึง " + mmss(Math.min(len || 1e9, ready()));
      if (!playing) { if (now() < 1) caption(j.lines.length ? "ซับพร้อมแล้ว กดเล่นได้เลย" : "ช่วงแรกไม่มีเสียงพูด กดเล่นได้เลย", true); app.setStatus("ซับพร้อมแล้ว", "live"); }
    } catch (e) {
      if (me !== run) return;
      failed++; nextTry = Date.now() + Math.min(60000, 6000 * failed);
      app.setStatus("⚠️ " + e.message, "err"); el.ytInfo.textContent = "";
      if (!parts.size) caption(failed < 4 ? "ยังเตรียมซับไม่ได้ กำลังลองใหม่" : "เตรียมซับคลิปนี้ไม่ได้ ลองกดสรุปทั้งคลิป หรือใช้โหมดไมค์", true);
    } finally { if (me === run) busy = false; }
  }
  function ready() { let i = Math.floor(now() / STEP); while (parts.has(i)) i++; return i * STEP; }

  function tick() {
    const t = now(), i = Math.floor(t / STEP), me = run;
    if (failed < 4) {
      if (!parts.has(i)) fill(i, me);
      else if (t > (i + 1) * STEP - AHEAD || !playing) fill(i + 1, me);   // เตรียมช่วงถัดไปไว้ก่อน
    }
    const lines = parts.get(i); if (!lines) { if (playing) caption("กำลังตามเตรียมซับช่วงนี้", true); return; }
    let k = -1; while (k + 1 < lines.length && lines[k + 1].t <= t + 0.15) k++;
    const cur = k >= 0 ? lines[k] : null, key = i + ":" + k;
    if (key === shownKey) { if (cur && t - cur.t > 9 && playing) caption("", true); return; }
    shownKey = key; if (!cur || !playing) return;
    caption(cur.x, false);
    app.appendSub("tgt", cur.x + " "); if (/[.!?。…]$/.test(cur.x) || k % 4 === 3) app.breakSubs();
    if (window.LiveInsights) window.LiveInsights.onText("tgt", cur.x + " ", "");
    if (el.ytRead.checked && window.speechSynthesis && spoken !== key) read(cur.x);
    spoken = key;
  }
  function read(text) {                                    // ใช้เสียงอ่านของเครื่อง ไม่กินโควตา
    const u = new SpeechSynthesisUtterance(text.replace(/\[[^\]]*\]/g, "")), code = app.lang();
    u.lang = { th: "th-TH", lo: "lo-LA", en: "en-US", ja: "ja-JP", ko: "ko-KR", "zh-Hans": "zh-CN" }[code] || code;
    u.rate = Math.min(1.6, app.speed() * 1.05);
    if (speechSynthesis.pending) speechSynthesis.cancel(); // ตามไม่ทัน: ข้ามไปประโยคล่าสุด
    speechSynthesis.speak(u);
  }

  el.ytRecap.addEventListener("click", async () => {
    const me = run; el.ytRecap.disabled = true; el.ytRecap.textContent = "⏳ กำลังดูทั้งคลิปให้";
    try {
      const j = await post("/api/yt/recap", { url: link, lang: app.lang() });
      if (me !== run) return;
      if (j.ok) window.LiveInsights.setRecap(j.data); else app.setStatus("⚠️ " + j.error, "err");
    } catch (e) { app.setStatus("⚠️ " + e.message, "err"); }
    finally { el.ytRecap.disabled = false; el.ytRecap.textContent = "🧾 สรุปทั้งคลิปให้เลย"; }
  });
  el.ytRead.checked = app.store.get("ytRead", "0") === "1";
  el.ytRead.addEventListener("change", () => {
    app.store.set("ytRead", el.ytRead.checked ? "1" : "0");
    if (!window.speechSynthesis) return app.toast("เครื่องนี้ไม่มีเสียงอ่าน");
    if (el.ytRead.checked) { app.toast("ใช้เสียงอ่านของเครื่อง แนะนำให้ลดเสียงคลิปลงหน่อย"); speechSynthesis.speak(new SpeechSynthesisUtterance(" ")); } else speechSynthesis.cancel();
  });
  el.btnYt.addEventListener("click", open);
  el.url.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
  el.url.addEventListener("paste", () => setTimeout(() => { if (videoId(el.url.value)) open(); }, 50));
  window.LiveYouTube = { open, close, videoId };
})();
