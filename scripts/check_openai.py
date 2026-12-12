"""Verify the OpenAI key and the configured model names.

    python scripts/check_openai.py            # smoke test
    python scripts/check_openai.py --models   # also list available models

Model names move. If the chat model is rejected, run --models and put a real id
into .env as OPENAI_MODEL.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.config import settings  # noqa: E402
from app.providers import list_models, smoke_test  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", action="store_true", help="list every model id")
    args = ap.parse_args()

    if not settings.openai_api_key:
        print("OPENAI_API_KEY 가 비어 있습니다. .env 에 넣어주세요.")
        print(f"  기대 위치: {Path(__file__).resolve().parent.parent / '.env'}")
        raise SystemExit(1)

    if args.models:
        ids = list_models()
        print(f"{len(ids)} models")
        for i in ids:
            print(" ", i)
        print()

    print(f"chat  : {settings.openai_model}")
    print(f"tts   : {settings.openai_tts_model} / voice={settings.openai_tts_voice}")
    print(f"asr   : {settings.openai_asr_model}")
    print()

    try:
        out = smoke_test()
    except Exception as exc:  # noqa: BLE001
        print(f"실패: {type(exc).__name__}: {exc}")
        print("모델 이름이 거부되었다면 --models 로 실제 id 를 확인하세요.")
        raise SystemExit(1)

    print(f"tts   ok  ({out['tts_s']:.2f}s 생성)")
    print(f"asr   ok  \"{out['asr_text']}\"")
    print(f"chat  ok  {out['chat_ok']}")
    print("\n모두 통과.")


if __name__ == "__main__":
    main()
