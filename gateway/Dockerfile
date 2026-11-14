# Stage 1: 使用 Node 26 构建 Google Material 3 前端 (React + TypeScript)
FROM node:26-bookworm-slim AS web-builder
WORKDIR /web
COPY gateway/web/package.json gateway/web/package-lock.json ./
RUN npm ci
COPY gateway/web/ ./
COPY shared/i18n/messages.json /shared/i18n/messages.json
RUN npm run build

# Stage 2: 构建 Rust 主服务 (open-service-core)
FROM rust:1.99.1-slim-bookworm AS rust-builder
WORKDIR /build
ENV CARGO_BUILD_JOBS=2
COPY Cargo.toml Cargo.lock ./
COPY gateway/core/Cargo.toml ./gateway/core/Cargo.toml
COPY services/drive/Cargo.toml ./services/drive/Cargo.toml
COPY gateway/core/src ./gateway/core/src
COPY gateway/core/templates ./gateway/core/templates
COPY services/drive/src ./services/drive/src
COPY shared ./shared
RUN --mount=type=cache,id=open-service-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=open-service-cargo-git,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=open-service-cargo-target-rust-1.99.1,target=/build/target,sharing=locked \
    cargo build --release --locked --bin open-service-core \
    && mkdir -p /build/out \
    && cp /build/target/release/open-service-core /build/out/open-service-core

FROM docker:cli AS docker-cli

# Stage 3: 极简运行时镜像 (含 Docker CLI、FFmpeg 与 yt-dlp 用于容器控制及音视频无损提取/混音)
FROM debian:bookworm-slim
ARG DEBIAN_APT_BOOTSTRAP_MIRROR=http://mirrors.ustc.edu.cn
RUN sed -i "s|http://deb.debian.org|${DEBIAN_APT_BOOTSTRAP_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=2 -o Acquire::http::Timeout=30 install -y --no-install-recommends \
    ca-certificates curl ffmpeg python3 \
    && rm -rf /var/lib/apt/lists/*
ARG DEBIAN_APT_MIRROR=https://mirrors.ustc.edu.cn
RUN sed -i "s|http://deb.debian.org|${DEBIAN_APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 \
       install -y --no-install-recommends python3-venv libatomic1 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=web-builder /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY tools/requirements-documents.txt /app/tools/requirements-documents.txt
ARG DOCUMENTS_PIP_INDEX_URL=https://mirrors.ustc.edu.cn/pypi/simple
ARG YTDLP_WHEEL_URL=https://mirrors.ustc.edu.cn/pypi/packages/7f/3d/16ea7d5638cf585991f2c5705e8083688dde633d32d0871f2404e0f4d827/yt_dlp-2026.10.26-py3-none-any.whl
RUN --mount=type=cache,id=open-service-ytdlp-pip,target=/app/data/build-ytdlp-cache,sharing=locked \
    python3 -m venv --copies /app/tools/.venv-yt-dlp \
    && curl -4 --fail --location --retry 3 --retry-all-errors --connect-timeout 15 --max-time 180 \
       "$YTDLP_WHEEL_URL" -o /app/data/build-ytdlp-cache/yt_dlp-2026.10.26-py3-none-any.whl \
    && printf '%s  %s\n' a05c5b5d8562f7e8a62f5334348b406af4930d56d3a65f8021d14af0e22339ae \
       /app/data/build-ytdlp-cache/yt_dlp-2026.10.26-py3-none-any.whl | sha256sum --check \
    && PIP_CACHE_DIR=/app/data/build-ytdlp-cache /app/tools/.venv-yt-dlp/bin/pip install \
       --index-url "$DOCUMENTS_PIP_INDEX_URL" \
       '/app/data/build-ytdlp-cache/yt_dlp-2026.10.26-py3-none-any.whl[default]' \
    && ln -s /app/tools/.venv-yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp
RUN --mount=type=cache,id=open-service-documents-pip,target=/app/data/build-pip-cache,sharing=locked \
    python3 -m venv --copies /app/tools/.venv-docs \
    && PIP_CACHE_DIR=/app/data/build-pip-cache /app/tools/.venv-docs/bin/pip install \
       --index-url "$DOCUMENTS_PIP_INDEX_URL" -r /app/tools/requirements-documents.txt
COPY tools/document_convert.py /app/tools/document_convert.py
COPY --from=rust-builder /build/out/open-service-core /app/open-service-core
COPY --from=web-builder /web/dist /app/gateway/web/dist
COPY --from=web-builder /web/public/fonts /app/gateway/web/public/fonts
COPY --from=web-builder /web/src/fonts.css /app/gateway/web/src/fonts.css
COPY services/applio/Dockerfile /app/services/applio/Dockerfile
COPY services/applio/entrypoint-sandbox.sh /app/services/applio/entrypoint-sandbox.sh
COPY services/applio/bootstrap.py /app/services/applio/bootstrap.py
COPY services/applio/uvr/ /app/services/applio/uvr/
COPY services/applio/uvr_models.json /app/services/applio/uvr_models.json
COPY services/applio/upstream/ /app/services/applio/upstream/
COPY .dockerignore /app/.dockerignore

ENV CORE_INTERNAL_PORT=3000
ENV WEB_DIST_DIR=/app/gateway/web/dist
ENV DOCKER_CONFIG=/app/data/docker
ENV XDG_CACHE_HOME=/app/data/cache
ENV TMPDIR=/app/data/tmp
ENV TMP=/app/data/tmp
ENV TEMP=/app/data/tmp
EXPOSE 3000
CMD ["/app/open-service-core"]
