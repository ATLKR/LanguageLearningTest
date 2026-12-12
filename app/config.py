"""Settings. Everything overridable through .env / environment variables."""

from __future__ import annotations

from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=ROOT / ".env", env_file_encoding="utf-8", extra="ignore"
    )

    # --- OpenAI ---
    openai_api_key: str = ""
    openai_base_url: str | None = None
    openai_model: str = "gpt-4.1-mini"
    openai_tts_model: str = "gpt-4o-mini-tts"
    openai_tts_voice: str = "coral"
    openai_tts_speed: float = 1.0
    openai_asr_model: str = "gpt-4o-transcribe"

    # --- tutor ---
    level: str = "A2"          # A1 | A2 | B1
    correction_style: str = "after"   # immediate | after
    reply_max_sentences: int = 3

    # --- avatar ---
    fps: int = 30
    render_threads: int = 4
    torch_threads: int = 8
    avatar_device: str = "auto"   # auto | cpu | cuda
    sway: bool = True              # 배경 흔들림(핑퐁). 끄면 프레임당 비용이 약간 줄어듭니다
    view_aspect: float = 0.75      # 크롭 화면 비율 (가로/세로). 0.75 = 3:4 세로
    face_scale: float = 2.2        # 얼굴 높이 대비 크롭 높이 배율
    frame_quality: int = 82
    display_width: int = 480

    # --- session (ADHD pacing) ---
    session_minutes: int = 10

    # --- server ---
    host: str = "127.0.0.1"
    port: int = 8000


settings = Settings()
