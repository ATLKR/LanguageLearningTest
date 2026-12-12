"""OpenAI providers: chat, TTS, ASR.

Design notes
------------
* TTS is requested as raw PCM (24 kHz, mono, s16le). We resample to 16 kHz for
  LiteAvatar, which is what drives the mouth. Playback in the browser uses the
  WAV we build from the same PCM, so lips and audio always share one clock.
* Playback speed is handled client-side (audio.playbackRate), never by asking
  the API for a slower voice — the avatar must stay in sync with the audio.
"""

from __future__ import annotations

import io
import struct
import subprocess
import tempfile
from pathlib import Path

import numpy as np

from .config import settings

_client = None


def client():
    global _client
    if _client is None:
        from openai import OpenAI

        if not settings.openai_api_key:
            raise RuntimeError(
                "OPENAI_API_KEY 가 설정되지 않았습니다. .env 에 넣거나 환경변수로 지정하세요."
            )
        _client = OpenAI(
            api_key=settings.openai_api_key, base_url=settings.openai_base_url or None
        )
    return _client


# --------------------------------------------------------------------------
# chat
# --------------------------------------------------------------------------
def chat_json(system: str, messages: list[dict], model: str | None = None) -> str:
    resp = client().chat.completions.create(
        model=model or settings.openai_model,
        messages=[{"role": "system", "content": system}, *messages],
        response_format={"type": "json_object"},
        temperature=0.7,
    )
    return resp.choices[0].message.content or "{}"


# --------------------------------------------------------------------------
# TTS
# --------------------------------------------------------------------------
TTS_SR = 24000  # what gpt-4o-mini-tts returns for response_format="pcm"


def tts_pcm(text: str) -> np.ndarray:
    """Return float32 mono audio at 24 kHz."""
    resp = client().audio.speech.create(
        model=settings.openai_tts_model,
        voice=settings.openai_tts_voice,
        input=text,
        response_format="pcm",
    )
    raw = resp.content if hasattr(resp, "content") else resp.read()
    audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    return audio


def resample(audio: np.ndarray, src: int, dst: int) -> np.ndarray:
    if src == dst:
        return audio
    from math import gcd

    g = gcd(src, dst)
    from scipy.signal import resample_poly

    return resample_poly(audio, dst // g, src // g).astype(np.float32)


def wav_bytes(audio: np.ndarray, sr: int) -> bytes:
    pcm = np.clip(audio, -1.0, 1.0)
    pcm = (pcm * 32767.0).astype("<i2").tobytes()
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(pcm), b"WAVE",
        b"fmt ", 16, 1, 1, sr, sr * 2, 2, 16,
        b"data", len(pcm),
    )
    return header + pcm


# --------------------------------------------------------------------------
# ASR
# --------------------------------------------------------------------------
_OPENAI_OK = {".wav", ".mp3", ".m4a", ".webm", ".ogg", ".flac", ".mp4", ".mpeg", ".mpga"}


def _to_wav(path: Path) -> Path:
    out = path.with_suffix(".wav")
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(path),
         "-ac", "1", "-ar", "16000", str(out)],
        check=True,
    )
    return out


def transcribe(data: bytes, filename: str = "speech.webm") -> str:
    """Transcribe French learner speech."""
    suffix = Path(filename).suffix.lower() or ".webm"
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / f"in{suffix}"
        src.write_bytes(data)
        path = src if suffix in _OPENAI_OK else _to_wav(src)
        with open(path, "rb") as fh:
            tr = client().audio.transcriptions.create(
                model=settings.openai_asr_model,
                file=fh,
                language="fr",
            )
    return (tr.text or "").strip()


# --------------------------------------------------------------------------
# diagnostics
# --------------------------------------------------------------------------
def list_models() -> list[str]:
    return sorted(m.id for m in client().models.list().data)


def smoke_test() -> dict:
    """Round-trip: TTS -> ASR -> chat. Verifies the key and the model names."""
    out: dict = {}
    audio = tts_pcm("Bonjour, ceci est un test.")
    out["tts_s"] = len(audio) / TTS_SR
    out["tts_model"] = settings.openai_tts_model

    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "t.wav"
        p.write_bytes(wav_bytes(audio, TTS_SR))
        with open(p, "rb") as fh:
            tr = client().audio.transcriptions.create(
                model=settings.openai_asr_model, file=fh, language="fr"
            )
    out["asr_text"] = tr.text.strip()
    out["asr_model"] = settings.openai_asr_model

    reply = chat_json('{"echo": "string"} 형식으로만 답하라.', [{"role": "user", "content": "ping"}])
    out["chat_ok"] = bool(reply)
    out["chat_model"] = settings.openai_model
    return out
