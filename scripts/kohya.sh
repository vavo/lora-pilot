#!/usr/bin/env bash
set -euo pipefail

HOST="0.0.0.0"
PORT="${KOHYA_PORT:-6666}"
ROOT="${WORKSPACE_ROOT:-/workspace}"
APP_ROOT="${ROOT}/apps/kohya"

export PATH="/opt/venvs/kohya/bin:$PATH"
export PYTHONUNBUFFERED=1
export PYTHONPATH="/opt/pilot/repos/kohya_ss/sd-scripts:${PYTHONPATH:-}"

mkdir -p "$ROOT/logs" "$APP_ROOT"

# Kohya launches training through uv. Keep the image’s selected CUDA environment.
export UV_PROJECT_ENVIRONMENT=/opt/venvs/kohya UV_NO_SYNC=1

/opt/venvs/kohya/bin/python - <<'PYTHON'
from transformers import CLIPImageProcessor, CLIPTextModel
PYTHON

cd /opt/pilot/repos/kohya_ss
# Dependencies are installed and checked when the image is built.
exec /opt/venvs/kohya/bin/python -u kohya_gui.py \
  --listen "$HOST" \
  --server_port "$PORT"
