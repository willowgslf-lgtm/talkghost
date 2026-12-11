FROM python:3.11-slim

# edge-tts is pure Python: no sherpa-onnx, no numpy, no 63 MB model, no build
# toolchain.  ffmpeg is intentionally NOT installed — Microsoft returns MP3
# directly, so there is nothing to transcode.  This keeps the image ~60 MB and
# the build well under Railway's / CloudBase's timeout.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=3000

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY server.py /app/server.py

EXPOSE 3000

CMD ["python", "-u", "/app/server.py"]
