/* gemini.js — คุยกับ Gemini ตรงจากเบราว์เซอร์ (แทน core.py + insights.py + youtube.py)
   - คีย์อยู่ในเครื่องนี้เท่านั้น ส่งไปหา Google ที่เดียว
   - เรียกโมเดลข้อความทีละ 1 ครั้ง โมเดลไหนใช้ไม่ได้จะสลับไปตัวสำรองเอง
   - post(path, body) ตอบหน้าตาเดียวกับ API ของเซิร์ฟเวอร์เดิม */
(() => {
  "use strict";
  const CFG = window.LiveConfig, HOST = "generativelanguage.googleapis.com", REST = `https://${HOST}/v1beta/`;
  const SMART = [...CFG.smartModels, ...CFG.fastModels];

  // ---------- คีย์
  const getKey = () => { const e = document.getElementById("key"); return ((e && e.value) || "").trim(); };
  const NO_KEY = "ยังไม่ได้ใส่ Gemini API key ใน ⚙️ ตั้งค่า";

  // ---------- จัดข้อความ
  function clip(v, n = 220) {
    if (typeof v !== "string" && typeof v !== "number") return "";
    return Array.from(String(v).replace(/\s+/g, " ").trim()).slice(0, n).join("");
  }
  const tail = (text, n) => Array.from((text || "").trim()).slice(-n).join("");
  const list = (v) => (Array.isArray(v) ? v : []);
  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const clipTerms = (v, k) => list(v).slice(0, k).filter((t) => isObj(t) && clip(t.term)).map((t) => ({ term: clip(t.term, 60), meaning: clip(t.meaning, 160) }));
  const OUT_LANG = { th: "Thai (ภาษาไทย)", lo: "Lao (ພາສາລາວ, written in Lao script)" };
  const system = (name, lang) => window.LivePrompts[name].replaceAll("%LANG%", OUT_LANG[lang] || OUT_LANG.th);

  /* อ่าน JSON ก้อนแรกจากคำตอบโมเดล (ทนกรณีมี ``` ครอบ หรือมีข้อความอื่นปนหน้า-หลัง) */
  function parseJson(text) {
    const s = text || "", from = s.search(/[{[]/);
    let depth = 0, quoted = false;
    for (let i = from; from >= 0 && i < s.length; i++) {
      const c = s[i];
      if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; }
      else if (c === '"') quoted = true;
      else if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && --depth === 0) return JSON.parse(s.slice(from, i + 1));
    }
    throw new GeminiError("model did not return JSON", { busy: true });
  }

  // ---------- แยกชนิด error ของ Gemini
  class GeminiError extends Error {
    constructor(message, { code = 0, net = false, busy = false, timeout = false } = {}) { super(message); Object.assign(this, { code, net, busy: busy || timeout, timeout }); }
  }
  function errKind(e) {                                     // key | quota | missing | config | busy | net | other
    const s = String((e && e.message) || e).toLowerCase(), code = (e && e.code) || 0;
    if (e && e.net) return "net";
    if (s.includes("api key") || s.includes("api_key") || code === 401 || s.includes("unauthenticated")) return "key";
    if (code === 429 || s.includes("resource_exhausted") || s.includes("quota")) return "quota";
    if (code === 404 || s.includes("not_found") || s.includes("not found")) return "missing";
    if (code === 403 || s.includes("permission_denied")) return "missing";
    if (code === 400 || code === 1007 || s.includes("invalid_argument") || s.includes("invalid argument")) return "config";
    if ((e && e.busy) || e instanceof SyntaxError || (code >= 500 && code < 600) || /unavailable|overloaded|high demand|internal|deadline/.test(s)) return "busy";
    return "other";
  }
  function friendly(e) {
    if (e && e.timeout) return "Gemini ตอบช้าเกินไป ลองกดใหม่อีกครั้ง";
    return {
      key: "Gemini API key ใช้ไม่ได้ เช็กคีย์ใน ⚙️ ตั้งค่า",
      quota: "โควตาของ Gemini เต็มชั่วคราว รอสักครู่แล้วลองใหม่",
      missing: "คีย์นี้ใช้โมเดลที่ตั้งไว้ไม่ได้ (เช็กชื่อโมเดลใน config.js)",
      busy: "Google คนใช้เยอะชั่วคราว ลองใหม่อีกครั้ง",
      net: "ต่อเน็ตไปหา Google ไม่ได้ เช็กเน็ตแล้วลองใหม่",
    }[errKind(e)] || `Gemini ตอบกลับผิดปกติ: ${String((e && e.message) || e).slice(0, 140)}`;
  }

  // ---------- เรียก REST
  async function call(path, { body, timeout = 20 } = {}) {
    const stop = new AbortController(), t = setTimeout(() => stop.abort(), timeout * 1000);
    try {
      const r = await fetch(REST + path, {
        method: body ? "POST" : "GET", signal: stop.signal, referrerPolicy: "origin", credentials: "omit",
        headers: { "x-goog-api-key": getKey(), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body),
      });
      const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
      if (r.ok) return j || {};
      const err = (j && (Array.isArray(j) ? j[0] : j).error) || {};
      throw new GeminiError(`${r.status} ${err.status || ""} ${err.message || text.slice(0, 200)} ${JSON.stringify(err.details || "")}`, { code: r.status });
    } catch (e) {
      if (e instanceof GeminiError) throw e;
      if (stop.signal.aborted) throw new GeminiError("timeout", { timeout: true });
      throw new GeminiError("network: " + e.message, { net: true });
    } finally { clearTimeout(t); }
  }
  /* เช็กว่าคีย์นี้ใช้โมเดลแปลเสียงได้ไหม (ไม่กินโควตาแปล) คืน null = ใช้ได้ */
  async function checkKey() {
    if (!getKey()) return new GeminiError("api key missing");
    try { await call("models/" + CFG.liveModel, { timeout: 12 }); return null; } catch (e) { return e; }
  }

  // ---------- เรียกโมเดลข้อความ
  const MIN_GAP = { insight: 8, recap: 4, ask: 2, yt: 0 };
  const now = () => performance.now() / 1000, sleep = (s) => new Promise((ok) => setTimeout(ok, s * 1000));
  const last = {}, cooldown = {}, noThinking = new Set();
  let locked = false;
  function rest(model, e) {                                 // จำไว้ว่าโมเดลนี้ใช้ไม่ได้ จะได้ไม่เสียเวลาลองซ้ำทุกครั้ง
    const kind = errKind(e), text = String(e.message).toLowerCase();
    if ((kind === "missing" && text.includes("model") && !text.includes("file")) || (kind === "quota" && text.includes("limit: 0"))) cooldown[model] = now() + 3600;
    else if (kind === "quota") cooldown[model] = now() + 60;
    else if (kind === "busy") cooldown[model] = now() + 15;
  }
  function pick(models) {
    const seen = [...new Set(models.filter(Boolean))], ready = seen.filter((m) => (cooldown[m] || 0) <= now());
    return ready.length ? ready : seen;                     // พักหมดทุกตัว: ลองใหม่ทั้งหมดดีกว่าไม่ลองเลย
  }
  const fail = (error, retry = 0) => ({ error, retry });
  /* คืน { data } หรือ { error, retry } | parts = ข้อความ หรือฟังก์ชัน parts(attempt) ที่มีรูปแบบสำรอง */
  async function askJson(kind, models, sys, parts, { maxTokens = 8192, timeout = 45, waitTurn = 0, tweak = null } = {}) {
    if (!getKey()) return fail(NO_KEY);
    if (locked && !waitTurn) return fail("กำลังสรุปอยู่ รอสักครู่", 3);
    const until = now() + waitTurn;
    while (locked) { if (now() > until) return fail("มีงานสรุปอื่นค้างอยู่ ลองใหม่อีกครั้ง", 3); await sleep(0.1); }
    locked = true;
    try {
      const gap = MIN_GAP[kind] - (now() - (last[kind] ?? -1e9));
      if (gap > 0) { if (gap > waitTurn) return fail(`เพิ่งกดไป รออีก ${Math.floor(gap) + 1} วิ`, gap); await sleep(gap); }
      let lastErr = new GeminiError("no model configured"), rejected = 0;   // rejected = กี่โมเดลแล้วที่บอกว่าคำขอใช้ไม่ได้
      for (const model of pick(models)) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const p = typeof parts === "function" ? parts(attempt) : [{ text: parts }];
          if (!p) break;
          const generationConfig = { responseMimeType: "application/json", maxOutputTokens: maxTokens, ...(tweak ? tweak(attempt) : {}) };
          if (!noThinking.has(model)) generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
          try {
            const j = await call(`models/${model}:generateContent`, { timeout, body: { systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: "user", parts: p }], generationConfig } });
            const c = list(j.candidates)[0], text = list(c && c.content && c.content.parts).filter((x) => x.text && !x.thought).map((x) => x.text).join("");
            const data = parseJson(text); last[kind] = now();
            return { data };
          } catch (e) {
            lastErr = e; const why = errKind(e);
            console.warn(`${kind} via ${model} failed (${why})`);
            if (why === "config" && !noThinking.has(model) && String(e.message).toLowerCase().includes("thinking")) { noThinking.add(model); continue; }
            if (why === "config" && typeof parts === "function") continue;   // มีรูปแบบคำขอสำรองให้ลองอีก
            rest(model, e); break;
          }
        }
        const why = errKind(lastErr); if (why === "config") rejected++;
        if (why === "key" || why === "net" || rejected >= 2) break;
      }
      last[kind] = now();
      return fail(friendly(lastErr), ["busy", "quota", "net"].includes(errKind(lastErr)) ? 10 : 0);
    } finally { locked = false; }
  }

  // ---------- 🧠 การ์ดบริบท / 🧾 สรุป / 💬 ถาม
  const no = (error, retry_after = 0) => ({ ok: false, error, retry_after });
  function intensity(v) { const n = typeof v === "string" ? parseFloat(v) : v; return Number.isFinite(n) ? Math.max(1, Math.min(5, Math.trunc(n))) : 3; }
  function shapeInsight(d, hasPrev) {
    return {
      changed: hasPrev && (d.changed === true || String(d.changed).toLowerCase() === "true"),
      new_from: clip(d.new_from, 120), language: clip(d.language, 40), content_type: clip(d.content_type, 80), topic: clip(d.topic),
      mood_emoji: clip(d.mood_emoji, 16) || "💬", mood: clip(d.mood, 120), intensity: intensity(d.intensity), tone: clip(d.tone, 160),
      key_points: list(d.key_points).slice(0, 3).map((p) => clip(p)).filter(Boolean), intent: clip(d.intent), terms: clipTerms(d.terms, 3),
      confidence: clip(d.confidence, 10).toLowerCase() || "medium", at: Math.floor(Date.now() / 1000),
    };
  }
  function shapeRecap(data) {                               // จัดผลสรุปให้อยู่ในรูปเดียวเสมอ แม้โมเดลตอบไม่ครบ
    const d = isObj(data) ? data : {}, points = [];
    for (const p of list(d.points).slice(0, 6)) {
      const h = isObj(p) ? clip(p.h, 80) : "", x = isObj(p) ? clip(p.d, 300) : clip(p, 300);
      if (h || x) points.push({ h: x ? h : "", d: x || h });
    }
    return {
      title: clip(d.title, 120), emoji: clip(d.emoji, 12) || "🧾", kind: clip(d.kind, 60), one_line: clip(d.one_line, 400), points, so_what: clip(d.so_what, 300),
      details: list(d.details).slice(0, 8).map((x) => clip(x, 300)).filter(Boolean), mood: clip(d.mood, 240), terms: clipTerms(d.terms, 5),
    };
  }
  async function insight(q) {
    const src = tail(q.src, 5000), tgt = tail(q.tgt, 5000);
    if (src.length + tgt.length < 40) return no("ข้อความยังน้อยเกินไป ฟังต่ออีกนิด");
    const prev = q.prev ? JSON.stringify(q.prev).slice(0, 1500) : "";
    const prompt = [
      `PREVIOUS ANALYSIS:\n${prev || "none (this is the first look, so changed must be false)"}`,
      `EARLIER PART (already analysed, for continuity only):\n${tail(q.earlier, 1500) || "(none)"}`,
      `HINTS:\n${clip(q.hint, 200) || "(none)"}`,
      `NEW PART - ORIGINAL:\n${src || "(none)"}`,
      `NEW PART - TRANSLATION:\n${tgt || "(none)"}`,
    ].join("\n\n");
    const r = await askJson("insight", CFG.fastModels, system("insight", q.lang), prompt);
    return isObj(r.data) ? { ok: true, data: shapeInsight(r.data, !!q.prev) } : no(r.error || "โมเดลตอบผิดรูปแบบ", r.retry);
  }
  async function recap(q) {
    const src = tail(q.src, 40000), tgt = tail(q.tgt, 40000);
    if (src.length + tgt.length < 80) return no("ยังฟังมาน้อยเกินไป ฟังต่ออีกนิดแล้วค่อยกดสรุป");
    const topics = list(q.topics).slice(-12).map((t) => clip(t, 120)).join(" | ");
    const prompt = `TOPICS NOTICED ALONG THE WAY: ${topics || "-"}\n\nORIGINAL TRANSCRIPT:\n${src || "(none)"}\n\nTRANSLATION:\n${tgt || "(none)"}`;
    const r = await askJson("recap", SMART, system("recap", q.lang), prompt, { maxTokens: 32768, timeout: 60, waitTurn: 30 });
    return r.error ? no(r.error, r.retry) : { ok: true, data: shapeRecap(r.data) };
  }
  async function ask(q) {
    const question = clip(q.question, 500), src = tail(q.src, 20000), tgt = tail(q.tgt, 20000);
    if (!question) return no("พิมพ์คำถามก่อน");
    if (src.length + tgt.length < 20) return no("ยังไม่มีเนื้อหาให้ถาม เริ่มฟังก่อน");
    const prompt = `TOPIC: ${clip(q.topic, 200) || "-"}\n\nORIGINAL TRANSCRIPT:\n${src || "(none)"}\n\nTRANSLATION:\n${tgt || "(none)"}\n\nQUESTION: ${question}`;
    const r = await askJson("ask", SMART, system("ask", q.lang), prompt, { waitTurn: 30 });
    if (r.error) return no(r.error, r.retry);
    const answer = isObj(r.data) ? String(r.data.answer || "").trim().slice(0, 1500) : "";
    return answer ? { ok: true, answer } : no("โมเดลไม่ได้ตอบ ลองถามใหม่");
  }

  // ---------- 📺 YouTube: ส่งลิงก์ให้ Gemini เปิดดูเอง
  function youtubeId(url) {
    url = (url || "").trim(); if (/^[\w-]{11}$/.test(url)) return url;
    let u; try { u = new URL(url.includes("://") ? url : "https://" + url); } catch { return ""; }
    const host = u.hostname.toLowerCase(), parts = u.pathname.split("/").filter(Boolean);
    if (!["youtube.com", "youtu.be", "youtube-nocookie.com"].some((h) => host === h || host.endsWith("." + h))) return "";
    const id = host.endsWith("youtu.be") ? parts[0] : ["shorts", "live", "embed", "v"].includes(parts[0]) && parts.length > 1 ? parts[1] : u.searchParams.get("v");
    return /^[\w-]{11}$/.test(id || "") ? id : "";
  }
  function toSeconds(v) {                                   // 00:03 / 01:02:03 / 12.5 / "12s" -> วินาที
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v !== "string") return null;
    const s = v.trim().toLowerCase().replace(/s+$/, "").replace(/^[[\]() ]+|[[\]() ]+$/g, "");
    if (!/^\d+(?:[:.]\d+)*(?:[.,]\d+)?$/.test(s)) return null;
    let total = 0;
    for (const p of s.replaceAll(",", ".").split(":")) { const n = Number(p); if (!Number.isFinite(n)) return null; total = total * 60 + n; }
    return total;
  }
  /* จัดเวลาให้เป็นวินาทีของคลิปจริง เรียงลำดับ ไม่ทับกัน (โมเดลอาจนับจากต้นช่วง หรือจากต้นคลิป) */
  function shapeLines(raw, start, end) {
    const items = [];
    for (const it of list(raw)) { if (!isObj(it)) continue; const t = toSeconds(it.t), x = clip(it.x, 240); if (t !== null && x) items.push([t, x]); }
    if (!items.length) return [];
    const mid = items.map((i) => i[0]).sort((a, b) => a - b)[Math.floor(items.length / 2)];
    const offset = start && mid >= start && items[items.length - 1][0] > Math.max(1, end - start) * 1.05 ? 0 : start;
    const out = []; let prev = -1;
    for (const [t0, x] of items) {
      let t = Math.min(Math.max(t0 + offset, start), end + 5); if (out.length) t = Math.max(t, prev + 0.4);
      prev = t; out.push({ t: Math.round(t * 10) / 10, x });
    }
    return out;
  }
  function videoParts(id, prompt, start, end) {             // แบบเต็มก่อน ถ้าโมเดลไม่รับค่อยลดตัวเลือกลง
    const fileData = { fileUri: "https://www.youtube.com/watch?v=" + id };
    return (attempt) => {
      const part = { fileData };
      if (start === undefined) { if (attempt > 0) return null; }
      else if (attempt === 0) { part.videoMetadata = { startOffset: `${start}s`, endOffset: `${end}s`, fps: 0.5 }; part.mediaProcessing = "STATIC"; }   // ภาพ 1 เฟรมทุก 2 วิพอ เน้นเสียง
      else if (attempt === 1) part.videoMetadata = { startOffset: `${start}s`, endOffset: `${end}s` };
      else return null;
      return [part, { text: prompt }];
    };
  }
  const explain = (err) => (err.includes("ผิดปกติ") ? "Gemini เปิดคลิปนี้ไม่ได้ (ต้องเป็นคลิปสาธารณะ ไม่จำกัดอายุ และไม่ใช่ไลฟ์สด)" : err);
  async function ytSubs(q) {
    const id = youtubeId(q.url); if (!id) return no("ใส่ลิงก์ YouTube เท่านั้น คลิปจากที่อื่นใช้โหมดไมค์หรือโหมดไฟล์");
    const start = Math.max(0, Math.floor(q.start || 0)), end = Math.min(Math.max(start + 5, Math.floor(q.end || 150)), start + 300), before = tail(q.before, 600);
    const prompt = `Write the subtitles for this segment (length ${end - start} seconds).` + (before ? `\nSubtitles just before this segment, for context only, do not repeat them:\n${before}` : "");
    const r = await askJson("yt", SMART, system("subs", q.lang), videoParts(id, prompt, start, end),
      { maxTokens: 32768, timeout: 150, waitTurn: 150, tweak: (a) => (a === 0 ? { mediaResolution: "MEDIA_RESOLUTION_LOW" } : {}) });
    if (r.error) return no(explain(r.error), r.retry);
    const d = isObj(r.data) ? r.data : { lines: r.data };
    return { ok: true, language: clip(d.language, 20), start, end, lines: shapeLines(d.lines, start, end) };
  }
  async function ytRecap(q) {
    const id = youtubeId(q.url); if (!id) return no("ใส่ลิงก์ YouTube เท่านั้น");
    const r = await askJson("yt", SMART, system("recapVideo", q.lang), videoParts(id, "Recap this video for me."),
      { maxTokens: 32768, timeout: 240, waitTurn: 150, tweak: () => ({ mediaResolution: "MEDIA_RESOLUTION_LOW" }) });
    return r.error ? no(explain(r.error), r.retry) : { ok: true, data: shapeRecap(r.data) };
  }

  const ROUTES = { "/api/insight": insight, "/api/recap": recap, "/api/ask": ask, "/api/yt/subs": ytSubs, "/api/yt/recap": ytRecap };
  window.LiveGemini = { HOST, NO_KEY, getKey, checkKey, call, clip, errKind, friendly, GeminiError, post: (path, body) => ROUTES[path](body),
    _test: { parseJson, shapeInsight, shapeRecap, youtubeId, toSeconds, shapeLines, askJson } };
})();
