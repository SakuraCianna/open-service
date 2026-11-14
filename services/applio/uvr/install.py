"""Install a hash-locked UVR overlay without changing Applio's RVC environment."""

import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import venv

from dependency_manifest import RECORD, fingerprint


ROOT = Path(__file__).resolve().parent
BASE = Path("/app/.venv")
TARGET = Path("/app/.venv-uvr")
ARTIFACTS = json.loads((ROOT / "artifacts.lock.json").read_text())["artifacts"]


def run(*args, capture=False):
    return subprocess.run([str(arg) for arg in args], check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def package_snapshot(python):
    return json.loads(run(python, "-B", "-c", "import importlib.metadata as m,json; print(json.dumps({d.metadata['Name'].lower().replace('_','-'):d.version for d in m.distributions()}))", capture=True))


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch(item, cache):
    filename = item["filename"]
    if Path(filename).name != filename:
        raise RuntimeError("Invalid locked artifact filename")
    target = cache / filename
    if target.is_symlink():
        raise RuntimeError("Artifact cache cannot contain links")
    if target.is_file() and target.stat().st_size == item["size"] and digest(target) == item["sha256"]:
        return
    partial = target.with_name(filename + ".part")
    if partial.is_symlink():
        raise RuntimeError("Artifact cache cannot contain links")
    original = item["url"]
    mirror = os.environ.get("UVR_WHEEL_MIRROR", "https://mirrors.ustc.edu.cn/pypi").rstrip("/")
    urls = [mirror + "/packages/" + original.split("/packages/", 1)[1], original]
    for attempt in range(4):
        offset = partial.stat().st_size if partial.is_file() else 0
        if offset == item["size"] and digest(partial) == item["sha256"]:
            partial.replace(target)
            return
        if offset >= item["size"]:
            partial.unlink(missing_ok=True)
            offset = 0
        request = urllib.request.Request(urls[min(attempt, 1)], headers={"Range": f"bytes={offset}-"} if offset else {})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                append = offset > 0 and response.status == 206
                if append and not response.headers.get("Content-Range", "").startswith(f"bytes {offset}-"):
                    raise RuntimeError("Artifact resume returned a different range")
                with partial.open("ab" if append else "wb") as stream:
                    while block := response.read(1024 * 1024):
                        stream.write(block)
            if partial.stat().st_size != item["size"] or digest(partial) != item["sha256"]:
                partial.unlink(missing_ok=True)
                raise RuntimeError("Artifact size or SHA-256 differs from official PyPI")
            partial.replace(target)
            print(f"Verified {filename} ({item['size']} bytes)", flush=True)
            return
        except (OSError, urllib.error.URLError, RuntimeError):
            if attempt == 3:
                raise


def main():
    if sys.version_info[:2] != (3, 12) or platform.machine() not in ("x86_64", "AMD64"):
        raise RuntimeError("The UVR lock targets Linux x86_64 CPython 3.12")
    if Path(sys.prefix).resolve() != BASE:
        raise RuntimeError("Run this installer with /app/.venv/bin/python")
    base_python = BASE / "bin/python"
    before = package_snapshot(base_python)
    for line in (ROOT / "constraints.txt").read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        name, version = line.split("==", 1)
        if before.get(name.lower().replace("_", "-")) != version:
            raise RuntimeError(f"Base runtime differs from the validated UVR constraint: {name}")
    if TARGET.exists():
        if TARGET.is_symlink() or TARGET.resolve() != TARGET:
            raise RuntimeError("UVR environment path cannot be a link")
        shutil.rmtree(TARGET)
    venv.EnvBuilder(with_pip=True, symlinks=False).create(TARGET)
    python = TARGET / "bin/python"
    purelib = Path(run(python, "-B", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))", capture=True).strip())
    base_site = run(base_python, "-B", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))", capture=True).strip()
    # A venv's system-site-packages points at the OS Python, not at this RVC venv.
    (purelib / "applio-base.pth").write_text(base_site + "\n")
    cache = Path(os.environ.get("UVR_WHEEL_CACHE", "/app/.cache/uvr-wheels"))
    cache.mkdir(parents=True, exist_ok=True)
    for item in ARTIFACTS:
        fetch(item, cache)
    pip = [python, "-B", "-m", "pip", "install", "--disable-pip-version-check", "--no-index",
           "--no-deps", "--no-build-isolation", "--require-hashes", "--find-links", cache,
           "--constraint", ROOT / "constraints.txt"]
    run(*pip, "--requirement", ROOT / "requirements.build.lock")
    run(*pip, "--requirement", ROOT / "requirements.lock")
    if before != package_snapshot(base_python):
        raise RuntimeError("Installing UVR changed the RVC package inventory")
    RECORD.write_text(json.dumps(fingerprint(ROOT), sort_keys=True) + "\n")
    run(base_python, "-B", "-m", "pip", "check")
    run(python, "-B", "-m", "pip", "check")
    run(python, "-B", ROOT / "verify.py")


if __name__ == "__main__":
    main()
