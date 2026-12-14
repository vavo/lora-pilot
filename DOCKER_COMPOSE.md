# LoRA Pilot Compose helper

Follow the [host setup instructions](docker-compose/README.md), then run these commands from the repository root. Choose one mode for the workspace. The default is `standard` for NVIDIA GPUs. Use `dev` for local source mounts or `cpu` for UI checks.

```bash
./docker-compose-helper.sh setup
./docker-compose-helper.sh start standard
./docker-compose-helper.sh status standard
```

Setup preserves an existing `.env`. Status shows published ports and, with Python 3 on the host, named service URLs. Open [ControlPilot](http://127.0.0.1:7878) with the default settings.

| Command | Action |
|---|---|
| `./docker-compose-helper.sh logs dev` | Follow development logs |
| `./docker-compose-helper.sh shell dev` | Open a shell in the development container |
| `./docker-compose-helper.sh update dev` | Pull the configured development image |
| `./docker-compose-helper.sh start dev` | Apply the pulled image or configuration changes |
| `./docker-compose-helper.sh restart dev` | Stop and recreate the development container |
| `./docker-compose-helper.sh stop dev` | Remove the container and keep the workspace |

Replace `dev` with your active mode. Finish running jobs before recreating or stopping a container. See the [Compose guide](docs/configuration/docker-compose.md) for LAN access, image overrides, MCP and troubleshooting.
