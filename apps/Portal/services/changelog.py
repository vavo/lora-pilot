"""Changelog fragments: one file per PR in changelog.d/, folded into CHANGELOG at release."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

FRAGMENT_DIR = "changelog.d"
README = "README.md"
UNRELEASED = "Unreleased"


def _parse_fragment(name: str, text: str) -> str:
    block = text.strip()
    for line in block.splitlines():
        if line.strip() and not (line.startswith("- ") or line[0] in " \t"):
            raise ValueError(f"{name}: every line must start with '- ' or be indented: {line[:60]!r}")
    return block


def fragment_files(directory: Path) -> list[Path]:
    if not directory.is_dir():
        return []
    return sorted(p for p in directory.glob("*.md") if p.is_file() and p.name != README)


def fragments(directory: Path) -> list[str]:
    entries = []
    for path in fragment_files(Path(directory)):
        block = _parse_fragment(path.name, path.read_text(encoding="utf-8"))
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
    text = render(changelog_path.read_text(encoding="utf-8"), entries)
    lines = text.splitlines(keepends=True)
    for i, line in enumerate(lines):
        if line.startswith(UNRELEASED):
            lines[i] = header + ("\n" if line.endswith("\n") else "")
            break
    else:
        raise ValueError("CHANGELOG has no Unreleased header")
    changelog_path.write_text("".join(lines), encoding="utf-8")
    for path in files:
        path.unlink()
    print(f"Wrote {len(entries)} fragment(s) under {header!r} in {changelog_path}; deleted {len(files)} file(s).")


def is_header(line: str) -> bool:
    return bool(line.strip()) and line[0] not in "-! \t\r\n"


def _git(repo: Path, *args: str) -> str:
    done = subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, encoding="utf-8")
    if done.returncode:
        raise RuntimeError(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout


def _added_line_numbers(diff: str) -> list[int]:
    numbers: list[int] = []
    new = 0
    for line in diff.splitlines():
        if line.startswith("@@"):
            plus = line.split("+", 1)[1].split(" ", 1)[0]
            new = int(plus.split(",")[0])
        elif line.startswith("+") and not line.startswith("+++"):
            numbers.append(new)
            new += 1
    return numbers


def check(base: str, head: str = "HEAD", repo: Path | None = None) -> list[str]:
    """Return a list of problems; empty means the PR is fine."""
    repo = Path(repo or Path.cwd())
    problems: list[str] = []
    names = _git(repo, "ls-tree", "-r", "--name-only", head, "--", FRAGMENT_DIR + "/").splitlines()
    for name in names:
        if name.endswith(".md") and Path(name).name != README:
            try:
                _parse_fragment(name, _git(repo, "show", f"{head}:{name}"))
            except ValueError as exc:
                problems.append(f"{exc}. Write the entry as '- ' lines.")
    deleted = _git(repo, "diff", "--name-only", "--diff-filter=D", f"{base}...{head}", "--", FRAGMENT_DIR + "/").splitlines()
    if any(n.endswith(".md") and Path(n).name != README for n in deleted):
        return problems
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
