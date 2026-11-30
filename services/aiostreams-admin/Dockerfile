FROM caddy:2-alpine AS caddy
FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs supervise.mjs ./
CMD ["node", "/app/supervise.mjs"]
