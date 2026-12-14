#!/bin/bash

# LoRA Pilot Docker Compose Helper Script
# Makes it easy to manage different configurations

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Function to print colored output
print_status() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

print_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

print_header() {
    echo -e "${BLUE}=== $1 ===${NC}"
}

# Function to check if Docker is running
check_docker() {
    if ! docker info > /dev/null 2>&1; then
        print_error "Docker is not running. Please start Docker first."
        exit 1
    fi
}

# Function to check if workspace exists
check_workspace() {
    if [ ! -d "workspace" ]; then
        print_warning "Workspace directory not found. Creating it..."
        mkdir -p workspace/{models,datasets,outputs,logs,config,cache}
        print_status "Workspace directory created."
    fi
}

compose() {
    if docker compose version >/dev/null 2>&1; then
        docker compose -f "$COMPOSE_FILE" "$@"
    else
        docker-compose -f "$COMPOSE_FILE" "$@"
    fi
}

show_services() {
    print_header "Published services"
    compose ps
    command -v python3 >/dev/null || return 0
    local container
    container=$(compose ps -q lora-pilot)
    if [ -z "$container" ]; then return; fi

    # Use the actual published bindings, including custom ports and the CPU subset.
    docker inspect "$container" | python3 -c '
import json, sys
container = json.load(sys.stdin)[0]
env = dict(entry.split("=", 1) for entry in container["Config"]["Env"] if "=" in entry)
ports = container["NetworkSettings"]["Ports"] or {}
services = {
    "PORTAL": "ControlPilot", "JUPYTER": "JupyterLab", "AI_TOOLKIT": "AI Toolkit",
    "CODE_SERVER": "VS Code Server", "COMFY": "ComfyUI", "KOHYA": "Kohya",
    "INVOKE": "InvokeAI", "DIFFPIPE": "TensorBoard",
}
for key, name in services.items():
    port = env.get(key + "_PORT")
    for binding in ports.get(f"{port}/tcp") or []:
        host = binding["HostIp"]
        if host in ("0.0.0.0", "::"):
            host = "localhost"
        elif ":" in host:
            host = f"[{host}]"
        print(name, "http://" + host + ":" + binding["HostPort"])
'
}

start_services() {
    check_docker
    check_workspace
    compose up -d
    show_services
    print_status "Use './docker-compose-helper.sh logs $MODE' to view logs"
}

stop_services() {
    compose down
}

show_logs() {
    compose logs -f
}

access_shell() {
    compose exec lora-pilot bash
}

update_image() {
    compose pull lora-pilot
    print_status "Apply the image with './docker-compose-helper.sh start $MODE'"
}

# Function to setup workspace
setup_workspace() {
    print_header "Setting up Workspace"
    
    # Create workspace directory structure
    mkdir -p workspace/{models,datasets,outputs,logs,config,cache}
    mkdir -p workspace/outputs/{comfy,invoke}
    mkdir -p workspace/datasets/{images,ZIPs}
    
    # Copy .env.example if .env doesn't exist
    if [ ! -f ".env" ]; then
        cp .env.example .env
        print_status "Created .env file from template"
        print_warning "Please edit .env file with your settings"
    fi
    
    print_status "Workspace setup complete!"
}

# Function to show help
show_help() {
    print_header "LoRA Pilot Docker Compose Helper"
    echo ""
    echo "Usage: $0 [COMMAND] [MODE]"
    echo ""
    echo "Commands:"
    echo "  start [mode]     Start LoRA Pilot (modes: standard, dev, cpu)"
    echo "  stop [mode]      Stop LoRA Pilot (modes: standard, dev, cpu)"
    echo "  restart [mode]   Restart LoRA Pilot (modes: standard, dev, cpu)"
    echo "  status [mode]    Show container status (modes: standard, dev, cpu)"
    echo "  logs [mode]      Show container logs (modes: standard, dev, cpu)"
    echo "  shell [mode]     Access container shell (modes: standard, dev, cpu)"
    echo "  update [mode]    Pull the selected image"
    echo "  setup            Setup workspace directory"
    echo "  help             Show this help message"
    echo ""
    echo "Modes:"
    echo "  standard         Full GPU setup with all services (default)"
    echo "  dev, development Development setup with source code mounting"
    echo "  cpu, minimal    CPU-only setup for UI and debugging"
    echo ""
    echo "Examples:"
    echo "  $0 start                    # Start standard GPU setup"
    echo "  $0 start dev               # Start development setup"
    echo "  $0 start cpu               # Start CPU-only setup"
    echo "  $0 logs                    # Show logs for standard setup"
    echo "  $0 shell dev               # Access development container shell"
    echo ""
}

MODE=${2:-standard}
case "$MODE" in
    standard) COMPOSE_FILE=docker-compose.yml ;;
    dev|development) COMPOSE_FILE=docker-compose.dev.yml ;;
    cpu|minimal) COMPOSE_FILE=docker-compose.cpu.yml ;;
    *) print_error "Unknown mode: $MODE"; exit 1 ;;
esac

case "${1:-}" in
    "start")
        start_services
        ;;
    "stop")
        stop_services
        ;;
    "restart")
        stop_services
        sleep 2
        start_services
        ;;
    "status")
        show_services
        ;;
    "logs")
        show_logs
        ;;
    "shell")
        access_shell
        ;;
    "update")
        update_image
        ;;
    "setup")
        setup_workspace
        ;;
    "help"|"--help"|"-h"|"")
        show_help
        ;;
    *)
        print_error "Unknown command: $1"
        show_help
        exit 1
        ;;
esac
