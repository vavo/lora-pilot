# LoRA Pilot Agent Notes

## Before Making Changes

- Define the expected behavior and find the affected implementation and tests. See [CONTRIBUTING.md](CONTRIBUTING.md) for the project layout and contribution workflow.
- Use the [architecture overview](docs/development/architecture.md), [component guides](docs/components/README.md), and [configuration guides](docs/configuration/README.md) as needed.
- Follow the existing implementation patterns. Keep changes surgical.
- Do not modify generated or host-noise files such as `.DS_Store`.

## Runtime and Build Contracts

- Keep bundled code under `/opt/pilot` and persistent user data under `/workspace`. Preserve user files and settings across restarts and image upgrades.
- Keep file operations within their designated workspace directories, including when resolving symlinks and extracting archives.
- Keep Supervisor program names in sync with ControlPilot's service registry and launch scripts. Preserve the separate Python environments for Kohya, InvokeAI, and AI Toolkit.
- Keep `config/models.manifest` and `config/models.manifest.default` byte-identical.
- When changing build pins, check `Dockerfile`, `Makefile`, `build.env.example`, and `tests/test_build_pins.py` together. See the [build guide](docs/development/building.md).

## Marketing and Video Production

- Keep marketing/video projects outside this repository, including footage, renders, audio, captions, storyboards, production scripts, editable projects, and social/publishing copy.
- Use a media project or task artifact directory outside the checkout. Keep the repository's `output/` directory free of production work.
- Product code, bundled ComfyUI workflows, and product documentation remain part of this repository.

## Completion

- Run focused tests while iterating and `python3 -m unittest discover -s tests` before submitting.
- For frontend changes, run `node --test tests/test_*.js` and check the affected screens at desktop and mobile widths.
- For build changes, run `make build-check` with Docker Buildx.
- Report which checks passed and which runtime or GPU behaviors still need live verification.
