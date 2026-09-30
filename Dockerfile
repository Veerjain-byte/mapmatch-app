#
# MapMatch Analytics container.
#
#   docker build -t mapmatch .
#   docker run -p 8080:8080 -v mapmatch-data:/app/data \
#     -e BOOTSTRAP_ON_START=1 -e ADMIN_TOKEN=... -e INGEST_API_KEYS=... mapmatch
#
# Stage 1 installs production dependencies with a compiler available, because
# native modules (better-sqlite3) fall back to building from source when no
# prebuilt binary matches the platform. Stage 2 copies only the result, so the
# runtime image carries no compiler.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
# curl: tools/bootstrap-data.sh downloads the OSM extract on first boot.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    OSM_CACHE=/app/data/network-cache.json \
    DATA_DIR=/app/data \
    DB_PATH=/app/data/mapmatch.db \
    GEOFENCE_FILE=/app/data/geofences.json \
    WEBHOOK_FILE=/app/data/webhooks.json
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node server ./server
COPY --chown=node:node public ./public
COPY --chown=node:node tools ./tools
RUN mkdir -p /app/data && chown node:node /app/data
# Everything that must survive a redeploy lives here: the road network cache,
# the SQLite database, geofences and webhook registrations. Mount a volume.
VOLUME ["/app/data"]
USER node
EXPOSE 8080
# /api/health is 503 while the road network loads (or bootstraps), then 200.
# The long start period covers a first-boot download + build.
HEALTHCHECK --interval=30s --timeout=5s --start-period=600s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Node itself is PID 1; server/index.js handles SIGTERM (graceful shutdown).
CMD ["node", "server/index.js"]
