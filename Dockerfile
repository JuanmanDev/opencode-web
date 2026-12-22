# --- build stage ---
# Do NOT use --platform=$BUILDPLATFORM: `bun build --compile --aot` emits
# native machine code for the architecture executing the build.
FROM oven/bun:1-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN bun install --ignore-scripts
COPY . .
RUN bun --bun run postinstall && bun run build:aot

# --- runtime stage ---
FROM alpine:3.21
RUN apk add --no-cache libstdc++ libgcc ca-certificates
WORKDIR /app
ENV NODE_ENV=production \
    NITRO_PORT=3000 \
    NITRO_HOST=0.0.0.0
RUN addgroup -S app && adduser -S -G app app \
 && mkdir -p /app/.data \
 && chown app:app /app/.data
COPY --from=build --chown=app:app /app/dist/opencode-web ./opencode-web
# project metadata, favorites and MCP presets live in /app/.data: mount a
# volume there. Pre-created so a fresh named volume inherits non-root ownership.
USER app
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:${NITRO_PORT}/api/health || exit 1
CMD ["./opencode-web"]
