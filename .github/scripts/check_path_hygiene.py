#!/usr/bin/env python3
"""Reject tracked paths that hide from ordinary checks.

Two classes of path are refused:

1. A path component with leading or trailing whitespace. ``" stellar/"`` and
   ``"stellar/"`` are different directories to git but the same intent to a
   reader, so a crate under the padded name is invisible to filters such as
   ``stellar/**`` and to anyone typing the canonical path.
2. Two crate roots that normalise to the same directory (``"a/Cargo.toml"`` and
   ``" a/Cargo.toml"``), which would build twice from one source path.

Run from the repository root. Exits 1 and prints every offending path.
"""

from __future__ import annotations

import collections
import subprocess
import sys


def tracked_paths() -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z"], capture_output=True, check=True).stdout
    return [entry for entry in out.decode("utf-8").split("\0") if entry]


def padded_components(path: str) -> list[str]:
    return [segment for segment in path.split("/") if segment != segment.strip()]


def normalise(path: str) -> str:
    return "/".join(segment.strip() for segment in path.split("/"))


def main() -> int:
    paths = tracked_paths()
    failures: list[str] = []

    for path in paths:
        padded = padded_components(path)
        if padded:
            failures.append(
                f"{path}: path component starts or ends with whitespace ({padded!r})"
            )

    crate_roots: collections.defaultdict[str, list[str]] = collections.defaultdict(list)
    for path in paths:
        if path.rsplit("/", 1)[-1] == "Cargo.toml":
            crate_roots[normalise(path)].append(path)
    for canonical, seen in sorted(crate_roots.items()):
        if len(seen) > 1:
            failures.append(
                f"{canonical}: crate root tracked more than once ({', '.join(sorted(seen))})"
            )

    if failures:
        print("Path hygiene check failed:", file=sys.stderr)
        for failure in failures:
            print(f"  - {failure}", file=sys.stderr)
        print(
            "Rename the path to its canonical form (no leading or trailing "
            "whitespace) and commit the rename; do not add it to an allowlist.",
            file=sys.stderr,
        )
        return 1

    print(f"Path hygiene OK: {len(paths)} tracked paths, no padded or duplicate crate roots.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
