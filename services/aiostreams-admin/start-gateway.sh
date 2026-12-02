#!/bin/sh
set -eu

# Accept the command already recorded in the Flux spec as well as an empty CMD.
if [ "$#" -ne 0 ] && { [ "$#" -ne 2 ] || [ "$1" != node ] || [ "$2" != /app/supervise.mjs ]; }; then
    printf 'Unexpected gateway command\n' >&2
    exit 64
fi

node /app/render-caddy.mjs
exec pebble run --verbose
