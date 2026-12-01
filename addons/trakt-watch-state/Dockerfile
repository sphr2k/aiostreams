FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
RUN install -d -o node -g node -m 0700 /app/data
COPY server.mjs watched-cache.mjs .
COPY openapi/history.gen.mjs ./openapi/history.gen.mjs
ENV BIND_HOST=0.0.0.0 DATA_DIR=/app/data
EXPOSE 8787
ENTRYPOINT ["node", "server.mjs"]
