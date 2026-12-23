"""Create the reviewable project archive without credentials or local data."""

import argparse
import hashlib
import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[2]
FILES = [
    "README.md", "package.json", "server.cjs", ".gitignore",
    ".github/workflows/ios-app.yml", ".github/workflows/project-check.yml",
    "native-ios/README.md", "native-ios/LICENSE", "native-ios/upstream.lock.json",
    "native-ios/BUILDING.upstream.md",
]
DIRECTORIES = [
    "lib", "public", "scripts", "tests",
    "native-ios/Sources", "native-ios/Runtime", "native-ios/Assets",
    "native-ios/tools", "native-ios/tests",
]


def project_files():
    included = {ROOT / value for value in FILES}
    for value in DIRECTORIES:
        for source in (ROOT / value).rglob("*"):
            if source.is_file() and "__pycache__" not in source.parts:
                included.add(source)
    for source in sorted(included):
        if source.is_symlink():
            raise ValueError(f"Project file must not be a symbolic link: {source.name}")
        if not source.is_file():
            raise FileNotFoundError(source)
        yield source


def package(destination):
    destination = Path(destination).resolve()
    if not destination.is_relative_to(ROOT):
        raise ValueError("The archive destination must be inside this project.")
    destination.parent.mkdir(parents=True, exist_ok=True)
    manifest = []
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for source in project_files():
            relative = source.relative_to(ROOT).as_posix()
            data = source.read_bytes()
            archive.writestr(relative, data)
            manifest.append({"path": relative, "sha256": hashlib.sha256(data).hexdigest()})
        archive.writestr("PROJECT-MANIFEST.json", json.dumps({
            "format": 1,
            "artifact": "source-project",
            "files": manifest,
        }, ensure_ascii=False, indent=2) + "\n")
    with zipfile.ZipFile(destination) as archive:
        failed = archive.testzip()
        if failed:
            raise ValueError(f"Archive verification failed: {failed}")
    print(f"Source project archive created: {destination.name} ({len(manifest)} files)")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=ROOT / "dist/CodexPhone-project.zip")
    arguments = parser.parse_args()
    package(arguments.output)
