#!/usr/bin/env bash
set -euo pipefail

PORT="${INVOKE_PORT:-9090}"
ROOT="${WORKSPACE_ROOT:-/workspace}/apps/invoke"
# Use shared models tree
MODELS_ROOT="${WORKSPACE_ROOT:-/workspace}/models"
OUT_DIR="${WORKSPACE_ROOT:-/workspace}/outputs/invoke"

mkdir -p "$ROOT" "$MODELS_ROOT" "$OUT_DIR"

export INVOKEAI_ROOT="$ROOT"
export INVOKEAI_HOST="${INVOKEAI_HOST:-0.0.0.0}"
export INVOKEAI_PORT="${INVOKEAI_PORT:-$PORT}"

# Always run Invoke from its own venv
source /opt/venvs/invoke/bin/activate

# Point InvokeAI models to shared workspace tree if supported
if invokeai-config --help >/dev/null 2>&1; then
  invokeai-config --root "$ROOT" set ModelsDir "$MODELS_ROOT" >/dev/null 2>&1 || true
  invokeai-config --root "$ROOT" set OutputDir "$OUT_DIR" >/dev/null 2>&1 || true
fi
# Fallback: ensure Invoke's default models path points at the shared workspace tree
if [ -d "$ROOT/models" ] && [ ! -L "$ROOT/models" ]; then
  (
    # Check all names, including hidden files and dangling links, before moving anything.
    shopt -s dotglob nullglob
    set -- "$ROOT/models"/*
    for entry in "$@"; do
      target="$MODELS_ROOT/${entry##*/}"
      if [ -e "$target" ] || [ -L "$target" ]; then
        printf 'InvokeAI model conflict: %s and %s. Resolve both paths before restarting.\n' "$entry" "$target" >&2
        exit 1
      fi
    done
    for entry in "$@"; do
      mv -n "$entry" "$MODELS_ROOT/"
    done
    # A no-clobber move can skip a file and still return success.
    rmdir "$ROOT/models"
  )
fi
if [ ! -e "$ROOT/models" ]; then
  ln -s "$MODELS_ROOT" "$ROOT/models"
fi
if [ ! -e "$ROOT/outputs" ]; then
  ln -s "$OUT_DIR" "$ROOT/outputs"
fi

# Nuke any accidental "config.yaml" we wrote in older attempts
# (Invoke uses invokeai.yaml / app_config in a different place)
if [ -f "$ROOT/config.yaml" ]; then
  mv "$ROOT/config.yaml" "$ROOT/config.yaml.broken.$(date +%s)" || true
fi

exec invokeai-web --root "$ROOT"
