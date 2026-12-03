#!/bin/sh
set -eu

umask 077
printf '%b' "${CADDY_CONFIG:?Missing Caddy configuration}" > /tmp/Caddyfile
exec caddy run --config /tmp/Caddyfile --adapter caddyfile
