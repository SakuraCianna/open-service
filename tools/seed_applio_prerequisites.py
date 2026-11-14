"""Promote verified official prerequisites into the project's shared resource pool."""

import hashlib
import json
from pathlib import Path
import stat


REVISION = "3ff370b7023086f57e200ef86a9a251ddf4da472"
SOURCE = Path("/source/.runtime")
DESTINATION = Path("/pool")


def ordinary_path(root, relative, *, create_parents=False):
    parts = Path(relative).parts
    if not parts or Path(relative).is_absolute() or any(part in (".", "..") or "\\" in part or ":" in part for part in parts):
        raise ValueError("Invalid prerequisite path")
    current = root
    for part in parts[:-1]:
        current /= part
        if create_parents:
            current.mkdir(exist_ok=True)
        metadata = current.lstat()
        if not stat.S_ISDIR(metadata.st_mode):
            raise ValueError("Prerequisite directories cannot redirect through links")
    path = current / parts[-1]
    if path.exists() or path.is_symlink():
        if not stat.S_ISREG(path.lstat().st_mode):
            raise ValueError("Prerequisite files must be ordinary files")
    return path


def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


manifest = json.loads(Path("/checks/official-assets.json").read_text())
primary = json.loads(Path("/checks/assets-verified.json").read_text())
assert manifest["revision"] == primary["commit"] == REVISION
files = [tuple(record) for record in manifest["files"]]
for record in primary["assets"]:
    relative = record["path"].replace("\\", "/").split("/.runtime/", 1)[1]
    files.append((relative, record["size"], record["sha256"]))
assert len(files) == len({record[0] for record in files}) == 15
assert stat.S_ISDIR(SOURCE.lstat().st_mode) and stat.S_ISDIR(DESTINATION.lstat().st_mode)

# Verify every source before making any changes to the shared pool.
for relative, size, expected in files:
    source = ordinary_path(SOURCE, relative)
    assert source.stat().st_size == size and digest(source) == expected, relative

records = []
for relative, size, expected in files:
    source = ordinary_path(SOURCE, relative)
    destination = ordinary_path(DESTINATION, relative, create_parents=True)
    if destination.exists():
        assert destination.stat().st_size == size and digest(destination) == expected, "Existing resource differs: " + relative
        status = "already_verified"
    else:
        with source.open("rb") as reader, destination.open("xb") as writer:
            for block in iter(lambda: reader.read(1024 * 1024), b""):
                writer.write(block)
        assert destination.stat().st_size == size and digest(destination) == expected, relative
        status = "copied_and_verified"
    records.append({"path": relative, "bytes": size, "sha256": expected, "status": status})
report = {"ok": True, "repository": "IAHispano/Applio", "revision": REVISION,
          "bytes": sum(record["bytes"] for record in records), "files": records}
metadata = DESTINATION / "official-resources.json"
if not metadata.exists():
    with metadata.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2)
else:
    assert stat.S_ISREG(metadata.lstat().st_mode), "Resource metadata cannot be a link"
print(json.dumps(report, ensure_ascii=False, indent=2))
