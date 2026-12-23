"""Fail when a pull request grows a production source file past 1,000 lines.

Test files (under tests/) and the files in BASELINE only get a warning when they are over their limit.
Usage: python3 .github/scripts/file-size-check.py [REF]
Run it anywhere in the repo. It reads the files tracked by git, at REF or in the work tree.
"""
import os
import re
import subprocess
import sys
from pathlib import Path

LIMIT = 1000
EXTENSIONS = (".py", ".js", ".mjs", ".cjs", ".css", ".html", ".sh")
VENDORED = ("apps/TagPilot/", "apps/Portal/static/vendor/")
# Files that were over the limit on main at 6084fdc. Growth past an entry is a warning. Lower an entry when its file shrinks.
BASELINE = {
    "apps/Portal/app.py": 4379,
    "apps/Portal/services/gallery.py": 1275,
    "tests/test_gallery.py": 1246,
    "apps/Portal/static/js/gallery.js": 1213,
    "apps/Portal/static/js/lora-page.js": 1107,
    "tests/test_dataset_builder.py": 1067,
    "apps/Portal/static/js/models.js": 1018,
}


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout


def tracked(ref):
    """Return the regular files (no symlinks or submodules) at REF, or in the index, with paths from the repo root."""
    if ref:
        entries = git("ls-tree", "-r", "-z", "--full-tree", ref).split(b"\0")
    else:
        entries = git("ls-files", "-z", "-s", "--full-name", ":/").split(b"\0")
    files = []
    for entry in filter(None, entries):
        meta, name = entry.split(b"\t", 1)
        if meta.split()[0] in (b"100644", b"100755"):
            files.append(name.decode("utf-8", "surrogateescape"))
    return files


def is_test(name):
    return name.startswith("tests/")


def count_lines(data):
    """Count lines like an editor: \n, \r\n or \r ends a line, and a last line without one counts too."""
    return len(data.splitlines())


def shown(name):
    """Escape control characters, so a file name cannot start a new output line or a workflow command."""
    return re.sub(r"[\x00-\x1f\x7f]", lambda m: repr(m.group())[1:-1], name)


def check(ref=None, baseline=BASELINE):
    """Return (errors, warnings, notes) for the tracked files at REF, or in the work tree."""
    root = Path(git("rev-parse", "--show-toplevel").decode().strip())
    names = tracked(ref)
    errors, warnings, notes = [], [], []
    for name in sorted(names):
        if not name.lower().endswith(EXTENSIONS) or name.lower().endswith(".min.js") or name.startswith(VENDORED):
            continue
        if ref:
            data = git("show", f"{ref}:{name}")
        elif (root / name).is_file():
            data = (root / name).read_bytes()
        else:
            continue  # Deleted in the work tree: it has no size to check.
        lines, limit = count_lines(data), baseline.get(name, LIMIT)
        if lines > limit and name in baseline:
            warnings.append(f"warning: {shown(name)}: {lines:,} lines, the baseline is {limit:,}. Move the new code into its own module.")
        elif lines > limit and is_test(name):
            warnings.append(f"warning: {shown(name)}: {lines:,} lines, over {LIMIT:,}. Split the test file.")
        elif lines > limit:
            errors.append(f"{shown(name)}: {lines:,} lines, over {LIMIT:,}. Split the file into smaller modules.")
        elif lines < limit and name in baseline:
            fix = "remove its entry" if lines <= LIMIT else f"lower its entry to {lines:,}"
            notes.append(f"note: {shown(name)} has {lines:,} lines, so you can {fix} in BASELINE.")
    return errors, warnings, notes


if __name__ == "__main__":
    try:
        errors, warnings, notes = check(sys.argv[1] if len(sys.argv) > 1 else None)
    except subprocess.CalledProcessError as error:
        sys.exit(f"file-size-check: git failed: {error.stderr.decode().strip()}")
    for line in errors + warnings + notes:
        print(line)
    if os.environ.get("GITHUB_ACTIONS") == "true":
        for line in warnings:  # Show each warning on the pull request too.
            text = line.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
            print(f"::warning title=File size::{text}")
    if errors:
        sys.exit(1)
    print("OK: no production file grew past the line limit.")
