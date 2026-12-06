#!/usr/bin/env bash
set -euo pipefail

. /opt/pilot/build/lib/python_venv.sh

if [[ "${INSTALL_INVOKE:-1}" != "1" ]]; then
  echo "Skipping InvokeAI install (INSTALL_INVOKE=${INSTALL_INVOKE:-0})"
  exit 0
fi

: "${INVOKEAI_VERSION:?INVOKEAI_VERSION is required}"
: "${INVOKE_TORCH_INDEX_URL:?INVOKE_TORCH_INDEX_URL is required}"
: "${INVOKE_XFORMERS_VERSION:?INVOKE_XFORMERS_VERSION is required}"
: "${INVOKE_TORCH_VERSION:?INVOKE_TORCH_VERSION is required}"
: "${INVOKE_TORCHVISION_VERSION:?INVOKE_TORCHVISION_VERSION is required}"
: "${PEFT_VERSION:?PEFT_VERSION is required}"

if [[ "${INVOKE_TORCH_INDEX_URL##*/}" != "${CUDA_PROFILE:-cu130}" ]]; then
  echo "InvokeAI wheel index must match CUDA_PROFILE" >&2
  exit 1
fi

apt-get update
apt-get install -y --no-install-recommends python3.12-dev python3.12-venv
rm -rf /var/lib/apt/lists/*
PYTHON_BIN=python3.12 PIP_CONSTRAINT= create_venv /opt/venvs/invoke setuptools wheel

# Install CUDA wheels from the selected PyTorch index before resolving PyPI dependencies.
pip_install_unconstrained_in_venv /opt/venvs/invoke \
  --index-url "${INVOKE_TORCH_INDEX_URL}" \
  --no-deps "torch==${INVOKE_TORCH_VERSION}" "torchvision==${INVOKE_TORCHVISION_VERSION}" \
  "xformers==${INVOKE_XFORMERS_VERSION}"

pip_install_unconstrained_in_venv /opt/venvs/invoke \
  --extra-index-url "${INVOKE_TORCH_INDEX_URL}" \
  -c /opt/pilot/config/invoke-constraints.txt \
  "invokeai==${INVOKEAI_VERSION}" "xformers==${INVOKE_XFORMERS_VERSION}" \
  "hf-transfer==${HF_TRANSFER_VERSION}" "peft==${PEFT_VERSION}"

/opt/venvs/invoke/bin/python -m pip check
