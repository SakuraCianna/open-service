"""Exercise real Core sessions, toolbox workers and Drive from the Docker test SDK.

Launch with tools/.venv-fixtures/bin/python, mount the isolated stack root at /app,
and set TOOLBOX_TEST_BASE_URL to that stack's Core address.
"""

from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
from html.parser import HTMLParser
import http.client
from http.cookies import SimpleCookie
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import struct
import subprocess
import sys
import time
import traceback
from urllib.parse import quote, urlencode, urljoin, urlsplit
import uuid
import wave
import zipfile
import zlib


assert Path("/.dockerenv").exists(), "Run this test only inside its isolated Docker test environment"
assert os.environ.get("TOOLBOX_TEST_ISOLATED") == "1"
FIXTURE_PYTHON = os.environ.get("TOOLBOX_FIXTURE_PYTHON", sys.executable)
BASE = os.environ.get("TOOLBOX_TEST_BASE_URL", "http://127.0.0.1:3000").rstrip("/")
RUN_ID = os.environ["TOOLBOX_TEST_RUN_ID"]
assert re.fullmatch(r"[a-z0-9-]+", RUN_ID)
OUT = Path(os.environ.get("TOOLBOX_TEST_OUTPUT", "/app/test-output")).resolve()
assert OUT.is_relative_to("/app/test-output")
OUT.mkdir(parents=True, exist_ok=True)
FIXTURES = OUT / "fixtures"
FIXTURES.mkdir(exist_ok=True)
DATABASE = Path("/app/gateway/data/core.db")
STORAGE = Path("/app/storage")
PREFIX = "/toolbox/convert"
CHECKS = []
REPORT = {"ok": False, "run_id": RUN_ID, "checks": CHECKS, "conversions": []}
CLIENTS = []


def request(name, method, path, *, cookie=None, headers=None, data=None, raw=None, expected=200):
    address = urlsplit(BASE)
    connection = http.client.HTTPConnection(address.hostname, address.port, timeout=180)
    supplied = dict(headers or {})
    if cookie:
        supplied.setdefault("Cookie", cookie)
    if method != "GET" and method != "HEAD":
        supplied.setdefault("Origin", BASE)
    if data is not None:
        raw = json.dumps(data).encode()
        supplied["Content-Type"] = "application/json"
    started = time.monotonic()
    try:
        connection.request(method, path, raw, supplied)
        response = connection.getresponse()
        body = response.read()
        response_headers = {key.lower(): value for key, value in response.getheaders()}
        allowed = expected if isinstance(expected, tuple) else (expected,)
        assert response.status in allowed, f"{name}: HTTP {response.status}: {body[:1000]!r}"
        CHECKS.append({"name": name, "method": method, "path": path, "status": response.status,
                       "bytes": len(body), "seconds": round(time.monotonic() - started, 4)})
        return response_headers, body
    finally:
        connection.close()


class Client:
    def __init__(self, email, expected_storage):
        headers, raw = request("login", "POST", "/api/auth/login", data={
            "email": email, "password": os.environ["ADMIN_INITIAL_PASSWORD"]})
        value = json.loads(raw)
        jar = SimpleCookie()
        jar.load(headers["set-cookie"])
        self.cookie = "os_session=" + jar["os_session"].value
        self.user = value["user"]
        assert self.user["storage_dir"] == expected_storage
        assert "." in expected_storage
        CLIENTS.append(self)
        self.get("me", "/api/auth/me")

    def call(self, name, method, path, **kwargs):
        return request(name, method, path, cookie=self.cookie, **kwargs)

    def get(self, name, path, **kwargs):
        return self.call(name, "GET", path, **kwargs)

    def json(self, name, method, path, **kwargs):
        _, raw = self.call(name, method, path, **kwargs)
        return json.loads(raw)


def bootstrap_friend():
    assert os.environ["ADMIN_EMAIL"] == "admin@qq.com"
    assert DATABASE.is_file()
    with sqlite3.connect(DATABASE, timeout=20) as database:
        admin = database.execute("SELECT password_hash,storage_dir FROM users WHERE email=?", (os.environ["ADMIN_EMAIL"],)).fetchone()
        assert admin and admin[1] == "admin_qq.com"
        existing = database.execute("SELECT storage_dir,password_hash,role FROM users WHERE email='fixture-friend@qq.com'").fetchone()
        if existing is None:
            assert database.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 1
            database.execute("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES(?,?,?,'user',1,1,?)",
                             ("fixture-friend@qq.com", "fixture_friend_qq.com", admin[0], int(time.time())))
        else:
            assert existing == ("fixture_friend_qq.com", admin[0], "user")
            assert database.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 2
    REPORT["isolated_users"] = ["admin_qq.com", "fixture_friend_qq.com"]


def command(argv):
    runtime = OUT / "runtime"
    runtime.mkdir(exist_ok=True)
    environment = dict(os.environ)
    for key in ("HOME", "TMPDIR", "TMP", "TEMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"):
        environment[key] = str(runtime)
    completed = subprocess.run(argv, cwd=runtime, env=environment, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, timeout=90)
    assert completed.returncode == 0, (argv[0], completed.stderr.decode(errors="replace")[-2000:])
    return completed.stdout


def fixtures():
    markdown = "# 中文联合验收\n\n正文：本地文档、图片和音视频转换。\n\n| 项目 | 数量 |\n| --- | --- |\n| 文档 | 2 |\n"
    (FIXTURES / "中文文档.md").write_text(markdown, encoding="utf-8")
    code = "from docx import Document; from docx.oxml.ns import qn; import sys; d=Document(); r=d.add_paragraph().add_run('中文联合验收'); r.font.name='Noto Sans CJK SC'; r._element.rPr.rFonts.set(qn('w:eastAsia'),'Noto Sans CJK SC'); d.add_paragraph('本地文档转换，包含中文正文与表格。'); t=d.add_table(rows=2,cols=2); t.cell(0,0).text='项目'; t.cell(0,1).text='数量'; t.cell(1,0).text='文档'; t.cell(1,1).text='2'; d.save(sys.argv[1])"
    command([FIXTURE_PYTHON, "-c", code, str(FIXTURES / "中文文档.docx")])
    width, height = 320, 180
    pixels = b"".join(b"\0" + bytes(channel for column in range(width) for channel in (25 + column * 100 // width, 103, 210)) for _ in range(height))
    def chunk(kind, value):
        return struct.pack(">I", len(value)) + kind + value + struct.pack(">I", zlib.crc32(kind + value) & 0xffffffff)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b"")
    (FIXTURES / "中文图片.png").write_bytes(png)
    with wave.open(str(FIXTURES / "中文音频.wav"), "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        audio.writeframes(b"".join(struct.pack("<h", round(math.sin(index * math.tau * 440 / 16000) * 7000)) for index in range(32000)))
    command(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-f", "lavfi", "-i",
             "testsrc2=size=960x540:rate=24", "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=16000",
             "-t", "8", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-c:a", "aac", str(FIXTURES / "中文视频.mp4")])
    REPORT["fixtures"] = [{"filename": path.name, "bytes": path.stat().st_size,
                            "sha256": hashlib.sha256(path.read_bytes()).hexdigest()} for path in sorted(FIXTURES.iterdir())]


def new_job(client):
    headers, raw = client.get("new_job", PREFIX + "/")
    assert headers.get("cache-control") == "private, no-store"
    assert "set-cookie" not in headers
    match = re.search(rb'name="job_id"[^>]*value="(\d+)"', raw)
    assert match, "Real ConvertX page did not supply its job ID"
    return int(match[1])


def upload(client, job_id, fixture):
    boundary = "ToolboxIntegration" + uuid.uuid4().hex
    filename = fixture.stem + "-" + RUN_ID + fixture.suffix
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"job_id\"\r\n\r\n{job_id}\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
            "Content-Type: application/octet-stream\r\n\r\n").encode() + fixture.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    return client.json("upload", "POST", PREFIX + "/upload", raw=body,
                       headers={"Content-Type": "multipart/form-data; boundary=" + boundary})["files"][0]["id"]


def start_job(client, job_id, target, engine):
    form = urlencode({"job_id": str(job_id), "convert_to": target + "," + engine,
                      "preset": "small", "resolution": "480", "quality": "75"}).encode()
    result = client.json("start_conversion", "POST", PREFIX + "/convert", raw=form,
                         headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"}, expected=202)
    assert result["job_id"] == job_id and result["location"] == PREFIX + "/results/" + str(job_id)


def status(client, job_id):
    return client.json("job_status", "GET", PREFIX + "/api/jobs/" + str(job_id))


def wait_job(client, job_id):
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        result = status(client, job_id)
        if result["status"] in {"completed", "failed", "partial", "cancelled", "interrupted"}:
            assert result["status"] == "completed", result
            assert all(item["status"] == "completed" for item in result["files"]), result
            return result
        time.sleep(0.15)
    raise AssertionError("Real conversion did not finish within its bounded timeout")


def save(client, job_id, file_id, **kwargs):
    return client.json("save_to_drive", "POST", "/api/toolbox/convert/save",
                       data={"job_id": job_id, "file_id": file_id}, **kwargs)


def drive_download(client, saved, reference, **kwargs):
    path = "/api/drive/download?" + urlencode({"scope": "personal", "path": saved["rel_path"]})
    _, downloaded = client.get("drive_download", path, **kwargs)
    assert hashlib.sha256(downloaded).digest() == hashlib.sha256(reference).digest()
    assert saved["size"] == len(reference)
    return path


def conversion(client, filename, target, engine):
    job_id = new_job(client)
    file_id = upload(client, job_id, FIXTURES / filename)
    start_job(client, job_id, target, engine)
    wait_job(client, job_id)
    meta_path = f"{PREFIX}/api/jobs/{job_id}/files/{file_id}"
    metadata = client.json("result_metadata", "GET", meta_path)
    assert metadata["job_id"] == job_id and metadata["file_id"] == file_id
    assert "path" not in metadata and metadata["size"] > 0
    headers, data = client.get("worker_result_download", meta_path + "/download")
    assert len(data) == metadata["size"] and "filename*=UTF-8''" in headers["content-disposition"]
    assert quote(metadata["filename"], safe="") in headers["content-disposition"]
    destination = OUT / metadata["filename"]
    with destination.open("xb") as stream:
        stream.write(data)
    if target == "pdf":
        assert data.startswith(b"%PDF-")
        extracted = command([FIXTURE_PYTHON, "-c", "import pymupdf,sys; d=pymupdf.open(sys.argv[1]); print(''.join(p.get_text() for p in d))", str(destination)]).decode()
        assert "中文" in extracted and "文档" in extracted
    elif target == "webp":
        assert data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    elif target == "flac":
        assert data.startswith(b"fLaC")
    elif target == "docx":
        with zipfile.ZipFile(destination) as archive:
            assert "中文" in archive.read("word/document.xml").decode()
    elif target == "mp4":
        probe = json.loads(command(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(destination)]))
        assert float(probe["format"]["duration"]) > 7.5
        video = next(item for item in probe["streams"] if item["codec_type"] == "video")
        assert video["height"] <= 480 and video["width"] <= 854
    saved = save(client, job_id, file_id)
    assert saved["ok"] and saved["filename"] == metadata["filename"]
    drive_path = drive_download(client, saved, data)
    record = {"owner": client.user["storage_dir"], "input": filename, "target": target, "engine": engine,
              "job_id": job_id, "file_id": file_id, "bytes": len(data), "filename": metadata["filename"],
              "sha256": hashlib.sha256(data).hexdigest(), "saved": saved}
    REPORT["conversions"].append(record)
    print(json.dumps({"conversion": filename, "target": target, "owner": client.user["storage_dir"], "saved": saved["filename"]}, ensure_ascii=False), flush=True)
    return record, data, drive_path


class Assets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attributes):
        attributes = dict(attributes)
        if tag == "script" and attributes.get("src"):
            self.urls.append(attributes["src"])


def check_it(client):
    headers, raw = client.get("it_canonical", "/toolbox/data?entry=integration", expected=307)
    assert headers["location"] == "/toolbox/data/?entry=integration"
    _, raw = client.get("it_root", "/toolbox/data/")
    assert b'<base href="/toolbox/data/">' in raw
    parser = Assets()
    parser.feed(raw.decode())
    candidates = [urlsplit(urljoin(BASE + "/toolbox/data/", source)).path for source in parser.urls if "/assets/" in source]
    assert candidates and all(path.startswith("/toolbox/data/") for path in candidates)
    selected = candidates[0]
    _, original = client.get("it_javascript", selected, headers={"Accept-Encoding": "identity"})
    encoded_headers, encoded = client.get("it_gzip", selected, headers={"Accept-Encoding": "gzip"})
    assert encoded_headers.get("content-encoding") == "gzip"
    assert gzip.decompress(encoded) == original
    range_headers, partial = client.get("it_range", selected, headers={"Accept-Encoding": "gzip", "Range": "bytes=0-127"}, expected=206)
    assert "content-encoding" not in range_headers and partial == original[:128]
    assert range_headers["content-range"] == f"bytes 0-127/{len(original)}"
    client.get("it_missing_static", "/toolbox/data/assets/missing-integration.js", expected=404)
    _, page = client.get("it_deep_link", "/toolbox/data/json-editor")
    assert b'<base href="/toolbox/data/">' in page
    health = client.json("toolbox_apps_health", "GET", "/api/toolbox/apps")
    assert health == {"convert": {"available": True}, "data": {"available": True}}, health
    REPORT["it_tools"] = {"javascript": selected, "bytes": len(original), "gzip_bytes": len(encoded),
                           "gzip_bytes_match": True, "range": "bytes 0-127", "health": health}


def concurrency(admin, friend):
    owners = [admin, friend]
    jobs = [(client, new_job(client)) for client in owners]
    for client, job_id in jobs:
        upload(client, job_id, FIXTURES / "中文视频.mp4")
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda item: start_job(item[0], item[1], "mp4", "ffmpeg"), jobs))
    snapshots = []
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        states = [status(client, job_id)["status"] for client, job_id in jobs]
        snapshots.append(states)
        assert not any(state in {"failed", "partial", "cancelled", "interrupted"} for state in states), states
        if states == ["completed", "completed"]:
            break
        time.sleep(0.05)
    else:
        raise AssertionError("Concurrent jobs did not complete")
    assert ["in progress", "in progress"] in snapshots, snapshots
    REPORT["concurrency"] = {"jobs": [job_id for _, job_id in jobs], "owners": [client.user["storage_dir"] for client in owners],
                             "overlap_observed": True, "snapshots": snapshots}


def run():
    bootstrap_friend()
    for path in ("/toolbox/convert", "/toolbox/convert/", "/toolbox/convert/healthcheck", "/toolbox/data/", "/api/toolbox/apps"):
        request("anonymous_denied", "GET", path, expected=401,
                headers={"x-open-service-user-id": "1", "x-open-service-storage-dir": "admin_qq.com"})
    request("anonymous_save_denied", "POST", "/api/toolbox/convert/save", data={"job_id": 1, "file_id": 1}, expected=401)
    admin = Client("admin@qq.com", "admin_qq.com")
    friend = Client("fixture-friend@qq.com", "fixture_friend_qq.com")
    check_it(admin)
    if os.environ.get("TOOLBOX_TEST_IT_ONLY") == "1":
        REPORT["scope"] = "it-tools-through-core"
        return
    fixtures()
    if os.environ.get("TOOLBOX_TEST_DOCUMENT_ONLY") == "1":
        REPORT["scope"] = "documents-through-core-and-drive"
        conversion(admin, "中文文档.docx", "pdf", "libreoffice")
        conversion(admin, "中文文档.md", "docx", "pandoc")
        return
    skip_documents = os.environ.get("TOOLBOX_TEST_SKIP_DOCUMENTS") == "1"
    REPORT["scope"] = "non-document-integration" if skip_documents else "full-integration"
    if skip_documents:
        document, document_data, admin_drive_path = conversion(admin, "中文音频.wav", "flac", "ffmpeg")
    else:
        document, document_data, admin_drive_path = conversion(admin, "中文文档.docx", "pdf", "libreoffice")
    picture, _, _ = conversion(friend, "中文图片.png", "webp", "imagemagick")
    if not skip_documents:
        conversion(admin, "中文音频.wav", "flac", "ffmpeg")
    conversion(admin, "中文视频.mp4", "mp4", "ffmpeg")
    again = save(admin, document["job_id"], document["file_id"])
    expected_duplicate = str(Path(document["filename"]).with_stem(Path(document["filename"]).stem + "(1)"))
    assert again["filename"] == expected_duplicate, again
    drive_download(admin, again, document_data)
    REPORT["duplicate_save"] = again
    forged = {"x-open-service-user-id": str(admin.user["id"]), "x-open-service-storage-dir": "admin_qq.com",
              "X-Auth-Email": "admin@qq.com", "X-Auth-Role": "admin", "X-Auth-Storage-Dir": "admin_qq.com", "X-Auth-Quota-GB": "700"}
    for suffix in (f"/api/jobs/{document['job_id']}", f"/results/{document['job_id']}",
                   f"/api/jobs/{document['job_id']}/files/{document['file_id']}",
                   f"/api/jobs/{document['job_id']}/files/{document['file_id']}/download"):
        friend.get("cross_user_worker_denied", PREFIX + suffix, headers=forged, expected=404)
    save(friend, document["job_id"], document["file_id"], headers=forged, expected=404)
    friend.get("cross_user_drive_denied", admin_drive_path, headers=forged, expected=404)
    save(admin, document["job_id"], document["file_id"], headers={"Origin": "https://outside.invalid"}, expected=403)
    REPORT["privacy"] = {"cross_user_result_and_save_denied": True, "forged_identity_ignored": True,
                         "drive_cross_user_denied": True, "cross_origin_save_denied": True}
    concurrency(admin, friend)
    with sqlite3.connect(DATABASE, timeout=20) as database:
        original = database.execute("SELECT enabled FROM managed_services WHERE service_id='drive'").fetchone()[0]
        database.execute("UPDATE managed_services SET enabled=0 WHERE service_id='drive'")
    try:
        save(friend, picture["job_id"], picture["file_id"], expected=403)
    finally:
        with sqlite3.connect(DATABASE, timeout=20) as database:
            database.execute("UPDATE managed_services SET enabled=? WHERE service_id='drive'", (original,))
    usage = friend.json("drive_usage", "GET", "/api/drive/files?scope=personal")
    reserved = 1024 ** 3 - int(usage["used_bytes"]) - 1
    assert reserved > 0
    reservation = friend.json("real_quota_reservation", "POST", "/api/drive/upload/init", data={
        "filename": "配额预留.bin", "scope": "personal", "target_dir": "downloads",
        "total_size": reserved, "file_sha256": "a" * 64})
    assert reservation["upload_id"]
    quota = save(friend, picture["job_id"], picture["file_id"], expected=413)
    assert "空间不足" in quota["error"], quota
    assert not list((STORAGE / "jobs_tmp").iterdir()), "Failed save leaked staged task data"
    REPORT["drive_policies"] = {"disabled_friend_save": 403, "quota_save": 413,
                                "reserved_bytes": reserved, "reservation_writes_large_file": False,
                                "staging_cleaned": True}


try:
    run()
    REPORT["ok"] = True
except BaseException as error:
    REPORT["error"] = type(error).__name__ + ": " + str(error)
    traceback.print_exc()
finally:
    for client in CLIENTS:
        try:
            client.call("logout", "POST", "/api/auth/logout")
        except BaseException as error:
            REPORT["logout_error"] = str(error)
            REPORT["ok"] = False
    with (OUT / "integration-report.json").open("x", encoding="utf-8") as stream:
        json.dump(REPORT, stream, ensure_ascii=False, indent=2)
    print(json.dumps({"ok": REPORT["ok"], "error": REPORT.get("error"), "checks": len(CHECKS),
                      "scope": REPORT.get("scope"), "conversions": len(REPORT["conversions"]),
                      "report": str(OUT / "integration-report.json")}, ensure_ascii=False), flush=True)
raise SystemExit(0 if REPORT["ok"] else 1)
