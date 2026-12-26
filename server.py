"""
live-th — แปลเสียงสดเป็นภาษาไทย/ลาว (และภาษาอื่น) ด้วย Gemini Live Translate
FastAPI + WebSocket: /ws?lang=th[&token=...][&mode=auto|lock][&gender=m|f][&voice=ชื่อเสียง]

ออกแบบสำหรับ VPS 1 vCPU / 1 GB RAM:
- process เดียว worker เดียว จำกัดจำนวนคนใช้พร้อมกัน ไม่รันโปรแกรมลูก (ไม่ใช้ ffmpeg / yt-dlp แล้ว)
- เสียงเข้าทุกภาษา (Gemini ตรวจภาษาเอง 70+ ภาษา)
- เปลี่ยน session แบบไม่สะดุด: เปิดเส้นใหม่ให้พร้อมก่อน รอจังหวะเงียบค่อยสลับ แล้วให้เส้นเก่าพูดจนจบ
  ใช้ตอน: เปลี่ยนคลิป / ล็อกเสียงชาย-หญิง / เงียบนาน / Gemini แจ้งว่า session ใกล้หมดเวลา
- API key อยู่ฝั่งเซิร์ฟเวอร์เท่านั้น (อ่านจาก .env)
"""
from __future__ import annotations

import asyncio
import itertools
import json
import logging
import re
import secrets
import time
from array import array
from collections import deque
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, replace
from pathlib import Path

from fastapi import FastAPI, Header, WebSocket
from fastapi.responses import FileResponse, JSONResponse
from google.genai import types
from starlette.websockets import WebSocketState

from core import (API_KEY, BASE_DIR, VERSION, auth_ok, client, clip, deny, env, env_int, err_kind, err_text)
from insights import router as insights_router
from youtube import router as youtube_router

# ---------------------------------------------------------------- config
MODEL = env("GEMINI_MODEL", "gemini-4-live-translate")
DEFAULT_LANG = env("DEFAULT_LANG", "th")
MAX_SESSIONS = env_int("MAX_SESSIONS", 2)
MIN_FREE_MB = env_int("MIN_FREE_MB_MIC", 60)
IDLE_TIMEOUT = env_int("IDLE_TIMEOUT", 110)           # ต้องน้อยกว่า 120 วิ ของ Gemini
VOICE_DEFAULT = {"m": env("VOICE_MALE", "Charon"), "f": env("VOICE_FEMALE", "Aoede")}
VOICE_SAFE = {"m": "Puck", "f": "Kore"}               # ใช้เมื่อเสียงที่ตั้งไว้ใช้ไม่ได้

# ภาษาที่แปลออกได้: รหัส -> (ชื่อไทย, ชื่ออังกฤษ)
LANGS = {
    "th": ("ไทย", "Thai"), "lo": ("ลาว", "Lao"), "en": ("อังกฤษ", "English"), "ja": ("ญี่ปุ่น", "Japanese"),
    "ko": ("เกาหลี", "Korean"), "zh-Hans": ("จีน", "Mandarin Chinese"), "vi": ("เวียดนาม", "Vietnamese"),
    "my": ("พม่า", "Burmese"), "km": ("เขมร", "Khmer"), "id": ("อินโดนีเซีย", "Indonesian"), "ms": ("มาเลย์", "Malay"),
    "hi": ("ฮินดี", "Hindi"), "ar": ("อาหรับ", "Arabic"), "ru": ("รัสเซีย", "Russian"), "de": ("เยอรมัน", "German"),
    "fr": ("ฝรั่งเศส", "French"), "es": ("สเปน", "Spanish"),
}

AUDIO_QUEUE_CHUNKS = 60             # บัฟเฟอร์เสียงเข้าสูงสุด ~6 วิ แล้วทิ้งของเก่า
MAX_CLIENT_CHUNK = 32000            # ป้องกัน client ส่งก้อนใหญ่ผิดปกติ
IN_MIME = "audio/pcm;rate=16000"
OPEN_TIMEOUT = 15                   # รอเปิด session ใหม่ได้กี่วิ
DRAIN_IDLE, DRAIN_MAX = 2.0, 12.0   # เส้นเก่า: เงียบเกินกี่วิถือว่าพูดจบ / รอนานสุดกี่วิ
PAUSE_REFRESH = 80                  # เงียบต่อเนื่องกี่ก้อน (x100 ms) ถึงเปิด session ใหม่ กันเสียงเพี้ยนหลังหยุดนาน

logging.basicConfig(level=env("LOG_LEVEL", "INFO").upper(), format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("live-th")

STATE = {"sessions": 0}
BRIDGES: dict[str, "Bridge"] = {}   # รหัสเครื่องของผู้ใช้ -> การเชื่อมต่อปัจจุบัน
CAPS = {"system": True}             # โมเดลรับ system_instruction ไหม (ตรวจเองตอนใช้จริง)
BAD_VOICES: set[str] = set()        # ชื่อเสียงที่โมเดลไม่รับ


def mem_available_mb() -> int:
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 10_000                   # ไม่ใช่ Linux: ไม่บล็อก


# ---------------------------------------------------------------- เสียงและสไตล์คำแปล
@dataclass(frozen=True)
class Voice:
    mode: str = "auto"              # auto = เลียนเสียงคนพูด | lock = เสียงเดียวตลอด
    gender: str = ""                # m | f | "" = ยังไม่รู้
    name: str = ""                  # ชื่อเสียงที่เลือกเอง (เฉพาะ lock)

    @classmethod
    def read(cls, src) -> "Voice":
        gender = src.get("gender") if src.get("gender") in ("m", "f") else ""
        name = str(src.get("name") or src.get("voice") or "")
        name = name if re.fullmatch(r"[A-Za-z0-9][\w .-]{0,60}", name) else ""
        lock = src.get("mode") == "lock" and bool(gender)
        return cls("lock" if lock else "auto", gender, name if lock else "")


def instruction(lang: str, gender: str) -> str:
    """บอกสไตล์คำแปล: พูดธรรมชาติ สั้นกระชับ (จะได้ตามทัน) และใช้คำลงท้ายให้ตรงเพศคนพูด"""
    language = LANGS[lang][1]
    lines = [
        f"Interpret into natural, everyday spoken {language}, the way a native speaker would really say it, not word for word.",
        "Be compact: the translation must not take longer to say than the original. Drop filler words, stutters and false starts.",
        "Keep the attitude: jokes stay funny, slang stays casual, anger stays sharp, politeness stays polite.",
        "Keep names, brands, numbers, prices and units exact.",
    ]
    if lang == "th":
        lines.append({
            "m": "The speaker is a man: use ผม and ครับ wherever a pronoun or polite particle is needed. Never use ค่ะ, คะ, ดิฉัน or หนู for him.",
            "f": "The speaker is a woman: use ฉัน and ค่ะ/คะ wherever a pronoun or polite particle is needed. Never use ครับ or ผม for her.",
        }.get(gender, "Match pronouns and polite particles to the speaker's voice: ผม/ครับ for a man, ฉัน/ค่ะ/คะ for a woman. "
                      "Keep the same choice for the same speaker; never mix them."))
    else:
        if lang == "lo":
            lines.append("Use Lao as spoken in Vientiane, with Lao words rather than Thai words.")
        who = {"m": "The speaker is a man", "f": "The speaker is a woman"}.get(gender)
        lines.append((who + ": " if who else "Match the speaker's gender by voice: ")
                     + "keep any gendered wording consistent with that throughout.")
    return "\n".join(lines)


def build_config(lang: str, voice: Voice, name: str | None, use_system: bool) -> types.LiveConnectConfig:
    cfg = dict(
        response_modalities=[types.Modality.AUDIO],
        input_audio_transcription=types.AudioTranscriptionConfig(),      # ไม่ระบุภาษา = ตรวจเองทุกภาษา
        output_audio_transcription=types.AudioTranscriptionConfig(),
        translation_config=types.TranslationConfig(target_language_code=lang, echo_target_language=False),
    )
    if use_system:
        cfg["system_instruction"] = types.Content(parts=[types.Part(text=instruction(lang, voice.gender))])
    if name:                        # ไม่ใส่ speech_config = Gemini เลียนน้ำเสียง จังหวะ และระดับเสียงของคนพูดเอง
        cfg["speech_config"] = types.SpeechConfig(voice_config=types.VoiceConfig(
            prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=name)))
    return types.LiveConnectConfig(**cfg)


def config_plan(voice: Voice) -> list[tuple[str | None, bool]]:
    """ลำดับที่จะลองเปิด session: แบบเต็มก่อน ถ้าโมเดลไม่รับตัวเลือกไหนค่อยถอยทีละขั้น"""
    names: list[str | None] = [None]
    if voice.mode == "lock":
        names = [n for n in dict.fromkeys([voice.name, VOICE_DEFAULT[voice.gender], VOICE_SAFE[voice.gender]])
                 if n and n not in BAD_VOICES] + [None]
    systems = [True, False] if CAPS["system"] else [False]
    return [(n, s) for n in names for s in systems]


def learn(failed: list[tuple[str | None, bool]], ok: tuple[str | None, bool]) -> None:
    """จำว่าอะไรใช้ไม่ได้ ครั้งต่อไปจะได้ไม่ต้องลองซ้ำ"""
    if (ok[0], True) in failed and not ok[1]:
        CAPS["system"] = False
        log.warning("model rejected system_instruction, continuing without it")
    for name in {n for n, _ in failed if n and n != ok[0]}:
        BAD_VOICES.add(name)
        log.warning("model rejected voice %s", name)


def live_error(e: BaseException) -> tuple[str, bool]:
    """แปลง error เป็นข้อความไทย และบอกว่าควรลองต่อใหม่ไหม"""
    kind = err_kind(e)
    if kind == "key":
        return "API key ไม่ถูกต้อง (เช็ก GEMINI_API_KEY ใน .env)", False
    if kind == "quota":
        return "โควตา Gemini เต็มหรือเรียกถี่เกินไป รอสักครู่แล้วเริ่มใหม่", False
    if kind == "missing":
        return f"คีย์นี้ใช้โมเดล {MODEL} ไม่ได้ (เช็ก GEMINI_MODEL ใน .env)", False
    if kind == "config":
        return "Gemini ไม่รับค่าที่ตั้งไว้ (ลองรัน bash update.sh)", False
    return "การเชื่อมต่อ Gemini สะดุด", True


# ---------------------------------------------------------------- หาจังหวะเงียบจากเสียงเข้า
def peak_of(pcm: bytes, step: int = 8) -> int:
    """ความดังสูงสุดแบบคร่าว ๆ (ดู 1 ใน step ตัวอย่าง)"""
    a = array("h")
    a.frombytes(pcm[: len(pcm) & ~1])
    return max(map(abs, a[::step]), default=0)


class Meter:
    """วัดความดังเสียงเข้า เทียบกับระดับเสียงพูดล่าสุด"""

    def __init__(self) -> None:
        self.speech = 1600.0
        self.quiet_run = 0          # เงียบติดกันกี่ก้อน
        self.loud = 0               # มีเสียงมาแล้วกี่ก้อน (นับตั้งแต่ session ล่าสุด)

    def feed(self, chunk: bytes) -> None:
        peak = peak_of(chunk)
        self.speech = max(peak, self.speech * 0.997, 800.0)
        if peak < max(260.0, self.speech * 0.16):
            self.quiet_run += 1
        else:
            self.quiet_run = 0
            self.loud += 1


# ---------------------------------------------------------------- 1 เส้น = 1 session กับ Gemini
class Link:
    _ids = itertools.count(1)

    def __init__(self, bridge: "Bridge", voice: Voice, reason: str):
        self.id = next(self._ids)
        self.bridge, self.voice, self.reason = bridge, voice, reason
        self.session = None
        self.used_voice: str | None = None
        self.ready = asyncio.Event()                    # เปิดได้แล้ว หรือพังไปแล้ว
        self.finish = asyncio.Event()                   # สั่งให้จบ
        self.ended = False
        self.error: BaseException | None = None
        self.queue: deque = deque()                     # ผลที่รอให้เส้นก่อนหน้าพูดจบก่อน
        self.got = 0
        self.opened_at = 0.0
        self.last_out = 0.0
        self.turn_done = False
        self.cut = False                                # True = ทิ้งคำแปลที่ค้างของเส้นก่อนหน้า
        self.drain_task: asyncio.Task | None = None
        self.task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        try:
            await self._open_and_receive()
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            self.error = e
        finally:
            self.session = None
            self.ended = True
            self.ready.set()
            self.bridge.wake.set()
            with suppress(asyncio.CancelledError):
                await self.bridge.link_ended(self)

    async def _open_and_receive(self) -> None:
        failed: list[tuple[str | None, bool]] = []
        last: BaseException | None = None
        for plan in config_plan(self.voice):
            opened = 0.0
            try:
                async with client.aio.live.connect(
                        model=MODEL, config=build_config(self.bridge.lang, self.voice, *plan)) as session:
                    opened = self.opened_at = time.monotonic()
                    self.used_voice = plan[0]
                    self.session = session
                    self.ready.set()
                    self.bridge.wake.set()
                    if failed:
                        learn(failed, plan)
                    await self._receive_until_done(session)
                return
            except Exception as e:  # noqa: BLE001
                self.session = None
                early = not opened or (not self.got and time.monotonic() - opened < 4)
                if err_kind(e) == "config" and early and not self.finish.is_set():
                    failed.append(plan)
                    last = e
                    log.warning("%s setup rejected %s: %s", self.bridge.tag, plan, err_text(e)[:200])
                    continue
                raise
        raise last or RuntimeError("no config to try")

    async def _receive_until_done(self, session) -> None:
        receiver = asyncio.create_task(self._receive(session))
        finisher = asyncio.create_task(self.finish.wait())
        try:
            await asyncio.wait({receiver, finisher}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            finisher.cancel()
            if not receiver.done():
                receiver.cancel()
            results = await asyncio.gather(receiver, return_exceptions=True)
        if isinstance(results[0], Exception) and not self.finish.is_set():
            raise results[0]

    async def _receive(self, session) -> None:
        empty = 0
        while True:
            got = 0
            async for msg in session.receive():
                got += 1
                self.got += 1
                await self._handle(msg)
            # receive() จบเมื่อจบ turn; ถ้าว่างซ้ำ ๆ แปลว่าการเชื่อมต่อปิดแล้ว
            empty = 0 if got else empty + 1
            if empty >= 3:
                return
            if not got:
                await asyncio.sleep(0.2)

    async def _handle(self, msg) -> None:
        if msg.go_away is not None:
            log.info("%s GoAway time_left=%s", self.bridge.tag, msg.go_away.time_left)
            if self.bridge.active is self:
                self.bridge.request_switch("goaway", max_wait=20)
        sc = msg.server_content
        if sc is None:
            return
        out, talking = [], False
        tr = sc.input_transcription
        if tr and tr.text:
            out.append({"type": "src", "text": tr.text, "lang": getattr(tr, "language_code", None) or ""})
        tr = sc.output_transcription
        if tr and tr.text:
            out.append({"type": "tgt", "text": tr.text})
            talking = True
        for part in (sc.model_turn.parts or []) if sc.model_turn else []:
            if part.inline_data and part.inline_data.data and len(part.inline_data.data) > 4:
                out.append(part.inline_data.data)           # PCM16 24 kHz
                talking = talking or peak_of(part.inline_data.data, 16) > 160     # เสียงเงียบไม่นับว่ายังพูดอยู่
        if sc.turn_complete:
            self.turn_done = True
            out.append({"type": "turn"})
        if talking:
            self.last_out = time.monotonic()
        if out:
            await self.bridge.emit(self, out)

    async def send(self, chunk: bytes) -> None:
        await self.session.send_realtime_input(audio=types.Blob(data=chunk, mime_type=IN_MIME))

    def drain(self) -> None:
        """เลิกส่งเสียงเข้าเส้นนี้ แต่รอให้พูดคำแปลที่ค้างจนจบก่อนปิด"""
        if not self.drain_task and not self.ended:
            self.drain_task = asyncio.create_task(self._drain())

    async def _drain(self) -> None:
        start = time.monotonic()
        self.turn_done = False
        with suppress(Exception):
            if self.session is not None:
                await self.session.send_realtime_input(audio_stream_end=True)
        while not self.ended:
            await asyncio.sleep(0.1)
            now = time.monotonic()
            quiet = now - max(self.last_out, start)
            if (self.turn_done and quiet > 0.4) or quiet > DRAIN_IDLE or now - start > DRAIN_MAX:
                break
        self.finish.set()


# ---------------------------------------------------------------- 1 คนใช้ = 1 Bridge
class Bridge:
    def __init__(self, ws: WebSocket, lang: str, voice: Voice):
        self.ws, self.lang, self.voice = ws, lang, voice
        self.audio_q: asyncio.Queue[bytes] = asyncio.Queue(maxsize=AUDIO_QUEUE_CHUNKS)
        self.stop = asyncio.Event()
        self.wake = asyncio.Event()                     # มีอะไรเปลี่ยน ให้ supervisor ตื่นมาดู
        self.gate = asyncio.Lock()                      # ส่งผลออกทีละเส้น ไม่ให้เสียงสองเส้นปนกัน
        self.ws_lock = asyncio.Lock()
        self.order: list[Link] = []                     # เส้นที่ยังมีผลค้าง เรียงตามลำดับการพูด
        self.active: Link | None = None                 # เส้นที่กำลังรับเสียง
        self.next: Link | None = None                   # เส้นใหม่ที่รอจังหวะสลับ
        self.latest: Link | None = None                 # เส้นที่เปิดล่าสุด (อาจยังไม่ได้ใช้)
        self.swap_by = 0.0
        self.want: dict | None = None                   # คำขอเปลี่ยน session ที่ยังไม่เริ่มทำ
        self.switching: dict | None = None              # คำขอที่กำลังทำอยู่
        self.meter = Meter()
        self.last_input = time.monotonic()
        self.jobs: set[asyncio.Task] = set()            # งานเบื้องหลังสั้น ๆ
        self.tag = f"[{lang}#{secrets.token_hex(2)}]"

    def spawn(self, coro) -> None:
        task = asyncio.create_task(coro)
        self.jobs.add(task)
        task.add_done_callback(self.jobs.discard)

    # ---------- ส่งไปเบราว์เซอร์
    async def send(self, item) -> None:
        if self.ws.client_state != WebSocketState.CONNECTED:
            return
        with suppress(Exception):
            async with self.ws_lock:
                if isinstance(item, dict):
                    await self.ws.send_text(json.dumps(item, ensure_ascii=False))
                else:
                    await self.ws.send_bytes(item)

    async def status(self, state: str, msg: str = "") -> None:
        await self.send({"type": "status", "state": state, "msg": msg})

    async def emit(self, link: Link, items: list) -> None:
        async with self.gate:
            if self.order and self.order[0] is link:
                for it in items:
                    await self.send(it)
            elif link in self.order:
                link.queue.extend(items)

    async def link_ended(self, link: Link) -> None:
        async with self.gate:
            if link not in self.order:
                return
            first = self.order[0] is link
            self.order.remove(link)
            while first and self.order:                 # เส้นถัดไปพูดต่อ: ปล่อยผลที่ค้างไว้
                head = self.order[0]
                while head.queue:
                    await self.send(head.queue.popleft())
                if not head.ended:
                    break
                self.order.pop(0)

    # ---------- main
    async def run(self) -> None:
        log.info("%s start voice=%s mem=%d MB", self.tag, self.voice, mem_available_mb())
        tasks = [asyncio.create_task(self._guard(c, n)) for c, n in (
            (self.client_reader(), "client"), (self.supervisor(), "gemini"),
            (self.pump(), "pump"), (self.idle_watchdog(), "idle"))]
        try:
            await self.stop.wait()
        finally:
            self.stop.set()
            links = [k for k in {*self.order, self.active, self.next} if k]
            everything = [*tasks, *self.jobs, *(k.task for k in links), *(k.drain_task for k in links if k.drain_task)]
            for t in everything:
                t.cancel()
            await asyncio.gather(*everything, return_exceptions=True)
            await self.status("stopped", "หยุดแล้ว")
            with suppress(Exception):
                if self.ws.client_state == WebSocketState.CONNECTED:
                    await self.ws.close(1000)
            log.info("%s closed", self.tag)

    async def _guard(self, coro, name: str) -> None:
        try:
            await coro
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            if not self.stop.is_set():
                log.exception("%s %s error", self.tag, name)
                await self.send({"type": "error", "msg": f"{name}: {str(e)[:160]}"})
        finally:
            self.stop.set()

    # ---------- เบราว์เซอร์ -> เซิร์ฟเวอร์
    async def client_reader(self) -> None:
        while not self.stop.is_set():
            msg = await self.ws.receive()
            if msg.get("type") == "websocket.disconnect":
                return
            data = msg.get("bytes")
            if data:
                if len(data) <= MAX_CLIENT_CHUNK and len(data) % 2 == 0:
                    self.push_audio(data)
                continue
            with suppress(ValueError, AttributeError):
                if await self.command(json.loads(msg.get("text") or "{}")):
                    return

    async def command(self, obj: dict) -> bool:
        kind = obj.get("type")
        if kind == "stop":
            return True
        if kind == "ping":
            await self.send({"type": "pong"})
        elif kind == "voice":                           # เปลี่ยนเสียง: เลียนเสียง / ล็อกชาย / ล็อกหญิง
            v = Voice.read(obj)
            if v != self.voice:
                self.voice = v
                self.request_switch("voice", max_wait=2.5)
        elif kind == "speaker":                         # เบราว์เซอร์ฟังออกว่าคนพูดเป็นชาย/หญิง
            g = obj.get("gender")
            if self.voice.mode == "auto" and g in ("m", "f") and g != self.voice.gender:
                known = self.latest.voice.gender if self.latest else ""
                self.voice = replace(self.voice, gender=g)
                if known and known != g:                # คำลงท้ายที่สั่งไว้ผิดเพศแล้ว
                    self.request_switch("speaker", max_wait=4)
        elif kind == "fresh":                           # คลิปใหม่: ลืมเสียง ภาษา และเรื่องเดิม
            self.voice = Voice.read(obj)
            manual = obj.get("reason") == "manual"
            self.request_switch("fresh", max_wait=1.2 if manual else 12, optional=not manual, cut=manual)
        return False

    def push_audio(self, chunk: bytes) -> None:
        self.last_input = time.monotonic()
        if self.audio_q.full():                         # เน็ต/Gemini ช้า: ทิ้งของเก่า ไม่ให้ดีเลย์สะสม
            with suppress(asyncio.QueueEmpty):
                self.audio_q.get_nowait()
        self.audio_q.put_nowait(chunk)

    async def idle_watchdog(self) -> None:
        while not self.stop.is_set():
            await asyncio.sleep(5)
            idle = time.monotonic() - self.last_input
            if idle > IDLE_TIMEOUT:
                await self.status("idle", f"ไม่มีเสียงเข้ามา {int(idle)} วิ ปิดให้ก่อนเพื่อประหยัดโควตา")
                return

    # ---------- เปิด / สลับ / ต่อใหม่
    def request_switch(self, reason: str, max_wait: float, optional: bool = False, cut: bool = False) -> None:
        prev = self.want or self.switching
        if prev:                                        # มีคำขอเดิมค้างอยู่: รวมกัน ไม่ให้คำขอสำคัญหาย
            optional = optional and prev["optional"]
            cut = cut or prev["cut"]
        self.want = {"reason": reason, "max_wait": max_wait, "optional": optional, "cut": cut}
        self.wake.set()

    def _activate(self, link: Link) -> None:
        old, self.active = self.active, link
        self.next = self.switching = None
        self.meter.loud = 0
        if old and old is not link:
            if link.cut:                                # คนใช้กดคลิปใหม่: ไม่ต้องพูดของเก่าให้จบ
                self.order.clear()
                old.finish.set()
            else:
                old.drain()
            log.info("%s switched to #%d (%s) voice=%s", self.tag, link.id, link.reason, link.used_voice or "mirror")
        self.order.append(link)
        self.spawn(self._announce(link))

    async def _announce(self, link: Link) -> None:
        await link.ready.wait()
        if not link.ended:
            await self.send({"type": "voice", "mode": "lock" if link.used_voice else "auto", "gender": link.voice.gender,
                             "name": link.used_voice or "", "reason": link.reason})

    async def supervisor(self) -> None:
        if client is None:
            await self.send({"type": "error", "msg": "ยังไม่ได้ตั้ง GEMINI_API_KEY ใน .env"})
            return
        failures, reason = 0, "start"
        while not self.stop.is_set():
            # 1) ยังไม่มีเส้น หรือเส้นหลุด -> เปิดใหม่
            if self.active is None or self.active.ended:
                dead = self.active
                if self.next and not self.next.ended:   # มีเส้นสำรองเปิดรออยู่พอดี
                    self._activate(self.next)
                    continue
                if dead and dead.error:
                    lived = time.monotonic() - dead.opened_at if dead.opened_at else 0
                    failures = 1 if lived > 8 else failures + 1
                    text, retry = live_error(dead.error)
                    log.warning("%s link #%d: %s", self.tag, dead.id, err_text(dead.error)[:300])
                    if not retry or failures >= 5:
                        await self.send({"type": "error", "msg": text})
                        return
                    await self.status("reconnecting", f"{text} กำลังต่อใหม่ ({failures}/4)")
                    with suppress(asyncio.TimeoutError):
                        await asyncio.wait_for(self.stop.wait(), min(2 ** (failures - 1), 8) * 0.5)
                    if self.stop.is_set():
                        return
                elif dead:
                    failures = failures + 1 if time.monotonic() - dead.opened_at < 5 else 0
                    if failures >= 5:
                        await self.send({"type": "error", "msg": "Gemini ปิดการเชื่อมต่อซ้ำ ๆ ลองเริ่มใหม่ภายหลัง"})
                        return
                link = self.latest = Link(self, self.voice, reason)
                self.active = None
                self._activate(link)
                if not await self._wait_ready(link):
                    continue
                reason = "reconnect"
                await self.status("live", f"กำลังฟัง แปลเป็น{LANGS[self.lang][0]}")
                continue
            # 2) มีคำขอเปลี่ยน session -> เปิดเส้นใหม่รอไว้ (เส้นเดิมยังทำงานอยู่)
            if self.want:
                want, self.want = self.want, None
                self.switching = want
                if self.next:
                    self.next.finish.set()
                    self.next.task.cancel()
                    self.next = None
                link = self.latest = Link(self, self.voice, want["reason"])
                link.cut = want["cut"]
                ok = await self._wait_ready(link)
                if ok and not self.want:
                    self.swap_by = time.monotonic() + want["max_wait"]
                    self.next = link
                    if want["optional"]:
                        self.spawn(self._drop_later(link, want["max_wait"]))
                else:                                   # เปิดไม่ได้ หรือมีคำขอใหม่กว่าแทรก
                    self.switching = None
                    if link.error:
                        log.warning("%s switch failed: %s", self.tag, err_text(link.error)[:200])
                    link.finish.set()
                    link.task.cancel()
                continue
            # 3) ไม่มีอะไรทำ รอ
            self.wake.clear()
            if self.want or self.active.ended:
                continue
            waits = {asyncio.create_task(self.wake.wait()), asyncio.create_task(self.stop.wait())}
            await asyncio.wait(waits, return_when=asyncio.FIRST_COMPLETED)
            for w in waits:
                w.cancel()

    async def _wait_ready(self, link: Link) -> bool:
        try:
            await asyncio.wait_for(link.ready.wait(), OPEN_TIMEOUT)
        except asyncio.TimeoutError:
            link.error = link.error or TimeoutError("open timeout")
            link.task.cancel()
            await asyncio.gather(link.task, return_exceptions=True)
        return not link.ended

    async def _drop_later(self, link: Link, wait: float) -> None:
        """คำขอที่ไม่จำเป็น: ถ้าหาจังหวะเงียบไม่ได้ในเวลาที่กำหนด ก็ไม่ต้องสลับ"""
        await asyncio.sleep(max(0.0, wait - 0.3))
        if self.next is link:
            self.next = self.switching = None
            link.finish.set()

    # ---------- ป้อนเสียงเข้า Gemini
    async def pump(self) -> None:
        while not self.stop.is_set():
            chunk = await self.audio_q.get()
            self.meter.feed(chunk)
            if self.next and not self.next.ended and (
                    self.meter.quiet_run >= 2 or time.monotonic() >= self.swap_by):
                self._activate(self.next)
            elif self.meter.quiet_run == PAUSE_REFRESH and self.meter.loud > 100 and not self.next and not self.want:
                self.request_switch("pause", max_wait=6, optional=True)
            while self.active is None or self.active.session is None:
                if self.stop.is_set():
                    return
                await asyncio.sleep(0.04)               # ระหว่างต่อใหม่ เสียงรอในคิว ไม่หาย
            link = self.active
            try:
                await link.send(chunk)
            except Exception as e:  # noqa: BLE001
                if link is self.active and not link.ended:
                    link.error = link.error or e
                    link.finish.set()
                    self.wake.set()
                await asyncio.sleep(0.05)


# ---------------------------------------------------------------- app
@asynccontextmanager
async def lifespan(_app: FastAPI):
    if not API_KEY:
        log.error("ยังไม่ได้ตั้ง GEMINI_API_KEY ใน .env")
    log.info("live-th %s ready model=%s mem_avail=%d MB", VERSION, MODEL, mem_available_mb())
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(insights_router)
app.include_router(youtube_router)

SCRIPTS = ("app.js", "audio.js", "worklets.js", "insights.js", "youtube.js")


def static_file(name: str, media: str) -> FileResponse:
    return FileResponse(Path(BASE_DIR) / name, media_type=media, headers={"Cache-Control": "no-cache"})


@app.get("/")
async def index():
    return static_file("index.html", "text/html; charset=utf-8")


@app.get("/js/{name}")
async def script(name: str):
    if name not in SCRIPTS:
        return JSONResponse({"ok": False}, status_code=404)
    return static_file(name, "application/javascript; charset=utf-8")


@app.get("/health")
async def health():
    return JSONResponse({
        "ok": bool(API_KEY),
        "version": VERSION,
        "model": MODEL,
        "sessions": STATE["sessions"],
        "mem_available_mb": mem_available_mb(),
        "token_required": not auth_ok(""),
        "default_lang": DEFAULT_LANG if DEFAULT_LANG in LANGS else "th",
    })


# ---------- รายชื่อเสียงให้เลือก (โหมดล็อกชาย/หญิง)
CLASSIC = {
    "f": [("Aoede", "โปร่ง สบาย ๆ"), ("Kore", "หนักแน่น"), ("Sulafat", "อบอุ่น"), ("Leda", "วัยรุ่น"), ("Achernar", "นุ่ม"),
          ("Callirrhoe", "เป็นกันเอง"), ("Despina", "ลื่นหู"), ("Vindemiatrix", "อ่อนโยน"), ("Zephyr", "สดใส")],
    "m": [("Charon", "เล่าเรื่องชัด"), ("Puck", "ร่าเริง"), ("Achird", "เป็นมิตร"), ("Algieba", "ลื่นหู"), ("Orus", "หนักแน่น"),
          ("Umbriel", "สบาย ๆ"), ("Enceladus", "เสียงลม นุ่ม"), ("Iapetus", "ชัด"), ("Algenib", "แหบ ทุ้ม")],
}
REGION = {"th": "th-TH", "lo": "lo-LA", "en": "en-US", "ja": "ja-JP", "ko": "ko-KR", "vi": "vi-VN"}
_voice_cache: dict[tuple[str, str], list[dict]] = {}


@app.get("/api/voices")
async def api_voices(lang: str = "th", gender: str = "f", x_access_token: str | None = Header(default=None)):
    """เสียงมาตรฐาน + เสียงเจ้าของภาษาจากคลังของ Google (ถ้าคีย์นี้เรียกดูได้)"""
    if not auth_ok(x_access_token):
        return deny()
    gender = "m" if gender == "m" else "f"
    key = (lang if lang in LANGS else "th", gender)
    if key not in _voice_cache:
        found: list[dict] = []
        if client is not None and key[0] in REGION:
            try:
                res = await asyncio.wait_for(client.aio.voices.list(
                    type_=["prebuilt"], gender=["male" if gender == "m" else "female"],
                    language_code=[REGION[key[0]], key[0]], page_size=40), 10)
                for v in res.voices or []:
                    if v.id and re.fullmatch(r"[A-Za-z0-9][\w .-]{0,60}", v.id):
                        found.append({"id": v.id, "label": clip(v.display_name or v.id, 40),
                                      "note": clip(v.persona or v.description, 60), "native": True})
            except Exception as e:  # noqa: BLE001
                log.warning("voice list unavailable: %s", err_text(e)[:200])
        classic = [{"id": n, "label": n, "note": d, "native": False} for n, d in CLASSIC[gender]]
        _voice_cache[key] = found + [c for c in classic if c["id"] not in {f["id"] for f in found}]
    return {"ok": True, "default": VOICE_DEFAULT[gender],
            "voices": [v for v in _voice_cache[key] if v["id"] not in BAD_VOICES]}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    q = ws.query_params
    lang = q.get("lang", DEFAULT_LANG)
    await ws.accept()

    async def reject(msg: str):
        with suppress(Exception):
            await ws.send_text(json.dumps({"type": "error", "msg": msg, "fatal": True}, ensure_ascii=False))
            await ws.close(1008)

    if not auth_ok(q.get("token", "")):
        return await reject("รหัสเข้าใช้ไม่ถูกต้อง ใส่รหัส ACCESS_TOKEN ในช่อง ⚙️ ตั้งค่า")
    if not API_KEY:
        return await reject("เซิร์ฟเวอร์ยังไม่ได้ตั้ง GEMINI_API_KEY")
    if not hasattr(types, "TranslationConfig"):
        return await reject("ไลบรารี google-genai เก่าเกินไป รัน bash update.sh บนเซิร์ฟเวอร์")
    if lang not in LANGS:
        return await reject("ยังไม่รองรับภาษานี้")
    avail = mem_available_mb()
    if avail < MIN_FREE_MB:
        return await reject(f"RAM เซิร์ฟเวอร์เหลือ {avail} MB (ต้องการอย่างน้อย {MIN_FREE_MB} MB)")
    cid = q.get("cid", "")[:40]
    if cid in BRIDGES:                                  # เครื่องเดิมต่อกลับเข้ามาหลังเน็ตหลุด: ปิดของเก่าที่ค้าง
        BRIDGES[cid].stop.set()
        await asyncio.sleep(0.3)
    if STATE["sessions"] >= MAX_SESSIONS:
        return await reject(f"มีคนใช้งานครบ {MAX_SESSIONS} เครื่องแล้ว ปิดเครื่องอื่นก่อน")

    bridge = Bridge(ws, lang, Voice.read(q))
    STATE["sessions"] += 1
    if cid:
        BRIDGES[cid] = bridge
    try:
        await bridge.run()
    finally:
        STATE["sessions"] -= 1
        if BRIDGES.get(cid) is bridge:
            del BRIDGES[cid]


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "server:app",
        host="127.0.0.1",
        port=env_int("PORT", 8000),
        workers=1,
        access_log=False,
        ws_max_size=65536,
        timeout_graceful_shutdown=5,
    )
