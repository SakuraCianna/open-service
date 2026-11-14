import importlib.util
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("backup_databases", Path(__file__).with_name("backup_databases.py"))
backup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backup)


class BackupTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[1] / "target/backup-tests"
        root.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=root)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.output = self.root / "backups"
        self.output.mkdir()
        self.core = self.root / "core.db"
        self.drive = self.root / "drive.db"
        for path, value in ((self.core, "core original"), (self.drive, "drive original")):
            connection = sqlite3.connect(path)
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA wal_autocheckpoint=0")
            connection.execute("CREATE TABLE records(value TEXT)")
            connection.execute("INSERT INTO records VALUES (?)", (value,))
            connection.commit()
            self.addCleanup(connection.close)

    def test_snapshots_include_committed_wal_and_remain_independent_without_overwrite(self):
        # SQLite coordinates read locks through SHM; database pages and committed
        # WAL frames must remain byte-for-byte unchanged by the backup.
        source_bytes = {path.name: path.read_bytes() for path in self.root.iterdir()
                        if path.is_file() and (path.suffix == '.db' or path.name.endswith('-wal'))}
        first = backup.create_backups(self.core, self.drive, self.output)
        second = backup.create_backups(self.core, self.drive, self.output)
        self.assertNotEqual(first["directory"], second["directory"])
        self.assertEqual(first["consistency"], "per-database")
        for run in (first, second):
            folder = self.output / run["directory"]
            self.assertEqual(len(run["databases"]), 2)
            self.assertEqual(json.loads((folder / "manifest.json").read_text())["databases"], run["databases"])
            for filename, expected in (("core.db", "core original"), ("drive.db", "drive original")):
                with sqlite3.connect(folder / filename) as snapshot:
                    self.assertEqual(snapshot.execute("SELECT value FROM records").fetchall(), [(expected,)])
                    self.assertEqual(snapshot.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        for name, original in source_bytes.items():
            self.assertEqual((self.root / name).read_bytes(), original)
        self.assertFalse(any(path.name.startswith(".incomplete-") for path in self.output.iterdir()))

    def test_second_database_failure_removes_partial_run_without_touching_existing_backup(self):
        previous = backup.create_backups(self.core, self.drive, self.output)
        corrupted = self.root / "corrupted.db"
        corrupted.write_bytes(b"not a SQLite database")
        with self.assertRaises(sqlite3.DatabaseError):
            backup.create_backups(self.core, corrupted, self.output)
        self.assertEqual([path.name for path in self.output.iterdir()], [previous["directory"]])

    def test_closed_wal_without_sidecars_has_clear_error_and_removes_partial_run(self):
        previous = backup.create_backups(self.core, self.drive, self.output)
        closed = self.root / 'closed.db'
        with closing(sqlite3.connect(closed)) as source:
            source.execute('PRAGMA journal_mode=WAL')
            source.execute('CREATE TABLE records(value TEXT)')
            source.execute("INSERT INTO records VALUES ('closed WAL')")
            source.commit()
        original = closed.read_bytes()
        self.assertFalse(Path(str(closed) + '-wal').exists())
        self.assertFalse(Path(str(closed) + '-shm').exists())
        with self.assertRaisesRegex(RuntimeError, '先启动 Core/Drive 再备份'):
            backup.create_backups(self.core, closed, self.output)
        self.assertEqual([path.name for path in self.output.iterdir()], [previous['directory']])
        self.assertEqual(closed.read_bytes(), original)
        self.assertFalse(Path(str(closed) + '-wal').exists())
        self.assertFalse(Path(str(closed) + '-shm').exists())

    def test_closed_delete_databases_do_not_require_wal_sidecars(self):
        sources = [self.root / 'delete-core.db', self.root / 'delete-drive.db']
        for index, path in enumerate(sources):
            with closing(sqlite3.connect(path)) as source:
                source.execute('CREATE TABLE records(value INTEGER)')
                source.execute('INSERT INTO records VALUES (?)', (index,))
                source.commit()
        run = backup.create_backups(*sources, self.output)
        for index, filename in enumerate(('core.db', 'drive.db')):
            with closing(sqlite3.connect(self.output / run['directory'] / filename)) as snapshot:
                self.assertEqual(snapshot.execute('SELECT value FROM records').fetchall(), [(index,)])

    def test_links_and_parent_traversal_are_rejected_before_backup(self):
        linked = self.root / "linked.db"
        linked.symlink_to(self.core)
        with self.assertRaises(ValueError):
            backup.create_backups(linked, self.drive, self.output)
        redirected = self.root / "redirected"
        redirected.symlink_to(self.output, target_is_directory=True)
        with self.assertRaises(ValueError):
            backup.create_backups(self.core, self.drive, redirected)
        with self.assertRaises(ValueError):
            backup.create_backups(self.root / "unused/../core.db", self.drive, self.output)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_sidecar_link_cannot_be_opened_by_sqlite(self):
        path = self.root / 'sidecar.db'
        with sqlite3.connect(path) as source:
            source.execute('CREATE TABLE records(value TEXT)')
        outside = self.root / 'outside'
        outside.write_bytes(b'keep outside content')
        for suffix in ('-wal', '-shm', '-journal'):
            link = Path(str(path) + suffix)
            link.symlink_to(outside)
            try:
                with self.assertRaises(ValueError):
                    backup.create_backups(path, self.drive, self.output)
            finally:
                link.unlink()
        self.assertEqual(outside.read_bytes(), b'keep outside content')
        self.assertEqual(list(self.output.iterdir()), [])


if __name__ == "__main__":
    assert Path("/.dockerenv").exists(), "Use the isolated Docker test environment"
    unittest.main(verbosity=2)
