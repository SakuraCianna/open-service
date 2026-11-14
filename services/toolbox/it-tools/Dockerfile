ARG NODE_IMAGE=node:24-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
ARG NGINX_IMAGE=nginx:alpine@sha256:4a73073bd557c65b759505da037898b61f1be6cbcc3c2c3aeac22d2a470c1752
FROM ${NODE_IMAGE} AS dependencies
ENV CI=true NPM_CONFIG_LOGLEVEL=warn
WORKDIR /app
COPY services/toolbox/it-tools/upstream/package.json services/toolbox/it-tools/upstream/pnpm-lock.yaml services/toolbox/it-tools/upstream/pnpm-workspace.yaml ./
COPY services/toolbox/it-tools/upstream/patches ./patches
COPY services/toolbox/it-tools/upstream/stubs ./stubs
RUN npm install -g pnpm@12.6.0
RUN --mount=type=cache,id=open-service-it-tools-pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --ignore-scripts --frozen-lockfile

FROM dependencies AS source
COPY services/toolbox/it-tools/upstream ./
COPY gateway/web/public/fonts ./public/fonts
COPY gateway/web/src/fonts.css ./public/portal-fonts.css
RUN sed -i 's|url(/fonts/|url(./fonts/|g' public/portal-fonts.css \
    && cp LICENSE public/LICENSE.txt
ENV VITE_VERCEL_ENV=production VITE_LANGUAGE=zh VITE_AVAILABLE_LOCALES=zh,en VITE_TRACKER_ENABLED=false

FROM source AS checks
RUN pnpm lint && pnpm typecheck
RUN pnpm exec vitest run src/tools/json-viewer/schema-catalog.test.ts src/tools/json-viewer/json.models.test.ts src/tools/json-diff/json-diff.models.test.ts src/tools/token-generator/token-generator.service.test.ts src/tools/json-to-csv/json-to-csv.service.test.ts src/tools/csv-to-json/csv-to-json.service.test.ts src/tools/hash-text/hash-text.service.test.ts

FROM source AS build
RUN pnpm build

FROM ${NGINX_IMAGE} AS production
USER 0
ENV BASE_URL=/toolbox/data/ PORT=8080
COPY --from=build /app/dist /usr/share/nginx/html
COPY services/toolbox/it-tools/nginx-main.conf /etc/nginx/nginx.conf
COPY services/toolbox/it-tools/upstream/nginx.conf /etc/nginx/templates/default.conf.template
COPY services/toolbox/it-tools/upstream/docker-entrypoint.d/ /docker-entrypoint.d/
RUN . /docker-entrypoint.d/18-resolve-base-url.envsh \
    && envsubst '${PORT} ${BASE_URL} ${BASE_URL_REGEX} ${BASE_URL_NO_SLASH_REGEX}' \
       < /etc/nginx/templates/default.conf.template > /etc/nginx/conf.d/default.conf \
    && chown -R 101:101 /etc/nginx/conf.d
USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT []
CMD ["nginx", "-g", "daemon off;"]
