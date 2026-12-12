# Cloudflare Worker — 고정 주소 프론트도어

Colab 세션은 터널 URL이 매번 바뀝니다. 그 주소를 외우고 다닐 수는 없으니,
Worker가 **변하지 않는 주소**를 제공하고 KV에 등록된 터널로 프록시합니다.

```
브라우저 ──> https://french-tutor.<계정>.workers.dev   (항상 고정)
                    │  KV 에서 현재 백엔드 URL 조회
                    └──> https://random-words.trycloudflare.com  (Colab, 매 세션 바뀜)
                              └──> uvicorn :8000  (아바타 + OpenAI 호출)
```

Worker는 GPU 작업을 하지 않습니다. 하는 일은 프록시, 비밀번호 게이트, 상태 페이지뿐입니다.

## 크레딧이 어떻게 쓰이는가

| 계층 | 무엇을 쓰는가 | 비용 |
|---|---|---|
| Cloudflare Worker | 요청 10만/일, CPU 시간 | 무료 |
| Colab (AI Pro) | GPU compute unit 200/월 | 구독에 포함 |
| OpenAI | 대화·TTS·STT 토큰 | API 크레딧 |

세 구독이 각자 다른 일을 하므로 겹치지 않습니다.

## 배포

### 1. KV 네임스페이스 만들기

```bash
cd cloudflare
npx wrangler login
npx wrangler kv namespace create KV
```

출력의 `id` 를 `wrangler.toml` 에 붙여넣습니다.

### 2. 비밀값 넣기

```bash
npx wrangler secret put ADMIN_TOKEN    # Colab 이 등록할 때 제출. 길게 랜덤하게
npx wrangler secret put APP_PASSWORD   # 브라우저 로그인 비밀번호
npx wrangler secret put COOKIE_SALT    # 아무 랜덤 문자열
```

`APP_PASSWORD` 를 넣지 않으면 게이트가 꺼집니다. 주소를 아는 사람은 누구나
접속할 수 있게 되니 개인용이면 반드시 넣으세요.

### 3. 배포

```bash
npx wrangler deploy
```

`https://french-tutor.<계정>.workers.dev` 가 나옵니다.

## Colab 과 연결

```python
import os
os.environ["WORKER_ADMIN_TOKEN"] = "<ADMIN_TOKEN 과 같은 값>"

!python colab/run_colab.py \
    --cache-dir /content/drive/MyDrive/french-tutor \
    --register https://french-tutor.<계정>.workers.dev
```

실행 로그에 `Worker 등록 완료 (200)` 이 뜨면 고정 주소로 접속됩니다.
이후 10분마다 자동 재등록합니다.

## 상태 보기

```
GET /healthz
{"backend": "https://....trycloudflare.com", "registered_at": 1765..., "alive": true}
```

Colab이 꺼져 있으면 브라우저는 안내 페이지를 받습니다.

## 실측 기준 주의사항

| 항목 | 값 | 영향 |
|---|---|---|
| 요청 한도 | 10만/일 | 1턴에 2~3요청 → 하루 수천 턴 가능 |
| 요청 본문 | 100 MB | 우리 오디오는 수백 KB |
| 응답 크기 | 하드 리밋 없음 | 턴당 프레임 1~2 MB |
| **약관 2.8조** | 무료 플랜에서 비HTML 콘텐츠 대량 전송 금지 | 프레임이 JPEG이라 회색지대 |

**2.8조가 유일한 실제 리스크입니다.** 개인 1명이 하루 몇십 턴 쓰는 규모는
문제가 되지 않지만, 확실히 하고 싶으면 Workers 유료($5/월)로 넘기면 조항이 해소됩니다.
프레임 품질을 낮추는 것(`FRAME_QUALITY`, `DISPLAY_WIDTH`)도 트래픽을 줄입니다.

## 추가로 쓸 수 있는 것

- **D1**: 학습 카드·오답 이력 영속화. 세션 전역 상태인 현재 구조의 약점을 메웁니다.
- **Cron Trigger**: 백엔드가 죽었는지 주기적으로 감시.
- **Cloudflare Access**: 비밀번호 대신 Google 계정 인증. 개인용이면 과합니다.

## 더 단순한 대안

도메인을 이미 갖고 있다면 Worker 없이 **named tunnel** 만으로 해결됩니다.

```bash
cloudflared tunnel login
cloudflared tunnel create tutor
cloudflared tunnel route dns tutor tutor.example.com
cloudflared tunnel run --url http://localhost:8000 tutor
```

이 경우 주소가 고정되고 KV도 Worker도 필요 없습니다. 대신 Cloudflare에 등록된
도메인이 있어야 합니다.
