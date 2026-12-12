# Camille — 프랑스어 회화 아바타

로컬 CPU에서 도는 사실적 2D 얼굴(LiteAvatar) + OpenAI 음성/대화.
프랑스어 학습용으로 만들었고, ASD·ADHD 사용을 전제로 설계했습니다.

```
마이크 → OpenAI ASR → OpenAI LLM → OpenAI TTS → LiteAvatar (CPU) → 프레임 + 오디오
```

얼굴 합성만 로컬이고 나머지는 전부 OpenAI 크레딧으로 돕니다. 얼굴은 무료고 CPU만 씁니다.

## 먼저: 로컬 CPU로는 부족합니다

이 PC(Core Ultra 7 258V, 8스레드, CUDA 없음)에서 측정한 값:

| 단계 | 측정 | 판정 |
|---|---|---|
| 파라미터 추출 (14초 오디오) | 9.4초 | 0.67x 실시간 |
| 입 모양 디코더 | 130~155 ms/프레임 | **6~7 fps** |
| 전체 | 실시간 대비 **0.2배** | 14초 발화에 65초 렌더 |

디코더(`net_decode.pt`)는 batch=1로 트레이스된 모델이라 배치로 우회할 수 없습니다
(`AdaIN.forward` 가 배치 크기를 상수로 reshape 합니다).

**따라서 GPU가 필요합니다.** [colab/README.md](colab/README.md) 의 절차로 Colab T4에서
돌리면 같은 디코더가 10~20 ms/프레임으로 떨어져 30fps가 확보됩니다. 로컬 CPU 경로는
동작 확인·디버깅용으로 남겨둡니다.

아바타 엔진은 `AVATAR_DEVICE=auto|cpu|cuda` 로 전환합니다. ONNX 입모양 모델은 CPU에
두고(CUDA 5ms/프레임이라 예산 안), torch 디코더만 CUDA로 옮깁니다.

## 준비물

| 항목 | 상태 |
|---|---|
| Python 3.10 | `uv python install 3.10` 로 자동 설치됨 |
| ffmpeg | `winget install Gyan.FFmpeg` 후 **터미널 재시작** (PATH 반영) |
| LiteAvatar 모델 | `lite-avatar/weights/` 에 이미 내려받음 (1.07GB) |
| OpenAI 키 | `.env` 에 `OPENAI_API_KEY` |

## 설치

```bash
uv venv --python 3.10 .venv
uv pip install --python .venv/Scripts/python.exe torch==2.5.1 torchvision==0.20.1 \
  --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv/Scripts/python.exe -r requirements.txt
```

## 확인

```bash
# 1. API 키·모델 이름 검증 (TTS → ASR → chat 왕복)
.venv/Scripts/python.exe scripts/check_openai.py

# 2. 얼굴만 검증: 프랑스어 샘플 생성 후 입모양 렌더
.venv/Scripts/python.exe scripts/make_sample.py --out data/french_sample.wav
.venv/Scripts/python.exe scripts/check_avatar.py --wav data/french_sample.wav --out data/phase0.mp4
```

`data/phase0.mp4` 를 열어 프랑스어 입모양이 자연스러운지 먼저 확인하세요. 여기가 어색하면
나머지를 손봐도 의미가 없습니다.

## 실행

```bash
.venv/Scripts/python.exe -m uvicorn app.server:app --host 127.0.0.1 --port 8000
```

브라우저에서 http://127.0.0.1:8000

## 구조

```
app/avatar.py     LiteAvatar 엔진 (upstream 스크립트를 라이브러리로 감쌈)
app/providers.py  OpenAI chat / TTS / ASR
app/tutor.py      프랑스어 튜터 프롬프트 + 세션 상태
app/server.py     FastAPI
web/              UI
scripts/          검증 도구
lite-avatar/      upstream (HumanAIGC/lite-avatar)
```

## 설계 판단

**프레임을 미리 렌더해서 클라이언트가 오디오 시계로 재생한다.**
서버가 문장 하나의 오디오와 같은 길이의 프레임 배열을 함께 내려주고, 클라이언트는
`audio.currentTime * fps` 로 프레임을 고릅니다. 타이머가 없으니 립싱크가 밀리지 않고,
일시정지·배속·다시듣기가 전부 공짜로 정확해집니다. 대신 첫 재생까지 렌더 시간이 붙습니다.

**자동 끊기(barge-in)를 쓰지 않는다.**
버튼을 눌러 시작하고 다시 눌러 끝내는 명시적 턴 넘기기입니다. 자동 VAD는 예측 가능성이
낮아 ASD 사용자에게 스트레스 요인이 됩니다.

**교정은 말이 끝난 뒤에 붙는다.**
`CORRECTION_STYLE=after` 이면 발화 흐름을 끊지 않고, 화면에만 교정 카드를 띄웁니다.
`immediate` 로 바꾸면 즉시 지적합니다.

**세션은 짧다.**
`SESSION_MINUTES=10`. 끝나면 그 세션에서 나온 표현 카드 3개를 보여줍니다.

## 알려진 한계

- LiteAvatar의 특징 추출기는 **중국어 Paraformer 인코더**입니다. 음향 특징만 쓰므로
  프랑스어도 동작하지만, 원순모음(/y/, /ø/)과 비모음(/ɑ̃/, /ɛ̃/)의 입모양 정확도는
  검증이 필요합니다. `scripts/check_avatar.py` 가 그 검증입니다.
- 기본 아바타는 upstream 샘플 1개뿐입니다. 다른 얼굴은 `bg_video.mp4` +
  `neutral_pose.npy` + `face_box.txt` + `ref_frames/` 데이터셋을 만들어
  `data/` 에 넣으면 됩니다.
- 한 세션은 프로세스 전역 상태입니다. 동시에 두 탭을 열면 대화가 섞입니다.
