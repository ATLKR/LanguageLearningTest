# Colab GPU에서 돌리기

로컬 CPU에서 측정한 값은 **130~155 ms/프레임**(6~7 fps)이었습니다. 30fps의 1/5이라
실시간 대화가 불가능합니다. T4에서는 같은 디코더가 10~20 ms/프레임으로 떨어져 30fps가
확보됩니다.

## 왜 "서버"가 아니라 "노트북"인가

Colab은 노트북입니다. 포트를 열어둘 수 없어서, 안에서 uvicorn을 띄우고 **cloudflared
터널**로 밖에 노출합니다. 브라우저는 그 임의의 URL로 접속합니다.

| 제약 | 실제 영향 |
|---|---|
| URL이 매번 바뀜 | 세션을 새로 시작하면 즐겨찾기를 갱신해야 합니다 |
| 세션 최대 12시간 | 길어도 하루 한 번 재시작 |
| 유휴 시 연결 끊김 | 쓰지 않을 때는 그냥 꺼지는 게 정상 |
| 비스트리밍 요청 100초 후 524 | 우리 요청은 5~10초라 해당 없음 |
| 재시작하면 환경 초기화 | 가중치를 Drive에 캐시해 두면 1~2분으로 단축 |

AI Pro 구독은 **월 200 compute unit**을 줍니다. T4 기준 약 175~190시간이라 매일 한 시간
써도 남습니다. A100까지 되지만 T4로 충분합니다.

## 순서

### 1. 런타임 고르기

`런타임 → 런타임 유형 변경 → T4 GPU`

### 2. 코드 올리기

프로젝트를 zip으로 묶어 Colab 파일 업로드에 넣고 풉니다.

```python
# 셀 1
from google.colab import files
files.upload()          # french-tutor-colab.zip 선택
```

```python
# 셀 2
!unzip -q -o french-tutor-colab.zip
%cd french-tutor
```

가중치를 Drive에 캐시하려면 미리 Drive를 붙입니다.

```python
# 셀 2-b (선택)
from google.colab import drive
drive.mount('/content/drive')
```

### 3. 의존성 설치

```python
# 셀 3
!pip install -q -r requirements-colab.txt
```

`torch`, `onnxruntime`은 Colab에 이미 있으므로 건드리지 않습니다.

### 4. 키 넣고 실행

```python
# 셀 4
import os
os.environ["OPENAI_API_KEY"] = "sk-..."

!python colab/run_colab.py --cache-dir /content/drive/MyDrive/french-tutor
```

출력에 뜨는 URL을 브라우저에서 엽니다.

```
============================================================
  열기:  https://xxxx-yyyy.trycloudflare.com
============================================================
```

`--cache-dir`는 두 번째 실행부터 가중치 1.07GB 다운로드를 생략합니다.

## GPU인지 확인하기

브라우저에서 `/api/status`를 열면 `"device": "cuda"`가 보입니다.
`"cpu"`로 나오면 런타임 유형이 GPU가 아니거나 `AVATAR_DEVICE`가 잘못된 것입니다.

## 문제가 생기면

| 증상 | 원인 |
|---|---|
| `cloudflared URL 을 얻지 못했습니다` | 재실행하거나 몇 분 뒤 다시 |
| 아바타 로딩에서 멈춤 | 가중치 다운로드 실패. Drive 캐시 경로 확인 |
| `device: cpu` | 런타임이 GPU가 아님 |
| 응답이 느림 | 터널을 경유하므로 첫 요청에 1~2초 추가 |
