"""Verify real download progress and cancellation in an isolated Docker project."""
import hashlib
import http.client
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import shutil
import signal
import subprocess
import threading
import time
from urllib.parse import urlencode, urlsplit
import uuid

from test_watch_resilience import free_port, isolated_source_address


TERMINAL = {"completed", "error", "cancelled"}
MEDIA_PROGRAMS = {"yt-dlp", "ffprobe", "ffmpeg"}


def process_table():
    records = {}
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            # comm can contain spaces or parentheses; the last ')' closes it.
            fields = (entry / "stat").read_text().rsplit(")", 1)[1].split()
            arguments = (entry / "cmdline").read_bytes().split(b"\0")
            records[int(entry.name)] = {
                "state": fields[0], "parent": int(fields[1]), "group": int(fields[2]),
                "arguments": [argument.decode(errors="replace") for argument in arguments if argument],
            }
        except (OSError, ValueError, IndexError):
            continue
    return records


def descendants(records, root):
    found = {root}
    while True:
        added = {pid for pid, record in records.items() if record["parent"] in found} - found
        if not added:
            return found - {root}
        found.update(added)


def media_process(record):
    return any(Path(argument).name in MEDIA_PROGRAMS or argument == "yt_dlp"
               for argument in record["arguments"][:3])


def main():
    assert Path("/.dockerenv").exists(), "Run only in the isolated Docker test environment"
    project = Path(__file__).resolve().parents[1]
    assert project.resolve() == project and not (project / ".env").exists()
    source_address = isolated_source_address()
    output = project / "target" / ("download-progress-" + uuid.uuid4().hex)
    assert output.parent.resolve() == project / "target"
    output.mkdir()
    fixtures = output / "fixtures"
    fixtures.mkdir()
    core_port, drive_port = free_port(), free_port()
    while core_port == drive_port:
        drive_port = free_port()
    environment = dict(os.environ, CORE_INTERNAL_PORT=str(core_port), DRIVE_INTERNAL_PORT=str(drive_port),
                       DRIVE_INTERNAL_URL=f"http://127.0.0.1:{drive_port}", CORE_DATA_DIR=str(output / "core"),
                       DRIVE_DATA_DIR=str(output / "drive"), STORAGE_ROOT_PATH=str(output / "storage"),
                       WEB_DIST_DIR=str(project / "gateway/web/dist"), PUBLIC_BASE_URL=f"http://127.0.0.1:{core_port}",
                       ADMIN_EMAIL="download-admin@example.test", ADMIN_INITIAL_PASSWORD="fixture-admin-password",
                       SMTP_USERNAME="", SMTP_AUTH_CODE="")
    binaries = Path(environment.get("WATCH_TEST_BIN_DIR", str(Path(environment["CARGO_TARGET_DIR"]) / "debug")))
    assert binaries.resolve().is_relative_to(project), "Fixture binaries must stay inside the project"
    downloader = shutil.which("yt-dlp")
    assert downloader, "This regression requires the real production yt-dlp runtime"
    version = subprocess.run([downloader, "--version"], cwd=project,
                             env={**environment, "PYTHONDONTWRITEBYTECODE": "1"},
                             check=True, capture_output=True, text=True, timeout=15).stdout.strip()
    checks, processes, logs, observations = [], [], [], []
    source_server = None
    stopping = threading.Event()
    source_events = []
    cancellation_times = {}
    source_started = time.monotonic()
    events_lock = threading.Lock()
    core_process = None

    def request(method, path, data=None, cookie=None, expected=(200,), locale="en"):
        headers = {"Accept-Language": locale}
        if cookie:
            headers["Cookie"] = cookie + "; os_locale=" + locale
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data).encode()
        connection = http.client.HTTPConnection("127.0.0.1", core_port, timeout=15)
        try:
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            payload = response.read()
            assert response.status in expected, (method, path, response.status, payload[:400])
            checks.append({"method": method, "path": path, "status": response.status})
            return {key.lower(): value for key, value in response.getheaders()}, payload
        finally:
            connection.close()

    def api(method, path, data=None, cookie=None, expected=(200,), locale="en"):
        return json.loads(request(method, path, data, cookie, expected, locale)[1])

    def login(email, password):
        headers, body = request("POST", "/api/auth/login", {"email": email, "password": password})
        jar = SimpleCookie()
        jar.load(headers["set-cookie"])
        return "os_session=" + jar["os_session"].value, json.loads(body)["user"]

    def task_list(cookie):
        return api("GET", "/api/downloader/tasks", cookie=cookie)

    def busy_count(expected):
        snapshot = api("GET", "/internal/runtime/busy")
        assert snapshot == {"active_downloads": expected, "applio_start_pending": False}, snapshot

    def get_task(task, cookie):
        return next(item for item in task_list(cookie) if item["id"] == task["id"])

    def validate(task):
        assert task["phase"] in {"queued", "resolving", "downloading", "processing", "saving", *TERMINAL, "cancelling"}, task
        downloaded = task["downloaded_bytes"]
        assert isinstance(downloaded, int) and downloaded >= 0
        total = task["total_bytes"]
        percent = task["progress_percent"]
        if total is None and task["phase"] == "downloading":
            assert percent is None, "Unknown total must not invent a percentage"
        if total is not None:
            assert isinstance(total, int) and total > 0
        if percent is not None:
            assert isinstance(percent, (int, float)) and math.isfinite(percent) and 0 <= percent <= 100
        for key in ("speed_bytes_per_sec", "eta_seconds"):
            value = task[key]
            assert value is None or isinstance(value, (int, float)) and math.isfinite(value) and value >= 0
        assert isinstance(task["cancellable"], bool)
        if task["status"] in TERMINAL or task["phase"] == "saving":
            assert not task["cancellable"]
        if task["status"] == "cancelled":
            assert task["phase"] == "cancelled" and task["output_file"] is None
        return task

    def sample(task, cookie, label):
        current = get_task(task, cookie)
        observations.append({"label": label, **{key: current.get(key) for key in (
            "status", "phase", "progress_percent", "downloaded_bytes", "total_bytes",
            "speed_bytes_per_sec", "eta_seconds", "cancellable")}})
        return validate(current)

    def wait_task(task, cookie, label, predicate, timeout=40):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            current = sample(task, cookie, label)
            if predicate(current):
                return current
            assert current["status"] not in TERMINAL, (label, current.get("progress_msg"), current["status"])
            time.sleep(0.12)
        raise AssertionError(f"Timed out waiting for {label}")

    def create(cookie, route):
        task = api("POST", "/api/downloader/tasks", {"url": origin + route, "format_mode": "audio_original"}, cookie)
        return validate(task)

    def cancel(task, cookie):
        response = api("DELETE", "/api/downloader/tasks/" + task["id"], cookie=cookie)
        assert response["status"] in {"cancelling", "cancelled"}, response
        finished = wait_task(task, cookie, "cancelled", lambda value: value["status"] == "cancelled", timeout=10)
        assert not finished["cancellable"] and finished["output_file"] is None
        return finished

    def quiet():
        until = time.monotonic() + 5
        while time.monotonic() < until:
            records = process_table()
            alive = [pid for pid in descendants(records, core_process.pid) if media_process(records[pid])]
            staging = list((output / "storage/jobs_tmp").iterdir()) if (output / "storage/jobs_tmp").exists() else []
            if not alive and not staging:
                busy_count(0)
                return
            time.sleep(0.05)
        raise AssertionError("Media processes or task staging directories remain after terminal states")

    def groups_for(route):
        records = process_table()
        return {records[pid]["group"] for pid in descendants(records, core_process.pid)
                if records[pid]["state"] != "Z" and media_process(records[pid])
                and any(route in argument for argument in records[pid]["arguments"])}

    def assert_groups_gone(groups):
        assert groups, "Cancellation must exercise a real downloader process"
        until = time.monotonic() + 5
        while time.monotonic() < until:
            if not any(record["group"] in groups for record in process_table().values()):
                return
            time.sleep(0.05)
        raise AssertionError("A cancelled media process group still has a running member")

    def probe(path):
        result = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_packets",
                                 "-show_entries", "stream=codec_name,bit_rate:packet=data_hash", "-show_data_hash", "sha256",
                                 "-of", "json", str(path)], cwd=output, env=environment,
                                check=True, capture_output=True, text=True, timeout=15)
        value = json.loads(result.stdout)
        hashes = [packet["data_hash"] for packet in value["packets"]]
        assert hashes
        return value["streams"][0], hashlib.sha256("\n".join(hashes).encode()).hexdigest()

    try:
        for name in ("open-service-drive", "open-service-core"):
            log = (output / (name + ".log")).open("wb")
            logs.append(log)
            process = subprocess.Popen([str(binaries / name)], cwd=project, env=environment,
                                       stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            processes.append(process)
            if name == "open-service-core":
                core_process = process
        for _ in range(200):
            assert all(process.poll() is None for process in processes), "A fixture service exited"
            try:
                api("GET", "/api/health")
                break
            except (OSError, AssertionError):
                time.sleep(0.1)
        else:
            raise AssertionError("The isolated Core did not become healthy")
        busy_count(0)
        admin, _ = login(environment["ADMIN_EMAIL"], environment["ADMIN_INITIAL_PASSWORD"])
        users = {}
        for label in ("owner", "other"):
            email = f"download-{label}@example.test"
            invitation = api("POST", "/api/admin/users/invite", {"email": email, "quota_gb": 1}, admin)
            assert not invitation["email_sent"]
            cookie, profile = login(email, "123456")
            api("POST", "/api/auth/initial-password", {"new_password": "fixture-friend-password"}, cookie)
            users[label] = (cookie, profile)
        owner, _ = users["owner"]
        other, _ = users["other"]
        source = fixtures / "source.mp3"
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-n", "-f", "lavfi", "-i",
                        "sine=frequency=440:duration=48", "-c:a", "libmp3lame", "-b:a", "128k", str(source)],
                       cwd=output, env=environment, check=True, timeout=15)
        payload = source.read_bytes()
        assert len(payload) > 512 * 1024

        class SourceHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def source_response(self, body=True):
                route = urlsplit(self.path).path
                if route == "/audio.html":
                    value = b'<!doctype html><title>Progress fixture</title><audio controls src="/slow.mp3" type="audio/mpeg"></audio>'
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(value)))
                    self.end_headers()
                    if body:
                        self.wfile.write(value)
                    return
                if route not in {"/slow.mp3", "/unknown.mp3", "/hold-a.mp3", "/hold-b.mp3", "/fast.mp3"}:
                    self.send_error(404)
                    return
                unknown = route == "/unknown.mp3"
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                if not unknown:
                    self.send_header("Content-Length", str(len(payload)))
                else:
                    self.send_header("Connection", "close")
                    self.close_connection = True
                self.end_headers()
                if not body:
                    return
                sent, disconnected = 0, False
                try:
                    for offset in range(0, len(payload), 8192):
                        if stopping.is_set():
                            break
                        block = payload[offset:offset + 8192]
                        self.wfile.write(block)
                        self.wfile.flush()
                        sent += len(block)
                        delay = 0 if route == "/fast.mp3" else 0.16 if route.startswith("/hold-") else 0.055
                        if delay:
                            stopping.wait(delay)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    disconnected = True
                finally:
                    with events_lock:
                        source_events.append({"route": route, "bytes_sent": sent, "disconnected": disconnected,
                                              "finished_sec": time.monotonic() - source_started})

            def do_HEAD(self):
                self.source_response(False)

            def do_GET(self):
                self.source_response()

            def log_message(self, *_):
                pass

        source_server = ThreadingHTTPServer((source_address, 0), SourceHandler)
        source_server.daemon_threads = True
        threading.Thread(target=source_server.serve_forever, daemon=True).start()
        origin = f"http://{source_address}:{source_server.server_port}"

        # The HTML source cannot succeed through Core's direct-file fallback.
        complete = create(owner, "/audio.html")
        intermediate = wait_task(complete, owner, "known-progress", lambda task:
                                 task["phase"] == "downloading" and task["downloaded_bytes"] > 0
                                 and task["progress_percent"] is not None and 0 < task["progress_percent"] < 100
                                 and task["speed_bytes_per_sec"] is not None and task["speed_bytes_per_sec"] > 0
                                 and task["eta_seconds"] is not None)
        later = wait_task(complete, owner, "increasing-progress", lambda task:
                          task["phase"] == "downloading" and task["downloaded_bytes"] > intermediate["downloaded_bytes"])
        assert later["total_bytes"] == len(payload)
        finished = wait_task(complete, owner, "completed", lambda task: task["status"] == "completed")
        assert finished["phase"] == "completed" and finished["output_file"]
        request("DELETE", "/api/downloader/tasks/" + complete["id"], cookie=owner, expected=(409,))
        downloaded = request("GET", "/api/drive/download?" + urlencode({"scope": "personal", "path": finished["output_file"]}), cookie=owner)[1]
        saved = fixtures / "saved.mp3"
        saved.write_bytes(downloaded)
        original_stream, original_packets = probe(source)
        saved_stream, saved_packets = probe(saved)
        assert original_stream["codec_name"] == saved_stream["codec_name"] == "mp3" and original_packets == saved_packets
        quiet()
        before_files = sorted(path.relative_to(output / "storage/users").as_posix()
                              for path in (output / "storage/users").rglob("*") if path.is_file())

        unknown = create(owner, "/unknown.mp3")
        unknown_progress = wait_task(unknown, owner, "unknown-progress", lambda task:
                                    task["phase"] == "downloading" and task["downloaded_bytes"] > 0)
        assert unknown_progress["total_bytes"] is None and unknown_progress["progress_percent"] is None
        request("DELETE", "/api/downloader/tasks/" + unknown["id"], expected=(401,))
        request("DELETE", "/api/downloader/tasks/" + unknown["id"], cookie=other, expected=(404,))
        assert unknown["id"] not in {task["id"] for task in task_list(other)}
        unknown_groups = groups_for("/unknown.mp3")
        cancellation_times["/unknown.mp3"] = time.monotonic() - source_started
        cancel(unknown, owner)
        assert_groups_gone(unknown_groups)
        repeated = api("DELETE", "/api/downloader/tasks/" + unknown["id"], cookie=owner)
        assert repeated["status"] == "cancelled"
        zh = next(task for task in api("GET", "/api/downloader/tasks", cookie=owner, locale="zh-CN") if task["id"] == unknown["id"])
        en = get_task(unknown, owner)
        assert zh["progress_code"] == en["progress_code"] and zh["progress_msg"] != en["progress_msg"]
        quiet()
        after_files = sorted(path.relative_to(output / "storage/users").as_posix()
                             for path in (output / "storage/users").rglob("*") if path.is_file())
        assert before_files == after_files, "Cancellation must not publish an output file"

        first, second = create(owner, "/hold-a.mp3"), create(other, "/hold-b.mp3")
        wait_task(first, owner, "slot-one", lambda task: task["phase"] == "downloading" and task["downloaded_bytes"] > 0)
        wait_task(second, other, "slot-two", lambda task: task["phase"] == "downloading" and task["downloaded_bytes"] > 0)
        existing_jobs = {path.name for path in (output / "storage/jobs_tmp").iterdir()}
        assert len(existing_jobs) == 2
        queued = create(owner, "/fast.mp3")
        assert queued["status"] == "queued" and queued["phase"] == "queued"
        busy_count(3)
        cancel(queued, owner)
        busy_count(2)
        assert {path.name for path in (output / "storage/jobs_tmp").iterdir()} == existing_jobs
        assert get_task(first, owner)["status"] == get_task(second, other)["status"] == "running"
        first_groups, second_groups = groups_for("/hold-a.mp3"), groups_for("/hold-b.mp3")
        cancellation_times["/hold-a.mp3"] = time.monotonic() - source_started
        cancel(first, owner)
        assert_groups_gone(first_groups)
        replacement = create(owner, "/fast.mp3")
        wait_task(replacement, owner, "released-slot-completes", lambda task: task["status"] == "completed")
        # Administrative cancellation applies only to the requested task.
        cancellation_times["/hold-b.mp3"] = time.monotonic() - source_started
        cancel(second, admin)
        assert_groups_gone(second_groups)
        assert get_task(replacement, owner)["status"] == "completed"
        quiet()
        for cancelled in (unknown, first, second, queued):
            value = get_task(cancelled, admin)
            assert value["status"] == "cancelled" and value["output_file"] is None
        request("DELETE", "/api/downloader/tasks/dl_missing", cookie=owner, expected=(404,))
        with events_lock:
            disconnected = any(event["disconnected"] and event["bytes_sent"] < len(payload)
                               and event["route"] in cancellation_times
                               and event["finished_sec"] >= cancellation_times[event["route"]] for event in source_events)
        assert disconnected, "Real cancellation must interrupt an active source response"
        report = {"ok": True, "http_checks": len(checks), "checks": checks, "real_ytdlp_version": version,
                  "html_extraction": True, "source_audio_packet_hash": original_packets,
                  "saved_audio_packet_hash": saved_packets, "source_bytes": len(payload),
                  "source_responses": source_events, "samples": observations,
                  "cancelled_without_outputs": 4, "process_groups_reaped": True,
                  "staging_empty": True, "released_slot_completed": True}
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({"ok": True, "http_checks": len(checks), "progress_samples": len(observations),
                          "cancelled": 4, "report": str(output / "report.json")}))
    except Exception as error:
        failure = {"ok": False, "error": f"{type(error).__name__}: {error}",
                   "checks": checks, "samples": observations, "source_responses": source_events}
        (output / "failure.json").write_text(json.dumps(failure, ensure_ascii=False, indent=2), encoding="utf-8")
        raise
    finally:
        stopping.set()
        for process in reversed(processes):
            if process.poll() is None:
                # Descendants have their own groups; stop only this fixture's
                # currently owned media groups before terminating Core itself.
                if process is core_process:
                    records = process_table()
                    for pid in descendants(records, process.pid):
                        record = records[pid]
                        if record["state"] != "Z" and media_process(record) and record["group"] not in {os.getpgrp(), process.pid}:
                            try:
                                os.killpg(record["group"], signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        if source_server is not None:
            source_server.shutdown()
            source_server.server_close()
        for log in logs:
            log.close()


if __name__ == "__main__":
    main()
