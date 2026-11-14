"""Exercise real Core/Drive Applio imports in a Docker-only disposable project.

Model/index fixtures test byte transfer and private provenance only. They are
explicit placeholders, never loaded as voice models and never used for inference.
"""
import hashlib
import http.client
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import time
from urllib.parse import urlencode
import uuid


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def digest(content):
    return hashlib.sha256(content).hexdigest()


def tree_manifest(root):
    """Record directory shape as well as bytes, including empty directories."""
    result = {}
    if not root.exists():
        return result
    assert not root.is_symlink()
    for item in sorted(root.rglob("*")):
        assert not item.is_symlink(), "Imported output must not contain links"
        relative = item.relative_to(root).as_posix()
        result[relative] = "directory" if item.is_dir() else digest(item.read_bytes())
    return result


def main():
    assert Path("/.dockerenv").exists(), "Use the isolated Docker test environment"
    project = Path(__file__).resolve().parents[1]
    assert not (project / ".env").exists(), "Never mount the real environment"
    assert not Path("/var/run/docker.sock").exists(), "The fixture must not control real containers"
    target = project / "target"
    target.mkdir(exist_ok=True)
    assert target.resolve() == target and not target.is_symlink()
    output = target / ("applio-import-integration-" + uuid.uuid4().hex)
    output.mkdir()
    fixtures, scratch = output / "fixtures", output / "tmp"
    fixtures.mkdir()
    scratch.mkdir()
    for name in ("home", "cache", "config", "python-cache"):
        (scratch / name).mkdir()
    core_port, drive_port = free_port(), free_port()
    while drive_port == core_port:
        drive_port = free_port()
    environment = dict(os.environ, CORE_INTERNAL_PORT=str(core_port), DRIVE_INTERNAL_PORT=str(drive_port),
                       DRIVE_INTERNAL_URL=f"http://127.0.0.1:{drive_port}", CORE_DATA_DIR=str(output / "core"),
                       DRIVE_DATA_DIR=str(output / "drive"), STORAGE_ROOT_PATH=str(output / "storage"),
                       WEB_DIST_DIR=str(project / "gateway/web/dist"), PUBLIC_BASE_URL=f"http://127.0.0.1:{core_port}",
                       ADMIN_EMAIL="import-admin@example.test", ADMIN_INITIAL_PASSWORD="fixture-admin-password",
                       SMTP_USERNAME="", SMTP_AUTH_CODE="", SMTP_HOST="", HTTP_PROXY="", HTTPS_PROXY="", ALL_PROXY="",
                       NO_PROXY="127.0.0.1,localhost", PYTHONDONTWRITEBYTECODE="1", HOME=str(scratch / "home"),
                       TMP=str(scratch), TEMP=str(scratch), TMPDIR=str(scratch), SQLITE_TMPDIR=str(scratch),
                       XDG_CACHE_HOME=str(scratch / "cache"), XDG_CONFIG_HOME=str(scratch / "config"),
                       PYTHONPYCACHEPREFIX=str(scratch / "python-cache"))
    for name in ("CORE_DATABASE_URL", "DRIVE_DATABASE_URL", "FFREPORT", "http_proxy", "https_proxy", "all_proxy"):
        environment.pop(name, None)
    configured = environment.get("WATCH_TEST_BIN_DIR")
    if configured:
        binaries = Path(configured).resolve()
    else:
        binaries = (Path(environment.get("CARGO_TARGET_DIR", str(target))) / "debug").resolve()
    # Release-image binaries may be read from /app; every writable path stays in
    # this project's unique target subtree, independent of the image layout.
    assert binaries == Path("/app") or binaries.is_relative_to(project), "Unexpected binary directory"
    for name in ("open-service-core", "open-service-drive"):
        assert (binaries / name).is_file(), f"Missing fixture binary: {name}"
    assert shutil.which("ffmpeg") and shutil.which("ffprobe"), "Use the real media runtime"
    checks, successes, failures, sources, processes, logs = [], [], [], {}, [], []
    report = {"ok": False, "real_http": True, "gpu_or_inference": False,
              "model_fixture": "explicit transfer-only placeholder, never deserialized",
              "checks": checks, "imports": successes, "rejections": failures}

    def request(method, path, data=None, cookie=None, expected=(200,), raw=None, headers=None, port=None):
        supplied = {"Accept-Language": "en", **(headers or {})}
        if cookie:
            supplied["Cookie"] = cookie + "; os_locale=en"
        if data is not None:
            supplied["Content-Type"] = "application/json"
            raw = json.dumps(data).encode()
        connection = http.client.HTTPConnection("127.0.0.1", port or core_port, timeout=40)
        try:
            connection.request(method, path, body=raw, headers=supplied)
            response = connection.getresponse()
            body = response.read()
            value = None
            if response.getheader("Content-Type", "").startswith("application/json"):
                value = json.loads(body)
            code = value.get("code") if isinstance(value, dict) else None
            # Request/response headers and auth bodies never enter logs/reports.
            check = {"method": method, "path": path, "service": "drive" if port == drive_port else "core",
                     "status": response.status}
            if code:
                check["code"] = code
            checks.append(check)
            assert response.status in expected, (method, path, response.status, code)
            return {key.lower(): value for key, value in response.getheaders()}, body, response.status
        finally:
            connection.close()

    def api(method, path, data=None, cookie=None, expected=(200,), **options):
        return json.loads(request(method, path, data, cookie, expected, **options)[1])

    def login(email, password):
        headers, body, _ = request("POST", "/api/auth/login", {"email": email, "password": password})
        jar = SimpleCookie()
        jar.load(headers["set-cookie"])
        return "os_session=" + jar["os_session"].value, json.loads(body)["user"]

    def mkdir(cookie, relative):
        return api("POST", "/api/drive/mkdir", {"scope": "personal", "path": relative}, cookie)

    def upload(cookie, relative, content, remember=True):
        parent, _, filename = relative.rpartition("/")
        result = api("POST", "/api/drive/upload/init", {"scope": "personal", "target_dir": parent,
                     "filename": filename, "total_size": len(content), "file_sha256": digest(content)}, cookie)
        assert result["chunk_size"] > 0
        for index, offset in enumerate(range(0, len(content), result["chunk_size"])):
            request("PUT", f"/api/drive/upload/chunk/{result['upload_id']}/{index}", cookie=cookie,
                    raw=content[offset:offset + result["chunk_size"]], headers={"Content-Type": "application/octet-stream"})
        saved = api("POST", "/api/drive/upload/complete/" + result["upload_id"], cookie=cookie)
        assert saved["rel_path"] == relative, "Source setup must never silently change its path"
        if remember:
            sources[relative] = digest(content)
        return saved

    def downloaded_hash(cookie, relative):
        payload = request("GET", "/api/drive/download?" + urlencode({"scope": "personal", "path": relative}), cookie=cookie)[1]
        return digest(payload)

    def jobs_clean():
        jobs = output / "storage/jobs_tmp"
        for _ in range(100):
            if not jobs.exists() or not any(jobs.iterdir()):
                return
            time.sleep(0.02)
        raise AssertionError("An import left staging jobs behind")

    def imported(cookie, kind, relative, expected_relative, original_files):
        result = api("POST", "/api/applio/import", {"kind": kind, "path": relative}, cookie)
        assert result["ok"] is True and result["kind"] == kind
        assert result["rel_path"] == expected_relative, (kind, result["rel_path"], expected_relative)
        directory = kind in ("dataset", "batch-input")
        assert result["is_dir"] is directory
        assert result["path"] == "/workspace/" + expected_relative.removeprefix("applio/")
        assert result["file_count"] == len(original_files)
        assert result["size"] == sum(len(content) for content in original_files.values())
        hashes = {}
        for child, content in original_files.items():
            saved = expected_relative + ("/" + child if directory else "")
            hashes[child or "."] = downloaded_hash(cookie, saved)
            assert hashes[child or "."] == digest(content), (kind, saved)
        successes.append({"kind": kind, "source": relative, "rel_path": result["rel_path"], "path": result["path"],
                          "is_dir": result["is_dir"], "file_count": result["file_count"], "size": result["size"], "sha256": hashes})
        jobs_clean()
        return result

    def rejected(cookie, kind, relative, expected, code=None, label=None, headers=None):
        before = tree_manifest(user_root / "applio")
        _, body, status = request("POST", "/api/applio/import", {"kind": kind, "path": relative}, cookie,
                                  expected=expected, headers=headers)
        value = json.loads(body)
        if code:
            assert value.get("code") == code, (label or relative, value.get("code"), code)
        jobs_clean()
        assert tree_manifest(user_root / "applio") == before, "Rejected imports must not publish a partial tree or overwrite an old target"
        failures.append({"sample": label or relative, "kind": kind, "status": status, "code": value.get("code"),
                         "target_unchanged": True, "jobs_tmp_empty": True})

    try:
        for name in ("open-service-drive", "open-service-core"):
            log = (output / (name + ".log")).open("wb")
            logs.append(log)
            processes.append(subprocess.Popen([str(binaries / name)], cwd=project, env=environment,
                                              stdout=log, stderr=subprocess.STDOUT, start_new_session=True))
        for _ in range(200):
            assert all(process.poll() is None for process in processes), "Fixture service exited; inspect its isolated log"
            try:
                api("GET", "/api/health")
                api("GET", "/api/drive/health", port=drive_port)
                break
            except (OSError, AssertionError):
                time.sleep(0.1)
        else:
            raise AssertionError("Fixture services did not become ready")
        admin, _ = login(environment["ADMIN_EMAIL"], environment["ADMIN_INITIAL_PASSWORD"])
        users = []
        for label in ("owner", "other"):
            email = f"import-{label}@example.test"
            invitation = api("POST", "/api/admin/users/invite", {"email": email, "quota_gb": 1}, admin)
            assert not invitation["email_sent"], "SMTP must remain unconfigured"
            cookie, profile = login(email, "123456")
            api("POST", "/api/auth/initial-password", {"new_password": "fixture-friend-password"}, cookie)
            users.append((cookie, profile))
        friend, profile = users[0]
        other, other_profile = users[1]
        user_root = output / "storage/users" / profile["storage_dir"]
        other_root = output / "storage/users" / other_profile["storage_dir"]
        assert user_root.resolve().is_relative_to(output) and other_root.resolve().is_relative_to(output)
        mkdir(friend, "source")
        mkdir(other, "secrets")
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-n", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3",
                        "-ac", "1", "-ar", "16000", str(fixtures / "voice.wav")], cwd=output, env=environment, check=True, timeout=20)
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-n", "-i", str(fixtures / "voice.wav"),
                        "-c:a", "libmp3lame", "-b:a", "128k", str(fixtures / "voice.mp3")], cwd=output, env=environment, check=True, timeout=20)
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-n", "-f", "lavfi", "-i", "color=c=black:s=32x32:r=10:d=0.3",
                        "-i", str(fixtures / "voice.wav"), "-c:v", "mpeg4", "-c:a", "aac", "-shortest", str(fixtures / "movie.mp4")],
                       cwd=output, env=environment, check=True, timeout=20)
        wav, mp3, video = [(fixtures / name).read_bytes() for name in ("voice.wav", "voice.mp3", "movie.mp4")]
        model = b"TRANSFER-ONLY PLACEHOLDER: not a voice model and never deserialized\n"
        index = b"TRANSFER-ONLY PLACEHOLDER: not a FAISS index and never deserialized\n"
        old_model = b"existing private model bytes must survive collisions\n"
        upload(friend, "source/voice.wav", wav)
        upload(friend, "source/voice.mp3", mp3)
        upload(friend, "source/transfer-only.pth", model)
        upload(friend, "source/transfer-only.index", index)
        upload(friend, "applio/models/transfer-only.pth", old_model)
        foreign = b"other account private bytes"
        upload(other, "secrets/foreign.wav", foreign, remember=False)
        imported(friend, "audio", "source/voice.wav", "applio/audios/voice.wav", {"": wav})
        imported(friend, "audio", "source/voice.wav", "applio/audios/voice(1).wav", {"": wav})
        imported(friend, "audio", "source/voice.mp3", "applio/audios/voice.mp3", {"": mp3})
        imported(friend, "audio", "applio/audios/voice.wav", "applio/audios/voice.wav", {"": wav})
        imported(friend, "voice-model", "source/transfer-only.pth", "applio/models/transfer-only(1).pth", {"": model})
        imported(friend, "index", "source/transfer-only.index", "applio/models/transfer-only.index", {"": index})
        assert downloaded_hash(friend, "applio/models/transfer-only.pth") == digest(old_model)
        samples = {"one.wav": wav, "nested/two.mp3": mp3}
        mkdir(friend, "source/samples/nested/empty")
        for relative, content in samples.items():
            upload(friend, "source/samples/" + relative, content)
        imported(friend, "dataset", "source/samples", "applio/datasets/samples", samples)
        first_tree = tree_manifest(user_root / "applio/datasets/samples")
        imported(friend, "dataset", "source/samples", "applio/datasets/samples(1)", samples)
        assert tree_manifest(user_root / "applio/datasets/samples") == first_tree
        assert tree_manifest(user_root / "applio/datasets/samples(1)") == first_tree
        assert (user_root / "applio/datasets/samples(1)/nested/empty").is_dir()
        imported(friend, "batch-input", "source/samples", "applio/audios/samples", samples)
        source_tree = tree_manifest(user_root / "source/samples")
        assert source_tree == first_tree
        # Follow the portal computer-import contract through real endpoints:
        # chunk upload into a unique scratch root, import its returned path, then
        # call Drive's query-based DELETE and verify no duplicate bytes remain.
        used_before_computer = sum(item.stat().st_size for item in user_root.rglob("*") if item.is_file())
        computer_scratch = ".applio-imports/" + str(uuid.uuid4())
        saved = upload(friend, computer_scratch + "/computer.wav", wav, remember=False)
        assert downloaded_hash(friend, saved["rel_path"]) == digest(wav)
        computer = imported(friend, "audio", saved["rel_path"], "applio/audios/computer.wav", {"": wav})
        cleanup_path = "/api/drive/item?" + urlencode({"scope": "personal", "path": computer_scratch})
        api("DELETE", cleanup_path, cookie=friend)
        assert not (user_root / computer_scratch).exists(), "Computer imports must remove their original temporary upload"
        request("GET", "/api/drive/download?" + urlencode({"scope": "personal", "path": saved["rel_path"]}), cookie=friend, expected=(404,))
        assert downloaded_hash(friend, computer["rel_path"]) == digest(wav)
        used_after_computer = sum(item.stat().st_size for item in user_root.rglob("*") if item.is_file())
        assert used_after_computer - used_before_computer == len(wav), "Quota usage must retain only the imported file, not its scratch duplicate"
        report["computer_scratch_cleanup"] = {"real_chunk_upload": True, "real_import": True, "delete_uses_query": True,
            "scratch_removed": True, "duplicate_bytes": 0, "quota_delta_bytes": len(wav), "sha256": digest(wav)}
        workspace = api("GET", "/api/applio/workspace", cookie=friend)
        entries = [item for item in workspace["models"] if item["rel_path"] == "applio/models/transfer-only(1).pth"]
        assert len(entries) == 1 and entries[0]["scope"] == "personal"
        assert entries[0]["origin"] == "private" and entries[0]["published"] is False and entries[0]["can_publish"] is False
        assert not (user_root / "applio/.downloaded_models.json").exists()
        report["model_private_provenance"] = True

        for label, filename, content, status, code in (
            ("mixed-pdf", "notes.pdf", b"%PDF synthetic", 400, "applio.import_type"),
            ("mixed-word", "notes.docx", b"synthetic Word document", 400, "applio.import_type"),
            ("fake-audio", "fake.wav", b"not an audio stream", 422, "applio.import_audio_invalid"),
            ("video-with-audio", "movie.mp4", video, 422, "applio.import_audio_invalid"),
        ):
            mkdir(friend, "source/" + label)
            upload(friend, f"source/{label}/good.wav", wav)
            upload(friend, f"source/{label}/{filename}", content)
            rejected(friend, "dataset", "source/" + label, (status,), code, label)
        mkdir(friend, "source/empty")
        rejected(friend, "dataset", "source/empty", (400,), "applio.import_empty")
        rejected(friend, "audio", "source/fake-audio/fake.wav", (422,), "applio.import_audio_invalid")
        rejected(friend, "audio", "source/video-with-audio/movie.mp4", (422,), "applio.import_audio_invalid")
        rejected(friend, "audio", "source/samples", (400,), "applio.import_type")
        rejected(friend, "dataset", "source/voice.wav", (400,), "applio.import_type")
        rejected(friend, "voice-model", "source/voice.wav", (400,), "applio.import_type")
        rejected(friend, "index", "source/transfer-only.pth", (400,), "applio.import_type")

        mkdir(friend, "traps")
        symlinks = [(user_root / "traps/file.wav", other_root / "secrets/foreign.wav"),
                    (user_root / "traps/directory", other_root / "secrets"),
                    (user_root / "source/samples/file-link.wav", other_root / "secrets/foreign.wav"),
                    (user_root / "source/samples/directory-link", other_root / "secrets")]
        try:
            for link, destination in symlinks[:2]:
                link.symlink_to(destination, target_is_directory=destination.is_dir())
            rejected(friend, "audio", "traps/file.wav", (403,), "applio.import_unsafe")
            rejected(friend, "dataset", "traps/directory", (403,), "applio.import_unsafe")
            rejected(friend, "audio", "traps/directory/foreign.wav", (403,), "applio.import_unsafe")
            for link, destination in symlinks[2:]:
                link.symlink_to(destination, target_is_directory=destination.is_dir())
                rejected(friend, "dataset", "source/samples", (403,), "applio.import_unsafe", "tree-with-" + link.name)
                link.unlink()
        finally:
            for link, _ in symlinks:
                assert link.parent.resolve().is_relative_to(user_root.resolve())
                if link.is_symlink():
                    link.unlink()
        for unsafe in ("../" + other_profile["storage_dir"] + "/secrets/foreign.wav", "/etc/passwd", str(other_root / "secrets/foreign.wav"),
                       "source/../voice.wav", "C:\\outside\\voice.wav", "source//voice.wav"):
            rejected(friend, "audio", unsafe, (400,), "applio.import_path", "unsafe-path")
        rejected(friend, "audio", "secrets/foreign.wav", (403,), "applio.import_unsafe", "other-user-relative-path")
        rejected(friend, "audio", "secrets/foreign.wav", (403,), "applio.import_unsafe", "forged-identity-headers", headers={
            "X-Auth-Email": other_profile["email"], "X-Auth-Storage-Dir": other_profile["storage_dir"], "X-Auth-Role": "admin"})
        rejected(None, "audio", "source/voice.wav", (401,), label="anonymous")

        # Change only this disposable database's fixture state. Calling the
        # administrative stop action would unnecessarily invoke Docker control.
        for service in ("applio", "drive"):
            with sqlite3.connect(output / "core/core.db") as database:
                assert database.execute("UPDATE managed_services SET enabled=0 WHERE service_id=?", (service,)).rowcount == 1
            try:
                rejected(friend, "audio", "source/voice.wav", (403,), label="disabled-" + service)
            finally:
                with sqlite3.connect(output / "core/core.db") as database:
                    database.execute("UPDATE managed_services SET enabled=1 WHERE service_id=?", (service,))
        report["admin_service_bypass"] = "existing convention; friend-only disabled-service checks"
        internal = {"staged_rel_path": "jobs_tmp/" + "a" * 64 + "/payload", "kind": "dataset", "filename": "blocked"}
        for path in ("/api/drive/internal/commit-directory", "/api/drive/internal/commit"):
            internal_body = internal if path.endswith("commit-directory") else {
                "staged_rel_path": "jobs_tmp/blocked/blocked.pth", "target_dir": "applio/models", "filename": "blocked.pth"}
            for cookie in (None, friend, admin):
                request("POST", path, internal_body, cookie, expected=(403, 404))
            # Portal session cookies are deliberately insufficient for the raw
            # internal Drive listener, which expects Core's internal identity.
            request("POST", path, internal_body, friend, expected=(401, 403, 404), port=drive_port)

        for relative, expected_hash in sources.items():
            assert downloaded_hash(friend, relative) == expected_hash, ("Source changed", relative)
        assert downloaded_hash(other, "secrets/foreign.wav") == digest(foreign)
        assert tree_manifest(user_root / "source/samples") == source_tree
        report["sources_unchanged"] = {**sources, "other-account-private": digest(foreign)}
        before_storage = sum(item.stat().st_size for item in user_root.rglob("*") if item.is_file())
        reserve_bytes = 1024 * 1024 * 1024 - before_storage - 1
        assert reserve_bytes > 0
        reserved = api("POST", "/api/drive/upload/init", {"scope": "personal", "target_dir": "source", "filename": "metadata-only-reservation.bin",
                       "total_size": reserve_bytes, "file_sha256": digest(b"metadata reservation; no file chunks are ever uploaded")}, friend)
        assert reserved["total_chunks"] > 0
        after_storage = sum(item.stat().st_size for item in user_root.rglob("*") if item.is_file())
        assert after_storage == before_storage, "A metadata reservation must not create a giant user file"
        rejected(friend, "audio", "source/voice.wav", (413,), label="quota-reservation-single")
        rejected(friend, "dataset", "source/samples", (413,), label="quota-reservation-directory")
        report["quota"] = {"used_bytes": before_storage, "reserved_bytes": reserve_bytes, "remaining_bytes": 1,
                           "metadata_only": True, "single_and_directory_rejected": True}
        jobs_clean()
        report["jobs_tmp_empty"] = True
        report["ok"] = True
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({"ok": True, "http_checks": len(checks), "imports": len(successes), "rejections": len(failures), "report": str(output / "report.json")}))
    finally:
        for process in reversed(processes):
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        for log in logs:
            log.close()
        if not report["ok"]:
            (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
