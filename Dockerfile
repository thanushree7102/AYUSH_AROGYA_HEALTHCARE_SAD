FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

COPY . .

RUN npm ci

RUN npm run build:yoga

ENV NODE_ENV=production

EXPOSE 5000 5001 5002 5003 5004 5005 5006

CMD ["node", "api-gateway/backend/server.js"]
