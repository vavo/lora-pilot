# Run LoRA Pilot with Docker Compose

The Compose files live in the repository root. Install [Docker with Compose](https://docs.docker.com/compose/install/). For GPU use, configure the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) on the Docker host.

```bash
git clone https://github.com/vavo/lora-pilot.git
cd lora-pilot
test -f .env || cp .env.example .env
docker compose -f docker-compose.yml config --quiet
docker compose -f docker-compose.yml up -d
```

Open [ControlPilot](http://127.0.0.1:7878). The default ports accept connections only from the Docker host. Existing LAN users should set `LORA_PILOT_BIND_IP` to the host's LAN address before recreating the container.

| File | Use | Default image |
|---|---|---|
| [docker-compose.yml](../docker-compose.yml) | NVIDIA GPU | `notrius/lora-pilot:latest` |
| [docker-compose.dev.yml](../docker-compose.dev.yml) | NVIDIA GPU with local Portal source and scripts | `notrius/lora-pilot:dev` |
| [docker-compose.cpu.yml](../docker-compose.cpu.yml) | UI checks and debugging without an NVIDIA runtime | `notrius/lora-pilot:latest` |

Use the same `-f` file for subsequent commands. All three share `./workspace`. See the [Compose guide](../docs/configuration/docker-compose.md) for image selection, service ports, authentication, MCP and troubleshooting, or the [helper commands](../DOCKER_COMPOSE.md) for shortcuts.
