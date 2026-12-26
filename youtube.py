"""
youtube.py — 📺 ดูคลิป YouTube พร้อมซับแปล โดยไม่โดนบล็อก
ของเดิม (yt-dlp) ให้ VPS ไปดึงเสียงเอง => YouTube บล็อก IP ของ VPS
ของใหม่ ส่ง "ลิงก์" ให้ Gemini เปิดดูเอง (ความสามารถทางการของ Gemini API) แล้วขอซับแปลพร้อมเวลา
ข้อจำกัด: เฉพาะคลิปสาธารณะบน YouTube ที่ไม่ใช่ไลฟ์สด, คีย์ฟรีดูได้รวมไม่เกิน 8 ชม./วัน
"""
from __future__ import annotations

import re
from urllib.parse import parse_qs, urlparse

from fastapi import APIRouter, Header
from google.genai import types
from pydantic import BaseModel

from core import SMART_MODELS, ask_json, auth_ok, clip, deny, env_list, out_lang, tail
from insights import RECAP_RULES, RECAP_SHAPE, shape_recap

router = APIRouter()
YT_MODELS = env_list("YT_MODELS", "") or SMART_MODELS
WINDOW_MAX = 300                    # ขอซับได้ครั้งละไม่เกิน 5 นาที
YT_HOSTS = ("youtube.com", "youtu.be", "youtube-nocookie.com")

SUBS_SYSTEM = """You are a professional subtitle translator. You get one segment of a YouTube video.
Listen to everything that is spoken and write subtitles in natural, everyday {out_lang}, the way a native speaker would really say it.
- One item per sentence or phrase, about 2-7 seconds of speech each, short enough to read at a glance (at most 80 characters). Split long sentences.
- "t" is the moment the phrase STARTS, as MM:SS counted from the beginning of this segment (its first frame is 00:00).
- Keep the order. Cover the whole segment. Do not summarise, do not skip, do not invent.
- Keep the attitude: jokes stay funny, slang stays casual, politeness stays polite. Use wording that fits the speaker's gender.
- Speech that is already in the target language: write it as spoken.
- Parts with no speech get no item. Put important sounds or on-screen text in [square brackets] only when needed to follow the story.
Return ONLY a JSON object:
{{"language": "BCP-47 code of the main spoken language", "lines": [{{"t": "00:03", "x": "subtitle text"}}]}}
If nobody speaks in this segment, return "lines": []."""

RECAP_VIDEO_SYSTEM = "You get a YouTube video. Watch and listen to all of it.\n\n" + RECAP_RULES + "\n\n" + RECAP_SHAPE


class SubsReq(BaseModel):
    url: str = ""
    lang: str = "th"
    start: int = 0
    end: int = 150
    before: str = ""          # ซับท้ายช่วงก่อนหน้า ช่วยให้แปลต่อเนื่อง


class YtRecapReq(BaseModel):
    url: str = ""
    lang: str = "th"


def youtube_id(url: str) -> str | None:
    """ดึงรหัสคลิป 11 ตัวจากลิงก์ YouTube ทุกแบบ (watch, youtu.be, shorts, live, embed)"""
    url = (url or "").strip()
    if re.fullmatch(r"[\w-]{11}", url):
        return url
    if "://" not in url:
        url = "https://" + url
    try:
        p = urlparse(url)
    except ValueError:
        return None
    host = (p.hostname or "").lower()
    if not any(host == h or host.endswith("." + h) for h in YT_HOSTS):
        return None
    parts = [x for x in p.path.split("/") if x]
    if host.endswith("youtu.be"):
        vid = parts[0] if parts else ""
    elif parts[:1] and parts[0] in ("shorts", "live", "embed", "v") and len(parts) > 1:
        vid = parts[1]
    else:
        vid = (parse_qs(p.query).get("v") or [""])[0]
    return vid if re.fullmatch(r"[\w-]{11}", vid or "") else None


def to_seconds(v) -> float | None:
    """00:03 / 01:02:03 / 12.5 / "12s" -> วินาที"""
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().lower().rstrip("s").strip("[]() ")
    if not re.fullmatch(r"\d+(?:[:.]\d+)*(?:[.,]\d+)?", s):
        return None
    try:
        total = 0.0
        for part in s.replace(",", ".").split(":"):
            total = total * 60 + float(part)
        return total
    except ValueError:
        return None


def shape_lines(raw, start: int, end: int) -> list[dict]:
    """จัดเวลาให้เป็นวินาทีของคลิปจริง เรียงลำดับ ไม่ทับกัน
    โมเดลอาจนับเวลาจากต้นช่วง (ตามที่ขอ) หรือจากต้นคลิป => ดูค่ากลางแล้วปรับให้ถูกเอง"""
    items = []
    for it in raw if isinstance(raw, list) else []:
        if not isinstance(it, dict):
            continue
        t, x = to_seconds(it.get("t")), clip(it.get("x"), 240)
        if t is not None and x:
            items.append([t, x])
    if not items:
        return []
    length = max(1, end - start)
    mid = sorted(t for t, _ in items)[len(items) // 2]
    if start and mid >= start and items[-1][0] > length * 1.05:
        offset = 0                              # นับจากต้นคลิปมาแล้ว
    else:
        offset = start
    out, last = [], -1.0
    for t, x in items:
        t = min(max(t + offset, start), end + 5)
        t = max(t, last + 0.4) if out else t    # เวลาซ้ำ/ถอยหลัง: ดันไปข้างหน้านิดเดียว
        last = t
        out.append({"t": round(t, 1), "x": x})
    return out


def video_contents(vid: str, prompt: str, start: int | None = None, end: int | None = None):
    """คืนฟังก์ชัน contents(attempt): แบบเต็มก่อน ถ้าโมเดลไม่รับค่อยลดตัวเลือกลง"""
    uri = f"https://www.youtube.com/watch?v={vid}"

    def build(attempt: int):
        part = dict(file_data=types.FileData(file_uri=uri))
        if start is None:
            if attempt > 0:
                return None
        else:
            if attempt == 0:                    # ภาพ 1 เฟรมทุก 2 วิพอ เน้นเสียง => ประหยัดโควตา
                part["video_metadata"] = types.VideoMetadata(start_offset=f"{start}s", end_offset=f"{end}s", fps=0.5)
                if "media_processing" in types.Part.model_fields:
                    part["media_processing"] = "STATIC"
            elif attempt == 1:
                part["video_metadata"] = types.VideoMetadata(start_offset=f"{start}s", end_offset=f"{end}s")
            else:
                return None
        return types.Content(role="user", parts=[types.Part(**part), types.Part(text=prompt)])

    return build


def _low_res(_model: str, attempt: int) -> dict:
    return {"media_resolution": "MEDIA_RESOLUTION_LOW"} if attempt == 0 else {}


def _explain(err: str) -> str:
    if "ผิดปกติ" in err:
        return "Gemini เปิดคลิปนี้ไม่ได้ (ต้องเป็นคลิปสาธารณะ ไม่จำกัดอายุ และไม่ใช่ไลฟ์สด)"
    return err


@router.post("/api/yt/subs")
async def api_yt_subs(req: SubsReq, x_access_token: str | None = Header(default=None)):
    if not auth_ok(x_access_token):
        return deny()
    vid = youtube_id(req.url)
    if not vid:
        return {"ok": False, "error": "ใส่ลิงก์ YouTube เท่านั้น คลิปจากที่อื่นใช้โหมดไมค์หรือโหมดไฟล์"}
    start = max(0, req.start)
    end = min(max(start + 5, req.end), start + WINDOW_MAX)
    before = tail(req.before, 600)
    prompt = (f"Write the subtitles for this segment (length {end - start} seconds)."
              + (f"\nSubtitles just before this segment, for context only, do not repeat them:\n{before}" if before else ""))
    data, err, retry = await ask_json("yt", YT_MODELS, SUBS_SYSTEM.format(out_lang=out_lang(req.lang)),
                                      video_contents(vid, prompt, start, end), max_tokens=32768,
                                      timeout=150, wait_turn=150, tweak=_low_res)
    if err:
        return {"ok": False, "error": _explain(err), "retry_after": retry}
    data = data if isinstance(data, dict) else {"lines": data}
    return {"ok": True, "language": clip(data.get("language"), 20), "start": start, "end": end,
            "lines": shape_lines(data.get("lines"), start, end)}


@router.post("/api/yt/recap")
async def api_yt_recap(req: YtRecapReq, x_access_token: str | None = Header(default=None)):
    if not auth_ok(x_access_token):
        return deny()
    vid = youtube_id(req.url)
    if not vid:
        return {"ok": False, "error": "ใส่ลิงก์ YouTube เท่านั้น"}
    data, err, retry = await ask_json("yt", YT_MODELS, RECAP_VIDEO_SYSTEM.format(out_lang=out_lang(req.lang)),
                                      video_contents(vid, "Recap this video for me."), max_tokens=32768,
                                      timeout=240, wait_turn=150,
                                      tweak=lambda m, a: {"media_resolution": "MEDIA_RESOLUTION_LOW"})
    if err:
        return {"ok": False, "error": _explain(err), "retry_after": retry}
    return {"ok": True, "data": shape_recap(data)}
