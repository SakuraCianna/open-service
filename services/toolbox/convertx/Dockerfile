# Build from the pinned upstream source in this repository.
ARG BUN_IMAGE=oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4
FROM ${BUN_IMAGE} AS build
WORKDIR /app
COPY services/toolbox/convertx/upstream/package.json services/toolbox/convertx/upstream/bun.lock ./
RUN bun install --frozen-lockfile --registry=https://registry.npmmirror.com
COPY services/toolbox/convertx/upstream/ ./
COPY shared/i18n/messages.json /shared/i18n/messages.json

FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS runtime-base
ENV DEBIAN_FRONTEND=noninteractive PIP_INDEX_URL=https://mirrors.ustc.edu.cn/pypi/simple PIP_DISABLE_PIP_VERSION_CHECK=1
RUN sed -i 's|http://deb.debian.org/debian-security|http://mirrors.ustc.edu.cn/debian-security|g; s|http://deb.debian.org/debian|http://mirrors.ustc.edu.cn/debian|g' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gosu tini util-linux libreoffice-writer pandoc ffmpeg imagemagick fonts-noto-cjk python3 python3-venv \
 && python3 -m venv /opt/markitdown \
 && /opt/markitdown/bin/pip install --no-cache-dir 'markitdown[pdf,docx]==0.1.9' \
 && groupadd -g 1000 convertx && useradd -u 1000 -g 1000 -d /workspace/service/home -s /usr/sbin/nologin convertx
ENV PATH=/opt/markitdown/bin:$PATH NODE_ENV=production WEBROOT=/toolbox/convert WORKSPACE_ROOT=/workspace PORT=3000 \
    HOME=/workspace/service/home TMPDIR=/workspace/service/tmp TMP=/workspace/service/tmp TEMP=/workspace/service/tmp \
    XDG_CACHE_HOME=/workspace/service/cache XDG_CONFIG_HOME=/workspace/service/config XDG_DATA_HOME=/workspace/service/data
WORKDIR /app
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun

FROM build AS checked
RUN bun run build:css && bun x tsc --noEmit --composite false --incremental false

FROM runtime-base AS test
COPY shared/i18n/messages.json /shared/i18n/messages.json
COPY --from=build /app /app
COPY services/toolbox/convertx/tests/ /app/portal-tests/
COPY services/toolbox/convertx/test.bunfig.toml /app/bunfig.toml
COPY services/toolbox/convertx/scripts/ /app/scripts/
CMD ["bun", "test", "portal-tests"]

FROM runtime-base AS release
COPY shared/i18n/messages.json /shared/i18n/messages.json
COPY --from=checked /app/src/ /app/src/
COPY --from=checked /app/node_modules/ /app/node_modules/
COPY --from=checked /app/public/ /app/public/
COPY --from=checked /app/package.json /app/tsconfig.json /app/
COPY gateway/web/public/fonts/ /app/public/fonts/
COPY gateway/web/src/fonts.css /app/public/fonts.css
RUN sed -i 's|url(/fonts/|url(/toolbox/convert/fonts/|g' /app/public/fonts.css
COPY services/toolbox/convertx/scripts/ /app/scripts/
COPY services/toolbox/convertx/entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD curl -fsS http://127.0.0.1:3000/toolbox/convert/healthcheck || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
CMD ["bun", "run", "src/index.tsx"]
