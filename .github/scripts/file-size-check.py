"""Fail when a pull request grows a source file past 1,000 lines.

Usage: python3 .github/scripts/file-size-check.py [REF]
Run it anywhere in the repo. It reads the files tracked by git, at REF or in the work tree.
"""
import subprocess
import sys
from pathlib import Path

LIMIT = 1000
EXTENSIONS = (".py", ".js", ".mjs", ".cjs", ".css", ".html", ".sh")
VENDORED = ("apps/TagPilot/", "apps/Portal/static/vendor/")
# Files that were over the limit before this check. Lower an entry when its file shrinks.
ALLOWLIST = {
    "apps/Portal/app.py": 4377,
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


def check(ref=None, allowlist=ALLOWLIST):
    """Return (errors, notes) for the tracked files at REF, or in the work tree."""
    root = Path(git("rev-parse", "--show-toplevel").decode().strip())
    names = tracked(ref)
    errors, notes = [], []
    for name in sorted(names):
        if not name.endswith(EXTENSIONS) or name.endswith(".min.js") or name.startswith(VENDORED):
            continue
        if ref:
            data = git("show", f"{ref}:{name}")
        elif (root / name).is_file():
            data = (root / name).read_bytes()
        else:
            continue  # Deleted in the work tree: it has no size to check.
        lines, limit = data.count(b"\n"), allowlist.get(name, LIMIT)
        if lines > limit and name in allowlist:
            errors.append(f"{name}: {lines:,} lines, the limit is {limit:,}. Split the new code into its own module; do not raise the limit.")
        elif lines > limit:
            errors.append(f"{name}: {lines:,} lines, over {LIMIT:,}. Split the file into smaller modules.")
        elif lines < limit and name in allowlist:
            fix = "remove its entry" if lines <= LIMIT else f"lower its entry to {lines:,}"
            notes.append(f"note: {name} has {lines:,} lines, so you can {fix} in ALLOWLIST.")
    return errors, notes


if __name__ == "__main__":
    try:
        errors, notes = check(sys.argv[1] if len(sys.argv) > 1 else None)
    except subprocess.CalledProcessError as error:
        sys.exit(f"file-size-check: git failed: {error.stderr.decode().strip()}")
    for line in errors + notes:
        print(line)
    if errors:
        sys.exit(1)
    print("OK: no source file grew past the line limit.")
