FROM node:26.13.1-bookworm-slim AS node
FROM rust:1.99.1-slim-bookworm

ARG DEBIAN_MIRROR=https://mirrors.ustc.edu.cn
ARG FIXTURES_PIP_INDEX_URL=https://pypi.org/simple
ENV RUSTUP_TOOLCHAIN=1.99.1
RUN sed -i "s|http://deb.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 update \
    && apt-get -o Acquire::ForceIPv4=true -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y --no-install-recommends \
    ca-certificates chromium ffmpeg python3 python3-venv pkg-config \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

WORKDIR /workspace
COPY gateway/web/package.json gateway/web/package-lock.json ./gateway/web/
RUN cd gateway/web && npm ci --cache /workspace/.build/npm-cache \
    && rm -rf /workspace/.build
COPY tools/requirements-test-fixtures.txt ./tools/requirements-test-fixtures.txt
RUN python3 -m venv --copies tools/.venv-fixtures \
    && tools/.venv-fixtures/bin/pip install --no-cache-dir --index-url "$FIXTURES_PIP_INDEX_URL" -r tools/requirements-test-fixtures.txt

# Explicit source inputs exclude credentials, databases, host dependencies and user files.
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY gateway/core/Cargo.toml ./gateway/core/Cargo.toml
COPY gateway/core/src ./gateway/core/src
COPY gateway/core/templates ./gateway/core/templates
COPY services/drive/Cargo.toml ./services/drive/Cargo.toml
COPY services/drive/src ./services/drive/src
COPY shared ./shared
RUN --mount=type=cache,id=open-service-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=open-service-cargo-git,target=/usr/local/cargo/git,sharing=locked \
    cargo fetch --locked \
    && mkdir -p /workspace/.build/cargo-home \
    && cp -a /usr/local/cargo/registry /workspace/.build/cargo-home/ \
    && cp -a /usr/local/cargo/git /workspace/.build/cargo-home/
COPY gateway/web/src ./gateway/web/src
COPY gateway/web/public ./gateway/web/public
COPY gateway/web/tests ./gateway/web/tests
COPY gateway/web/index.html gateway/web/tsconfig.json gateway/web/vite.config.ts ./gateway/web/
COPY tools/test_drive_experience.py tools/test_toolbox_integration.py tools/test_watch_resilience.py tools/test_download_progress.py tools/test_applio_import.py tools/test_uvr_portal.mjs tools/test_managed_controls.mjs tools/test_applio_dropdowns.mjs tools/test_applio_file_picker.mjs ./tools/
COPY tools/backup_databases.py tools/test_backup_databases.py ./tools/
COPY services/applio/bootstrap.py services/applio/test_bootstrap.py ./services/applio/
COPY services/applio/upstream ./services/applio/upstream
COPY tools/docker/run-tests.sh tools/docker/chromium-test.sh ./tools/docker/
RUN chmod +x tools/docker/run-tests.sh tools/docker/chromium-test.sh \
    && ln -s /workspace/tools/docker/chromium-test.sh /usr/local/bin/chromium-test

ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
ENTRYPOINT ["/workspace/tools/docker/run-tests.sh"]
