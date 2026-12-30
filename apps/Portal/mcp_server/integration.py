"""Compose the MCP lifecycle with Portal without constructing another queue."""
import os
from pathlib import Path

from .admin import create_app
from .facade import Facade
from .readiness import readiness
from .server import Boundary, Runtime
from .store import Store


def install(app, workspace, models, queue, auth_enabled, authenticated, session_value, verify_password, *, builder):
    store = Store(workspace)
    bundled_manifest = Path(__file__).resolve().parents[3] / 'config/models.manifest.default'
    budget, blockers = readiness(store.files)
    facade = Facade(store, queue, models, bundled_manifest, writes=not blockers)
    if facade.writes:
        from .operations import Execution
        Execution(facade, budget, builder=builder)
    runtime = Runtime(facade, os.environ.get('MCP_PUBLIC_URL', ''))
    runtime.execution_blockers = blockers
    runtime.admin = create_app(runtime, auth_enabled, authenticated, session_value, verify_password)
    app.add_middleware(Boundary, runtime=runtime)
    app.router.on_startup.append(runtime.start)
    app.router.on_shutdown.append(runtime.stop)
    return runtime
