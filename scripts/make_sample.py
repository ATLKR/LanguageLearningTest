"""Generate a French test clip with edge-tts (no API key needed).

Used by scripts/check_avatar.py for the Phase 0 lipsync check.

    python scripts/make_sample.py --out data/french_sample.wav
"""

from __future__ import annotations

import argparse
import asyncio
import io
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

DEFAULT_TEXT = (
    "Bonjour ! Je m'appelle Camille. "
    "Tu veux parler français avec moi ? "
    "Répète après moi : tu, tout, dessus, dessous, un bon vin blanc. "
    "C'est très bien, continue !"
)


async def _synth(text: str, voice: str, rate: str) -> bytes:
    import edge_tts

    communicate = edge_tts.Communicate(text, voice, rate=rate)
    buf = bytearray()
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            buf.extend(chunk["data"])
    return bytes(buf)


def _mp3_to_float32(mp3: bytes, sr: int = 16000) -> np.ndarray:
    try:
        data, file_sr = sf.read(io.BytesIO(mp3), dtype="float32")
        if data.ndim > 1:
            data = data.mean(axis=1)
        if file_sr != sr:
            import librosa

            data = librosa.resample(data, orig_sr=file_sr, target_sr=sr)
        return data.astype(np.float32)
    except Exception:
        pass

    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "in.mp3"
        dst = Path(tmp) / "out.wav"
        src.write_bytes(mp3)
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src),
             "-ac", "1", "-ar", str(sr), str(dst)],
            check=True,
        )
        data, _ = sf.read(dst, dtype="float32")
        return data.astype(np.float32)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data/french_sample.wav")
    ap.add_argument("--voice", default="fr-FR-DeniseNeural")
    ap.add_argument("--rate", default="+0%")
    ap.add_argument("--text", default=DEFAULT_TEXT)
    args = ap.parse_args()

    mp3 = asyncio.run(_synth(args.text, args.voice, args.rate))
    audio = _mp3_to_float32(mp3)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    sf.write(out, audio, 16000)
    print(f"wrote {out}  ({len(audio) / 16000:.2f}s, voice={args.voice})")


if __name__ == "__main__":
    main()
