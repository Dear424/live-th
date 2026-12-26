"""
insights.py — 🧠 การ์ดบริบท / 🧾 สรุปให้เข้าใจง่าย / 💬 ถามเกี่ยวกับคลิป
อ่านซับต้นฉบับ+ซับแปลที่เบราว์เซอร์ได้มาแล้ว ส่งให้โมเดลข้อความ (ดู core.py)
"""
from __future__ import annotations

import json
import time

from fastapi import APIRouter, Header
from pydantic import BaseModel

from core import FAST_MODELS, SMART_MODELS, ask_json, auth_ok, clip, clip_terms, deny, out_lang, tail

router = APIRouter()

# ---------------------------------------------------------------- 1) การ์ดบริบท
INSIGHT_SYSTEM = """You are a "cultural interpreter" sitting next to a listener who does NOT speak the original language.
You get live, auto-transcribed speech (may contain recognition errors) with its machine translation.
The content can be ANYTHING: news, sad stories, vlogs, comedy, interviews, lectures, podcasts, gaming, music, arguments, live selling, religious talks...
Never assume what it is. Describe what is really there.

STEP 1 - Is this still the same clip?
The listener hops between clips (YouTube, TikTok, TV...) without telling you. Compare the NEW PART with the PREVIOUS ANALYSIS and the EARLIER PART.
Set "changed": true when the NEW PART is clearly a different clip or programme: another subject with no natural bridge, usually with other people, another setting, another language or another kind of content.
It is NOT a change when the same talk moves on: a new example, a side remark, the next step, a joke, an answer to a question.
HINTS (a silence, a language switch) make a change more likely but do not prove it.
If changed is true:
- Forget the PREVIOUS ANALYSIS and the EARLIER PART completely. Every value must describe only the new clip.
- "new_from": copy the first 3-8 words of the new clip exactly as written in ORIGINAL of the NEW PART.

STEP 2 - Make the listener understand it the way a native speaker would:
the topic, the emotional temperature, the speaker's attitude, the main points, the real message behind the words
(sarcasm, irony, jokes, hints, what is left unsaid), and words / slang / names / cultural references a foreigner would miss.
- Judge mood and tone mainly from the ORIGINAL wording, not from the translation.
- Use only what is in the transcript. Do not invent facts. Stay neutral on news and sensitive topics.
- Say the content itself, concretely. Never write "the speaker talks about..." or "this clip is about...".
- mood_emoji: 1-3 emoji chosen freely to match the feeling.
- If the text is too short or unclear, say so briefly and set confidence to "low".
- Write every value in {out_lang}, except new_from and term. Each item one short line, plain everyday words.

Return ONLY a JSON object:
{{"changed": false,
 "new_from": "",
 "language": "name of the ORIGINAL spoken language",
 "content_type": "kind of content, 1-4 words",
 "topic": "what this is about, one line",
 "mood_emoji": "1-3 emoji",
 "mood": "the emotion(s) felt",
 "intensity": 1,
 "tone": "the speaker's manner/attitude",
 "key_points": ["1-3 main points"],
 "intent": "what they are really trying to convey or achieve",
 "terms": [{{"term": "word as said in the original", "meaning": "short explanation"}}],
 "confidence": "low | medium | high"}}
intensity is 1-5 (1 calm, 5 very strong). terms: 0-3 items, only if useful."""

# ---------------------------------------------------------------- 2) สรุป
RECAP_RULES = """The listener is an ordinary person who missed it and asks: "So what was it?" Answer like a friend who watched it: short, concrete, easy.

HOW TO WRITE
- Everyday spoken {out_lang}. Short sentences. A 12-year-old should get it on the first read. No academic or news-style wording, no jargon; if a technical word is unavoidable, explain it in 3-5 words right there.
- Say the content itself, never describe the clip. Banned openings: "the speaker explains", "this video talks about", "คลิปนี้พูดถึง", "ผู้พูดอธิบายว่า", "มีการกล่าวถึง", "นำเสนอเกี่ยวกับ".
- Always give the actual answer, step, number, name, price, reason or result that was said. A line that would still be true for any other clip on the same subject is worthless: rewrite it with the real detail or drop it.
- No repetition: one_line, points and so_what must each add something new.
- Use only what was said. No outside facts. Neutral on news and sensitive topics. If part of the transcript is garbled, leave that part out instead of guessing.

EXAMPLE OF THE DIFFERENCE (clip teaching English pronunciation; shown in Thai only for the style, you write in {out_lang})
BAD:  "คลิปนี้แนะนำการออกเสียงและการใส่สำเนียงให้เป็นธรรมชาติมากขึ้น"
GOOD: "อยากพูดอังกฤษให้เหมือนฝรั่ง ให้กดเสียงหนักแค่พยางค์เดียวต่อคำ ที่เหลือพูดเบา ๆ เร็ว ๆ"
BAD point:  "มีการอธิบายเทคนิคการเชื่อมคำ"
GOOD point: {{"h": "เชื่อมคำติดกัน", "d": "want to พูดเป็น วอนนะ, going to พูดเป็น กอนนะ"}}

WHAT THE POINTS SHOULD BE, BY KIND
- how-to / teaching: the steps or tricks themselves, in order, so the listener can do it now.
- story / vlog: what happened, the turning point, how it ended.
- news: who did what, where, when, and what it changes for people.
- opinion / argument: the claim, then the strongest reasons given.
- review / selling: the product, the price or offer, what is good, what is bad.
- comedy: what the joke is and why it is funny."""

RECAP_SHAPE = """Return ONLY a JSON object, every value in {out_lang} except "term":
{{"title": "specific title, at most 8 words",
 "emoji": "1-2 emoji",
 "kind": "kind of content, 1-3 words",
 "one_line": "the whole thing in one sentence, as you would tell a friend, at most 25 words",
 "points": [{{"h": "2-5 word headline", "d": "the concrete detail, one short sentence"}}],
 "so_what": "what to do with it / why it matters to the listener, at most 20 words",
 "details": ["extra details worth knowing, in order, one short sentence each"],
 "mood": "how it felt from start to end, one short line",
 "terms": [{{"term": "original word", "meaning": "short everyday explanation"}}]}}
points: 2-3 for a short clip, up to 5 for a long one. details: 0-6 items, only things not already said above. terms: 0-4 items."""

RECAP_SYSTEM = ("You get the ORIGINAL transcript of something the listener just heard (auto-transcribed, may contain errors) "
                "and its machine TRANSLATION. It can be anything; do not assume.\n\n" + RECAP_RULES + "\n\n" + RECAP_SHAPE)

# ---------------------------------------------------------------- 3) ถาม
ASK_SYSTEM = """You help a listener understand something they just heard in a language they do not speak.
You get the transcript (auto-transcribed, may contain errors), its translation, and the listener's QUESTION.
Answer the question directly in everyday spoken {out_lang}, 1-4 short sentences, like a friend sitting next to them.
- Base facts about the content only on the transcript. If the answer is not in it, say so plainly.
- For questions about language or culture (what a word means, why it is funny, what a gesture or custom is), you may use general knowledge.
- When quoting an original word, add how to read it in the listener's script and what it means.
Return ONLY a JSON object: {{"answer": "..."}}"""


class InsightReq(BaseModel):
    lang: str = "th"
    earlier: str = ""        # ข้อความที่เคยวิเคราะห์ไปแล้ว (ท้าย ๆ)
    src: str = ""            # ต้นฉบับส่วนใหม่
    tgt: str = ""            # คำแปลส่วนใหม่
    hint: str = ""           # เช่น เงียบไป 7 วิ / ภาษาเปลี่ยน
    prev: dict | None = None


class RecapReq(BaseModel):
    lang: str = "th"
    src: str = ""
    tgt: str = ""
    topics: list[str] = []


class AskReq(BaseModel):
    lang: str = "th"
    question: str = ""
    src: str = ""
    tgt: str = ""
    topic: str = ""


def _intensity(v) -> int:
    try:
        return max(1, min(5, int(float(v))))
    except (TypeError, ValueError):
        return 3


def shape_recap(data) -> dict:
    """จัดผลสรุปให้อยู่ในรูปเดียวเสมอ แม้โมเดลตอบไม่ครบ"""
    data = data if isinstance(data, dict) else {}
    points = []
    for p in (data.get("points") if isinstance(data.get("points"), list) else [])[:6]:
        if isinstance(p, dict):
            h, d = clip(p.get("h"), 80), clip(p.get("d"), 300)
        else:
            h, d = "", clip(p, 300)
        if h or d:
            points.append({"h": h if d else "", "d": d or h})
    details = data.get("details") if isinstance(data.get("details"), list) else []
    return {
        "title": clip(data.get("title"), 120),
        "emoji": clip(data.get("emoji"), 12) or "🧾",
        "kind": clip(data.get("kind"), 60),
        "one_line": clip(data.get("one_line"), 400),
        "points": points,
        "so_what": clip(data.get("so_what"), 300),
        "details": [clip(d, 300) for d in details[:8] if clip(d)],
        "mood": clip(data.get("mood"), 240),
        "terms": clip_terms(data.get("terms"), 5),
    }


@router.post("/api/insight")
async def api_insight(req: InsightReq, x_access_token: str | None = Header(default=None)):
    if not auth_ok(x_access_token):
        return deny()
    src, tgt = tail(req.src, 5000), tail(req.tgt, 5000)
    if len(src) + len(tgt) < 40:
        return {"ok": False, "error": "ข้อความยังน้อยเกินไป ฟังต่ออีกนิด"}
    prev = json.dumps(req.prev, ensure_ascii=False)[:1500] if req.prev else ""
    prompt = "\n\n".join([
        f"PREVIOUS ANALYSIS:\n{prev or 'none (this is the first look, so changed must be false)'}",
        f"EARLIER PART (already analysed, for continuity only):\n{tail(req.earlier, 1500) or '(none)'}",
        f"HINTS:\n{clip(req.hint, 200) or '(none)'}",
        f"NEW PART - ORIGINAL:\n{src or '(none)'}",
        f"NEW PART - TRANSLATION:\n{tgt or '(none)'}",
    ])
    data, err, retry = await ask_json("insight", FAST_MODELS, INSIGHT_SYSTEM.format(out_lang=out_lang(req.lang)), prompt)
    if err or not isinstance(data, dict):
        return {"ok": False, "error": err or "โมเดลตอบผิดรูปแบบ", "retry_after": retry}
    points = data.get("key_points") if isinstance(data.get("key_points"), list) else []
    changed = data.get("changed")
    out = {
        "changed": bool(req.prev) and (changed is True or str(changed).lower() == "true"),
        "new_from": clip(data.get("new_from"), 120),
        "language": clip(data.get("language"), 40),
        "content_type": clip(data.get("content_type"), 80),
        "topic": clip(data.get("topic")),
        "mood_emoji": clip(data.get("mood_emoji"), 16) or "💬",
        "mood": clip(data.get("mood"), 120),
        "intensity": _intensity(data.get("intensity")),
        "tone": clip(data.get("tone"), 160),
        "key_points": [clip(p) for p in points[:3] if clip(p)],
        "intent": clip(data.get("intent")),
        "terms": clip_terms(data.get("terms"), 3),
        "confidence": clip(data.get("confidence"), 10).lower() or "medium",
        "at": int(time.time()),
    }
    return {"ok": True, "data": out}


@router.post("/api/recap")
async def api_recap(req: RecapReq, x_access_token: str | None = Header(default=None)):
    if not auth_ok(x_access_token):
        return deny()
    src, tgt = tail(req.src, 40000), tail(req.tgt, 40000)
    if len(src) + len(tgt) < 80:
        return {"ok": False, "error": "ยังฟังมาน้อยเกินไป ฟังต่ออีกนิดแล้วค่อยกดสรุป"}
    topics = " | ".join(clip(t, 120) for t in req.topics[-12:])
    prompt = (f"TOPICS NOTICED ALONG THE WAY: {topics or '-'}\n\nORIGINAL TRANSCRIPT:\n{src or '(none)'}\n\n"
              f"TRANSLATION:\n{tgt or '(none)'}")
    data, err, retry = await ask_json("recap", SMART_MODELS, RECAP_SYSTEM.format(out_lang=out_lang(req.lang)),
                                      prompt, max_tokens=32768, timeout=60, wait_turn=30)
    if err:
        return {"ok": False, "error": err, "retry_after": retry}
    return {"ok": True, "data": shape_recap(data)}


@router.post("/api/ask")
async def api_ask(req: AskReq, x_access_token: str | None = Header(default=None)):
    if not auth_ok(x_access_token):
        return deny()
    question = clip(req.question, 500)
    if not question:
        return {"ok": False, "error": "พิมพ์คำถามก่อน"}
    src, tgt = tail(req.src, 20000), tail(req.tgt, 20000)
    if len(src) + len(tgt) < 20:
        return {"ok": False, "error": "ยังไม่มีเนื้อหาให้ถาม เริ่มฟังก่อน"}
    prompt = (f"TOPIC: {clip(req.topic, 200) or '-'}\n\nORIGINAL TRANSCRIPT:\n{src or '(none)'}\n\n"
              f"TRANSLATION:\n{tgt or '(none)'}\n\nQUESTION: {question}")
    data, err, retry = await ask_json("ask", SMART_MODELS, ASK_SYSTEM.format(out_lang=out_lang(req.lang)),
                                      prompt, max_tokens=8192, timeout=45, wait_turn=30)
    if err:
        return {"ok": False, "error": err, "retry_after": retry}
    answer = str(data.get("answer") or "").strip()[:1500] if isinstance(data, dict) else ""
    return {"ok": True, "answer": answer} if answer else {"ok": False, "error": "โมเดลไม่ได้ตอบ ลองถามใหม่"}
