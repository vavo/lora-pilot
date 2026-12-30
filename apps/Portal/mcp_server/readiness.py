"""Local startup checks supplement the operator's target-image verification."""
import fcntl
import os
import subprocess
import uuid

from .files import Rejected


def storage_ready(files):
    # Use a fresh directory beside the ledger. Never lock or replace owner data.
    name = '.mcp-check-' + uuid.uuid4().hex
    path = 'config/' + name + '/probe'
    try:
        with files.directory('config', create=True) as parent:
            os.mkdir(name, 0o700, dir_fd=parent)
            try:
                files.write(path, b'old')
                files.write(path, b'new', replace=True)
                with files.open(path, private=True) as first, files.open(path, private=True) as second:
                    if first.read() != b'new':
                        return False
                    fcntl.flock(first, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    try:
                        fcntl.flock(second, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        return True
            finally:
                with files.directory('config/' + name) as directory:
                    try:
                        os.unlink('probe', dir_fd=directory)
                    except FileNotFoundError:
                        pass
                os.rmdir(name, dir_fd=parent)
    except (OSError, Rejected):
        return False
    return False


def gpu_ready():
    try:
        result = subprocess.run(
            [os.environ.get('TRAINPILOT_PYTHON_BIN', '/opt/venvs/kohya/bin/python'), '-I', '-c',
             'import torch, sys; sys.exit(0 if torch.cuda.is_available() and torch.cuda.get_device_properties(0).total_memory > 0 else 1)'],
            timeout=15, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def readiness(files):
    try:
        budget = max(0, int(os.getenv('MCP_WRITE_BUDGET_BYTES', '0')))
    except ValueError:
        budget = 0
    blockers = []
    if os.getenv('MCP_EXECUTION_ENABLED') != '1':
        blockers.append('The operator must enable MCP_EXECUTION_ENABLED for this deployment.')
    if os.getenv('MCP_STORAGE_VERIFIED') != '1':
        blockers.append('Verify the workspace volume before setting MCP_STORAGE_VERIFIED.')
    if os.getenv('MCP_GPU_VERIFIED') != '1':
        blockers.append('Test training, comparison and cancellation before setting MCP_GPU_VERIFIED.')
    if not budget:
        blockers.append('Set a positive MCP_WRITE_BUDGET_BYTES allocation limit.')
    # Avoid importing torch in a subprocess on every read-only Portal startup.
    if not blockers:
        if not storage_ready(files):
            blockers.append('Use a private workspace volume supporting locks, hard links, atomic replacement and fsync.')
        if not gpu_ready():
            blockers.append('Check CUDA visibility and PyTorch in the training environment.')
    return budget, blockers
