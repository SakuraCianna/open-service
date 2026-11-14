"""Create two independent SQLite snapshots in a dedicated Docker backup mount."""

from datetime import datetime, timezone
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
from urllib.parse import quote
import uuid


def checked(path, directory=False):
    path = Path(path).absolute()
    if ".." in path.parts:
        raise ValueError("Backup paths cannot contain parent traversal")
    for entry in (*reversed(path.parents), path):
        metadata = entry.lstat()
        if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & 0x400:
            raise ValueError("Backup paths cannot contain links")
        if entry != path and not stat.S_ISDIR(metadata.st_mode):
            raise ValueError("Backup parent is not a directory")
    metadata = path.lstat()
    if directory and not stat.S_ISDIR(metadata.st_mode):
        raise ValueError("Backup root is not a directory")
    if not directory and not stat.S_ISREG(metadata.st_mode):
        raise ValueError("Backup source is not a regular file")
    return path


def snapshot(source, destination):
    checked(source)
    for suffix in ('-wal', '-shm', '-journal'):
        sidecar = Path(str(source) + suffix)
        if sidecar.exists() or sidecar.is_symlink():
            checked(sidecar)
    with source.open('rb') as content:
        header = content.read(20)
    if header[:16] == b'SQLite format 3\x00' and header[18:20] == b'\x02\x02':
        if not all(Path(str(source) + suffix).is_file() for suffix in ('-wal', '-shm')):
            raise RuntimeError('WAL 数据库缺少只读备份所需的旁文件，请先启动 Core/Drive 再备份。')
    if destination.exists() or destination.is_symlink():
        raise FileExistsError("Backup output already exists")
    source_uri = "file:" + quote(str(source), safe="/") + "?mode=ro"
    with closing(sqlite3.connect(source_uri, uri=True, timeout=10)) as origin:
        origin.execute("PRAGMA query_only=ON")
        origin.execute("PRAGMA temp_store=MEMORY")
        with closing(sqlite3.connect(destination)) as output:
            origin.backup(output, pages=256, sleep=0.05)
            output.execute("PRAGMA journal_mode=DELETE").fetchone()
            if output.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise RuntimeError("Snapshot integrity check failed")
    digest = hashlib.sha256()
    with destination.open('rb') as content:
        for chunk in iter(lambda: content.read(1024 * 1024), b''):
            digest.update(chunk)
    return {"filename": destination.name, "size": destination.stat().st_size, "sha256": digest.hexdigest()}


def create_backups(core, drive, output_root):
    sources = [("core.db", checked(core)), ("drive.db", checked(drive))]
    output_root = checked(output_root, directory=True)
    created = datetime.now(timezone.utc)
    name = created.strftime("%Y%m%dT%H%M%SZ-") + uuid.uuid4().hex
    final = output_root / name
    staging = output_root / (".incomplete-" + name)
    if final.exists() or final.is_symlink():
        raise FileExistsError("Backup run already exists")
    staging.mkdir(mode=0o700)
    directory = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    published = False
    try:
        records = [snapshot(source, staging / filename) for filename, source in sources]
        manifest = {"created_at": created.isoformat(), "consistency": "per-database", "databases": records}
        (staging / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        checked(staging, directory=True)
        if final.exists() or final.is_symlink():
            raise FileExistsError("Backup run already exists")
        staging.rename(final)
        published = True
        return {"directory": final.name, **manifest}
    finally:
        if not published:
            # Only files created by this run are eligible for cleanup. The
            # descriptor also keeps cleanup inside its original staging folder.
            for filename, _ in sources:
                for suffix in ("", "-journal", "-wal", "-shm"):
                    try:
                        os.unlink(filename + suffix, dir_fd=directory)
                    except FileNotFoundError:
                        pass
            try:
                os.unlink("manifest.json", dir_fd=directory)
            except FileNotFoundError:
                pass
            try:
                if os.stat(staging, follow_symlinks=False).st_ino == os.fstat(directory).st_ino:
                    staging.rmdir()
            except FileNotFoundError:
                pass
        os.close(directory)


def main():
    if not Path("/.dockerenv").exists():
        raise RuntimeError("Run backups in the dedicated Docker helper")
    result = create_backups(Path("/source/core/core.db"), Path("/source/drive/drive.db"), Path("/backups"))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
