# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# Stage 1: Build the application
# -----------------------------------------------------------------------------
FROM node:24-bookworm-slim AS builder

WORKDIR /app

# Copy root and workspace package files for caching npm install
COPY package.json package-lock.json ./
COPY apps/admin/package.json ./apps/admin/
COPY apps/gateway/package.json ./apps/gateway/
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/shared-types/package.json ./packages/shared-types/

# Clean install all dependencies (including devDependencies required for build)
RUN npm ci

# Copy compiler configurations and workspace sources
COPY tsconfig.base.json ./
COPY packages/ ./packages/
COPY apps/admin/ ./apps/admin/
COPY apps/gateway/ ./apps/gateway/
COPY apps/player/ ./apps/player/
COPY scripts/ ./scripts/

# Build shared packages (@vrcc/shared-types, @vrcc/protocol),
# admin dashboard (@vrcc/admin), and gateway backend (@vrcc/gateway)
RUN npm run build

# Prune development dependencies to keep the image minimal
RUN npm prune --omit=dev

# -----------------------------------------------------------------------------
# Stage 2: Runtime image
# -----------------------------------------------------------------------------
FROM node:24-bookworm-slim AS runner

# Install ffmpeg/ffprobe for media inspection & thumbnails, and curl for health checks
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    DOCKER=true \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=5000 \
    DATA_DIR=./storage/data \
    VIDEO_DIR=./storage/videos \
    THUMBNAIL_DIR=./storage/thumbnails \
    TEMP_DIR=./storage/temp \
    LOG_DIR=./storage/logs

# Copy production node_modules (including workspace symlinks)
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules

# Copy workspace package manifests & built dist directories
COPY --from=builder /app/packages/shared-types/package.json ./packages/shared-types/
COPY --from=builder /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist

# Copy gateway app & static player client
COPY --from=builder /app/apps/gateway/package.json ./apps/gateway/
COPY --from=builder /app/apps/gateway/dist ./apps/gateway/dist
COPY --from=builder /app/apps/player ./apps/player

# Copy compiled admin dashboard (served statically by the gateway at /admin)
COPY --from=builder /app/apps/admin/package.json ./apps/admin/
COPY --from=builder /app/apps/admin/dist ./apps/admin/dist

# Copy helper scripts
COPY --from=builder /app/scripts ./scripts

# Create persistent storage directories
RUN mkdir -p storage/data storage/videos storage/thumbnails storage/temp storage/logs storage/certs

EXPOSE 5000

# Health check against the gateway health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fk http://127.0.0.1:5000/api/health || curl -fk https://127.0.0.1:5000/api/health || exit 1

# Start the gateway server
CMD ["node", "apps/gateway/dist/index.js"]
