#!/bin/sh
set -eu
if [ "$(id -u)" = "0" ]; then
  if [ -L /workspace ] || [ -L /workspace/service ]; then echo "Invalid workspace directory" >&2; exit 1; fi
  mkdir -p /workspace
  chown -h 1000:1000 /workspace
  if [ -d /workspace/service ]; then chown -h 1000:1000 /workspace/service; fi
  exec gosu convertx /entrypoint.sh "$@"
fi
for directory in /workspace/service /workspace/service/home /workspace/service/tmp /workspace/service/cache /workspace/service/config /workspace/service/data; do
  if [ -L "$directory" ]; then echo "Invalid workspace directory" >&2; exit 1; fi
  mkdir -p "$directory"
done
exec "$@"
