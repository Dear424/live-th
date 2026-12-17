/* insights.js — การ์ด 🧠 บริบท + สรุปทั้งหมด + เสียงแจ้งเตือน "ติ๊ด" สำหรับ live-th */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const INTERVAL = 45000, FIRST_AFTER = 20000, MIN_NEW = 120, RECENT_MS = 180000, FULL_CAP = 80000;
  const store = {
    get(k, d) { try { const v = localStorage.getItem("liveth_" + k); return v === null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem("liveth_" + k, v); } catch {} },
  };
  const st = { running: false, src: [], tgt: [], fullSrc: "", fullTgt: "", newChars: 0, lastReq: 0,
    startedAt: 0, stoppedAt: 0, busy: false, prev: null, moods: [], topics: [], timer: 0, testCtx: null };

  // ---------- style
  const css = document.createElement("style");
  css.textContent = `
  #insightMount [hidden]{display:none!important}
  .ins{display:flex;flex-direction:column;gap:8px}
  .ins-head{display:flex;align-items:center;gap:8px;font-weight:700;font-size:16px}
  .ins-type{font-size:12px;font-weight:600;color:var(--accent2);background:var(--panel2);padding:3px 10px;border-radius:999px;
    max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ins-head .sp{flex:1}
  .ins-mini{min-height:38px;font-size:14px;padding:0 12px;border-radius:10px;background:var(--panel2);color:var(--text);font-weight:600}
  .ins-row{display:flex;gap:10px;align-items:flex-start;font-size:17px;line-height:1.45}
  .ins-row>b{flex:none;width:30px;text-align:center;font-size:20px}
  .ins-emoji{font-size:26px!important;width:auto!important;min-width:30px}
  .ins-bar{color:var(--warn);letter-spacing:1px;font-size:14px;white-space:nowrap}
  .ins ul{margin:2px 0 0 40px;padding:0;font-size:16px;line-height:1.5}
  .ins li{margin:2px 0}
  .ins-terms{display:flex;flex-wrap:wrap;gap:6px;margin-left:40px}
  .ins-term{background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:4px 10px;font-size:14px;line-height:1.4}
  .ins-term b{color:var(--accent)}
  .ins-trail{font-size:18px;letter-spacing:2px;margin-left:40px;color:var(--muted)}
  .ins-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .ins-time{flex:1;font-size:13px;color:var(--muted);min-width:120px}
  .ins-time.err{color:var(--danger)}
  .ins-empty{color:var(--muted);font-size:15px;line-height:1.5}
  .ins-low{opacity:.7}
  .ins-pulse{animation:insp 1.2s ease-in-out infinite;background:var(--accent2)!important;color:#051120!important}
  @keyframes insp{50%{opacity:.55}}
  .ins-recap{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:12px;max-height:55vh;overflow-y:auto;
    -webkit-overflow-scrolling:touch;font-size:16px;line-height:1.55}
  .ins-recap h3{margin:0 0 6px;font-size:18px}
  .ins-recap h4{margin:10px 0 4px;font-size:14px;color:var(--muted)}
  .ins-recap p{margin:4px 0}
  .ins-recap ol{margin:4px 0 0 22px;padding:0}
  .ins-set{font-size:15px}
  .ins-set summary{color:var(--muted);cursor:pointer;padding:2px 0}
  .ins-set label{display:flex;align-items:center;gap:8px;margin:8px 0}
  .ins-set input[type=checkbox]{width:22px;height:22px}
  .ins-set input[type=range]{flex:1;accent-color:var(--accent)}
  `;
  document.head.appendChild(css);

  // ---------- DOM
  const mount = $("insightMount");
  if (!mount) return;
  mount.innerHTML = `
  <div class="card ins">
    <div class="ins-head"><span>🧠 บริบท</span><span class="ins-type" id="insType" hidden></span>
      <span class="sp"></span><button class="ins-mini" id="insToggle" aria-label="ย่อ/ขยาย">▾</button></div>
    <div id="insBody" class="ins">
      <div class="ins-empty" id="insEmpty">ฟังสักครู่ ระบบจะสรุปหัวเรื่อง อารมณ์ ท่าที และประเด็นสำคัญให้อัตโนมัติทุก ~45 วินาที</div>
      <div id="insContent" class="ins" hidden>
        <div class="ins-row"><b>📌</b><span id="insTopic"></span></div>
        <div class="ins-row"><b class="ins-emoji" id="insEmoji">💬</b><span><span id="insMood"></span> <span class="ins-bar" id="insBar"></span></span></div>
        <div class="ins-row"><b>🎭</b><span id="insTone"></span></div>
        <ul id="insPoints"></ul>
        <div class="ins-row"><b>🎯</b><span id="insIntent"></span></div>
        <div class="ins-terms" id="insTerms"></div>
        <div class="ins-trail" id="insTrail"></div>
      </div>
      <div class="ins-foot">
        <span class="ins-time" id="insTime"></span>
        <button class="ins-mini" id="insNow">🔄 สรุปตอนนี้</button>
        <button class="ins-mini" id="insRecapBtn">📄 สรุปทั้งหมด</button>
      </div>
      <div id="insRecap" class="ins-recap" hidden></div>
      <details class="ins-set">
        <summary>🔔 เสียงแจ้งเตือน</summary>
        <label><input type="checkbox" id="chSpeech"> ติ๊ด ก่อนเสียงแปลเริ่มพูด (หลังเงียบ)</label>
        <label><input type="checkbox" id="chInsight"> ติ๊ง-ติ๊ง เมื่อบริบทอัปเดต</label>
        <label>ความดัง <input type="range" id="chVol" min="0" max="1" step="0.05"></label>
        <button class="ins-mini" id="chTest">▶︎ ทดสอบเสียง</button>
      </details>
    </div>
  </div>`;

  const el = {};
  ["insType","insToggle","insBody","insEmpty","insContent","insTopic","insEmoji","insMood","insBar","insTone","insPoints",
   "insIntent","insTerms","insTrail","insTime","insNow","insRecapBtn","insRecap","chSpeech","chInsight","chVol","chTest"]
    .forEach((k) => (el[k] = $(k)));

  el.chSpeech.checked = store.get("chSpeech", "1") === "1";
  el.chInsight.checked = store.get("chInsight", "1") === "1";
  el.chVol.value = store.get("chVol", "0.6");
  const collapsed = store.get("insCollapsed", "0") === "1";
  el.insBody.hidden = collapsed; el.insToggle.textContent = collapsed ? "▸" : "▾";

  // ---------- chime ("ติ๊ด")
  function chime(kind, ctxArg) {
    const ctx = ctxArg || window.__liveAudioCtx || st.testCtx;
    const vol = parseFloat(el.chVol.value) || 0;
    if (!ctx || ctx.state !== "running" || vol <= 0) return false;
    const notes = kind === "speech" ? [[1568, 0, 0.09]] : [[988, 0, 0.09], [1319, 0.12, 0.14]];
    const t0 = ctx.currentTime + 0.01;
    for (const [f, dt, dur] of notes) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + dt);
      g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol * 0.35), t0 + dt + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + dur);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0 + dt); o.stop(t0 + dt + dur + 0.03);
    }
    return true;
  }

  // ---------- helpers
  const token = () => (($("token") && $("token").value) || "").trim();
  const lang = () => (($("lang") && $("lang").value) || "th");
  function setTime(text, err = false) { el.insTime.textContent = text; el.insTime.className = "ins-time" + (err ? " err" : ""); }
  const hhmm = (d = new Date()) => String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");

  function recentText(arr, full) {
    const cut = Date.now() - RECENT_MS;
    let txt = arr.filter((x) => x.t >= cut).map((x) => x.s).join("");
    if (txt.length < 400) txt = full.slice(-1500);
    return txt.slice(-5000);
  }

  async function post(path, body) {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Access-Token": token() },
      body: JSON.stringify(body) });
    let j = null; try { j = await r.json(); } catch {}
    if (!j) throw new Error("เซิร์ฟเวอร์ตอบกลับผิดรูปแบบ (" + r.status + ")");
    return j;
  }

  function fill(ul, items) { ul.innerHTML = ""; for (const s of items) { const li = document.createElement("li"); li.textContent = s; ul.appendChild(li); } }
  function fillTerms(box, terms) {
    box.innerHTML = "";
    for (const t of terms || []) {
      const c = document.createElement("span"); c.className = "ins-term";
      const b = document.createElement("b"); b.textContent = t.term;
      c.appendChild(b); c.appendChild(document.createTextNode(" = " + t.meaning)); box.appendChild(c);
    }
    if (terms && terms.length) { const h = document.createElement("span"); h.textContent = "💡"; box.prepend(h); }
  }

  // ---------- render insight
  function render(d) {
    el.insEmpty.hidden = true; el.insContent.hidden = false;
    el.insContent.classList.toggle("ins-low", d.confidence === "low");
    el.insType.hidden = !d.content_type; el.insType.textContent = d.content_type || "";
    el.insTopic.textContent = d.topic + (d.confidence === "low" ? " (ข้อมูลยังน้อย)" : "");
    el.insEmoji.textContent = d.mood_emoji || "💬";
    el.insMood.textContent = d.mood || "";
    el.insBar.textContent = "▓".repeat(d.intensity) + "░".repeat(5 - d.intensity) + " " + d.intensity + "/5";
    el.insTone.textContent = d.tone || "-";
    fill(el.insPoints, d.key_points || []);
    el.insIntent.textContent = d.intent || "-";
    fillTerms(el.insTerms, d.terms);
    el.insTrail.textContent = st.moods.length > 1 ? st.moods.slice(-8).join(" → ") : "";
  }

  async function requestInsight(manual) {
    if (st.busy) return;
    const src = recentText(st.src, st.fullSrc), tgt = recentText(st.tgt, st.fullTgt);
    if (src.length + tgt.length < 40) { if (manual) setTime("ยังไม่มีข้อความพอให้สรุป", true); return; }
    st.busy = true; st.lastReq = Date.now(); el.insNow.textContent = "⏳ กำลังสรุป";
    const used = st.newChars;
    try {
      const j = await post("/api/insight", { lang: lang(), src, tgt, prev: st.prev });
      if (!j.ok) { setTime("⚠️ " + j.error, true); return; }
      const d = j.data;
      st.prev = d; st.newChars = Math.max(0, st.newChars - used);
      st.moods.push(d.mood_emoji); if (st.moods.length > 40) st.moods.shift();
      if (d.topic && st.topics[st.topics.length - 1] !== d.topic) { st.topics.push(d.topic); if (st.topics.length > 30) st.topics.shift(); }
      render(d);
      setTime("อัปเดต " + hhmm());
      if (el.chInsight.checked) chime("insight");
    } catch (e) {
      setTime("⚠️ " + (e.message || e), true);
    } finally {
      st.busy = false; el.insNow.textContent = "🔄 สรุปตอนนี้";
    }
  }

  // ---------- recap
  function renderRecap(d) {
    const box = el.insRecap; box.innerHTML = ""; box.hidden = false;
    const add = (tag, text) => { if (!text) return null; const n = document.createElement(tag); n.textContent = text; box.appendChild(n); return n; };
    add("h3", (d.mood_emoji ? d.mood_emoji + " " : "") + (d.title || "สรุปทั้งหมด"));
    if (d.content_type) add("p", "ประเภท: " + d.content_type);
    add("p", d.overview);
    if (d.key_points.length) { add("h4", "ประเด็นสำคัญ"); const ol = document.createElement("ol"); fill(ol, d.key_points); box.appendChild(ol); }
    if (d.mood_journey) { add("h4", "อารมณ์ตลอดเรื่อง"); add("p", d.mood_journey); }
    if (d.intent) { add("h4", "สิ่งที่เขาต้องการสื่อ"); add("p", d.intent); }
    if (d.terms.length) { add("h4", "ศัพท์/บริบทที่ควรรู้"); const t = document.createElement("div"); t.className = "ins-terms"; t.style.marginLeft = "0"; fillTerms(t, d.terms); box.appendChild(t); }
    if (d.takeaway) { add("h4", "จำไว้ข้อเดียว"); add("p", "⭐ " + d.takeaway); }
    const row = document.createElement("div"); row.className = "ins-foot"; row.style.marginTop = "10px";
    const copy = document.createElement("button"); copy.className = "ins-mini"; copy.textContent = "📋 คัดลอก";
    copy.onclick = async () => { try { await navigator.clipboard.writeText(box.innerText.replace(/📋 คัดลอก|✕ ปิด/g, "").trim()); copy.textContent = "✅ คัดลอกแล้ว"; } catch { copy.textContent = "คัดลอกไม่ได้"; } };
    const close = document.createElement("button"); close.className = "ins-mini"; close.textContent = "✕ ปิด";
    close.onclick = () => { box.hidden = true; };
    row.appendChild(copy); row.appendChild(close); box.appendChild(row);
    box.scrollTop = 0;
  }

  async function requestRecap() {
    if (st.fullSrc.length + st.fullTgt.length < 80) { setTime("ยังมีเนื้อหาน้อยเกินไปสำหรับสรุปทั้งหมด", true); return; }
    el.insRecapBtn.disabled = true; el.insRecapBtn.textContent = "⏳ กำลังสรุป…"; el.insRecapBtn.classList.remove("ins-pulse");
    try {
      const j = await post("/api/recap", { lang: lang(), src: st.fullSrc.slice(-60000), tgt: st.fullTgt.slice(-60000),
        moods: st.moods, topics: st.topics });
      if (!j.ok) { setTime("⚠️ " + j.error, true); return; }
      renderRecap(j.data);
      if (el.chInsight.checked) chime("insight");
    } catch (e) {
      setTime("⚠️ " + (e.message || e), true);
    } finally {
      el.insRecapBtn.disabled = false; el.insRecapBtn.textContent = "📄 สรุปทั้งหมด";
    }
  }

  function reset() {
    Object.assign(st, { src: [], tgt: [], fullSrc: "", fullTgt: "", newChars: 0, lastReq: 0, prev: null, moods: [], topics: [] });
    el.insContent.hidden = true; el.insEmpty.hidden = false; el.insType.hidden = true;
    el.insRecap.hidden = true; el.insRecapBtn.classList.remove("ins-pulse"); setTime("");
  }

  function tick() {
    if (!st.running || st.busy || document.visibilityState !== "visible") return;
    const now = Date.now();
    const due = st.lastReq === 0 ? now - st.startedAt >= FIRST_AFTER : now - st.lastReq >= INTERVAL;
    if (due && st.newChars >= MIN_NEW) requestInsight(false);
  }

  // ---------- events
  el.insNow.addEventListener("click", () => requestInsight(true));
  el.insRecapBtn.addEventListener("click", requestRecap);
  el.insToggle.addEventListener("click", () => {
    const hide = !el.insBody.hidden; el.insBody.hidden = hide;
    el.insToggle.textContent = hide ? "▸" : "▾"; store.set("insCollapsed", hide ? "1" : "0");
  });
  el.chSpeech.addEventListener("change", () => store.set("chSpeech", el.chSpeech.checked ? "1" : "0"));
  el.chInsight.addEventListener("change", () => store.set("chInsight", el.chInsight.checked ? "1" : "0"));
  el.chVol.addEventListener("input", () => store.set("chVol", el.chVol.value));
  el.chTest.addEventListener("click", async () => {
    let ctx = window.__liveAudioCtx;
    if (!ctx) { const AC = window.AudioContext || window.webkitAudioContext; ctx = st.testCtx = st.testCtx || new AC(); }
    try { if (ctx.state !== "running") await ctx.resume(); } catch {}
    chime("speech", ctx); setTimeout(() => chime("insight", ctx), 450);
  });
  const clearBtn = $("btnClear"); if (clearBtn) clearBtn.addEventListener("click", reset);

  // ---------- hooks called from index.html
  window.LiveInsights = {
    onText(which, text) {
      if (!text) return;
      const item = { t: Date.now(), s: text };
      if (which === "src") { st.src.push(item); st.fullSrc = (st.fullSrc + text).slice(-FULL_CAP); }
      else { st.tgt.push(item); st.fullTgt = (st.fullTgt + text).slice(-FULL_CAP); }
      const cut = Date.now() - RECENT_MS * 2;
      while (st.src.length && st.src[0].t < cut) st.src.shift();
      while (st.tgt.length && st.tgt[0].t < cut) st.tgt.shift();
      st.newChars += text.length;
    },
    onRunning(on) {
      clearInterval(st.timer);
      if (on) {
        if (st.stoppedAt && Date.now() - st.stoppedAt > 120000) reset();   // เว้นนานเกิน 2 นาที = เรื่องใหม่
        st.running = true; st.startedAt = Date.now(); st.timer = setInterval(tick, 5000);
      } else {
        st.running = false; st.stoppedAt = Date.now();
        if (st.fullSrc.length + st.fullTgt.length >= 300) el.insRecapBtn.classList.add("ins-pulse");
      }
    },
    // เรียกเมื่อเสียงแปลกำลังจะเริ่มเล่นหลังเงียบ: คืนเวลาที่ควรเลื่อนเสียงพูดออกไป (วินาที)
    onSpeechStart(ctx, gapSec) {
      if (!el.chSpeech.checked || gapSec < 3) return 0;
      return chime("speech", ctx) ? 0.22 : 0;
    },
  };
})();
