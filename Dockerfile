FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    ca-certificates \
  && pip3 install --no-cache-dir --break-system-packages onnxruntime pillow numpy \
  && mkdir -p /app/models \
  && curl -fsSL https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx -o /app/models/u2netp.onnx \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json bot.mjs bg_worker.py bot_avatar.png ./

# Build-time smoke test: verify ONNX u2netp + Pillow outline + WEBP + ffmpeg VP9 all work cleanly!
RUN python3 bg_worker.py sticker_bg_outline bot_avatar.png /tmp/test_sticker.webp \
  && python3 bg_worker.py rmbg_png bot_avatar.png /tmp/test_rmbg.png \
  && rm -f /tmp/test_sticker.webp /tmp/test_rmbg.png \
  && node --check bot.mjs

ENV PORT=10000
ENV U2NETP_MODEL=/app/models/u2netp.onnx
EXPOSE 10000

CMD ["node", "bot.mjs"]
