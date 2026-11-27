FROM litestream/litestream:0.5.18 AS litestream
FROM rclone/rclone:1.76.0 AS rclone
FROM busybox:1.37.0-musl AS busybox
FROM ghcr.io/viren070/aiostreams@sha256:1b90bc2fda70f365dff2ce98fc311a24708cca9841efe09aefe309cd4da1fb2c
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=busybox /bin/busybox /bin/busybox
COPY start.mjs /app/start.mjs
ENTRYPOINT ["/nodejs/bin/node", "/app/start.mjs"]
