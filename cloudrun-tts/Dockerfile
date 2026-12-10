FROM python:3.10-slim

# NOTE on the model: it is deliberately NOT baked into this image.
# Prefetching the 63 MB Piper VITS model at build time makes the docker build
# plus layer push exceed the CloudBase build timeout (observed: FailReason
# "timeout" after ~14 min, versus ~3.3 min for exactly this image), because the
# extra 63 MB has to be downloaded inside the build sandbox *and* pushed as a
# new image layer. server.py therefore downloads the model on first use into
# MODEL_DIR (measured: 2.5 s from this CDN) and keeps it in memory. While that
# happens /health reports ready=false and /tts fails fast with 503 rather than
# blocking, and MinNum=1 keeps one warm instance so it is a one-off cost.

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=3000 \
    MODEL_DIR=/tmp/tts-model \
    EMBEDDED_MODEL_DIR=/opt/tts-model \
    NUM_THREADS=1 \
    MAX_TEXT_CHARS=600 \
    SYNTHESIS_TIMEOUT=55

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY server.py /app/server.py

EXPOSE 3000

CMD ["python", "-u", "/app/server.py"]
