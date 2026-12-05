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
: "${INVOKE_HF_HUB_VERSION:?INVOKE_HF_HUB_VERSION is required}"
: "${INVOKE_TRANSFORMERS_VERSION:?INVOKE_TRANSFORMERS_VERSION is required}"
: "${INVOKE_ACCELERATE_VERSION:?INVOKE_ACCELERATE_VERSION is required}"
: "${PEFT_VERSION:?PEFT_VERSION is required}"

create_venv /opt/venvs/invoke setuptools wheel

# InvokeAI 6.14.4 pins a release removed from the MediaPipe index. Its
# v6.14.4 uv.lock still identifies the original PyPI wheel and SHA-256.
invoke_requirements=("invokeai[cuda]==${INVOKEAI_VERSION}")
if [[ "${INVOKEAI_VERSION}" == "6.14.4" ]]; then
  invoke_requirements+=("mediapipe @ https://files.pythonhosted.org/packages/2f/ee/2e9e730dc4d98c8a9541b57bad173bebddf0e4c78f179acc100248c58066/mediapipe-0.10.14-cp311-cp311-manylinux_2_17_x86_64.manylinux2014_x86_64.whl#sha256=a807328339e7356fda0bb14df12fedbf1d33bdf81649c5f8666b0026b1cc30b4 ; python_version == '3.11' and platform_machine == 'x86_64' and sys_platform == 'linux'")
fi

pip_install_unconstrained_in_venv /opt/venvs/invoke \
  --extra-index-url "${INVOKE_TORCH_INDEX_URL}" \
  -c /opt/pilot/config/invoke-constraints.txt \
  "${invoke_requirements[@]}"

pip_install_unconstrained_in_venv /opt/venvs/invoke \
  --extra-index-url "${INVOKE_TORCH_INDEX_URL}" \
  -c /opt/pilot/config/invoke-constraints.txt \
  "xformers==${INVOKE_XFORMERS_VERSION}"

pip_install_unconstrained_in_venv /opt/venvs/invoke \
  -c /opt/pilot/config/invoke-constraints.txt \
  "huggingface_hub==${INVOKE_HF_HUB_VERSION}" \
  "hf-transfer==${HF_TRANSFER_VERSION}"

pip_install_unconstrained_in_venv /opt/venvs/invoke \
  -c /opt/pilot/config/invoke-constraints.txt \
  "transformers==${INVOKE_TRANSFORMERS_VERSION}" \
  "accelerate==${INVOKE_ACCELERATE_VERSION}" \
  "peft==${PEFT_VERSION}" \
  "numpy<2" \
  "pillow<11"

/opt/venvs/invoke/bin/python -m pip check
