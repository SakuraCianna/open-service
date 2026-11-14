#!/usr/bin/env sh
set -eu
umask 077
cd /app
export GRADIO_SERVER_NAME=0.0.0.0
export GRADIO_SERVER_PORT=7860
export GRADIO_ROOT_PATH=/applio/gradio
export PYTHONDONTWRITEBYTECODE=1
exec python /app/open_service_bootstrap.py "$@"
