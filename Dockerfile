FROM python:3.12-alpine

WORKDIR /app

RUN apk add --no-cache ffmpeg nodejs && \
    pip install --no-cache-dir -U "yt-dlp[default]" pychromecast

COPY server.py /app/server.py
COPY public /app/public

ENV PORT=3691
ENV PUBLIC_DIR=/app/public
ENV DATA_DIR=/data
ENV DEFAULT_PLAYLIST_URL=
ENV STREAM_MODE=hd
ENV TARGET_HEIGHT=720
ENV VIDEO_CACHE_MAX_MB=600

VOLUME ["/data"]
EXPOSE 3691

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:${PORT}/health || exit 1

CMD ["python3", "/app/server.py"]
