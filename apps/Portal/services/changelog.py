"""Changelog fragments: one file per PR in changelog.d/, folded into CHANGELOG at release."""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

FRAGMENT_DIR = "changelog.d"
README = "README.md"
UNRELEASED = "Unreleased"
HEADER = re.compile(r"(Unreleased\b|v\d|Version \d)")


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


def _added_line_numbers(diff: str) -> list[int]:
    """New-file line numbers of added lines, in hunks that add more lines than they remove.

    A hunk that only rewrites lines (a typo fix in an old entry) adds no entry.
    """
    numbers: list[int] = []
    for hunk in re.finditer(r"^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", diff, re.M):
        removed = int(hunk.group(1) or 1)
        start, added = int(hunk.group(2)), int(hunk.group(3) or 1)
        if added > removed:
            numbers.extend(range(start, start + added))
    return numbers


def check(base: str, head: str = "HEAD", repo: Path | None = None) -> list[str]:
    """Return a list of problems; empty means the PR is fine."""
    repo = Path(repo or Path.cwd())
    problems: list[str] = []
    for entry in _git(repo, "ls-tree", "-r", head, "--", FRAGMENT_DIR + "/").splitlines():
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
    diff = _git(repo, "diff", "--unified=0", f"{base}...{head}", "--", "CHANGELOG")
    added = _added_line_numbers(diff)
    if added:
        new_lines = _git(repo, "show", f"{head}:CHANGELOG").splitlines()
        bad = []
        for number in added:
            line = new_lines[number - 1]
            if not line.strip() or is_header(line):
                continue
            section = None
            for above in range(number - 2, -1, -1):
                if is_header(new_lines[above]):
                    section = new_lines[above]
                    break
            if section is None or section.startswith(UNRELEASED):
                bad.append((number, line))
        if bad:
            where = ", ".join(f"CHANGELOG:{n}" for n, _ in bad[:5])
            problems.append(
                f'CHANGELOG: this PR adds {len(bad)} line(s) under "Unreleased" ({where}). '
                "Do not edit CHANGELOG in a PR. Put the entry in a new file "
                "changelog.d/<your-branch-name>.md instead, as \"- \" lines. "
                "The release step folds changelog.d/ into CHANGELOG."
            )
            problems.extend(f"  CHANGELOG:{n}: {line[:100]}" for n, line in bad)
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
