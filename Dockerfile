# ---------- Stage 1: install deps + build the React frontend ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
# build tools for better-sqlite3 if no prebuilt binary is available
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY scripts ./scripts
COPY public ./public
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev

# ---------- Stage 2: small runtime image ----------
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    SERVICE_HOST=0.0.0.0 \
    DATA_ROOT=/data
WORKDIR /app
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 5000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:5000/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scripts/dev-all.js", "--no-frontend"]
