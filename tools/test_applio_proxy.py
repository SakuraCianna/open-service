"""Verify the managed Applio HTTP entry through Core, inside Docker."""

import http.client
import json
import os
import re
import sys
import time
from html.parser import HTMLParser
from urllib.parse import quote, urljoin, urlsplit


BASE = os.environ.get("APPLIO_TEST_BASE_URL", "http://127.0.0.1:3000").rstrip("/")
PREFIX = "/applio/gradio"
CHECKS = []
TOKEN = None


def request(name, method, path, *, expected=200, data=None, authenticated=True, stream=False):
    address = urlsplit(BASE)
    connection_type = http.client.HTTPSConnection if address.scheme == "https" else http.client.HTTPConnection
    connection = connection_type(address.hostname, address.port, timeout=90)
    headers = {}
    if authenticated and TOKEN:
        headers["Authorization"] = "Bearer " + TOKEN
    payload = None
    if data is not None:
        headers["Content-Type"] = "application/json"
        payload = json.dumps(data).encode()
    started = time.monotonic()
    connection.request(method, path, payload, headers)
    response = connection.getresponse()
    allowed = expected if isinstance(expected, tuple) else (expected,)
    if response.status not in allowed:
        response.read()
        connection.close()
        raise AssertionError(f"{name}: expected {allowed}, received {response.status}")
    if stream:
        return connection, response
    try:
        body = response.read()
        CHECKS.append({"name": name, "status": response.status, "bytes": len(body),
                       "seconds": round(time.monotonic() - started, 3)})
        return {key.lower(): value for key, value in response.getheaders()}, body
    finally:
        connection.close()


class Assets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attributes):
        attributes = dict(attributes)
        if tag == "script" and attributes.get("src"):
            self.urls.append(("script", attributes["src"]))
        if tag == "link" and attributes.get("rel") == "stylesheet":
            self.urls.append(("stylesheet", attributes["href"]))


def run():
    global TOKEN
    for path in (PREFIX, PREFIX + "/", PREFIX + "/config"):
        request("anonymous_applio_denied", "GET", path, expected=401, authenticated=False)
    request("portal_deep_link", "GET", "/applio", authenticated=False)
    request("missing_script", "GET", "/assets/applio-verification-missing.js", expected=404, authenticated=False)
    request("missing_api", "GET", "/api/applio/verification-missing", expected=404, authenticated=False)

    email = os.environ.get("APPLIO_TEST_EMAIL") or os.environ["ADMIN_EMAIL"]
    password = os.environ.get("APPLIO_TEST_PASSWORD") or os.environ["ADMIN_INITIAL_PASSWORD"]
    _, raw = request("login", "POST", "/api/auth/login", data={"email": email, "password": password}, authenticated=False)
    TOKEN = json.loads(raw)["token"]
    request("authenticated_me", "GET", "/api/auth/me")
    for suffix in ("", "?entry=verification"):
        headers, _ = request("canonical_native_root", "GET", PREFIX + suffix, expected=307)
        assert headers["location"] == PREFIX + "/" + suffix, "Canonical redirect lost the query"
    for suffix in ("/", "/?entry=verification"):
        _, body = request("native_root", "GET", PREFIX + suffix)
        assert b"gradio" in body.lower(), "Native root must contain Gradio"

    _, raw = request("native_config", "GET", PREFIX + "/config")
    config = json.loads(raw)
    assert config.get("components") and config.get("dependencies"), "Incomplete native config"
    assert config["root"].endswith(PREFIX), "Wrong native root_path"
    assert config["protocol"] == "sse_v3", "Review the queue test for this Gradio protocol"
    _, html = request("native_html", "GET", PREFIX + "/")
    parser = Assets()
    parser.feed(html.decode())
    assert {kind for kind, _ in parser.urls} == {"script", "stylesheet"}
    for kind, source in parser.urls:
        address = urlsplit(urljoin(BASE + PREFIX + "/", source))
        assert address.netloc == urlsplit(BASE).netloc, "Native bootstrap resource must use the Core origin"
        assert address.path.startswith(PREFIX + "/"), "Native bootstrap resource escaped its prefix"
        _, resource = request("native_" + kind, "GET", address.path + ("?" + address.query if address.query else ""))
        assert resource and not resource.lstrip().lower().startswith(b"<!doctype html"), "Asset returned SPA HTML"

    api = config.get("api_prefix", "/gradio_api")
    _, raw = request("native_api_info", "GET", PREFIX + api + "/info")
    info = json.loads(raw)
    endpoint = "/change_choices"
    parameters = info["named_endpoints"][endpoint]["parameters"]
    assert len(parameters) == 1 and parameters[0]["parameter_name"] == "model", \
        "Review the read-only refresh callback's advertised arguments"
    # An empty workspace has no selected dropdown value; change_choices accepts None.
    queue_input = [parameters[0].get("parameter_default")]
    _, raw = request("queue_submit", "POST", PREFIX + api + "/call" + endpoint, data={"data": queue_input})
    event_id = json.loads(raw)["event_id"]
    connection, response = request("queue_stream", "GET", PREFIX + api + "/call" + endpoint + "/" + quote(event_id, safe=""), stream=True)
    events = []
    try:
        assert response.getheader("content-type", "").startswith("text/event-stream")
        event = None
        for _ in range(1000):
            line = response.readline().decode().strip()
            if line.startswith("event:"):
                event = line[6:].strip()
                events.append(event)
            elif line.startswith("data:") and event in {"complete", "error"}:
                value = json.loads(line[5:].strip())
                assert event == "complete", "Native queue reported an error"
                assert isinstance(value, list), "Unexpected queue response"
                CHECKS.append({"name": "queue_stream_complete", "status": response.status, "events": events})
                break
            elif not line and response.isclosed():
                raise AssertionError("Queue stream ended before completion")
        else:
            raise AssertionError("Queue did not complete within the bounded event count")
    finally:
        connection.close()

    css = config.get("css", "")
    if isinstance(css, list):
        css = "\n".join(css)
    font_urls = re.findall(r"url\(['\"]?([^)'\"]+\.woff2)['\"]?\)", css)
    selected = {}
    for url in font_urls:
        for family in ("google-sans/", "google-sans-code/", "noto-sans-sc/"):
            if family in url and family not in selected:
                selected[family] = url
    assert len(selected) == 3, "All three local font families must be included"
    for family, source in selected.items():
        address = urlsplit(urljoin(BASE + PREFIX + "/", source))
        assert address.netloc == urlsplit(BASE).netloc, "Font must stay on the Core origin"
        _, body = request("font_" + family.rstrip("/"), "GET", address.path)
        assert body.startswith(b"wOF2"), "Font route did not return WOFF2"
    return {"version": config["version"], "protocol": config["protocol"], "local_font_families": len(selected)}


report = {"ok": False, "checks": CHECKS}
try:
    report["native"] = run()
    report["ok"] = True
except Exception as error:
    report["error"] = type(error).__name__ + ": " + str(error)
finally:
    if TOKEN:
        try:
            request("logout", "POST", "/api/auth/logout")
        except Exception:
            report["logout_failed"] = True
            report["ok"] = False
    print(json.dumps(report, ensure_ascii=False, indent=2))
sys.exit(0 if report["ok"] else 1)
