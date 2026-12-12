"""FastAPI server.

Turn shape: one POST per utterance, returning everything the client needs —
reply text, translation, correction, and a pre-rendered frame sequence plus the
WAV. The client plays the WAV and advances frames off `audio.currentTime`, so
lips can never drift, pausing works, and speed control is free.

Endpoints
    GET  /                 the UI
    GET  /api/status       engine readiness, settings, timings
    GET  /api/idle         neutral JPEG frame
    POST /api/greeting     opening turn
    POST /api/turn         audio (multipart) or text -> full reply
    POST /api/wrapup       end-of-session cards
"""

from __future__ import annotations

import base64
import json
import threading
import time
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .config import ROOT, settings
from .providers import TTS_SR, resample, transcribe, tts_pcm, wav_bytes
from .tutor import TutorSession

WEB_DIR = ROOT / "web"

app = FastAPI(title="French tutor avatar")

# ---------------------------------------------------------------------------
# engine (slow to build, so it initialises in a background thread)
# ---------------------------------------------------------------------------
_engine = None
_engine_error: str | None = None
_engine_lock = threading.Lock()
_engine_started = time.time()


def _init_engine() -> None:
    global _engine, _engine_error
    try:
        from .avatar import LiteAvatarEngine

        _engine = LiteAvatarEngine(
            fps=settings.fps,
            torch_threads=settings.torch_threads,
            device=settings.avatar_device,
            sway=settings.sway,
            aspect=settings.view_aspect,
            face_scale=settings.face_scale,
        )
    except Exception as exc:  # noqa: BLE001 - surfaced through /api/status
        _engine_error = f"{type(exc).__name__}: {exc}"


@app.on_event("startup")
def _startup() -> None:
    threading.Thread(target=_init_engine, daemon=True).start()


_session = TutorSession()


def encode_jpeg(frame: np.ndarray) -> bytes:
    """Crop to the face view, then scale to the display width."""
    frame = _engine.crop_frame(frame)
    h, w = frame.shape[:2]
    if w != settings.display_width:
        scale = settings.display_width / w
        frame = cv2.resize(
            frame, (settings.display_width, int(h * scale)), interpolation=cv2.INTER_AREA
        )
    ok, buf = cv2.imencode(
        ".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), settings.frame_quality]
    )
    return buf.tobytes() if ok else b""


def encode_frames(frames: list[np.ndarray]) -> list[str]:
    return [
        base64.b64encode(data).decode("ascii")
        for data in (encode_jpeg(f) for f in frames)
        if data
    ]


def synthesize_turn(parsed: dict) -> dict:
    """LLM text -> TTS -> mouth params -> frames."""
    t0 = time.time()
    audio24 = tts_pcm(parsed["reply"])
    t_tts = time.time() - t0

    audio16 = resample(audio24, TTS_SR, 16000)

    t0 = time.time()
    params = _engine.params_from_audio(audio16)
    t_params = time.time() - t0

    t0 = time.time()
    frames = _engine.render(params, threads=settings.render_threads)
    t_render = time.time() - t0

    return {
        **parsed,
        "audio": base64.b64encode(wav_bytes(audio24, TTS_SR)).decode("ascii"),
        "frames": encode_frames(frames),
        "fps": settings.fps,
        "duration": len(params) / settings.fps,
        "timings": {
            "tts_ms": round(t_tts * 1000),
            "params_ms": round(t_params * 1000),
            "render_ms": round(t_render * 1000),
        },
    }


def _require_engine():
    if _engine_error:
        return JSONResponse({"error": _engine_error}, status_code=503)
    if _engine is None:
        return JSONResponse(
            {"error": "아바타 엔진 초기화 중입니다", "elapsed": round(time.time() - _engine_started, 1)},
            status_code=503,
        )
    return None


# ---------------------------------------------------------------------------
# routes
# ---------------------------------------------------------------------------
@app.get("/api/status")
def status() -> dict:
    payload = {
        "engine_ready": _engine is not None,
        "engine_error": _engine_error,
        "init_sec": round(time.time() - _engine_started, 1),
        "level": _session.level,
        "remaining_sec": _session.remaining_sec,
        "session_minutes": settings.session_minutes,
        "tts_model": settings.openai_tts_model,
        "chat_model": settings.openai_model,
        "asr_model": settings.openai_asr_model,
        "fps": settings.fps,
    }
    if _engine is not None:
        payload["face_box"] = _engine.face_box
        payload["device"] = _engine.device
        payload["source_hw"] = _engine.frame_hw
        payload["view_box"] = dict(
            zip(("top", "left", "height", "width"), _engine.view_box)
        )
        payload["avatar_init"] = {
            "audio2mouth_sec": round(_engine.audio2mouth_init_s, 2),
            "face_sec": round(_engine.face_init_s, 2),
        }
    return payload


@app.get("/api/idle")
def idle() -> Response:
    if _engine is None:
        return Response(status_code=503)
    return Response(encode_jpeg(_engine.idle_frame(0)), media_type="image/jpeg")


def _maybe_finish(payload: dict) -> dict:
    if _session.remaining_sec == 0:
        payload["session_over"] = True
        payload["wrap_up"] = _session.wrap_up()
    return payload


@app.post("/api/greeting")
def greeting() -> dict:
    blocked = _require_engine()
    if blocked:
        return blocked
    return _maybe_finish(synthesize_turn(_session.greeting()))


class TextTurn(BaseModel):
    text: str


@app.post("/api/turn/text")
def turn_text(payload: TextTurn) -> dict:
    blocked = _require_engine()
    if blocked:
        return blocked
    return _maybe_finish(synthesize_turn(_session.turn(payload.text)))


@app.post("/api/turn")
async def turn(audio: UploadFile = File(...)) -> dict:
    blocked = _require_engine()
    if blocked:
        return blocked
    data = await audio.read()
    user_text = transcribe(data, audio.filename or "speech.webm")
    result = _session.turn(user_text)
    result["heard"] = user_text
    return _maybe_finish(synthesize_turn(result))


@app.post("/api/wrapup")
def wrapup() -> dict:
    return _session.wrap_up()


@app.post("/api/reset")
def reset() -> dict:
    global _session
    _session = TutorSession()
    return {"ok": True, "level": _session.level, "remaining_sec": _session.remaining_sec}


@app.get("/")
def index() -> FileResponse:
    return FileResponse(WEB_DIR / "index.html")


app.mount("/static", StaticFiles(directory=WEB_DIR), name="static")
