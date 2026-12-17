"""
live-th — แปลเสียงสดเป็นภาษาไทย/ลาว ด้วย Gemini Live Translate
FastAPI + WebSocket endpoint เดียว: /ws?mode=mic|url&lang=th|lo[&url=...][&token=...]

ออกแบบสำหรับ VPS 1 vCPU / 1 GB RAM ที่มีโปรเจกต์อื่นรันอยู่:
- process เดียว worker เดียว, จำกัดจำนวน session พร้อมกัน
- เช็ก RAM ว่างก่อนเปิด session (โหมดลิงก์ต้องการ RAM มากกว่า)
- yt-dlp / ffmpeg รันด้วย nice + oom_score_adj สูง => ถ้า RAM หมด kernel จะฆ่าตัวนี้ก่อนระบบอื่น
- kill ffmpeg / yt-dlp ทุกครั้งที่หยุด ปิดหน้าเว็บ หรือปิดเซิร์ฟเวอร์
- API key อยู่ฝั่งเซิร์ฟเวอร์เท่านั้น (อ่านจาก .env)
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import secrets
import shutil
import signal
import sys
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from urllib.parse import urlparse

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket
from fastapi.responses import FileResponse, JSONResponse
from starlette.websockets import WebSocketState
from google import genai
from google.genai import types

# ---------------------------------------------------------------- config
BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)).strip())
    except ValueError:
        return default


API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
if API_KEY.upper().startswith("PASTE_"):
    API_KEY = ""
MODEL = os.getenv("GEMINI_MODEL", "gemini-4-live-translate").strip()
ACCESS_TOKEN = os.getenv("ACCESS_TOKEN", "").strip()
DEFAULT_LANG = os.getenv("DEFAULT_LANG", "th").strip()
MAX_SESSIONS = _env_int("MAX_SESSIONS", 2)
MAX_URL_SESSIONS = _env_int("MAX_URL_SESSIONS", 1)
MIN_FREE_MB_MIC = _env_int("MIN_FREE_MB_MIC", 60)
MIN_FREE_MB_URL = _env_int("MIN_FREE_MB_URL", 180)
IDLE_TIMEOUT = _env_int("IDLE_TIMEOUT", 110)          # ต้องน้อยกว่า 120 วิ ของ Gemini
YTDLP_TIMEOUT = _env_int("YTDLP_TIMEOUT", 60)
FFMPEG_RE = os.getenv("FFMPEG_RE", "1").strip() != "0"
FFMPEG_PROTOCOLS = os.getenv("FFMPEG_PROTOCOLS", "http,https,tls,tcp,crypto,data").strip()
SELF_OOM_ADJ = _env_int("SELF_OOM_ADJ", 300)          # เซิร์ฟเวอร์นี้ตายก่อนโปรเจกต์หลัก
CHILD_OOM_ADJ = _env_int("CHILD_OOM_ADJ", 900)        # ffmpeg / yt-dlp ตายก่อนสุด
CHILD_NICE = _env_int("CHILD_NICE", 10)

LANGS = {"th": "ไทย", "lo": "ລາວ"}
CHUNK_BYTES = 3200                  # 100 ms ของ PCM16 mono 16 kHz
MAX_CLIENT_CHUNK = 32000            # ป้องกัน client ส่งก้อนใหญ่ผิดปกติ
AUDIO_QUEUE_CHUNKS = 50             # บัฟเฟอร์สูงสุด ~5 วิ แล้วทิ้งของเก่า
IN_MIME = "audio/pcm;rate=16000"

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(message)s",
)
log = logging.getLogger("live-th")

client = genai.Client(api_key=API_KEY or None, http_options={"api_version": "v1beta"}) if API_KEY else None
HAS_TRANSLATION_CONFIG = hasattr(types, "TranslationConfig")

ALL_PROCS: set[asyncio.subprocess.Process] = set()
STATE = {"sessions": 0, "url_sessions": 0}


# ---------------------------------------------------------------- helpers
def mem_available_mb() -> int:
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) // 1024
    except OSError:
        pass
    return 10_000  # ไม่ใช่ Linux: ไม่บล็อก


def set_oom_adj(pid: int | str, value: int) -> None:
    """เพิ่ม oom_score_adj (เพิ่มได้โดยไม่ต้องเป็น root) ให้ kernel เลือกฆ่า process นี้ก่อน"""
    with suppress(OSError):
        Path(f"/proc/{pid}/oom_score_adj").write_text(str(value))


def find_deno() -> str | None:
    p = shutil.which("deno")
    if p:
        return p
    home_deno = Path.home() / ".deno" / "bin" / "deno"
    return str(home_deno) if home_deno.exists() else None


def validate_media_url(url: str) -> str | None:
    """คืนข้อความ error ถ้า URL ไม่ปลอดภัย / ใช้ไม่ได้"""
    if not url or len(url) > 2048:
        return "ลิงก์ว่างหรือยาวเกินไป"
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        return "รองรับเฉพาะลิงก์ http/https"
    host = p.hostname.lower()
    if host in ("localhost",) or host.endswith(".local") or host.endswith(".internal"):
        return "ไม่อนุญาตลิงก์ภายในเครื่อง"
    with suppress(ValueError):
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_unspecified:
            return "ไม่อนุญาตลิงก์ IP ภายใน"
    return None


async def spawn(*cmd: str, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE):
    """รัน process ลูกแบบ nice + กลุ่ม process แยก (kill ทั้งกลุ่มได้) + oom_score_adj สูง"""
    full = ["nice", "-n", str(CHILD_NICE), *cmd] if shutil.which("nice") else list(cmd)
    proc = await asyncio.create_subprocess_exec(
        *full,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=stdout,
        stderr=stderr,
        start_new_session=True,
    )
    set_oom_adj(proc.pid, CHILD_OOM_ADJ)
    ALL_PROCS.add(proc)
    return proc


async def kill_proc(proc: asyncio.subprocess.Process) -> None:
    """SIGTERM ทั้ง process group -> รอ 2 วิ -> SIGKILL"""
    try:
        if proc.returncode is None:
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(proc.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(proc.wait(), 2)
            except asyncio.TimeoutError:
                with suppress(ProcessLookupError, PermissionError):
                    os.killpg(proc.pid, signal.SIGKILL)
                with suppress(Exception):
                    await asyncio.wait_for(proc.wait(), 3)
    finally:
        ALL_PROCS.discard(proc)


def friendly_error(e: BaseException) -> tuple[str, bool]:
    """แปลง error เป็นข้อความไทย และบอกว่าควรลองต่อใหม่ไหม (retry)"""
    s = f"{type(e).__name__}: {e}"
    low = s.lower()
    if "api key" in low or "api_key" in low or "permission" in low or " 401" in s or " 403" in s:
        return "API key ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้โมเดลนี้ (เช็ก GEMINI_API_KEY ใน .env)", False
    if "not found" in low or " 404" in s:
        return f"ไม่พบโมเดล {MODEL} (เช็ก GEMINI_MODEL ใน .env)", False
    if "429" in s or "quota" in low or "resource_exhausted" in low:
        return "โควตา Gemini เต็ม/เรียกถี่เกินไป ลองใหม่ภายหลัง", False
    if "1008" in s or "aborted" in low:
        return "Gemini ปิดการเชื่อมต่อ (อาจไม่มีเสียงเข้า 120 วิ)", True
    if "invalid" in low and "argument" in low:
        return "ค่าตั้งค่าไม่ถูกต้อง (อัปเดต google-genai: pip install -U google-genai)", False
    return f"การเชื่อมต่อ Gemini ขัดข้อง: {s[:160]}", True


# ---------------------------------------------------------------- one client session
class Bridge:
    def __init__(self, ws: WebSocket, mode: str, lang: str, url: str):
        self.ws = ws
        self.mode = mode
        self.lang = lang
        self.url = url
        self.audio_q: asyncio.Queue[bytes] = asyncio.Queue(maxsize=AUDIO_QUEUE_CHUNKS)
        self.stop = asyncio.Event()
        self.last_input = time.monotonic()
        self.procs: list[asyncio.subprocess.Process] = []
        self.send_lock = asyncio.Lock()
        self.tag = f"[{mode}/{lang}#{secrets.token_hex(2)}]"

    # ---------- send to browser
    async def send_json(self, obj: dict) -> None:
        if self.ws.client_state != WebSocketState.CONNECTED:
            return
        with suppress(Exception):
            async with self.send_lock:
                await self.ws.send_text(json.dumps(obj, ensure_ascii=False))

    async def send_audio(self, data: bytes) -> None:
        if self.ws.client_state != WebSocketState.CONNECTED:
            return
        with suppress(Exception):
            async with self.send_lock:
                await self.ws.send_bytes(data)

    async def status(self, state: str, msg: str = "") -> None:
        await self.send_json({"type": "status", "state": state, "msg": msg})

    # ---------- audio in
    def push_audio(self, chunk: bytes) -> None:
        self.last_input = time.monotonic()
        if self.audio_q.full():  # เน็ต/Gemini ช้า: ทิ้งของเก่า ไม่ให้ RAM โต และไม่ให้ดีเลย์สะสม
            with suppress(asyncio.QueueEmpty):
                self.audio_q.get_nowait()
        self.audio_q.put_nowait(chunk)

    # ---------- main
    async def run(self) -> None:
        log.info("%s start (mem avail %d MB)", self.tag, mem_available_mb())
        tasks = [
            asyncio.create_task(self._guard(self.client_reader(), "client")),
            asyncio.create_task(self._guard(self.gemini_loop(), "gemini")),
            asyncio.create_task(self._guard(self.idle_watchdog(), "idle")),
        ]
        if self.mode == "url":
            tasks.append(asyncio.create_task(self._guard(self.url_pipeline(), "url")))
        try:
            await self.stop.wait()
        finally:
            self.stop.set()
            for p in list(self.procs):
                await kill_proc(p)
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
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
                log.warning("%s %s error: %r", self.tag, name, e)
                await self.send_json({"type": "error", "msg": f"{name}: {str(e)[:200]}"})
        finally:
            self.stop.set()

    # ---------- browser -> server
    async def client_reader(self) -> None:
        while not self.stop.is_set():
            msg = await self.ws.receive()
            if msg.get("type") == "websocket.disconnect":
                return
            data = msg.get("bytes")
            if data:
                if self.mode == "mic" and len(data) <= MAX_CLIENT_CHUNK and len(data) % 2 == 0:
                    self.push_audio(data)
                continue
            text = msg.get("text")
            if text:
                with suppress(ValueError):
                    obj = json.loads(text)
                    if obj.get("type") == "stop":
                        return
                    if obj.get("type") == "ping":
                        await self.send_json({"type": "pong"})

    # ---------- inactivity
    async def idle_watchdog(self) -> None:
        while not self.stop.is_set():
            await asyncio.sleep(5)
            idle = time.monotonic() - self.last_input
            if idle > IDLE_TIMEOUT:
                await self.status("idle", f"ไม่มีเสียงเข้ามา {int(idle)} วิ — ปิด session เพื่อประหยัดทรัพยากร")
                return

    # ---------- Gemini
    def build_config(self) -> types.LiveConnectConfig:
        return types.LiveConnectConfig(
            response_modalities=[types.Modality.AUDIO],
            input_audio_transcription=types.AudioTranscriptionConfig(),
            output_audio_transcription=types.AudioTranscriptionConfig(),
            translation_config=types.TranslationConfig(
                target_language_code=self.lang,
                echo_target_language=False,
            ),
            speech_config=types.SpeechConfig(
                voice_config=types.VoiceConfig(
                    prebuilt_voice_config=types.PrebuiltVoiceConfig(
                        voice_name=os.getenv("GEMINI_VOICE", "Kore")
                    )
                )
            ),
        )

    async def gemini_loop(self) -> None:
        if client is None:
            await self.send_json({"type": "error", "msg": "ยังไม่ได้ตั้ง GEMINI_API_KEY ใน .env"})
            return
        failures = 0
        while not self.stop.is_set():
            started = time.monotonic()
            goaway = asyncio.Event()
            try:
                async with client.aio.live.connect(model=MODEL, config=self.build_config()) as session:
                    await self.status("live", f"เชื่อมต่อ Gemini แล้ว → {LANGS[self.lang]}")
                    sender = asyncio.create_task(self._sender(session))
                    receiver = asyncio.create_task(self._receiver(session, goaway))
                    stopper = asyncio.create_task(self.stop.wait())
                    switch = asyncio.create_task(goaway.wait())
                    inner = {sender, receiver, stopper, switch}
                    try:
                        done, _ = await asyncio.wait(inner, return_when=asyncio.FIRST_COMPLETED)
                    finally:  # ยกเลิก task ย่อยทุกครั้ง (รวมกรณีถูก cancel จากการกดหยุด)
                        for t in inner:
                            t.cancel()
                        await asyncio.gather(*inner, return_exceptions=True)
                    for t in done:
                        if t in (sender, receiver) and not t.cancelled() and t.exception():
                            raise t.exception()
            except Exception as e:  # noqa: BLE001
                if self.stop.is_set():
                    break
                text, retry = friendly_error(e)
                log.warning("%s gemini: %r", self.tag, e)
                failures += 1
                if not retry or failures >= 4:
                    await self.send_json({"type": "error", "msg": text})
                    return
                await self.status("reconnecting", f"{text} — กำลังต่อใหม่ ({failures}/3)")
                await asyncio.sleep(min(2 ** failures, 8))
                continue

            if self.stop.is_set():
                break
            # session จบเอง (GoAway / server ปิด) -> ต่อ session ใหม่ทันที
            failures = failures + 1 if time.monotonic() - started < 5 else 0
            if failures >= 4:
                await self.send_json({"type": "error", "msg": "Gemini ปิดการเชื่อมต่อซ้ำ ๆ — ลองใหม่ภายหลัง"})
                return
            await self.status("reconnecting", "ต่อ session ใหม่ (GoAway/หมดเวลา session)")

    async def _sender(self, session) -> None:
        while True:
            chunk = await self.audio_q.get()
            await session.send_realtime_input(audio=types.Blob(data=chunk, mime_type=IN_MIME))

    async def _receiver(self, session, goaway: asyncio.Event) -> None:
        empty_rounds = 0
        while True:
            got = 0
            async for msg in session.receive():
                got += 1
                if msg.go_away is not None:
                    log.info("%s GoAway time_left=%s", self.tag, msg.go_away.time_left)
                    goaway.set()
                    return
                sc = msg.server_content
                if sc is None:
                    continue
                if sc.input_transcription and sc.input_transcription.text:
                    await self.send_json({"type": "src", "text": sc.input_transcription.text})
                if sc.output_transcription and sc.output_transcription.text:
                    await self.send_json({"type": "tgt", "text": sc.output_transcription.text})
                if sc.model_turn and sc.model_turn.parts:
                    for part in sc.model_turn.parts:
                        if part.inline_data and part.inline_data.data:
                            await self.send_audio(part.inline_data.data)   # PCM16 24 kHz binary
                if sc.turn_complete:
                    await self.send_json({"type": "turn"})
            # receive() คืนค่าเมื่อจบ turn; ถ้าคืนว่างซ้ำ ๆ แปลว่า connection ปิดแล้ว
            empty_rounds = empty_rounds + 1 if got == 0 else 0
            if empty_rounds >= 3:
                return
            if got == 0:
                await asyncio.sleep(0.2)

    # ---------- URL mode: yt-dlp -> ffmpeg -> PCM 16 kHz
    async def resolve_stream(self) -> str:
        cmd = [sys.executable, "-m", "yt_dlp", "-f", "bestaudio/best", "-g", "--no-playlist",
               "--no-warnings", "--socket-timeout", "15"]
        deno = find_deno()
        if deno:
            cmd += ["--js-runtimes", f"deno:{deno}"]
        cmd += ["--", self.url]
        proc = await spawn(*cmd)
        self.procs.append(proc)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), YTDLP_TIMEOUT)
        except asyncio.TimeoutError:
            await kill_proc(proc)
            raise RuntimeError("yt-dlp ใช้เวลานานเกินไป")
        finally:
            await kill_proc(proc)
            with suppress(ValueError):
                self.procs.remove(proc)
        if self.stop.is_set():
            return ""
        lines = [ln.strip() for ln in out.decode(errors="ignore").splitlines() if ln.strip()]
        if proc.returncode != 0 or not lines:
            tail = err.decode(errors="ignore").strip().splitlines()[-1:] or ["ไม่ทราบสาเหตุ"]
            raise RuntimeError(f"yt-dlp ดึงลิงก์เสียงไม่ได้: {tail[0][:200]}")
        stream = lines[0]
        if not stream.startswith(("http://", "https://")):
            raise RuntimeError("yt-dlp คืนลิงก์ที่ไม่รองรับ")
        return stream

    async def url_pipeline(self) -> None:
        await self.status("resolving", "กำลังดึงลิงก์เสียงด้วย yt-dlp …")
        self.last_input = time.monotonic()
        stream = await self.resolve_stream()
        if self.stop.is_set() or not stream:
            return
        if mem_available_mb() < MIN_FREE_MB_URL - 40:
            raise RuntimeError(f"RAM ว่างเหลือน้อย ({mem_available_mb()} MB) ยกเลิกเพื่อกันระบบอื่นล่ม")

        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin",
               "-protocol_whitelist", FFMPEG_PROTOCOLS, "-threads", "1"]
        if FFMPEG_RE:
            cmd.append("-re")
        cmd += ["-i", stream, "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000",
                "-acodec", "pcm_s16le", "-f", "s16le", "-threads", "1", "pipe:1"]
        proc = await spawn(*cmd)
        self.procs.append(proc)
        await self.status("streaming", "กำลังส่งเสียงจากลิงก์เข้า Gemini")

        err_tail: list[str] = []

        async def drain_stderr():
            assert proc.stderr is not None
            async for line in proc.stderr:
                err_tail.append(line.decode(errors="ignore").strip())
                del err_tail[:-5]

        err_task = asyncio.create_task(drain_stderr())
        try:
            assert proc.stdout is not None
            while not self.stop.is_set():
                try:
                    chunk = await proc.stdout.readexactly(CHUNK_BYTES)
                except asyncio.IncompleteReadError as e:
                    if e.partial and len(e.partial) % 2 == 0:
                        self.push_audio(e.partial)
                    break
                self.push_audio(chunk)
        finally:
            await kill_proc(proc)
            err_task.cancel()
            with suppress(asyncio.CancelledError):
                await err_task

        if self.stop.is_set():
            return
        if proc.returncode not in (0, None, -signal.SIGTERM) and err_tail:
            await self.send_json({"type": "error", "msg": f"ffmpeg: {err_tail[-1][:200]}"})
        await self.status("ending", "คลิป/ไลฟ์จบแล้ว — รอคำแปลท้ายสุด …")
        silence = bytes(CHUNK_BYTES)
        for _ in range(80):  # ส่งเงียบ ~8 วิ ให้ Gemini แปลประโยคสุดท้ายจบ
            if self.stop.is_set():
                return
            self.push_audio(silence)
            await asyncio.sleep(0.1)


# ---------------------------------------------------------------- app
@asynccontextmanager
async def lifespan(_app: FastAPI):
    set_oom_adj("self", SELF_OOM_ADJ)
    if not API_KEY:
        log.error("ยังไม่ได้ตั้ง GEMINI_API_KEY ใน .env")
    if not HAS_TRANSLATION_CONFIG:
        log.error("google-genai รุ่นนี้ไม่มี TranslationConfig — รัน: .venv/bin/pip install -U google-genai")
    if not shutil.which("ffmpeg"):
        log.warning("ไม่พบ ffmpeg — โหมดวางลิงก์จะใช้ไม่ได้")
    log.info("live-th ready model=%s mem_avail=%d MB", MODEL, mem_available_mb())
    yield
    for p in list(ALL_PROCS):
        await kill_proc(p)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

from insights import router as insights_router  # การ์ดบริบท/สรุป
app.include_router(insights_router)


@app.get("/")
async def index():
    return FileResponse(BASE_DIR / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/health")
async def health():
    return JSONResponse({
        "ok": bool(API_KEY) and HAS_TRANSLATION_CONFIG,
        "model": MODEL,
        "sessions": STATE["sessions"],
        "url_sessions": STATE["url_sessions"],
        "mem_available_mb": mem_available_mb(),
        "ffmpeg": bool(shutil.which("ffmpeg")),
        "deno": bool(find_deno()),
        "token_required": bool(ACCESS_TOKEN),
        "default_lang": DEFAULT_LANG if DEFAULT_LANG in LANGS else "th",
    })


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    q = ws.query_params
    mode = q.get("mode", "mic")
    lang = q.get("lang", DEFAULT_LANG)
    url = q.get("url", "").strip()
    token = q.get("token", "")
    await ws.accept()

    async def reject(msg: str):
        with suppress(Exception):
            await ws.send_text(json.dumps({"type": "error", "msg": msg}, ensure_ascii=False))
            await ws.close(1008)

    if ACCESS_TOKEN and not secrets.compare_digest(token.encode(), ACCESS_TOKEN.encode()):
        return await reject("รหัสเข้าใช้ (ACCESS_TOKEN) ไม่ถูกต้อง — ใส่ในช่องตั้งค่า")
    if not API_KEY:
        return await reject("เซิร์ฟเวอร์ยังไม่ได้ตั้ง GEMINI_API_KEY")
    if not HAS_TRANSLATION_CONFIG:
        return await reject("google-genai เก่าเกินไป: pip install -U google-genai")
    if mode not in ("mic", "url"):
        return await reject("mode ต้องเป็น mic หรือ url")
    if lang not in LANGS:
        return await reject("ภาษาที่รองรับ: th, lo")
    if mode == "url":
        if bad := validate_media_url(url):
            return await reject(bad)
        if not shutil.which("ffmpeg"):
            return await reject("ไม่พบ ffmpeg บนเซิร์ฟเวอร์")

    need = MIN_FREE_MB_URL if mode == "url" else MIN_FREE_MB_MIC
    avail = mem_available_mb()
    if avail < need:
        return await reject(f"RAM ว่างเหลือ {avail} MB (ต้องการ ≥ {need} MB) — ปฏิเสธเพื่อไม่ให้ระบบอื่นล่ม")
    if STATE["sessions"] >= MAX_SESSIONS:
        return await reject(f"มีผู้ใช้งานครบ {MAX_SESSIONS} session แล้ว")
    if mode == "url" and STATE["url_sessions"] >= MAX_URL_SESSIONS:
        return await reject("โหมดลิงก์ใช้ได้ทีละ 1 session (กันกิน RAM)")

    STATE["sessions"] += 1
    if mode == "url":
        STATE["url_sessions"] += 1
    try:
        await Bridge(ws, mode, lang, url).run()
    finally:
        STATE["sessions"] -= 1
        if mode == "url":
            STATE["url_sessions"] -= 1


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "server:app",
        host="127.0.0.1",
        port=_env_int("PORT", 8000),
        workers=1,
        access_log=False,
        ws_max_size=65536,
        timeout_graceful_shutdown=5,
    )
