"""
insights.py — การ์ด "บริบท" + สรุปทั้งหมด สำหรับ live-th
อ่านซับต้นฉบับ/ซับแปลที่เบราว์เซอร์ได้มาแล้ว ส่งให้โมเดลข้อความ (ค่าเริ่มต้น gemini-3.5-flash-lite)
ไม่สร้าง process ใหม่ ไม่เขียนดิสก์ เรียกโมเดลทีละ 1 ครั้ง => RAM/CPU นิ่ง
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import time
from pathlib import Path

from dotenv import load_dotenv
from fastapi import APIRouter, Header
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from google import genai
from google.genai import types

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
if API_KEY.upper().startswith("PASTE_"):
    API_KEY = ""
MODEL = os.getenv("INSIGHT_MODEL", "gemini-3.5-flash-lite").strip()
# ถ้าโมเดลหลักคนใช้เยอะ (503) จะลองตัวสำรองตามลำดับ
FALLBACKS = [m.strip() for m in os.getenv("INSIGHT_FALLBACKS", "gemini-3.1-flash-lite,gemini-2.5-flash-lite").split(",") if m.strip()]
ACCESS_TOKEN = os.getenv("ACCESS_TOKEN", "").strip()

log = logging.getLogger("live-th.insights")
_client = genai.Client(api_key=API_KEY) if API_KEY else None
_lock = asyncio.Lock()                      # เรียกโมเดลทีละครั้งทั้งเซิร์ฟเวอร์
_last = {"insight": 0.0, "recap": 0.0}
MIN_GAP = {"insight": 8.0, "recap": 15.0}   # กันกดรัว / กันโควตาหมด
OUT_LANG = {"th": "Thai (ภาษาไทย)", "lo": "Lao (ພາສາລາວ, written in Lao script)"}

router = APIRouter()

INSIGHT_SYSTEM = """You are a "cultural interpreter" sitting next to a listener who does NOT speak the original language.
You get a live, auto-transcribed ORIGINAL speech (may contain recognition errors), its machine TRANSLATION, and your PREVIOUS analysis.
The content can be ANYTHING: news, sad or emotional stories, vlogs, comedy, interviews, lectures, podcasts, gaming, music, arguments, live selling, religious talks...
Never assume it is a sales live. Describe what is really there.

Your job: make the listener understand it the way a native speaker would —
the topic, the emotional temperature, the speaker's attitude/manner, the main points,
the real message or purpose behind the words (sarcasm, irony, jokes, hints, what is left unsaid),
and words / slang / names / cultural references a foreigner would miss.

Rules:
- Judge mood and tone mainly from the ORIGINAL wording (particles, repetition, exclamations, slang, swearing, word choice, sentence rhythm), not from the translation.
- Use only what is in the transcript. Do not invent facts. For news or sensitive topics stay neutral and add no outside facts or opinions.
- Keep continuity with the previous analysis, but update it when the topic or mood changes.
- Choose mood_emoji freely and creatively (1-3 emoji) to match the feeling, e.g. sadness, grief, anger, tenderness, awkwardness, pride, fear, hype.
- If the text is too short or unclear, say so briefly and set confidence to "low".
- Write every value in {out_lang}. Each item one short line, plain everyday words.

Return ONLY a JSON object:
{{"content_type": "kind of content, e.g. news report / sad personal story / comedy vlog / live selling",
 "topic": "what this is about",
 "mood_emoji": "1-3 emoji",
 "mood": "the emotion(s) felt",
 "intensity": 1,
 "tone": "the speaker's manner/attitude",
 "key_points": ["1-3 main points"],
 "intent": "what they are really trying to convey or achieve",
 "terms": [{{"term": "word as said in the original", "meaning": "short explanation"}}],
 "confidence": "low | medium | high"}}
intensity is 1-5 (1 calm, 5 very strong). terms: 0-3 items, only if useful."""

RECAP_SYSTEM = """You are a "cultural interpreter" for a listener who does not speak the original language.
You get the ORIGINAL transcript (auto-transcribed, may contain errors) and its TRANSLATION of a whole clip, live stream, news segment or talk, plus the list of moods/topics seen along the way.
The content can be anything (news, sad story, comedy, vlog, selling, lecture...). Do not assume it is selling.
Write a clear recap that lets the listener understand it like a native speaker: what happened, the main points in order, how the emotion changed, the real message/purpose, and words or cultural references worth knowing.
Use only what is in the transcript; no invented or outside facts; neutral on news and sensitive topics.
Write every value in {out_lang}, plain everyday words.

Return ONLY a JSON object:
{{"title": "short title",
 "content_type": "kind of content",
 "mood_emoji": "1-3 emoji for the overall feeling",
 "overview": "2-4 sentences",
 "key_points": ["up to 7 points, in order"],
 "mood_journey": "how the mood/tone changed from start to end",
 "intent": "overall message or purpose",
 "terms": [{{"term": "original word", "meaning": "short explanation"}}],
 "takeaway": "one line: what to remember"}}
terms: 0-5 items."""


class InsightReq(BaseModel):
    lang: str = "th"
    src: str = ""
    tgt: str = ""
    prev: dict | None = None


class RecapReq(BaseModel):
    lang: str = "th"
    src: str = ""
    tgt: str = ""
    moods: list[str] = []
    topics: list[str] = []


def _auth_ok(token: str | None) -> bool:
    return not ACCESS_TOKEN or secrets.compare_digest((token or "").encode(), ACCESS_TOKEN.encode())


def _tail(text: str, n: int) -> str:
    text = (text or "").strip()
    return text[-n:] if len(text) > n else text


def _s(v, n: int = 220) -> str:
    return str(v or "").strip()[:n]


def _terms(v, k: int) -> list[dict]:
    out = []
    for t in (v if isinstance(v, list) else [])[:k]:
        if isinstance(t, dict) and t.get("term"):
            out.append({"term": _s(t.get("term"), 60), "meaning": _s(t.get("meaning"), 160)})
    return out


def _parse_json(text: str) -> dict:
    text = (text or "").strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
    a, b = text.find("{"), text.rfind("}")
    if a < 0 or b <= a:
        raise ValueError("model did not return JSON")
    return json.loads(text[a:b + 1])


def _is_busy(e: BaseException) -> bool:
    """โมเดลคนใช้เยอะ/ล่มชั่วคราว/ตอบช้า/ตอบไม่เป็น JSON -> ลองโมเดลสำรอง"""
    if isinstance(e, (asyncio.TimeoutError, ValueError)):
        return True
    s = f"{e}".lower()
    return any(k in s for k in ("503", "unavailable", "overloaded", "high demand", "500", "internal", "deadline"))


def _friendly(e: BaseException) -> str:
    s = f"{type(e).__name__}: {e}"
    low = s.lower()
    if isinstance(e, asyncio.TimeoutError):
        return "โมเดลสรุปตอบช้าเกินไป ลองใหม่"
    if "503" in s or "unavailable" in low or "high demand" in low or "overloaded" in low:
        return "Google คนใช้เยอะชั่วคราว (ลองทุกโมเดลสำรองแล้ว) — เดี๋ยวระบบลองใหม่เอง"
    if "429" in s or "quota" in low or "resource_exhausted" in low:
        return "โควตาโมเดลสรุปเต็ม/เรียกถี่เกินไป ลองใหม่ภายหลัง"
    if "api key" in low or " 401" in s or " 403" in s or "permission" in low:
        return "API key ใช้กับโมเดลสรุปไม่ได้ (เช็ก GEMINI_API_KEY)"
    if "not found" in low or " 404" in s:
        return f"ไม่พบโมเดล {MODEL} (แก้ INSIGHT_MODEL ใน .env)"
    return f"สรุปไม่สำเร็จ: {s[:140]}"


async def _ask(kind: str, system: str, prompt: str, max_tokens: int) -> tuple[dict | None, str | None, float]:
    if _client is None:
        return None, "ยังไม่ได้ตั้ง GEMINI_API_KEY", 0
    if _lock.locked():
        return None, "กำลังสรุปอยู่ รอสักครู่", 3
    async with _lock:
        wait = MIN_GAP[kind] - (time.monotonic() - _last[kind])
        if wait > 0:
            return None, f"เพิ่งสรุปไป รออีก {int(wait) + 1} วิ", wait
        _last[kind] = time.monotonic()
        models = [MODEL] + [m for m in FALLBACKS if m != MODEL]
        last_err: BaseException | None = None
        for model in models:
            try:
                resp = await asyncio.wait_for(
                    _client.aio.models.generate_content(
                        model=model,
                        contents=prompt,
                        config=types.GenerateContentConfig(
                            system_instruction=system,
                            response_mime_type="application/json",
                            temperature=0.4,
                            max_output_tokens=max_tokens,
                        ),
                    ),
                    timeout=40,
                )
                data = _parse_json(resp.text)
                if model != MODEL:
                    log.info("%s served by fallback %s", kind, model)
                return data, None, 0
            except Exception as e:  # noqa: BLE001
                last_err = e
                log.warning("%s via %s failed: %r", kind, model, e)
                if not _is_busy(e):
                    break  # error อื่น (คีย์ผิด/โควตา) ไม่ต้องลองตัวถัดไป
        return None, _friendly(last_err or RuntimeError("unknown")), 0


def _deny():
    return JSONResponse({"ok": False, "error": "รหัสเข้าใช้ไม่ถูกต้อง"}, status_code=401)


@router.get("/insights.js")
async def insights_js():
    return FileResponse(BASE_DIR / "insights.js", media_type="application/javascript",
                        headers={"Cache-Control": "no-cache"})


@router.post("/api/insight")
async def api_insight(req: InsightReq, x_access_token: str | None = Header(default=None)):
    if not _auth_ok(x_access_token):
        return _deny()
    lang = req.lang if req.lang in OUT_LANG else "th"
    src, tgt = _tail(req.src, 5000), _tail(req.tgt, 5000)
    if len(src) + len(tgt) < 40:
        return {"ok": False, "error": "ข้อความยังน้อยเกินไป ฟังต่ออีกนิด"}
    prev = json.dumps(req.prev, ensure_ascii=False)[:1500] if req.prev else "none"
    prompt = f"PREVIOUS ANALYSIS:\n{prev}\n\nORIGINAL (latest part):\n{src or '(none)'}\n\nTRANSLATION:\n{tgt or '(none)'}"
    data, err, retry = await _ask("insight", INSIGHT_SYSTEM.format(out_lang=OUT_LANG[lang]), prompt, 2048)
    if err:
        return {"ok": False, "error": err, "retry_after": retry}
    try:
        intensity = max(1, min(5, int(data.get("intensity") or 3)))
    except (TypeError, ValueError):
        intensity = 3
    out = {
        "content_type": _s(data.get("content_type"), 80),
        "topic": _s(data.get("topic")),
        "mood_emoji": _s(data.get("mood_emoji"), 16) or "💬",
        "mood": _s(data.get("mood"), 120),
        "intensity": intensity,
        "tone": _s(data.get("tone"), 160),
        "key_points": [_s(p) for p in (data.get("key_points") or [])[:3] if str(p or "").strip()],
        "intent": _s(data.get("intent")),
        "terms": _terms(data.get("terms"), 3),
        "confidence": _s(data.get("confidence"), 10).lower() or "medium",
        "at": int(time.time()),
    }
    return {"ok": True, "data": out}


@router.post("/api/recap")
async def api_recap(req: RecapReq, x_access_token: str | None = Header(default=None)):
    if not _auth_ok(x_access_token):
        return _deny()
    lang = req.lang if req.lang in OUT_LANG else "th"
    src, tgt = _tail(req.src, 40000), _tail(req.tgt, 40000)
    if len(src) + len(tgt) < 80:
        return {"ok": False, "error": "ยังมีเนื้อหาน้อยเกินไปสำหรับสรุปทั้งหมด"}
    moods = " → ".join(_s(m, 16) for m in req.moods[-30:])
    topics = " | ".join(_s(t, 120) for t in req.topics[-15:])
    prompt = (f"MOODS SEEN: {moods or '-'}\nTOPICS SEEN: {topics or '-'}\n\n"
              f"ORIGINAL TRANSCRIPT:\n{src or '(none)'}\n\nTRANSLATION:\n{tgt or '(none)'}")
    data, err, retry = await _ask("recap", RECAP_SYSTEM.format(out_lang=OUT_LANG[lang]), prompt, 4096)
    if err:
        return {"ok": False, "error": err, "retry_after": retry}
    out = {
        "title": _s(data.get("title"), 140),
        "content_type": _s(data.get("content_type"), 80),
        "mood_emoji": _s(data.get("mood_emoji"), 16) or "📝",
        "overview": _s(data.get("overview"), 900),
        "key_points": [_s(p, 260) for p in (data.get("key_points") or [])[:7] if str(p or "").strip()],
        "mood_journey": _s(data.get("mood_journey"), 400),
        "intent": _s(data.get("intent"), 300),
        "terms": _terms(data.get("terms"), 5),
        "takeaway": _s(data.get("takeaway"), 260),
    }
    return {"ok": True, "data": out}
