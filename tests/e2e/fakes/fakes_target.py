"""Where a fake download may write: only inside the run's models folder."""
import os
from pathlib import Path


def safe_target(models_dir, folder, name):
    """Resolve folder/name, links included, and refuse it unless it is a file name inside models_dir.

    The check runs before anything is created or opened, so a bad target leaves the disk as it was.
    """
    root = os.path.realpath(models_dir)
    if not name or os.path.basename(name) != name or name in ('.', '..'):
        raise ValueError(f'Fake download refused: {name!r} is not a plain file name')
    target = os.path.realpath(os.path.join(os.path.realpath(folder), name))
    if not target.startswith(root + os.sep):
        raise ValueError(f'Fake download refused: {target} is outside {root}')
    return Path(target)
