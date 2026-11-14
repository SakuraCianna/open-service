"""Explicit filesystem boundaries for the managed, per-user Docker runtime."""

from functools import lru_cache, wraps
import inspect
import json
import os
from pathlib import Path
import stat
import threading


BATCH_CANCEL = threading.Event()


def managed():
    return bool(os.environ.get("APPLIO_WORKSPACE"))


@lru_cache(maxsize=4)
def trusted_links(serialized):
    links = json.loads(serialized)
    if not isinstance(links, dict) or not all(isinstance(key, str) and isinstance(value, str) for key, value in links.items()):
        raise ValueError("Invalid managed link configuration")
    return links


def resolve_managed_path(raw):
    links = trusted_links(os.environ.get("APPLIO_TRUSTED_LINKS", "{}"))
    remaining = list(raw.parts[1:])
    current = Path(raw.anchor)
    followed = 0
    while remaining:
        part = remaining.pop(0)
        current = current.parent if part == ".." else current / part
        try:
            metadata = current.lstat()
        except FileNotFoundError:
            continue
        expected = links.get(str(current))
        if expected is not None and not stat.S_ISLNK(metadata.st_mode) and current.is_mount():
            target = Path(expected)
            if not target.is_absolute() or not os.path.samefile(current, target):
                raise ValueError("The managed mount target changed")
            followed += 1
            if followed > 40:
                raise ValueError("Invalid managed mount mapping")
            # Bind mounts do not appear as symlinks to pathlib.resolve(). Walk
            # their registered target too so nested user links are still checked.
            remaining = list(target.parts[1:]) + remaining
            current = Path(target.anchor)
            continue
        if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & 0x400:
            followed += 1
            if followed > 40 or expected is None:
                raise ValueError("User-created links are not allowed in workspace paths")
            try:
                valid_target = expected == str(current.resolve())
            except (OSError, RuntimeError) as error:
                raise ValueError("Invalid managed link target") from error
            if not valid_target:
                raise ValueError("The managed link target changed")
            target = current.readlink()
            if not target.is_absolute():
                target = current.parent / target
            # Check the target's components too; an approved link must not hide
            # a new, unapproved link inside a later replacement of its target.
            remaining = list(target.parts[1:]) + remaining
            current = Path(target.anchor)
    return current


def checked_path(value, *, write=False, recursive=False):
    if not managed() or value is None or value == "":
        return value
    if not isinstance(value, (str, os.PathLike)) or "\x00" in str(value):
        raise ValueError("Invalid workspace path")
    raw = Path(value)
    # UI dropdowns use paths relative to the application, even when a child
    # process runs in its private work directory.
    if not raw.is_absolute():
        raw = Path(os.environ["APPLIO_CODE_ROOT"]) / raw
    resolved = resolve_managed_path(raw)
    workspace = Path(os.environ["APPLIO_WORKSPACE"]).resolve(strict=True)
    public = Path(os.environ["APPLIO_PUBLIC_ROOT"]).resolve()
    if not resolved.is_relative_to(workspace) and (write or not resolved.is_relative_to(public)):
        raise ValueError("Choose a path inside your workspace or the public model library")
    if write and resolved == workspace:
        raise ValueError("Choose an output inside your workspace")
    if recursive and resolved.is_dir():
        # Batch inference and preprocessing enumerate child files themselves.
        # Resolve each entry before passing the directory to those libraries.
        for current, directories, files in os.walk(resolved, followlinks=False):
            for name in directories + files:
                checked_path(Path(current) / name, write=write)
    return str(resolved)


def gradio_allowed_paths():
    if not managed():
        return ["logs"]
    workspace = Path(os.environ["APPLIO_WORKSPACE"])
    allowed = [checked_path(workspace / name, write=True) for name in ("models", "audios", "outputs", "datasets")]
    public_models = Path(os.environ["APPLIO_PUBLIC_ROOT"]) / "applio_models"
    if public_models.is_dir():
        allowed.append(checked_path(public_models))
    return allowed


def list_audio_paths(root, extensions):
    """List original audio and UVR stems without scanning unrelated runtime files."""
    audio_root = Path(root)
    result = []
    for directory in (audio_root, audio_root / "uvr_vocals", audio_root / "uvr_instrumentals"):
        try:
            checked_path(directory)
            if not directory.is_dir():
                continue
            for entry in directory.iterdir():
                if entry.suffix.lower().lstrip(".") not in extensions or "_output" in entry.name:
                    continue
                try:
                    checked_path(entry)
                    if entry.is_file():
                        result.append(str(entry))
                except (ValueError, OSError):
                    continue
        except (ValueError, OSError):
            continue
    return sorted(result)


def checked_name(value):
    if managed() and value:
        if not isinstance(value, str) or value in (".", "..") or any(
            token in value for token in ("/", "\\", ":", "\x00")
        ) or any(ord(char) < 32 for char in value):
            raise ValueError("Names cannot contain a path")
    return value


def workspace_paths(*, read=(), write=(), directories=(), names=(), model=None, audio_outputs=()):
    """Check named callback arguments before any callback side effect."""
    def decorate(function):
        signature = inspect.signature(function)

        @wraps(function)
        def call(*args, **kwargs):
            if not managed():
                return function(*args, **kwargs)
            bound = signature.bind(*args, **kwargs)
            bound.apply_defaults()
            for name in names:
                checked_name(bound.arguments.get(name))
            for name in read + write:
                value = bound.arguments.get(name)
                if value:
                    bound.arguments[name] = checked_path(value, write=name in write, recursive=name in directories)
            for name in audio_outputs:
                value = bound.arguments.get(name)
                if value:
                    checked_path(os.path.splitext(value)[0] + "." + str(bound.arguments.get("export_format", "WAV")).lower(), write=True)
            if model and bound.arguments.get(model):
                checked_path(Path(os.environ["APPLIO_WORKSPACE"]) / "models" / bound.arguments[model], write=True, recursive=True)
            return function(*bound.args, **bound.kwargs)

        return call
    return decorate


def subprocess_options(kwargs):
    if not managed():
        return kwargs
    kwargs = dict(kwargs)
    kwargs["cwd"] = checked_path(os.environ["APPLIO_WORK_DIR"], write=True)
    environment = dict(os.environ)
    environment.update(kwargs.get("env") or {})
    environment["PYTHONPATH"] = os.environ["APPLIO_CODE_ROOT"]
    kwargs["env"] = environment
    return kwargs
