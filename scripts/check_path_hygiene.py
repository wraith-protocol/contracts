#!/usr/bin/env python3
"""Reject tracked paths that can hide code from workspace checks."""
import re
import subprocess
import sys


def main() -> int:
    out = subprocess.run(
        ["git", "ls-files", "-z"], check=True, capture_output=True
    ).stdout
    paths = out.decode("utf-8", "surrogateescape").split("\0")[:-1]
    tracked = set(paths)
    errors = []
    packages = {}

    for path in paths:
        parts = path.split("/")

        if any(part != part.strip() for part in parts):
            errors.append(f"leading or trailing whitespace: {path!r}")

        # A crate root with no manifest beside it is never built or tested.
        if parts[-2:] in (["src", "lib.rs"], ["src", "main.rs"]):
            manifest = "/".join(parts[:-2] + ["Cargo.toml"])
            if manifest not in tracked:
                errors.append(f"crate root without a Cargo.toml: {path!r}")

        # Package names must be unique within a chain directory. Different
        # chains may reuse a name (solana and stellar both have wraith-names).
        if parts[-1] == "Cargo.toml":
            with open(path, encoding="utf-8") as manifest_file:
                match = re.search(
                    r'^\[package\][^\[]*?^name\s*=\s*"([^"]+)"',
                    manifest_file.read(),
                    re.M,
                )
            if match:
                key = (parts[0], match.group(1))
                if key in packages:
                    errors.append(
                        f"duplicate crate {match.group(1)!r}: "
                        f"{path!r} and {packages[key]!r}"
                    )
                packages[key] = path

    for error in errors:
        print(f"path hygiene: {error}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
