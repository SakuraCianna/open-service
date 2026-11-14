"""Exercise real Core/Drive room controls, subtitles and source-audio downloads."""
import base64
import fcntl
import hashlib
import http.client
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import shutil
import socket
import struct
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit
import uuid


def free_port():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        return server.getsockname()[1]


def isolated_source_address():
    # Keep the production public-IP filter active. This address exists only on
    # the loopback interface of this --network none test container.
    routes = Path("/proc/net/route").read_text().splitlines()[1:]
    assert not any(line.split()[1] == "00000000" for line in routes), "The fixture must have no default route"
    address = "11.0.0.1"
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as control:
        for operation, value in ((0x8916, address), (0x891c, "255.255.255.255")):
            request = struct.pack("16sH2s4s16s", b"lo:watch", socket.AF_INET, b"\0\0", socket.inet_aton(value), b"")
            try:
                fcntl.ioctl(control, operation, request)
            except PermissionError as error:
                raise RuntimeError("Run this isolated fixture with --network none --cap-add NET_ADMIN") from error
    return address


class RoomSocket:
    def __init__(self, port, code, cookie):
        self.socket = socket.create_connection(("127.0.0.1", port), timeout=5)
        self.buffer = b""
        key = base64.b64encode(os.urandom(16)).decode()
        request = (f"GET /api/watch/ws/{code} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                   f"Origin: http://127.0.0.1:{port}\r\nCookie: {cookie}\r\n"
                   "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                   f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
        self.socket.sendall(request.encode())
        while b"\r\n\r\n" not in self.buffer:
            self.buffer += self.socket.recv(4096)
            assert len(self.buffer) < 65536, "Unexpected WebSocket handshake"
        headers, self.buffer = self.buffer.split(b"\r\n\r\n", 1)
        assert headers.split(b" ", 2)[1] == b"101", headers[:200]
        expected = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        fields = dict((name.lower(), value.strip()) for line in headers.split(b"\r\n")[1:]
                      for name, value in [line.split(b":", 1)])
        assert fields[b"sec-websocket-accept"] == expected, "Invalid WebSocket accept"

    def exact(self, size):
        while len(self.buffer) < size:
            chunk = self.socket.recv(max(4096, size - len(self.buffer)))
            if not chunk:
                raise EOFError("WebSocket closed")
            self.buffer += chunk
        result, self.buffer = self.buffer[:size], self.buffer[size:]
        return result

    def frame(self, opcode, payload):
        mask = os.urandom(4)
        length = len(payload)
        header = bytes([0x80 | opcode, 0x80 | (length if length < 126 else 126 if length < 65536 else 127)])
        if length >= 126:
            header += struct.pack("!H" if length < 65536 else "!Q", length)
        self.socket.sendall(header + mask + bytes(value ^ mask[index % 4] for index, value in enumerate(payload)))

    def send(self, action, at=0, rate=1, **extra):
        self.frame(1, json.dumps({"action": action, "current_time_sec": at, "playback_rate": rate, **extra}).encode())

    def receive(self, predicate, timeout=5):
        until = time.monotonic() + timeout
        fragments = b""
        while time.monotonic() < until:
            self.socket.settimeout(max(0.05, until - time.monotonic()))
            first, second = self.exact(2)
            length = second & 127
            if length == 126:
                length = struct.unpack("!H", self.exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self.exact(8))[0]
            assert length <= 1024 * 1024
            mask = self.exact(4) if second & 128 else None
            payload = self.exact(length)
            if mask:
                payload = bytes(value ^ mask[index % 4] for index, value in enumerate(payload))
            opcode = first & 15
            if opcode == 9:
                self.frame(10, payload)
                continue
            if opcode == 8:
                raise EOFError("WebSocket closed")
            if opcode not in (0, 1):
                continue
            fragments += payload
            if not first & 128:
                continue
            result = json.loads(fragments)
            fragments = b""
            if predicate(result):
                return result
        raise AssertionError("Expected room event was not received")

    def close(self):
        try:
            self.frame(8, b"")
        except OSError:
            pass
        self.socket.close()


def main():
    assert Path("/.dockerenv").exists(), "Use the Docker test environment"
    project = Path(__file__).resolve().parents[1]
    assert not (project / ".env").exists(), "A real environment must never be mounted"
    source_address = isolated_source_address()
    output = project / "target" / ("watch-integration-" + uuid.uuid4().hex)
    assert output.parent.resolve() == project / "target"
    output.mkdir()
    fixtures = output / "fixtures"
    fixtures.mkdir()
    core_port, drive_port = free_port(), free_port()
    while drive_port == core_port:
        drive_port = free_port()
    environment = dict(os.environ, CORE_INTERNAL_PORT=str(core_port), DRIVE_INTERNAL_PORT=str(drive_port),
                       DRIVE_INTERNAL_URL=f"http://127.0.0.1:{drive_port}", CORE_DATA_DIR=str(output / "core"),
                       DRIVE_DATA_DIR=str(output / "drive"), STORAGE_ROOT_PATH=str(output / "storage"),
                       WEB_DIST_DIR=str(project / "gateway/web/dist"), PUBLIC_BASE_URL=f"http://127.0.0.1:{core_port}",
                       ADMIN_EMAIL="watch-admin@example.test", ADMIN_INITIAL_PASSWORD="fixture-admin-password",
                       SMTP_USERNAME="", SMTP_AUTH_CODE="")
    binaries = Path(environment.get("WATCH_TEST_BIN_DIR", str(Path(environment["CARGO_TARGET_DIR"]) / "debug")))
    assert binaries.resolve().is_relative_to(project), "Fixture binaries must stay in the isolated project"
    checks, processes, logs, sockets = [], [], [], []
    audio_reports = []
    source_server = None
    ytdlp = shutil.which("yt-dlp")
    require_ytdlp = os.environ.get("WATCH_TEST_REQUIRE_YTDLP") == "1"
    if require_ytdlp:
        assert ytdlp, "The webpage extraction regression requires the production yt-dlp runtime"
        ytdlp_version = subprocess.run([ytdlp, "--version"], cwd=project,
                                      env={**environment, "PYTHONDONTWRITEBYTECODE": "1"},
                                      check=True, capture_output=True, text=True, timeout=10).stdout.strip()
    else:
        ytdlp_version = None

    def request(method, path, data=None, cookie=None, expected=(200,), raw=None, headers=None):
        supplied = {"Accept-Language": "en", **(headers or {})}
        if cookie:
            supplied["Cookie"] = cookie + "; os_locale=en"
        if data is not None:
            supplied["Content-Type"] = "application/json"
            raw = json.dumps(data).encode()
        connection = http.client.HTTPConnection("127.0.0.1", core_port, timeout=20)
        try:
            connection.request(method, path, body=raw, headers=supplied)
            response = connection.getresponse()
            body = response.read()
            assert response.status in expected, (method, path, response.status, body[:600])
            checks.append({"method": method, "path": path, "status": response.status})
            return {key.lower(): value for key, value in response.getheaders()}, body
        finally:
            connection.close()

    def api(method, path, data=None, cookie=None, expected=(200,)):
        return json.loads(request(method, path, data, cookie, expected)[1])

    def login(email, password):
        headers, body = request("POST", "/api/auth/login", {"email": email, "password": password})
        jar = SimpleCookie()
        jar.load(headers["set-cookie"])
        return "os_session=" + jar["os_session"].value, json.loads(body)["user"]

    def upload(cookie, path, content):
        parent, _, name = path.rpartition("/")
        session = api("POST", "/api/drive/upload/init", {"scope": "personal", "target_dir": parent,
                      "filename": name, "total_size": len(content), "file_sha256": hashlib.sha256(content).hexdigest()}, cookie)
        for index, offset in enumerate(range(0, len(content), session["chunk_size"])):
            request("PUT", f"/api/drive/upload/chunk/{session['upload_id']}/{index}", cookie=cookie,
                    raw=content[offset:offset + session["chunk_size"]], headers={"Content-Type": "application/octet-stream"})
        return api("POST", "/api/drive/upload/complete/" + session["upload_id"], cookie=cookie)

    def probe(file):
        result = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_packets",
                                 "-show_entries", "stream=codec_name,bit_rate:packet=data_hash",
                                 "-show_data_hash", "sha256", "-of", "json", str(file)],
                                cwd=output, env=environment, check=True, capture_output=True, text=True, timeout=20)
        value = json.loads(result.stdout)
        packets = [packet["data_hash"] for packet in value["packets"]]
        assert packets
        return value["streams"][0], hashlib.sha256("\n".join(packets).encode()).hexdigest()

    def room_socket(cookie, code):
        client = RoomSocket(core_port, code, cookie)
        sockets.append(client)
        initial = client.receive(lambda message: message.get("action") == "initial")
        assert initial["room"]["room_code"] == code
        return client

    try:
        for name in ("open-service-drive", "open-service-core"):
            log = (output / (name + ".log")).open("wb")
            logs.append(log)
            processes.append(subprocess.Popen([str(binaries / name)], cwd=project, env=environment,
                                              stdout=log, stderr=subprocess.STDOUT, start_new_session=True))
        for attempt in range(200):
            assert all(process.poll() is None for process in processes), "A fixture service exited"
            try:
                api("GET", "/api/health")
                break
            except (OSError, AssertionError):
                time.sleep(0.1)
        else:
            raise AssertionError("Fixture Core did not start")
        admin, _ = login(environment["ADMIN_EMAIL"], environment["ADMIN_INITIAL_PASSWORD"])
        users = {}
        for label in ("host", "guest", "outsider"):
            email = f"watch-{label}@example.test"
            invitation = api("POST", "/api/admin/users/invite", {"email": email, "quota_gb": 1}, admin)
            assert not invitation["email_sent"]
            cookie, profile = login(email, "123456")
            api("POST", "/api/auth/initial-password", {"new_password": "fixture-friend-password"}, cookie)
            users[label] = (cookie, profile)
        host, host_user = users["host"]
        guest, guest_user = users["guest"]
        outsider, _ = users["outsider"]
        for cookie in (host, guest):
            api("POST", "/api/drive/mkdir", {"scope": "personal", "path": "movies"}, cookie)
        api("POST", "/api/drive/mkdir", {"scope": "personal", "path": "other"}, host)
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-n", "-f", "lavfi", "-i",
                        "sine=frequency=440:duration=2", "-ac", "2", str(fixtures / "source.wav")],
                       cwd=output, env=environment, check=True, timeout=20)
        for extension, codec, bitrate in (("mp3", "libmp3lame", "128k"), ("m4a", "aac", "96k"), ("opus", "libopus", "64k")):
            subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-n", "-i", str(fixtures / "source.wav"),
                            "-c:a", codec, "-b:a", bitrate, str(fixtures / ("source." + extension))],
                           cwd=output, env=environment, check=True, timeout=20)
        video = b"fixture-video-not-opened-by-this-http-test"
        srt = "\ufeff1\r\n00:00:00,100 --> 00:00:01,800\r\n房主字幕 <b>测试</b>\r\n第二行\r\n"
        vtt = "WEBVTT\n\n00:00.100 --> 00:01.800\nHost caption\n"
        upload(host, "movies/movie.mp4", video)
        upload(guest, "movies/movie.mp4", video)
        for path, body in [("movies/movie.zh.srt", srt.encode()), ("movies/movie.en.vtt", vtt.encode()),
                           ("movies/notes.txt", b"not a subtitle"), ("other/secret.srt", b"private"),
                           ("movies/large.srt", b"x" * (2 * 1024 * 1024 + 1)), ("movies/invalid.vtt", b"not a VTT file"),
                           ("movies/bad-encoding.srt", b"\xff\xfe\x80")]:
            upload(host, path, body)
        upload(guest, "movies/movie.zh.srt", b"1\n00:00:00,100 --> 00:00:01,800\nGUEST CAPTION\n")
        host_root = output / "storage/users" / host_user["storage_dir"]
        (host_root / "movies/trap.srt").symlink_to(host_root / "other/secret.srt")
        room = api("POST", "/api/watch/rooms", {"title": "Fixture room", "video_source_type": "drive",
                   "video_scope": "personal", "video_path_or_url": "movies/movie.mp4"}, host)
        code = room["room_code"]
        base = "/api/watch/rooms/" + code
        assert room["host_only"] is False and room["media_revision"] == 1
        assert room["subtitle_path"] is None and room["subtitle_url"] is None
        token = parse_qs(urlsplit(room["invite_url"]).fragment)["invite"][0]
        for path in (base, base + "/subtitles", base + "/subtitle?revision=1"):
            request("GET", path, cookie=outsider, expected=(403,))
            request("GET", path, expected=(401,))
        for cookie, status in ((outsider, 403), (None, 401), (admin, 403)):
            request("GET", "/api/watch/ws/" + code, cookie=cookie, expected=(status,), headers={
                "Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
                "Sec-WebSocket-Key": base64.b64encode(os.urandom(16)).decode(),
                "Origin": f"http://127.0.0.1:{core_port}"})
        api("GET", base, cookie=admin, expected=(403,))
        api("POST", base + "/join", {"invite_token": token + "wrong"}, guest, expected=(403,))
        joined = api("POST", base + "/join", {"invite_token": token}, guest)
        assert not joined.get("invite_url")
        host_ws, guest_ws = room_socket(host, code), room_socket(guest, code)
        guest_ws.send("seek", at=4.5)
        event = host_ws.receive(lambda message: message.get("action") == "seek")
        assert event["room"]["current_time_sec"] == 4.5
        api("PATCH", base + "/settings", {"host_only": True}, host)
        host_ws.receive(lambda message: message.get("action") == "settings" and message["room"]["host_only"])
        api("PATCH", base + "/settings", {"host_only": False}, guest, expected=(403,))
        api("POST", base + "/video", {"video_source_type": "drive", "video_scope": "personal",
            "video_path_or_url": "movies/movie.mp4"}, guest, expected=(403,))
        api("PUT", base + "/subtitles", {"media_revision": 1, "path": "movies/movie.zh.srt"}, guest, expected=(403,))
        for action in ("play", "pause", "seek", "rate"):
            guest_ws.send(action, at=73, rate=2)
            rejection = guest_ws.receive(lambda message: message.get("type") == "room_error")
            assert rejection["code"] == "room.host_only"
            current = api("GET", base, cookie=host)
            assert current["current_time_sec"] == 4.5 and not current["is_playing"] and current["playback_rate"] == 1
        guest_ws.send("chat", text="Room chat still works")
        host_ws.receive(lambda message: message.get("action") == "chat" and message["room"]["recent_chats"][-1]["text"] == "Room chat still works")
        host_ws.send("seek", at=6)
        assert host_ws.receive(lambda message: message.get("action") == "seek")["room"]["current_time_sec"] == 6
        candidates = api("GET", base + "/subtitles", cookie=guest)
        assert candidates["media_revision"] == 1
        paths = {item["rel_path"] for item in candidates["items"]}
        assert {"movies/movie.zh.srt", "movies/movie.en.vtt"} <= paths
        assert "movies/trap.srt" not in paths and "movies/notes.txt" not in paths
        for invalid in ("../secret.srt", "/etc/secret.srt", "C:\\secret.srt", "other/secret.srt", "movies/movie.zh.srt:stream"):
            api("PUT", base + "/subtitles", {"media_revision": 1, "path": invalid}, host, expected=(400, 403))
        api("PUT", base + "/subtitles", {"media_revision": 1, "path": "movies/large.srt"}, host, expected=(413,))
        selected = api("PUT", base + "/subtitles", {"media_revision": 1, "path": "movies/movie.zh.srt"}, host)
        old_subtitle_url = selected["subtitle_url"]
        headers, body = request("GET", old_subtitle_url, cookie=guest)
        assert body.decode().startswith("WEBVTT\n")
        assert "00:00:00.100 --> 00:00:01.800" in body.decode() and "房主字幕" in body.decode()
        assert b"GUEST" not in body and token.encode() not in body
        assert headers["content-type"].startswith("text/vtt") and "no-store" in headers["cache-control"]
        assert headers["x-content-type-options"] == "nosniff"
        selected = api("PUT", base + "/subtitles", {"media_revision": 1, "path": "movies/movie.en.vtt"}, host)
        request("GET", old_subtitle_url, cookie=guest, expected=(409,))
        assert request("GET", selected["subtitle_url"], cookie=guest)[1].decode() == vtt
        for name in ("invalid.vtt", "bad-encoding.srt"):
            selected = api("PUT", base + "/subtitles", {"media_revision": 1, "path": "movies/" + name}, host)
            request("GET", selected["subtitle_url"], cookie=guest, expected=(422,))
        api("PUT", base + "/subtitles", {"media_revision": 1, "path": None}, host)
        request("GET", base + "/subtitle?revision=1", cookie=guest, expected=(404,))
        replacement = room_socket(guest, code)
        guest_ws.close()
        sockets.remove(guest_ws)
        time.sleep(0.1)
        members = api("GET", base, cookie=host)["members"]
        assert members.count(guest_user["email"]) == 1 and len(members) == 2
        assert token not in json.dumps(replacement.receive(lambda message: message.get("room") is not None))
        api("PATCH", base + "/settings", {"host_only": False}, host)
        changed = api("POST", base + "/video", {"video_source_type": "drive", "video_scope": "personal",
                      "video_path_or_url": "movies/movie.mp4"}, guest)
        assert changed["media_revision"] == 2 and changed["subtitle_path"] is None
        api("PUT", base + "/subtitles", {"media_revision": 1, "path": "movies/movie.zh.srt"}, host, expected=(409,))
        request("GET", old_subtitle_url, cookie=host, expected=(409,))
        selected = api("PUT", base + "/subtitles", {"media_revision": 2, "path": "movies/movie.zh.srt"}, guest)
        assert b"GUEST CAPTION" in request("GET", selected["subtitle_url"], cookie=host)[1]
        api("PATCH", "/api/admin/users/" + str(guest_user["id"]), {"is_active": False}, admin)
        request("GET", selected["subtitle_url"], cookie=host, expected=(403,))
        api("PATCH", "/api/admin/users/" + str(guest_user["id"]), {"is_active": True}, admin)
        api("DELETE", base, cookie=host)
        host_ws.receive(lambda message: message.get("type") == "room_closed")
        api("GET", base, cookie=host, expected=(404,))

        class SourceHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                name = urlsplit(self.path).path.removeprefix("/")
                if name == "audio.html":
                    payload = b'<!doctype html><title>Original audio fixture</title><audio controls src="/source.mp3" type="audio/mpeg"></audio>'
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                if name not in {"source.wav", "source.mp3", "source.m4a", "source.opus"}:
                    self.send_error(404)
                    return
                payload = (fixtures / name).read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *_):
                pass

        source_server = ThreadingHTTPServer((source_address, 0), SourceHandler)
        threading.Thread(target=source_server.serve_forever, daemon=True).start()
        cases = [("audio_original", extension, f"source.{extension}") for extension in ("mp3", "m4a", "opus", "wav")]
        cases += [(f"mp3_{bitrate}k", "wav", "source.wav") for bitrate in (128, 192, 256, 320)]
        if require_ytdlp:
            # A HTML response cannot pass Core's direct-media fallback. Success
            # here requires the real extractor to locate and download the audio.
            cases.append(("audio_original", "mp3", "audio.html"))
        for case_index, (mode, extension, source_path) in enumerate(cases):
            task = api("POST", "/api/downloader/tasks", {"url": f"http://{source_address}:{source_server.server_port}/{source_path}",
                       "format_mode": mode}, host)
            until = time.monotonic() + 45
            while time.monotonic() < until:
                task = next(item for item in api("GET", "/api/downloader/tasks", cookie=host) if item["id"] == task["id"])
                if task["status"] in ("completed", "error"):
                    break
                time.sleep(0.15)
            assert task["status"] == "completed", task.get("progress_msg")
            _, payload = request("GET", "/api/drive/download?" + urlencode({"scope": "personal", "path": task["output_file"]}), cookie=host)
            saved = fixtures / f"saved-{case_index}-{mode}-{extension}.{task['output_file'].rsplit('.', 1)[1]}"
            saved.write_bytes(payload)
            stream, packets = probe(saved)
            if mode == "audio_original":
                original, original_packets = probe(fixtures / ("source." + extension))
                assert stream["codec_name"] == original["codec_name"] and packets == original_packets, (extension, stream, original)
            else:
                assert stream["codec_name"] == "mp3" and int(stream["bit_rate"]) == int(mode.split("_")[1][:-1]) * 1000, stream
            audio_reports.append({"mode": mode, "source": extension, "codec": stream["codec_name"],
                                  "source_path": source_path, "bit_rate": stream.get("bit_rate"), "packet_hash": packets})
        api("POST", "/api/downloader/tasks", {"url": "http://127.0.0.1/source.wav", "format_mode": "mp3_999k"}, host, expected=(400,))
        report = {"ok": True, "http_checks": len(checks), "checks": checks, "audio": audio_reports,
                  "ytdlp_version": ytdlp_version, "webpage_extraction": require_ytdlp}
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({"ok": True, "http_checks": len(checks), "audio_outputs": len(audio_reports), "report": str(output / "report.json")}))
    finally:
        for client in sockets:
            client.close()
        if source_server is not None:
            source_server.shutdown()
            source_server.server_close()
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


if __name__ == "__main__":
    main()
