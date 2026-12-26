"""
core.py — ค่าตั้งต้นร่วม + ตัวเรียกโมเดลข้อความ (ใช้ร่วมกันทั้ง insights.py และ youtube.py)
- อ่าน .env ที่เดียว
- เรียกโมเดลทีละ 1 ครั้งทั้งเซิร์ฟเวอร์ => RAM/CPU นิ่ง
- โมเดลไหนใช้ไม่ได้ (คนเยอะ / โควตาหมด / คีย์นี้ไม่มีสิทธิ์) จะสลับไปตัวสำรองเอง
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
from fastapi.responses import JSONResponse
from google import genai
from google.genai import types

VERSION = "2.0"
BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

log = logging.getLogger("live-th.core")


def env(name: str, default: str = "") -> str:
    return (os.getenv(name) or default).strip()


def env_int(name: str, default: int) -> int:
    try:
        return int(env(name, str(default)))
    except ValueError:
        return default


def env_list(name: str, default: str) -> list[str]:
    return [m.strip() for m in env(name, default).split(",") if m.strip()]


API_KEY = env("GEMINI_API_KEY")
if API_KEY.upper().startswith("PASTE_"):
    API_KEY = ""
ACCESS_TOKEN = env("ACCESS_TOKEN")

# v1beta: Live API และการอ่านลิงก์ YouTube อยู่ในรุ่นนี้
client = genai.Client(api_key=API_KEY, http_options={"api_version": "v1beta"}) if API_KEY else None

# การ์ดบริบท = เรียกบ่อย ใช้ตัวเร็ว/ประหยัด  |  สรุป-ถาม-YouTube = เรียกนาน ๆ ครั้ง ใช้ตัวฉลาดกว่า
FAST_MODELS = [env("INSIGHT_MODEL", "gemini-3.5-flash-lite"),
               *env_list("INSIGHT_FALLBACKS", "gemini-3.1-flash-lite,gemini-helium")]
SMART_MODELS = [env("RECAP_MODEL", "gemini-helium"),
                *env_list("RECAP_FALLBACKS", "gemini-4-hydrogen"), *FAST_MODELS]

# ภาษาที่ใช้เขียนการ์ด/สรุป (ถ้าแปลเสียงเป็นภาษาอื่น การ์ดยังเป็นไทยให้คุณอ่าน)
OUT_LANG = {"th": "Thai (ภาษาไทย)", "lo": "Lao (ພາສາລາວ, written in Lao script)"}


def out_lang(code: str) -> str:
    return OUT_LANG.get(code, OUT_LANG["th"])


# ---------------------------------------------------------------- สิทธิ์เข้าใช้
def auth_ok(token: str | None) -> bool:
    return not ACCESS_TOKEN or secrets.compare_digest((token or "").encode(), ACCESS_TOKEN.encode())


def deny() -> JSONResponse:
    return JSONResponse({"ok": False, "error": "รหัสเข้าใช้ไม่ถูกต้อง — ใส่ในช่อง ⚙️ ตั้งค่า"}, status_code=401)


# ---------------------------------------------------------------- จัดข้อความ
def clip(v, n: int = 220) -> str:
    """ข้อความสะอาด ความยาวไม่เกิน n (ค่าที่ไม่ใช่ข้อความ/ตัวเลขถือว่าว่าง)"""
    if v is None or isinstance(v, (dict, list, bool)):
        return ""
    return re.sub(r"\s+", " ", str(v)).strip()[:n]


def tail(text: str, n: int) -> str:
    text = (text or "").strip()
    return text[-n:]


def clip_terms(v, k: int) -> list[dict]:
    out = []
    for t in (v if isinstance(v, list) else [])[:k]:
        if isinstance(t, dict) and clip(t.get("term")):
            out.append({"term": clip(t.get("term"), 60), "meaning": clip(t.get("meaning"), 160)})
    return out


def parse_json(text: str | None):
    """อ่าน JSON ก้อนแรกจากคำตอบโมเดล (ทนกรณีมี ``` ครอบ หรือมีข้อความอื่นปนหน้า-หลัง)"""
    text = text or ""
    m = re.search(r"[{\[]", text)
    if not m:
        raise ValueError("model did not return JSON")
    return json.JSONDecoder().raw_decode(text[m.start():])[0]


# ---------------------------------------------------------------- แยกชนิด error ของ Gemini
def err_text(e: BaseException) -> str:
    return f"{type(e).__name__}: {e}"


def err_kind(e: BaseException) -> str:
    """key | quota | missing | config | busy | other"""
    s = err_text(e).lower()
    code = getattr(e, "code", None)
    if "api key" in s or "api_key" in s or code == 401 or "unauthenticated" in s:
        return "key"
    if code == 429 or "resource_exhausted" in s or "quota" in s:
        return "quota"
    if code == 404 or "not_found" in s or "not found" in s:
        return "missing"
    if code == 403 or "permission_denied" in s:
        return "missing"                       # คีย์นี้ไม่มีสิทธิ์ใช้โมเดลนี้ => ลองตัวอื่นได้
    if code in (400, 1007) or "invalid_argument" in s or "invalid argument" in s:
        return "config"
    if isinstance(e, (asyncio.TimeoutError, TimeoutError, ValueError)) or (isinstance(code, int) and 500 <= code < 600) \
            or any(k in s for k in ("unavailable", "overloaded", "high demand", "internal", "deadline")):
        return "busy"
    return "other"


def friendly(e: BaseException) -> str:
    kind = err_kind(e)
    if isinstance(e, (asyncio.TimeoutError, TimeoutError)):
        return "Gemini ตอบช้าเกินไป ลองกดใหม่อีกครั้ง"
    return {
        "key": "API key ไม่ถูกต้อง (เช็ก GEMINI_API_KEY ใน .env)",
        "quota": "โควตาฟรีของ Gemini เต็มชั่วคราว รอสักครู่แล้วลองใหม่",
        "missing": "คีย์นี้ใช้โมเดลที่ตั้งไว้ไม่ได้ (เช็กชื่อโมเดลใน .env)",
        "busy": "Google คนใช้เยอะชั่วคราว ลองใหม่อีกครั้ง",
    }.get(kind, f"Gemini ตอบกลับผิดปกติ: {err_text(e)[:140]}")


# ---------------------------------------------------------------- เรียกโมเดลข้อความ
_lock = asyncio.Lock()
_last: dict[str, float] = {}
_cooldown: dict[str, float] = {}               # โมเดล -> พักใช้ถึงเวลาไหน
_no_thinking: set[str] = set()                 # โมเดลที่ไม่รับ thinking_level
MIN_GAP = {"insight": 8.0, "recap": 4.0, "ask": 2.0, "yt": 0.0}


def _rest(model: str, e: BaseException) -> None:
    """จำไว้ว่าโมเดลนี้ใช้ไม่ได้ จะได้ไม่เสียเวลาลองซ้ำทุกครั้ง"""
    kind, text = err_kind(e), err_text(e).lower()
    if (kind == "missing" and "model" in text and "file" not in text) or (kind == "quota" and "limit: 0" in text):
        _cooldown[model] = time.monotonic() + 3600
    elif kind == "quota":
        _cooldown[model] = time.monotonic() + 60
    elif kind == "busy":
        _cooldown[model] = time.monotonic() + 15


def _pick(models: list[str]) -> list[str]:
    seen = list(dict.fromkeys(m for m in models if m))
    now = time.monotonic()
    ready = [m for m in seen if _cooldown.get(m, 0) <= now]
    return ready or seen                       # พักหมดทุกตัว: ลองใหม่ทั้งหมดดีกว่าไม่ลองเลย


async def ask_json(kind: str, models: list[str], system: str, contents, max_tokens: int = 8192,
                   timeout: float = 45, wait_turn: float = 0, tweak=None) -> tuple[object | None, str | None, float]:
    """คืน (ข้อมูล, ข้อความ error, ควรลองใหม่ในกี่วิ)
    wait_turn = ยอมรอคิวได้กี่วิถ้ามีงานอื่นทำอยู่ | tweak(model, attempt) -> dict ปรับ config เพิ่มเติม"""
    if client is None:
        return None, "ยังไม่ได้ตั้ง GEMINI_API_KEY", 0
    if _lock.locked() and not wait_turn:
        return None, "กำลังสรุปอยู่ รอสักครู่", 3
    try:
        await asyncio.wait_for(_lock.acquire(), wait_turn or 1)
    except asyncio.TimeoutError:
        return None, "มีงานสรุปอื่นค้างอยู่ ลองใหม่อีกครั้ง", 3
    try:
        gap = MIN_GAP.get(kind, 2.0) - (time.monotonic() - _last.get(kind, -1e9))
        if gap > 0:
            if gap > max(wait_turn, 0):
                return None, f"เพิ่งกดไป รออีก {int(gap) + 1} วิ", gap
            await asyncio.sleep(gap)
        last_err: BaseException = RuntimeError("no model configured")
        rejected = 0                           # กี่โมเดลแล้วที่บอกว่า "คำขอนี้ใช้ไม่ได้" (ปัญหาอยู่ที่คำขอ ไม่ใช่โมเดล)
        for model in _pick(models):
            for attempt in range(3):
                cfg = dict(system_instruction=system, response_mime_type="application/json",
                           max_output_tokens=max_tokens)
                if model not in _no_thinking:
                    cfg["thinking_config"] = types.ThinkingConfig(thinking_level="LOW")
                body = contents(attempt) if callable(contents) else contents
                if body is None:
                    break
                if tweak:
                    cfg.update(tweak(model, attempt) or {})
                try:
                    resp = await asyncio.wait_for(
                        client.aio.models.generate_content(
                            model=model, contents=body, config=types.GenerateContentConfig(**cfg)),
                        timeout=timeout)
                    data = parse_json(resp.text)
                    _last[kind] = time.monotonic()
                    log.info("%s ok via %s", kind, model)
                    return data, None, 0
                except Exception as e:  # noqa: BLE001
                    last_err = e
                    why = err_kind(e)
                    log.warning("%s via %s failed (%s): %s", kind, model, why, err_text(e)[:300])
                    if why == "config" and model not in _no_thinking and "thinking" in err_text(e).lower():
                        _no_thinking.add(model)
                        continue               # ลองโมเดลเดิมอีกครั้งโดยไม่ใส่ thinking
                    if why == "config" and callable(contents):
                        continue               # มีรูปแบบคำขอสำรองให้ลองอีก
                    _rest(model, e)
                    break
            rejected += err_kind(last_err) == "config"
            if err_kind(last_err) == "key" or rejected >= 2:
                break
        _last[kind] = time.monotonic()
        return None, friendly(last_err), 10 if err_kind(last_err) in ("busy", "quota") else 0
    finally:
        _lock.release()
