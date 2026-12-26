/* insights.js — 🧠 บริบท (แยกตามคลิป เปลี่ยนเรื่องแล้วเริ่มใหม่เอง) / 🧾 สรุป / 💬 ถาม / 🔔 เสียงเตือน */
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const EVERY = 35000, FIRST = 15000, MIN_NEW = 120;       // อัปเดตปกติ
  const HURRY = 10000, MIN_HURRY = 70;                     // สงสัยว่าเปลี่ยนคลิป (เงียบไป / ภาษาเปลี่ยน): ดูให้เร็วขึ้น
  const GAP_MS = 4000, CAP = 60000, KEEP_CLIPS = 12;
  const store = {
    get(k, d) { try { const v = localStorage.getItem("liveth_" + k); return v === null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem("liveth_" + k, v); } catch {} },
  };
  let seq = 0;
  const blank = () => ({ id: ++seq, at: Date.now(), src: "", tgt: "", doneSrc: 0, doneTgt: 0, trimS: 0, trimT: 0, heard: "", hint: "", nudgeAt: -1,
    prev: null, moods: [], topics: [], recap: null, recapLen: 0, qa: [] });
  const st = { running: false, old: [], cur: blank(), view: null, lastText: 0, lastReq: 0, startedAt: 0, stoppedAt: 0, falseAlarm: -1e9, busy: false, timer: 0, testCtx: null };

  // ---------- หน้าตา
  const css = document.createElement("style");
  css.textContent = `
  .ins{display:flex;flex-direction:column;gap:9px}
  .ins-head{display:flex;align-items:center;gap:8px;font-weight:700;font-size:16px}
  .ins-type{font-size:12px;font-weight:600;color:var(--accent2);background:var(--panel2);padding:3px 10px;border-radius:999px;max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ins-head .sp{flex:1}
  .ins-mini{min-height:40px;font-size:14px;padding:0 13px;border-radius:10px;background:var(--panel2);color:var(--text);font-weight:600}
  .ins-main{background:var(--accent2);color:#051120}
  .ins-row{display:flex;gap:10px;align-items:flex-start;font-size:17px;line-height:1.45}
  .ins-row>b{flex:none;width:30px;text-align:center;font-size:20px}
  .ins-row .ins-emoji{font-size:26px;width:auto;min-width:30px}
  .ins-bar{color:var(--warn);letter-spacing:1px;font-size:14px;white-space:nowrap}
  .ins ul{margin:2px 0 0 40px;padding:0;font-size:16px;line-height:1.5}
  .ins li{margin:2px 0}
  .ins-terms{display:flex;flex-wrap:wrap;gap:6px;margin-left:40px}
  .ins-term{background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:4px 10px;font-size:14px;line-height:1.4}
  .ins-term b{color:var(--accent)}
  .ins-trail{font-size:18px;letter-spacing:2px;margin-left:40px;color:var(--muted)}
  .ins-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .ins-time{flex:1 1 100%;font-size:13px;color:var(--muted)} .ins-time:empty{display:none} .ins-time.err{color:var(--danger)}
  .ins-empty{color:var(--muted);font-size:15px;line-height:1.5}
  .ins-low{opacity:.72}
  .ins-pulse{animation:insp 1.2s ease-in-out infinite}
  @keyframes insp{50%{opacity:.55}}
  .ins-clips{display:flex;gap:6px;overflow-x:auto;-webkit-overflow-scrolling:touch;padding-bottom:2px}
  .ins-clips button{flex:none;max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-height:38px;font-size:14px;font-weight:600;padding:0 12px;
    border-radius:10px;background:transparent;border:1px solid var(--line);color:var(--muted)}
  .ins-clips button[aria-pressed=true]{background:#2a3448;color:var(--text);border-color:#3a4866}
  .rc{background:var(--panel2);border-radius:12px;padding:14px;font-size:17px;line-height:1.55}
  .rc h3{margin:0 0 6px;font-size:18px;line-height:1.35}
  .rc .one{font-size:20px;line-height:1.5;margin:0 0 12px;color:#fff}
  .rc .pts{list-style:none;margin:0;padding:0;display:grid;gap:9px}
  .rc .pts li{margin:0;padding-left:14px;border-left:3px solid var(--accent2)}
  .rc .pts b{display:block;font-size:17px}
  .rc .so{margin:12px 0 0;padding:10px 12px;border-radius:10px;background:#20352f}
  .rc details{margin-top:10px} .rc details ul{margin:4px 0 0 20px}
  .rc .ins-terms{margin:8px 0 0}
  .rc .ins-foot{margin-top:12px} .rc .ins-mini{background:#2a3448}
  .ask{display:flex;gap:8px} .ask input{flex:1;min-width:0;min-height:44px;font-size:16px;padding:8px 12px} .ask button{min-height:44px;font-size:15px}
  .qa{display:grid;gap:8px} .qa div{background:var(--panel2);border-radius:12px;padding:10px 12px;font-size:16px;line-height:1.5;white-space:pre-wrap}
  .qa div b{display:block;color:var(--muted);font-size:14px;font-weight:600;margin-bottom:2px}
  .ins-set{font-size:15px} .ins-set label{display:flex;align-items:center;gap:8px;margin:8px 0} .ins-set input[type=checkbox]{width:22px;height:22px;accent-color:var(--accent)}
  `;
  document.head.appendChild(css);

  const mount = $("insightMount");
  if (!mount) return;
  mount.innerHTML = `
  <section class="card ins">
    <div class="ins-head"><span>🧠 บริบท</span><span class="ins-type" id="insType" hidden></span>
      <span class="sp"></span><button class="ins-mini" id="insToggle" aria-label="ย่อหรือขยายบริบท">▾</button></div>
    <div id="insBody" class="ins">
      <div class="ins-clips" id="insClips" hidden></div>
      <div class="ins-empty" id="insEmpty">ฟังสักครู่ ระบบจะบอกเองว่าเขาพูดเรื่องอะไร อารมณ์ไหน และหมายความว่ายังไง เปลี่ยนคลิปเมื่อไหร่ก็เริ่มใหม่ให้</div>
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
        <button class="ins-mini ins-main" id="insRecapBtn">🧾 สรุปคลิปนี้</button>
        <button class="ins-mini" id="insNow">🔄 อัปเดตบริบท</button>
        <span class="ins-time" id="insTime" role="status"></span>
      </div>
      <div id="insRecap" class="rc" hidden></div>
      <form class="ask" id="insAsk"><input type="text" id="insQ" maxlength="300" enterkeyhint="send" placeholder="ถามเกี่ยวกับคลิปนี้ เช่น เขาหมายความว่าไง"><button class="ins-mini" id="insSend">ถาม</button></form>
      <div class="qa" id="insQa"></div>
      <details class="ins-set">
        <summary>🔔 เสียงแจ้งเตือน</summary>
        <label><input type="checkbox" id="chSpeech"> ติ๊ด ก่อนเสียงแปลเริ่มพูด (หลังเงียบ)</label>
        <label><input type="checkbox" id="chInsight"> ติ๊ง-ติ๊ง เมื่อบริบทอัปเดต</label>
        <label>ความดัง <input type="range" id="chVol" min="0" max="1" step="0.05"></label>
        <button class="ins-mini" id="chTest">▶︎ ทดสอบเสียง</button>
      </details>
    </div>
  </section>`;
  const el = {};
  for (const k of ["insType", "insToggle", "insBody", "insClips", "insEmpty", "insContent", "insTopic", "insEmoji", "insMood", "insBar", "insTone", "insPoints", "insIntent",
    "insTerms", "insTrail", "insTime", "insNow", "insRecapBtn", "insRecap", "insAsk", "insQ", "insSend", "insQa", "chSpeech", "chInsight", "chVol", "chTest"]) el[k] = $(k);

  el.chSpeech.checked = store.get("chSpeech", "1") === "1";
  el.chInsight.checked = store.get("chInsight", "1") === "1";
  el.chVol.value = store.get("chVol", "0.6");
  const collapsed = store.get("insCollapsed", "0") === "1";
  el.insBody.hidden = collapsed; el.insToggle.textContent = collapsed ? "▸" : "▾";

  // ---------- เสียงเตือน
  function chime(kind, ctxArg) {
    const ctx = ctxArg || window.__liveAudioCtx || st.testCtx, vol = parseFloat(el.chVol.value) || 0;
    if (!ctx || ctx.state !== "running" || vol <= 0) return false;
    const notes = kind === "speech" ? [[1568, 0, 0.09]] : [[988, 0, 0.09], [1319, 0.12, 0.14]], t0 = ctx.currentTime + 0.01;
    for (const [f, dt, dur] of notes) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + dt);
      g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol * 0.35), t0 + dt + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + dur);
      o.connect(g); g.connect(ctx.destination); o.start(t0 + dt); o.stop(t0 + dt + dur + 0.03);
    }
    return true;
  }

  // ---------- ตัวช่วย
  const token = () => (($("token") && $("token").value) || "").trim();
  const lang = () => (($("lang") && $("lang").value) || "th");
  function setTime(text, err = false) { el.insTime.textContent = text; el.insTime.className = "ins-time" + (err ? " err" : ""); }
  const hhmm = (d = new Date()) => String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  async function post(path, body) {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Access-Token": token() }, body: JSON.stringify(body) });
    let j = null; try { j = await r.json(); } catch {}
    if (!j) throw new Error("เซิร์ฟเวอร์ตอบผิดปกติ (" + r.status + ")");
    return j;
  }
  const node = (tag, text, cls) => { const n = document.createElement(tag); if (text) n.textContent = text; if (cls) n.className = cls; return n; };
  function fillTerms(box, terms) {
    box.innerHTML = "";
    if (!terms || !terms.length) return;
    box.appendChild(node("span", "💡"));
    for (const t of terms) { const c = node("span", "", "ins-term"); c.appendChild(node("b", t.term)); c.appendChild(document.createTextNode(" = " + t.meaning)); box.appendChild(c); }
  }
  const size = (c) => c.src.length + c.tgt.length;
  const label = (c) => c.recap ? `${c.recap.emoji} ${c.recap.title}` : c.prev ? `${c.prev.mood_emoji} ${c.prev.topic}` : "คลิป " + hhmm(new Date(c.at));
  const shown = () => (st.view && st.old.find((c) => c.id === st.view)) || st.cur;

  // ---------- เก็บประวัติไว้ในเครื่อง (รีเฟรชหน้าแล้วไม่หาย)
  function save() {
    const pack = [...st.old, st.cur].filter((c) => size(c) >= 80).slice(-KEEP_CLIPS)
      .map((c) => ({ ...c, src: c.src.slice(-12000), tgt: c.tgt.slice(-12000), qa: c.qa.slice(-5) }));
    store.set("clips", JSON.stringify({ at: Date.now(), pack }));
  }
  function load() {
    try {
      const j = JSON.parse(store.get("clips", "null"));
      if (!j || Date.now() - j.at > 24 * 3600e3) return;
      st.old = j.pack.map((c) => ({ ...blank(), ...c, id: ++seq }));
    } catch {}
  }

  // ---------- วาดการ์ด
  function renderClips() {
    el.insClips.hidden = !st.old.length; el.insClips.innerHTML = "";
    const add = (c, text) => {
      const b = node("button", text); b.type = "button"; b.setAttribute("aria-pressed", String(shown() === c));
      b.onclick = () => { st.view = c === st.cur ? null : c.id; render(); };
      el.insClips.appendChild(b);
    };
    add(st.cur, st.running ? "🔴 กำลังฟัง" : "ล่าสุด");
    for (const c of [...st.old].reverse()) add(c, label(c));
  }
  function render() {
    const c = shown(), d = c.prev;
    renderClips();
    el.insEmpty.hidden = !!d; el.insContent.hidden = !d;
    el.insType.hidden = !(d && d.content_type); el.insType.textContent = (d && d.content_type) || "";
    if (d) {
      el.insContent.classList.toggle("ins-low", d.confidence === "low");
      el.insTopic.textContent = d.topic + (d.confidence === "low" ? " (ข้อมูลยังน้อย)" : "");
      el.insEmoji.textContent = d.mood_emoji || "💬"; el.insMood.textContent = d.mood || "";
      el.insBar.textContent = "▓".repeat(d.intensity) + "░".repeat(5 - d.intensity) + " " + d.intensity + "/5";
      el.insTone.textContent = d.tone || "-"; el.insIntent.textContent = d.intent || "-";
      el.insPoints.innerHTML = ""; for (const p of d.key_points || []) el.insPoints.appendChild(node("li", p));
      fillTerms(el.insTerms, d.terms);
      el.insTrail.textContent = c.moods.length > 1 ? c.moods.slice(-8).join(" → ") : "";
    }
    el.insNow.hidden = c !== st.cur;
    if (c.recap) drawRecap(c.recap); else { el.insRecap.hidden = true; el.insRecap.innerHTML = ""; }
    drawQa(c);
  }

  // ---------- บริบทอัตโนมัติ
  const last = (list) => list[list.length - 1];
  function absorb(c, d) {                                  // รับผลวิเคราะห์เข้าคลิป
    c.prev = d;
    if (last(c.moods) !== d.mood_emoji) c.moods.push(d.mood_emoji); if (c.moods.length > 40) c.moods.shift();
    if (d.topic && last(c.topics) !== d.topic) c.topics.push(d.topic); if (c.topics.length > 30) c.topics.shift();
  }
  const plain = (s) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  /* หาว่าเนื้อหาใหม่เริ่มตรงไหนในข้อความ (จากคำขึ้นต้นที่โมเดลคัดมา หรือจากช่วงเงียบล่าสุด) */
  function findStart(text, from) {
    const key = plain(from).slice(0, 14);
    if (key.length >= 4) {
      let acc = ""; const map = [];
      for (let i = 0; i < text.length; i++) { const p = plain(text[i]); for (let k = 0; k < p.length; k++) map.push(i); acc += p; }
      const at = acc.indexOf(key); if (at >= 0) return map[at];
    }
    const g = text.lastIndexOf("[silence"); if (g >= 0) return text.indexOf("]", g) + 1;
    return 0;
  }
  function splitClip(c, d, sent) {                         // แยกข้อความส่วนใหม่ออกไปเป็นคลิปใหม่
    const partSrc = c.src.slice(c.doneSrc), partTgt = c.tgt.slice(c.doneTgt);
    const cutS = Math.min(sent.offS + findStart(sent.src, d.new_from), partSrc.length);
    const gap = partTgt.lastIndexOf("[silence");           // คำแปลไม่มีคำขึ้นต้นให้หา: ใช้ช่วงเงียบ หรือเทียบสัดส่วน
    let cutT = sent.src ? Math.round((sent.offT + sent.tgt.length) * cutS / (sent.offS + sent.src.length)) : sent.offT + findStart(sent.tgt, d.new_from);
    if (cutS && gap >= 0) cutT = partTgt.indexOf("]", gap) + 1;
    cutT = Math.min(cutT, partTgt.length);
    const n = blank();
    n.src = partSrc.slice(cutS).trimStart(); n.tgt = partTgt.slice(cutT).trimStart(); n.heard = c.heard;
    c.src = c.src.slice(0, c.doneSrc + cutS); c.tgt = c.tgt.slice(0, c.doneTgt + cutT);
    if (size(c) >= 80) st.old.push(c); if (st.old.length > KEEP_CLIPS) st.old.shift();
    st.cur = n; st.view = null;
    return n;
  }
  async function requestInsight(manual) {
    if (st.busy) return;
    const c = st.cur;
    if (manual && size(c) - c.doneSrc - c.doneTgt < 60) { c.doneSrc = Math.max(0, c.src.length - 1500); c.doneTgt = Math.max(0, c.tgt.length - 1500); }
    const newS = c.src.slice(c.doneSrc), newT = c.tgt.slice(c.doneTgt);
    const sent = { src: newS.slice(-5000), tgt: newT.slice(-5000), offS: Math.max(0, newS.length - 5000), offT: Math.max(0, newT.length - 5000) };
    if (sent.src.length + sent.tgt.length < 40) { if (manual) setTime("ยังไม่มีข้อความพอ ฟังต่ออีกนิด", true); return; }
    const endSrc = c.src.length + c.trimS, endTgt = c.tgt.length + c.trimT;   // ตำแหน่งนับจากต้นคลิปจริง (รวมส่วนที่ตัดทิ้งไปแล้ว)
    const brief = c.prev && (({ language, content_type, topic, mood, tone, key_points, intent }) => ({ language, content_type, topic, mood, tone, key_points, intent }))(c.prev);
    const suspected = c.nudgeAt >= 0;
    st.busy = true; st.lastReq = Date.now(); c.nudgeAt = -1; el.insNow.textContent = "⏳ กำลังดู";
    try {
      const j = await post("/api/insight", { lang: lang(), src: sent.src, tgt: sent.tgt, prev: brief, hint: c.hint,
        earlier: [c.src.slice(0, c.doneSrc).slice(-700), c.tgt.slice(0, c.doneTgt).slice(-700)].filter(Boolean).join("\n") });
      if (!j.ok) { setTime("⚠️ " + j.error, manual || !j.retry_after); return; }
      if (c !== st.cur) return;                            // กดคลิปใหม่ไประหว่างรอ: ผลนี้เป็นของเก่า
      const d = j.data; c.hint = "";
      if (suspected && !d.changed) st.falseAlarm = Date.now();
      if (d.changed) {
        const lateSrc = c.src.length + c.trimS - endSrc, lateTgt = c.tgt.length + c.trimT - endTgt, n = splitClip(c, d, sent);
        absorb(n, d); n.doneSrc = Math.max(0, n.src.length - lateSrc); n.doneTgt = Math.max(0, n.tgt.length - lateTgt);
        if (window.LiveApp && window.LiveApp.mode() !== "yt") window.LiveApp.newClip("auto", d.topic);
      } else { absorb(c, d); c.doneSrc = Math.max(0, endSrc - c.trimS); c.doneTgt = Math.max(0, endTgt - c.trimT); }
      if (d.language && window.LiveApp && !st.cur.heard) window.LiveApp.showHeard("", d.language);
      render(); setTime("อัปเดต " + hhmm()); save();
      if (el.chInsight.checked) chime("insight");
    } catch (e) {
      if (manual) setTime("⚠️ " + (e.message || e), true);
    } finally {
      st.busy = false; el.insNow.textContent = "🔄 อัปเดตบริบท";
    }
  }
  function tick() {
    if (!st.running || st.busy || document.visibilityState !== "visible") return;
    const c = st.cur, since = Date.now() - (st.lastReq || st.startedAt), fresh = size(c) - c.doneSrc - c.doneTgt;
    if (since >= (c.prev ? EVERY : FIRST) && fresh >= MIN_NEW) return requestInsight(false);
    if (c.nudgeAt >= 0 && since >= HURRY && size(c) - c.nudgeAt >= MIN_HURRY) requestInsight(false);
  }

  // ---------- สรุป
  function recapText(d) {
    const out = [`${d.emoji} ${d.title}`, "", d.one_line, ""];
    for (const p of d.points) out.push("• " + (p.h ? p.h + ": " : "") + p.d);
    if (d.so_what) out.push("", "👉 " + d.so_what);
    if (d.details.length) { out.push("", "รายละเอียดเพิ่ม"); for (const x of d.details) out.push("- " + x); }
    if (d.terms.length) { out.push(""); for (const t of d.terms) out.push(`💡 ${t.term} = ${t.meaning}`); }
    return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  function drawRecap(d) {
    const box = el.insRecap; box.innerHTML = ""; box.hidden = false;
    box.appendChild(node("h3", `${d.emoji} ${d.title || "สรุป"}`));
    if (d.one_line) box.appendChild(node("p", d.one_line, "one"));
    const ul = node("ul", "", "pts");
    for (const p of d.points) { const li = node("li"); if (p.h) li.appendChild(node("b", p.h)); li.appendChild(document.createTextNode(p.d)); ul.appendChild(li); }
    if (d.points.length) box.appendChild(ul);
    if (d.so_what) box.appendChild(node("p", "👉 " + d.so_what, "so"));
    if (d.details.length || d.mood || d.terms.length) {
      const more = node("details"); more.appendChild(node("summary", "อ่านละเอียด"));
      if (d.details.length) { const l = node("ul"); for (const x of d.details) l.appendChild(node("li", x)); more.appendChild(l); }
      if (d.mood) more.appendChild(node("p", "อารมณ์: " + d.mood));
      if (d.terms.length) { const t = node("div", "", "ins-terms"); fillTerms(t, d.terms); more.appendChild(t); }
      box.appendChild(more);
    }
    const row = node("div", "", "ins-foot"), copy = node("button", "📋 คัดลอก", "ins-mini"), close = node("button", "✕ ปิด", "ins-mini");
    copy.onclick = async () => { try { await navigator.clipboard.writeText(recapText(d)); copy.textContent = "✅ คัดลอกแล้ว"; } catch { copy.textContent = "คัดลอกไม่ได้"; } };
    row.appendChild(copy);
    if (navigator.share) { const sh = node("button", "📤 แชร์", "ins-mini"); sh.onclick = () => navigator.share({ text: recapText(d) }).catch(() => {}); row.appendChild(sh); }
    close.onclick = () => { box.hidden = true; };
    row.appendChild(close); box.appendChild(row);
  }
  async function requestRecap() {
    const c = shown();
    if (c.recap && size(c) < c.recapLen * 1.12) { drawRecap(c.recap); el.insRecap.scrollIntoView({ block: "nearest" }); return; }
    if (size(c) < 80) { setTime("ยังฟังมาน้อยเกินไป ฟังต่ออีกนิดแล้วค่อยกดสรุป", true); return; }
    el.insRecapBtn.disabled = true; el.insRecapBtn.textContent = "⏳ กำลังสรุป"; el.insRecapBtn.classList.remove("ins-pulse"); setTime("");
    try {
      const len = size(c), j = await post("/api/recap", { lang: lang(), src: c.src, tgt: c.tgt, topics: c.topics });
      if (!j.ok) { setTime("⚠️ " + j.error, true); return; }
      c.recap = j.data; c.recapLen = len; save();
      if (shown() === c) { render(); el.insRecap.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
      if (el.chInsight.checked) chime("insight");
    } catch (e) { setTime("⚠️ " + (e.message || e), true); }
    finally { el.insRecapBtn.disabled = false; el.insRecapBtn.textContent = "🧾 สรุปคลิปนี้"; }
  }

  // ---------- ถาม
  function drawQa(c) {
    el.insQa.innerHTML = "";
    for (const { q, a } of c.qa.slice(-4).reverse()) { const d = node("div"); d.appendChild(node("b", q)); d.appendChild(document.createTextNode(a)); el.insQa.appendChild(d); }
  }
  el.insAsk.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const q = el.insQ.value.trim(), c = shown(); if (!q || el.insSend.disabled) return;
    if (size(c) < 20) { setTime("ยังไม่มีเนื้อหาให้ถาม เริ่มฟังก่อน", true); return; }
    const item = { q, a: "⏳ กำลังคิด" }; c.qa.push(item); drawQa(c); el.insQ.value = ""; el.insSend.disabled = true;
    try {
      const j = await post("/api/ask", { lang: lang(), question: q, src: c.src, tgt: c.tgt, topic: c.prev ? c.prev.topic : "" });
      item.a = j.ok ? j.answer : "⚠️ " + j.error;
    } catch (e) { item.a = "⚠️ " + (e.message || e); }
    el.insSend.disabled = false; if (shown() === c) drawQa(c); save();
  });

  // ---------- ปุ่ม
  el.insNow.addEventListener("click", () => requestInsight(true));
  el.insRecapBtn.addEventListener("click", requestRecap);
  el.insToggle.addEventListener("click", () => {
    const hide = !el.insBody.hidden; el.insBody.hidden = hide; el.insToggle.textContent = hide ? "▸" : "▾"; store.set("insCollapsed", hide ? "1" : "0");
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

  function add(c, which, text) {
    c[which] += text;
    const over = c[which].length - CAP, done = which === "src" ? "doneSrc" : "doneTgt", trim = which === "src" ? "trimS" : "trimT";
    if (over > 0) { c[which] = c[which].slice(over); c[done] = Math.max(0, c[done] - over); c[trim] += over; }
  }

  // ---------- ให้ไฟล์อื่นเรียก
  window.LiveInsights = {
    onText(which, text, heard) {
      if (!text) return;
      const now = Date.now(), c = st.cur, gap = st.lastText ? now - st.lastText : 0; st.lastText = now;
      if (gap > GAP_MS && size(c) > 0) {                   // เงียบไปพักหนึ่ง: ทำเครื่องหมายไว้ อาจเป็นคลิปใหม่
        const s = Math.round(gap / 1000);
        c.src += ` [silence ${s}s] `; c.tgt += ` [silence ${s}s] `;
        c.hint = `A silence of ${s} seconds came before the last part.`;
        if (gap > 8000 || now - st.falseAlarm > 45000) c.nudgeAt = size(c);   // คนพูดช้าเว้นบ่อย ๆ: ไม่ต้องเช็กถี่ เปลืองโควตา
      }
      if (heard && heard !== c.heard) {
        if (c.heard) { c.hint = `${c.hint} The spoken language switched from ${c.heard} to ${heard}.`.trim(); c.nudgeAt = size(c); }
        c.heard = heard;
      }
      add(c, which, text);
    },
    onRunning(on) {
      clearInterval(st.timer);
      if (on) {
        if (size(st.cur) >= 80 && st.stoppedAt && Date.now() - st.stoppedAt > 120000) this.newClip("pause");   // เว้นเกิน 2 นาที = เรื่องใหม่
        st.running = true; st.startedAt = Date.now(); st.lastReq = 0; st.lastText = 0; st.view = null; st.timer = setInterval(tick, 2500);
      } else {
        st.running = false; st.stoppedAt = Date.now(); save();
        if (size(st.cur) >= 300 && !st.cur.recap) el.insRecapBtn.classList.add("ins-pulse");
      }
      render();
    },
    newClip() {
      if (size(st.cur) >= 80) { st.old.push(st.cur); if (st.old.length > KEEP_CLIPS) st.old.shift(); }
      st.cur = blank(); st.view = null; st.lastText = 0; st.lastReq = Date.now() - EVERY + FIRST;
      el.insRecapBtn.classList.remove("ins-pulse"); setTime(""); render(); save();
    },
    clearAll() { st.old = []; st.cur = blank(); st.view = null; setTime(""); render(); store.set("clips", "null"); },
    setRecap(d) { st.cur.recap = d; st.cur.recapLen = Math.max(size(st.cur), 1e9); st.view = null; render(); save(); el.insRecap.scrollIntoView({ block: "nearest", behavior: "smooth" }); },
    /* เสียงแปลกำลังจะเริ่มหลังเงียบ: คืนเวลาที่ควรหน่วงเสียงพูด (วินาที) */
    onSpeechStart(ctx, gapSec) { return el.chSpeech.checked && gapSec >= 3 && chime("speech", ctx) ? 0.22 : 0; },
    _state: st,
  };
  load(); render();
})();
