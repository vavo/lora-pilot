# Docker Compose

_Last updated: 2026-12-14_

Install [Docker with the Compose plugin](https://docs.docker.com/compose/install/) on the host. For the standard and development files, install the NVIDIA driver and [configure the NVIDIA Container Toolkit for Docker](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html). Verify GPU access with `docker run --rm --runtime=nvidia --gpus all ubuntu nvidia-smi`.

Run Compose commands on the machine that owns the container. If you already deployed a RunPod pod, its terminal is inside the runtime; use the pod's service controls instead of trying to start another Docker stack there.

## Choose one configuration for the session

The standard `docker-compose.yml` uses the NVIDIA runtime and exposes the main service ports. It also includes a ControlPilot health check. Choose this file for the bundled GPU deployment on a host with the required Docker and NVIDIA setup.

The development file, `docker-compose.dev.yml`, adds mounts for Portal source and selected scripts so you can edit them during development. It retains the GPU runtime and enables interactive terminal settings. The CPU file, `docker-compose.cpu.yml`, omits that runtime and exposes ControlPilot, JupyterLab, and AI Toolkit by default. It provides CPU thread settings for interface and debugging work.

The development file runs the checked-out Portal and scripts over the image. Keep the executable bits from Git when copying scripts to another host. Set `PORTAL_RELOAD=1` to restart ControlPilot on Python edits under `apps/Portal`. Reload can interrupt active jobs. The CPU configuration uses the same image and cannot provide GPU training.

These files are separate deployment configurations. Choose the appropriate file with `-f` and keep using that selection for later commands. Avoid launching another variant against the same writable workspace while an existing container is using it.

## Prepare the image and environment

Standard and CPU default to `notrius/lora-pilot:latest`. Development defaults to `notrius/lora-pilot:dev`. To try the development image without mounting source, use the standard file with `LORA_PILOT_IMAGE=notrius/lora-pilot:dev`. The `stable` tag is also available. An explicit `LORA_PILOT_IMAGE` in your shell or `.env` overrides the default in every mode. Set a verified tag or digest in `.env` if you need to return to an exact image. A floating tag can refer to different image content after a later publication. The [build guide](../development/building.md) explains custom images.

Create `.env` from the example if it does not exist, then review the settings before starting the standard stack. These commands run from the repository directory on your Docker host.

```bash
test -f .env || cp .env.example .env
docker compose -f docker-compose.yml config --quiet
docker compose -f docker-compose.yml up -d
docker compose -f docker-compose.yml ps
```

The `config --quiet` check validates the Compose configuration without printing its expanded values. A full configuration dump can include secrets from your environment. Docker's [configuration reference](https://docs.docker.com/reference/cli/docker/compose/config/) explains the command and its options.

Compose uses `.env` to substitute variables referenced in the YAML. A value reaches a service process only when the configuration passes it into the container. Keep that distinction in mind if adding a variable appears to have no effect. Docker explains it in the [interpolation guide](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/).

## Reach the services through their configured ports

Open [ControlPilot](http://127.0.0.1:7878) on the Docker host. All three files bind published ports to `127.0.0.1` by default. **Existing LAN deployments** must set `LORA_PILOT_BIND_IP` to the host’s LAN address (for example, `192.168.1.20`) before the next `up -d` to retain LAN access. This affects every published service. Limit network access to trusted clients and configure authentication for each service. ControlPilot’s password covers its own interface and API. Find JupyterLab and code-server credentials in `./workspace/config/secrets.env`.

The standard and development files expose ControlPilot on `7878`, JupyterLab on `8888`, and VS Code Server on `8443`. ComfyUI uses `5555`, Kohya uses `6666`, and InvokeAI uses `9090`. Port `4444` serves the Diffusion Pipe service's TensorBoard interface, while AI Toolkit uses `8675`.

Each mapping uses the corresponding configured port on both sides. For example, setting `PORTAL_PORT=8787` changes the ControlPilot port passed into the container and its published host port in the bundled file. Apply the updated Compose configuration with `up -d`, then use the new address. A service restart inside the old container does not change its host port mapping.

The CPU file exposes only `7878`, `8888`, and `8675` by default, with the corresponding variable overrides. The Copilot sidecar remains internal. Leave `COPILOT_SIDECAR_URL` empty to follow `COPILOT_SIDECAR_PORT`. Older .env files may pin the URL to port 7879. Use the [environment-variable reference](environment-variables.md) for the full setting names and the [ComfyUI access guide](comfy-access.md) if you enable its protected gateway.

## Connect an MCP client

On a build with MCP support, open **Settings → MCP**, set or confirm the ControlPilot password and create a connection with the required permissions. Use loopback HTTP for local development. For remote access, configure an HTTPS proxy and set `MCP_PUBLIC_URL` to its exact origin, for example `https://pilot.example.com`, without the `/mcp` path. Follow the [MCP proxy and authentication instructions](mcp.md) and run **Test public connection**. The example configuration leaves write tools disabled.

## Preserve the workspace when changing the container

The bundled variants mount `./workspace` into `/workspace`. That directory holds models, datasets, outputs, and the settings around your project. Confirm the host path before replacing a container or moving the Compose project to another directory.

You can inspect service state and enter a shell without changing the deployment.

```bash
docker compose -f docker-compose.yml exec lora-pilot supervisorctl status
docker compose -f docker-compose.yml exec lora-pilot bash
```

Use [file structure](../reference/file-structure.md) to identify the application state worth backing up. The [custom setup guide](custom-setup.md) covers separate model or output mounts. Keep a separate backup of irreplaceable work even when the host directory persists.

## Diagnose startup before changing more settings

Read container output with `docker compose -f docker-compose.yml logs --tail=120 lora-pilot`. If the container is running, read the affected service's log from ControlPilot or the terminal. An NVIDIA runtime error belongs to the host setup; a missing model path belongs to the application workflow.

The standard health check calls `/healthz` on the configured ControlPilot port. Test the default from the host with `curl -fsS http://127.0.0.1:7878/healthz`. This checks ControlPilot responsiveness. Check GPU and model readiness separately in Services.

To update after active jobs finish, run `docker compose -f docker-compose.yml pull` followed by `docker compose -f docker-compose.yml up -d`. Substitute the selected file in both commands.

To stop and remove the selected Compose service container, use `docker compose -f docker-compose.yml down` after finishing active work. Treat that as an operational action, rather than part of a routine status check. Continue with [first run](../getting-started/first-run.md) after setup, or use [debugging](../development/debugging.md) if the intended workflow fails.
