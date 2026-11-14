"""Download the pinned UVR resource manifest inside a Docker workspace."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


def safe_path(root, candidate, *, directory=False):
    if any(character in str(candidate) for character in ("\\", ":", "\0")):
        raise ValueError("Resource paths must use ordinary Docker workspace paths")
    raw = Path(candidate)
    if ".." in raw.parts:
        raise ValueError("Resource paths cannot traverse directories")
    path = raw if raw.is_absolute() else root / raw
    path = path.absolute()
    if path != root and not path.is_relative_to(root):
        raise ValueError("Resource path escapes the Docker workspace")
    current = Path(path.anchor)
    for index, part in enumerate(path.parts[1:]):
        current /= part
        try:
            metadata = current.lstat()
        except FileNotFoundError:
            if directory or index < len(path.parts) - 2:
                current.mkdir()
                metadata = current.lstat()
            else:
                continue
        if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & 0x400:
            raise ValueError("Resource paths cannot contain links")
        if current != path and not stat.S_ISDIR(metadata.st_mode):
            raise ValueError("Resource ancestor is not a directory")
        if current == path and directory and not stat.S_ISDIR(metadata.st_mode):
            raise ValueError("Resource directory is invalid")
        if current == path and not directory and (not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1):
            raise ValueError("Resource must be an ordinary file")
    return path


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def verify(path, size, expected):
    return path.is_file() and path.stat().st_size == size and digest(path) == expected


def records(manifest):
    if manifest.get("schema_version") != 1 or not isinstance(manifest.get("models"), list):
        raise ValueError("Unsupported UVR manifest")
    names = set()
    for model in manifest["models"]:
        for filename, size, checksum, url in [
            (model["filename"], model["weight_size"], model["weight_sha256"], model["download_url"]),
            (model["config_filename"], model["config_size"], model["config_sha256"], model["config_url"]),
            (model["attribution_filename"], model["attribution_size"], model["attribution_sha256"], model["attribution_url"]),
        ]:
            if not isinstance(filename, str) or filename in (".", "..") or re.search(r"[\\/:\x00-\x1f]", filename):
                raise ValueError("Invalid resource filename")
            if filename in names or type(size) is not int or not 0 < size <= 2 * 1024**3:
                raise ValueError("Duplicate resource or invalid size")
            if not isinstance(checksum, str) or not re.fullmatch(r"[a-f0-9]{64}", checksum):
                raise ValueError("Invalid resource checksum")
            address = urllib.parse.urlsplit(url)
            if address.scheme != "https" or address.hostname != "huggingface.co" or address.username or address.password:
                raise ValueError("Resource source is not the pinned HTTPS publisher")
            expected_prefix = "/" + model["repository"] + "/resolve/" + model["revision"] + "/"
            if not address.path.startswith(expected_prefix) or address.query or address.fragment:
                raise ValueError("Resource source does not match the pinned revision")
            names.add(filename)
            yield filename, size, checksum, url


def download(root, stage, filename, size, checksum, url):
    partial = safe_path(root, stage / (filename + ".part"))
    if partial.exists() and partial.stat().st_size > size:
        raise ValueError("Partial resource exceeds its expected size")
    if verify(partial, size, checksum):
        return partial
    last_failure = None
    for attempt in range(1, 5):
        offset = partial.stat().st_size if partial.exists() else 0
        if offset == size:
            partial.unlink()
            offset = 0
        headers = {"User-Agent": "Open-Service resource downloader", "Accept-Encoding": "identity"}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        try:
            request = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(request, timeout=90) as response:
                if urllib.parse.urlsplit(response.geturl()).scheme != "https":
                    raise ValueError("Resource redirect must use HTTPS")
                if response.status == 206:
                    if response.headers.get("Content-Range") != f"bytes {offset}-{size - 1}/{size}":
                        raise ValueError("Resource resume range does not match its size")
                elif response.status == 200:
                    offset = 0
                else:
                    raise ValueError("Unexpected resource response")
                safe_path(root, partial)
                with partial.open("ab" if offset else "wb") as output:
                    count = offset
                    notified = time.monotonic()
                    while block := response.read(1024 * 1024):
                        count += len(block)
                        if count > size:
                            raise ValueError("Resource exceeds its manifest size")
                        output.write(block)
                        if time.monotonic() - notified >= 2:
                            print(json.dumps({"file": filename, "bytes": count, "total": size}), flush=True)
                            notified = time.monotonic()
            if not verify(partial, size, checksum):
                raise ValueError("Resource size or SHA-256 does not match")
            return partial
        except (OSError, ValueError, urllib.error.URLError) as error:
            last_failure = type(error).__name__
            print(json.dumps({"file": filename, "attempt": attempt, "failure": last_failure}), flush=True)
            if attempt < 4:
                time.sleep(2)
    raise RuntimeError("Resource download failed: " + str(last_failure))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--destination", required=True)
    parser.add_argument("--stage", required=True)
    args = parser.parse_args()
    if not Path("/.dockerenv").exists():
        raise RuntimeError("Run this downloader inside Docker")
    root = Path.cwd().resolve(strict=True)
    if root == Path(root.anchor):
        raise ValueError("Set the working directory to the mounted Docker workspace")
    manifest_path = safe_path(root, args.manifest)
    destination = safe_path(root, args.destination, directory=True)
    stage = safe_path(root, args.stage, directory=True)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    resources = list(records(manifest))
    report = []
    for filename, size, checksum, url in resources:
        target = safe_path(root, destination / filename)
        if target.exists():
            if not verify(target, size, checksum):
                raise ValueError("Existing public resource differs: " + filename)
            status = "already_verified"
        else:
            source = download(root, stage, filename, size, checksum, url)
            pending = safe_path(root, destination / (".uvr-pending-" + uuid.uuid4().hex))
            try:
                with source.open("rb") as reader, pending.open("xb") as writer:
                    shutil.copyfileobj(reader, writer, 1024 * 1024)
                if not verify(pending, size, checksum) or target.exists() or target.is_symlink():
                    raise ValueError("Resource destination changed during verification")
                os.rename(pending, target)
            finally:
                pending.unlink(missing_ok=True)
            status = "downloaded_and_verified"
        record = {"filename": filename, "bytes": size, "sha256": checksum, "status": status}
        report.append(record)
        print(json.dumps(record), flush=True)
    output = safe_path(root, stage / "download-report.json")
    output.write_text(json.dumps({"ok": True, "files": report, "total_bytes": sum(item["bytes"] for item in report)}, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
