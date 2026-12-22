"""Changelog fragments: one file per PR in changelog.d/, folded into CHANGELOG at release."""
from __future__ import annotations

import difflib
from collections import Counter
import re
import subprocess
import sys
from pathlib import Path

FRAGMENT_DIR = "changelog.d"
README = "README.md"
UNRELEASED = "Unreleased"
HEADER = re.compile(r"(Unreleased|v\d+(\.\d+)*|Version \d+(\.\d+)*)( \([^)]*\))?\s*$")


def _parse_fragment(name: str, text: str) -> str:
    block = text.lstrip("\ufeff").strip()
    for line in block.splitlines():
        if line.strip() and not (line.startswith("- ") or line[0] in " \t"):
            raise ValueError(f"{name}: every line must start with '- ' or be indented: {line[:60]!r}")
    return block


def fragment_files(directory: Path) -> list[Path]:
    if not directory.is_dir():
        return []
    # A symlink could read a file outside the folder, so only plain files count.
    return sorted(p for p in directory.glob("*.md") if p.is_file() and not p.is_symlink() and p.name != README)


def fragments(directory: Path, strict: bool = True) -> list[str]:
    """Entry blocks in name order. With strict=False, skip a file that can't be read or parsed."""
    entries = []
    for path in fragment_files(Path(directory)):
        try:
            block = _parse_fragment(path.name, path.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            if strict:
                raise
            continue
        if block:
            entries.append(block)
    return entries


def render(changelog_text: str, entries: list[str]) -> str:
    if not entries:
        return changelog_text
    block = "\n".join(entries)
    lines = changelog_text.splitlines(keepends=True)
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        if line.startswith(UNRELEASED):
            head = "".join(lines[: i + 1])
            if not head.endswith("\n"):
                head += "\n"
            rest = "".join(lines[i + 1 :]).lstrip("\r\n")
            return f"{head}\n{block}\n" + (f"\n{rest}" if rest else "")
        break
    return f"{UNRELEASED}\n\n{block}\n\n{changelog_text}"


def release(header: str, changelog_path: Path, directory: Path) -> None:
    changelog_path = Path(changelog_path)
    files = fragment_files(Path(directory))
    entries = fragments(directory)
    old = changelog_path.read_text(encoding="utf-8")
    if any(line.strip() == header.strip() for line in old.splitlines()):
        raise ValueError(f"CHANGELOG already has {header!r}. Delete the files left in {directory} by hand.")
    text = render(old, entries)
    lines = text.splitlines(keepends=True)
    for i, line in enumerate(lines):
        if line.startswith(UNRELEASED):
            lines[i] = header + ("\n" if line.endswith("\n") else "")
            break
    else:
        raise ValueError("CHANGELOG has no Unreleased header")
    changelog_path.write_text("".join(lines), encoding="utf-8")
    for path in files:
        path.unlink(missing_ok=True)
    print(f"Wrote {len(entries)} fragment(s) under {header!r} in {changelog_path}; deleted {len(files)} file(s).")


def is_header(line: str) -> bool:
    return bool(HEADER.match(line))


def _git(repo: Path, *args: str) -> str:
    done = subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, encoding="utf-8")
    if done.returncode:
        raise RuntimeError(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout


def _unreleased(text: str, released: set[str]) -> list[str]:
    """Non-blank lines above the first released section, without the Unreleased header.

    A header that is not in `released` (a new one inside Unreleased) counts as a line.
    """
    lines = []
    for line in text.splitlines():
        if line.startswith(UNRELEASED) and is_header(line):
            continue
        if line.rstrip() in released:
            break
        if line.strip():
            lines.append(line.rstrip())
    return lines


def _new_unreleased(base_text: str, head_text: str) -> list[str]:
    """Unreleased lines in head that base has fewer times, other than a small edit of a removed line."""
    released = {line.rstrip() for line in base_text.splitlines() if is_header(line) and not line.startswith(UNRELEASED)}
    head_lines = head_text.splitlines()
    first = next((line for line in head_lines if is_header(line)), "")
    if base_text.lstrip().startswith(UNRELEASED) and not first.startswith(UNRELEASED):
        released.add(first.rstrip())  # the release step renamed Unreleased to a version
    base = Counter(_unreleased(base_text, released))
    head = Counter(_unreleased(head_text, released))
    removed = list((base - head).elements())
    new = []
    for line in (head - base).elements():
        match = next((old for old in removed if difflib.SequenceMatcher(None, old, line).ratio() >= 0.6), None)
        if match is None:
            new.append(line)
        else:
            removed.remove(match)
    return new


def check(base: str, head: str = "HEAD", repo: Path | None = None) -> list[str]:
    """Return a list of problems; empty means the PR is fine."""
    repo = Path(repo or Path.cwd())
    problems: list[str] = []
    for entry in filter(None, _git(repo, "ls-tree", "-r", "-z", head, "--", FRAGMENT_DIR + "/").split("\0")):
        mode, name = entry.split(" ", 1)[0], entry.split("\t", 1)[1]
        path = Path(name)
        if path.name == README and path.parent == Path(FRAGMENT_DIR):
            continue
        if mode != "100644" or path.parent != Path(FRAGMENT_DIR) or path.suffix != ".md":
            problems.append(
                f"{name}: a changelog entry must be a plain file changelog.d/<name>.md, "
                "with no sub-folder or symlink. Use '-' for '/' in a branch name."
            )
            continue
        try:
            _parse_fragment(name, _git(repo, "show", f"{head}:{name}"))
        except ValueError as exc:
            problems.append(f"{exc}. Write the entry as '- ' lines.")
    merge_base = _git(repo, "merge-base", base, head).strip()
    new = _new_unreleased(_git(repo, "show", f"{merge_base}:CHANGELOG"), _git(repo, "show", f"{head}:CHANGELOG"))
    if new:
        head_lines = [line.rstrip() for line in _git(repo, "show", f"{head}:CHANGELOG").splitlines()]
        where = ", ".join(f"CHANGELOG:{head_lines.index(line) + 1}" for line in new[:5])
        problems.append(
            f'CHANGELOG: this PR adds {len(new)} line(s) under "Unreleased" ({where}). '
            "Do not edit CHANGELOG in a PR. Put the entry in a new file "
            "changelog.d/<your-branch-name>.md instead, as \"- \" lines. "
            "The release step folds changelog.d/ into CHANGELOG."
        )
        problems.extend(f"  CHANGELOG:{head_lines.index(line) + 1}: {line[:100]}" for line in new)
    return problems


def main(argv: list[str]) -> int:
    root = Path(__file__).resolve().parents[3]
    if not argv:
        print("usage: changelog.py check [base] [--head REF] | release HEADER | preview", file=sys.stderr)
        return 2
    cmd, args = argv[0], argv[1:]
    try:
        if cmd == "check":
            head = "HEAD"
            if "--head" in args:
                i = args.index("--head")
                head = args[i + 1]
                args = args[:i] + args[i + 2 :]
            problems = check(args[0] if args else "origin/main", head, root)
            if problems:
                print("\n".join(problems), file=sys.stderr)
                return 1
            print("Changelog check passed.")
        elif cmd == "release" and len(args) == 1:
            release(args[0], root / "CHANGELOG", root / FRAGMENT_DIR)
        elif cmd == "preview":
            sys.stdout.write(render((root / "CHANGELOG").read_text(encoding="utf-8"), fragments(root / FRAGMENT_DIR)))
        else:
            print("unknown command or arguments", file=sys.stderr)
            return 2
    except (ValueError, RuntimeError, IndexError) as exc:
        print(f"changelog: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
