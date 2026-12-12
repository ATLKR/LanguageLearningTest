FROM python:3.11-slim

# 컨테이너의 유일한 일은 Colab CLI 를 실행하는 것입니다.
# 그래서 의존성을 이미지 빌드 시점에 모두 넣어둡니다. Lite 인스턴스(1/16 vCPU)는
# 런타임에 pip install 을 돌리기에는 너무 느립니다.

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir "google-colab-cli"

WORKDIR /app
COPY runner.py /app/runner.py
COPY boot.py /app/boot.py

# 프로젝트 코드는 이미지에 넣지 않습니다. Colab 런타임이 WORKER_URL/bundle.zip
# 에서 받아갑니다. 이미지가 작고, 코드 수정에 재빌드가 필요 없습니다.

ENV PORT=8080 \
    PYTHONUNBUFFERED=1

EXPOSE 8080
CMD ["python", "/app/runner.py"]
