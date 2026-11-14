"""Read only the administrator's pinned, local UVR model."""

import hashlib
import json
import os
from pathlib import Path
import stat

from rvc.lib.workspace import checked_path


MANIFEST_PATH = Path(__file__).resolve().parents[4] / "uvr_models.json"


def regular_file(path, *, write=False):
    path = Path(checked_path(path, write=write))
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("The audio or model must be a regular file")
    return path


def digest_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _leaf(value):
    if not isinstance(value, str) or not value or value in (".", "..") or any(
        character in value for character in ("/", "\\", ":", "\0")
    ) or any(ord(character) < 32 for character in value):
        raise ValueError("Invalid model filename in the administrator manifest")
    return value


def default_model(manifest_path=MANIFEST_PATH):
    if manifest_path.is_symlink():
        raise ValueError("The UVR manifest cannot be a symbolic link")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema_version") != 1:
        raise ValueError("Unsupported UVR manifest version")
    selected = [model for model in manifest.get("models", []) if model.get("id") == manifest.get("default_model")]
    if len(selected) != 1:
        raise ValueError("The default UVR model is not registered")
    model = dict(selected[0])
    for name in ("filename", "config_filename"):
        _leaf(model[name])
    for kind in ("weight", "config"):
        checksum = model[f"{kind}_sha256"]
        size = model[f"{kind}_size"]
        if not isinstance(checksum, str) or len(checksum) != 64 or any(c not in "0123456789abcdef" for c in checksum):
            raise ValueError("Invalid UVR model checksum")
        if not isinstance(size, int) or isinstance(size, bool) or size <= 0:
            raise ValueError("Invalid UVR model size")
    return model


def model_files(model):
    pool = Path(os.environ["APPLIO_PUBLIC_ROOT"]) / "uvr5_models"
    result = []
    for name, kind in (("filename", "weight"), ("config_filename", "config")):
        path = regular_file(pool / _leaf(model[name]))
        if path.stat().st_size != model[f"{kind}_size"] or digest_file(path) != model[f"{kind}_sha256"]:
            raise ValueError("The local UVR model does not match its published checksum")
        result.append(path)
    return tuple(result)
