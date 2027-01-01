#!/usr/bin/env bash
set -euo pipefail

. /opt/pilot/build/lib/python_venv.sh

if [[ "${INSTALL_KOHYA:-1}" != "1" ]]; then
  echo "Skipping Kohya install (INSTALL_KOHYA=${INSTALL_KOHYA:-0})"
  exit 0
fi

: "${KOHYA_REF:?KOHYA_REF is required}"

/opt/pilot/build/lib/git_checkout.sh --recurse-submodules \
  https://github.com/bmaltais/kohya_ss.git \
  /opt/pilot/repos/kohya_ss \
  "${KOHYA_REF}"

cd /opt/pilot/repos/kohya_ss

create_venv /opt/venvs/kohya "setuptools<81.0" wheel
install_service_gpu_stack /opt/venvs/kohya
# pip ignores uv's local source mapping. Resolve "library" from the pinned submodule.
requirements="$(mktemp)"
trap 'rm -f "$requirements"' EXIT
/opt/venvs/kohya/bin/python - > "$requirements" <<'PYTHON'
import tomllib
from pathlib import Path

project = tomllib.loads(Path("pyproject.toml").read_text())
dependencies = project["project"]["dependencies"]
if project["tool"]["uv"]["sources"]["library"] != {"path": "sd-scripts"}:
    raise SystemExit("Kohya sd-scripts source changed")
for dependency in dependencies:
    print("./sd-scripts" if dependency == "library" else dependency)
PYTHON
pip_install_unconstrained_in_venv /opt/venvs/kohya \
  -c /opt/pilot/config/service-gpu-constraints.txt \
  -r "$requirements" --group cuda "uv==${UV_VERSION}"
/opt/venvs/kohya/bin/python -m pip check

sitepkg="$("/opt/venvs/kohya/bin/python" -c 'import site; print(site.getsitepackages()[0])')"
printf "%s\n" "/opt/pilot/repos/kohya_ss/sd-scripts" > "${sitepkg}/kohya_sd_scripts.pth"
printf '%s\n' \
  'from easygui import global_state as _gs' \
  'globals().update(_gs.__dict__)' \
  > "${sitepkg}/global_state.py"
