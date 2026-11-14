"""Fingerprint the inputs which create the image's isolated UVR interpreter."""

import hashlib
import json
from pathlib import Path


INPUTS = (
    "artifacts.lock.json", "constraints.txt", "requirements.in", "requirements.lock",
    "requirements.build.lock", "install.py", "verify.py", "dependency_manifest.py",
)
RECORD = Path("/app/.venv-uvr/open-service-dependencies.json")


def fingerprint(directory):
    directory = Path(directory)
    return {name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in INPUTS}


def verify(directory):
    expected = fingerprint(directory)
    if not RECORD.is_file() or json.loads(RECORD.read_text()) != expected:
        raise RuntimeError("UVR dependencies changed or are missing: build services/applio/Dockerfile.uvr or Dockerfile")
    return expected


if __name__ == "__main__":
    import sys
    verify(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).parent)
