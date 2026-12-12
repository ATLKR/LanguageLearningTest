"""Apply the two patches LiteAvatar needs to be importable without pulling all of FunASR.

Idempotent: running it twice does nothing. Safe on a fresh `git clone`.

    python scripts/patch_lite_avatar.py [--repo lite-avatar]

Why this exists instead of editing the clone by hand: the Colab runner clones
upstream on every cold start, so the patch has to be reproducible.
"""

from __future__ import annotations

import argparse
from pathlib import Path

MARKER = "타이터 패치"

IMPORT_OLD = """from funasr_local.modules.beam_search.beam_search import BeamSearchPara as BeamSearch
from funasr_local.modules.beam_search.beam_search import Hypothesis
from funasr_local.modules.scorers.ctc import CTCPrefixScorer
from funasr_local.modules.scorers.length_bonus import LengthBonus
from funasr_local.tasks.asr import ASRTaskParaformer as ASRTask
from funasr_local.tasks.lm import LMTask
from funasr_local.text.build_tokenizer import build_tokenizer
from funasr_local.text.token_id_converter import TokenIDConverter
from funasr_local.torch_utils.device_funcs import to_device
from funasr_local.torch_utils.set_all_random_seed import set_all_random_seed
from funasr_local.utils import asr_utils, wav_utils, postprocess_utils
from funasr_local.models.frontend.wav_frontend import WavFrontend"""

IMPORT_NEW = """from funasr_local.tasks.asr import ASRTaskParaformer as ASRTask
from funasr_local.torch_utils.device_funcs import to_device
from funasr_local.torch_utils.set_all_random_seed import set_all_random_seed
from funasr_local.models.frontend.wav_frontend import WavFrontend
# 타이터 패치: 업스트림은 빔서치·LM·토크나이저·modelscope 유틸까지 import 하지만
# 아래 코드는 인코더만 씁니다. 그 import 들은 전부 제거했습니다."""

BUILD_OLD = """# print(speech2text_kwargs);input('')
speech2text = Speech2Text(**speech2text_kwargs)
# 3. Build data-iterator"""

BUILD_NEW = """# print(speech2text_kwargs);input('')
# 타이터 패치: 업스트림은 import 시점에 모델을 생성합니다(수십 초, 오류도 숨김).
# 첫 호출에서 만들도록 지연시켰습니다.
_speech2text = None


def _get_speech2text():
    global _speech2text
    if _speech2text is None:
        _speech2text = Speech2Text(**speech2text_kwargs)
    return _speech2text

# 3. Build data-iterator"""

CALL_OLD = "    results = speech2text(**batch_)"
CALL_NEW = "    results = _get_speech2text()(**batch_)"


def patch(path: Path) -> bool:
    src = path.read_text(encoding="utf-8")
    if MARKER in src:
        return False

    for old, new in ((IMPORT_OLD, IMPORT_NEW), (BUILD_OLD, BUILD_NEW), (CALL_OLD, CALL_NEW)):
        if old not in src:
            raise SystemExit(
                f"{path.name}: 예상한 코드 블록을 찾지 못했습니다.\n"
                "업스트림이 바뀐 것일 수 있으니 scripts/patch_lite_avatar.py 를 갱신하세요.\n"
                f"찾던 문자열:\n{old[:120]}..."
            )
        src = src.replace(old, new, 1)

    path.write_text(src, encoding="utf-8")
    return True


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default="lite-avatar")
    args = ap.parse_args()

    target = Path(args.repo) / "extract_paraformer_feature.py"
    if not target.exists():
        raise SystemExit(f"{target} 없음 — lite-avatar 저장소 경로를 확인하세요.")

    changed = patch(target)
    print("patched" if changed else "already patched", target)


if __name__ == "__main__":
    main()
