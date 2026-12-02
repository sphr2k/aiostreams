ARG GATEWAY_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS caddy

FROM scratch AS pebble-amd64
ADD --checksum=sha256:4fd0e4312a0c2d6b437d24fb74c5c4bfbc590a226a8a7e748270d851736b1c71 https://github.com/canonical/pebble/releases/download/v1.33.3/pebble_v1.33.3_linux_amd64.tar.gz /pebble.tar.gz
FROM scratch AS pebble-arm64
ADD --checksum=sha256:9b1adb2cd2fbd22511d0fb82fb690de28073695310157edadd85277ce73c1b00 https://github.com/canonical/pebble/releases/download/v1.33.3/pebble_v1.33.3_linux_arm64.tar.gz /pebble.tar.gz
FROM pebble-${TARGETARCH} AS pebble-release

FROM ${GATEWAY_IMAGE}
WORKDIR /app
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
RUN --mount=type=bind,from=pebble-release,source=/pebble.tar.gz,target=/tmp/pebble.tar.gz \
    tar -xzf /tmp/pebble.tar.gz -C /usr/local/bin pebble \
    && install -d /usr/local/share/doc/pebble \
    && tar -xzf /tmp/pebble.tar.gz -C /usr/local/share/doc/pebble COPYING README.md \
    && install -d -m 0700 /var/lib/pebble /var/lib/pebble/layers
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs render-caddy.mjs epg-refresh.mjs ./
COPY --chmod=0755 start-gateway.sh ./
COPY gateway-layer.yaml /var/lib/pebble/layers/001-gateway.yaml
ENV PEBBLE=/var/lib/pebble
ENTRYPOINT ["/app/start-gateway.sh"]
