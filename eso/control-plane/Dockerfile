# Build context: eso (workspace root). The Bun runtime executes TypeScript directly.
FROM node:22-alpine AS deps
WORKDIR /app
COPY control-plane/package.json control-plane/package-lock.json ./
RUN npm ci --omit=dev

FROM oven/bun:1-alpine AS runtime
WORKDIR /app/control-plane
RUN apk add --no-cache socat
ENV NODE_ENV=production ESO_PORT=8788
COPY --from=deps /app/node_modules /app/node_modules
COPY control-plane/package.json ./package.json
COPY control-plane/tsconfig.json ./tsconfig.json
COPY control-plane/src ./src
COPY core /app/core
COPY iam /app/iam
COPY knowledge /app/knowledge
COPY learn /app/learn
COPY graph /app/graph
RUN chmod -R a+rX /app
USER bun
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8787/health || exit 1
CMD ["sh", "-c", "socat TCP-LISTEN:8787,fork,reuseaddr TCP:127.0.0.1:8788 & exec bun src/common/http/server.ts"]
