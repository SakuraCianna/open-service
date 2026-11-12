# Stage 1: 使用 Node 26 构建 Google Material 3 前端 (React + TypeScript)
FROM node:26-alpine AS web-builder
WORKDIR /web
COPY gateway/web/package.json ./
RUN npm install
COPY gateway/web/ ./
RUN npm run build

# Stage 2: 构建 Rust 主服务 (open-service-core)
FROM rust:1.85-slim-bookworm AS rust-builder
WORKDIR /build
COPY Cargo.toml Cargo.lock* ./
COPY gateway/core ./gateway/core
COPY services/drive ./services/drive
RUN cargo build --release --bin open-service-core

# Stage 3: 极简运行时镜像 (含 Docker CLI、FFmpeg 与 yt-dlp 用于容器控制及音视频无损提取/混音)
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl docker.io ffmpeg python3 \
    && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=rust-builder /build/target/release/open-service-core /app/open-service-core
COPY --from=web-builder /web/dist /app/gateway/web/dist

ENV CORE_INTERNAL_PORT=3000
ENV WEB_DIST_DIR=/app/gateway/web/dist
EXPOSE 3000
CMD ["/app/open-service-core"]
