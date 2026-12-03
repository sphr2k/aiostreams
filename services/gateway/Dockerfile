ARG GATEWAY_IMAGE=caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
FROM ${GATEWAY_IMAGE}
COPY --chmod=0755 start-gateway.sh /usr/local/bin/start-gateway
ENTRYPOINT ["/usr/local/bin/start-gateway"]
CMD []
