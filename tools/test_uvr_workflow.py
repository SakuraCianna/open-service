"""Exercise the UVR plugin only through a real, isolated Core/Gradio proxy.

Run inside the candidate Applio container. The launcher must supply a dedicated
/workspace, read-only /test-fixtures, writable /test-output, and synthetic login
credentials. This runner never imports or calls the plugin's business callbacks.
"""

import ast
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import traceback
from urllib.parse import quote, urlsplit
import uuid


EXPECTED_MODEL_SHA = "60347271e8493fdff28ef558c3b2297afb869a1f4462594ed548038264bec395"
EXPECTED_CONFIG_SHA = "033e57abee226a480ef410e0631b9fe00e8b7bc9a3bb5fe55659d0b43a238701"
PREFIX = "/applio/gradio"


def digest_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def safe_path(root, raw, *, existing=True):
    path = Path(raw)
    assert path.is_absolute(), "Test paths must be absolute"
    assert path.is_relative_to(root), "Test path escaped its dedicated root"
    current = root
    assert current.is_dir() and not current.is_symlink()
    for part in path.relative_to(root).parts:
        current /= part
        assert not current.is_symlink(), "Test data cannot contain a link"
    resolved = path.resolve(strict=existing)
    assert resolved.is_relative_to(root.resolve(strict=True))
    return resolved


class Workflow:
    def __init__(self):
        assert Path("/.dockerenv").is_file(), "Use the Docker runtime"
        assert os.environ.get("UVR_TEST_ISOLATED") == "1", "A dedicated test stack is required"
        self.base = os.environ["APPLIO_TEST_BASE_URL"].rstrip("/")
        address = urlsplit(self.base)
        assert address.scheme == "http" and address.hostname.startswith("open-service-test-core-"), \
            "Never point this write test at production"
        self.run_id = os.environ["APPLIO_TEST_RUN_ID"]
        assert re.fullmatch(r"[a-z0-9-]+", self.run_id)
        self.output = safe_path(Path("/test-output"), os.environ.get("APPLIO_TEST_OUTPUT", "/test-output"))
        self.fixture = safe_path(Path("/test-fixtures"), os.environ.get(
            "UVR_TEST_FIXTURE", "/test-fixtures/fixtures/falcon69-continuous-32s.wav"))
        self.full_fixture = safe_path(Path("/test-fixtures"), os.environ.get(
            "UVR_TEST_CANCEL_FIXTURE", "/test-fixtures/sources/full-track-falcon69.mp3"))
        assert not (self.output / "uvr-workflow-report.json").exists(), "Use a new result directory"
        self.workspace = Path("/workspace")
        assert self.workspace.is_dir() and not self.workspace.is_symlink()
        self.token = None
        self.config = None
        self.info = None
        self.api = None
        self.session = "uvr-" + uuid.uuid4().hex
        self.active_uvr_sessions = set()
        self.lock = threading.Lock()
        self.report = {"ok": False, "run_id": self.run_id,
                       "app_image": os.environ.get("APPLIO_TEST_IMAGE_ID"),
                       "checks": [], "scopes": []}

    def save(self, name, value):
        destination = safe_path(self.output, self.output / name, existing=False)
        with destination.open("x", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)

    def check(self, name, **details):
        with self.lock:
            self.report["checks"].append({"name": name, **details})

    def request(self, name, method, path, *, data=None, raw=None, headers=None,
                expected=200, authenticated=True, stream=False):
        address = urlsplit(self.base)
        connection = http.client.HTTPConnection(address.hostname, address.port, timeout=1800)
        supplied = dict(headers or {})
        if self.token and authenticated:
            supplied["Authorization"] = "Bearer " + self.token
        if data is not None:
            raw = json.dumps(data).encode()
            supplied["Content-Type"] = "application/json"
        started = time.monotonic()
        connection.request(method, path, raw, supplied)
        response = connection.getresponse()
        statuses = expected if isinstance(expected, tuple) else (expected,)
        if response.status not in statuses:
            response.read()
            connection.close()
            raise AssertionError(f"{name}: unexpected HTTP {response.status}")
        if stream:
            return connection, response
        payload = response.read()
        self.check(name, method=method, path=path, status=response.status, bytes=len(payload),
                   seconds=round(time.monotonic() - started, 4))
        result_headers = {key.lower(): value for key, value in response.getheaders()}
        connection.close()
        return result_headers, payload

    def api_request(self, name, method, path, **kwargs):
        return self.request(name, method, PREFIX + self.api + path, **kwargs)

    def endpoint(self, name):
        entries = [item for item in self.config["dependencies"] if item.get("api_name") == name]
        assert len(entries) == 1, f"Expected one explicit endpoint {name}"
        dependency = entries[0]
        descriptor = self.info["named_endpoints"]["/" + name]
        assert len(dependency["inputs"]) == len(descriptor["parameters"])
        components = {item["id"]: item for item in self.config["components"]}
        return dependency, descriptor, components

    def upload(self, source, name):
        boundary = "UVRValidation" + uuid.uuid4().hex
        payload = (f'--{boundary}\r\nContent-Disposition: form-data; name="files"; filename="{name}"\r\n'
                   "Content-Type: application/octet-stream\r\n\r\n").encode()
        payload += source.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
        _, body = self.api_request("upload_" + name, "POST", "/upload", raw=payload,
                                   headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
        result = json.loads(body)
        assert isinstance(result, list) and len(result) == 1 and isinstance(result[0], str)
        uploaded = safe_path(self.workspace, result[0])
        assert digest_file(uploaded) == digest_file(source), "Upload changed the audio bytes"
        return {"path": str(uploaded), "orig_name": name, "meta": {"_type": "gradio.FileData"}}

    def uvr_inputs(self, uploaded, profile):
        dependency, descriptor, components = self.endpoint("uvr_separate")
        assert len(dependency["inputs"]) == 3 and len(dependency["outputs"]) == 6
        supplied = {"uvr-upload": uploaded, "uvr-personal-audio": None, "uvr-profile": profile}
        values = []
        for identifier, parameter in zip(dependency["inputs"], descriptor["parameters"], strict=True):
            component = components[identifier]
            element = component["props"].get("elem_id")
            assert element in supplied, f"Unknown UVR input {element}"
            assert not re.search(r"output|command|model_url", parameter["parameter_name"], re.I)
            values.append(supplied[element])
        return values

    def submit(self, endpoint, values, session=None):
        session = session or self.session
        _, body = self.api_request("submit_" + endpoint, "POST", "/call/" + endpoint,
                                   data={"data": values, "session_hash": session})
        event_id = json.loads(body)["event_id"]
        assert isinstance(event_id, str) and re.fullmatch(r"[a-zA-Z0-9-]+", event_id)
        if endpoint == "uvr_separate":
            self.active_uvr_sessions.add(session)
        return {"endpoint": endpoint, "event_id": event_id, "session": session,
                "started": time.monotonic(), "progress": []}

    def complete(self, job, *, allow_error=False):
        connection, response = self.api_request("stream_" + job["endpoint"], "GET",
            "/call/" + job["endpoint"] + "/" + quote(job["event_id"], safe=""), stream=True)
        assert response.getheader("content-type", "").startswith("text/event-stream")
        result = None
        event = None
        events = []
        terminal = None
        log_path = self.output / (job["endpoint"] + "-" + job["event_id"] + ".sse")
        try:
            with log_path.open("xb") as stream:
                while line := response.readline():
                    stream.write(line)
                    stream.flush()
                    text = line.decode().strip()
                    if text.startswith("event:"):
                        event = text[6:].strip()
                        events.append(event)
                    elif text.startswith("data:"):
                        value = json.loads(text[5:].strip())
                        if event == "generating":
                            job["progress"].append(value)
                        elif event in {"complete", "error"}:
                            terminal, result = event, value
                            break
            assert terminal is not None, "SSE closed before a terminal event"
            assert allow_error or terminal == "complete", "Native callback reported an error"
            self.check("sse_" + job["endpoint"], event_id=job["event_id"], events=events,
                       terminal=terminal, seconds=round(time.monotonic() - job["started"], 3))
            return {"terminal": terminal, "data": result}
        finally:
            connection.close()
            if terminal is not None and job["endpoint"] == "uvr_separate":
                self.active_uvr_sessions.discard(job["session"])

    def invoke(self, endpoint, values, *, session=None, allow_error=False):
        if endpoint == "uvr_cancel":
            dependency, _, _ = self.endpoint(endpoint)
            assert dependency["queue"] is False
            _, body = self.api_request("direct_" + endpoint, "POST", "/run/" + endpoint,
                                      data={"data": values, "session_hash": session or self.session})
            return {"terminal": "complete", "data": json.loads(body)["data"]}
        return self.complete(self.submit(endpoint, values, session), allow_error=allow_error)

    def busy(self):
        script = os.environ.get("APPLIO_BOOTSTRAP_FILE", "/app/open_service_bootstrap.py")
        result = subprocess.run([sys.executable, "-B", script, "--busy"], cwd=self.workspace,
                                env=os.environ.copy(), capture_output=True, text=True, timeout=10)
        assert result.returncode == 0, "The actual bootstrap busy probe failed"
        state = result.stdout.strip()
        assert state in {"busy", "idle"}
        return state == "busy"

    def run_monitored(self, job):
        results, failures = [], []
        def drain():
            try:
                results.append(self.complete(job))
            except BaseException as error:
                failures.append(error)
        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        observed = False
        samples = 0
        switched = False
        switch_index = 0
        while reader.is_alive():
            reader.join(0.5)
            if reader.is_alive():
                samples += 1
                observed = self.busy() or observed
                if samples == 1:
                    self.request("native_config_while_uvr_active", "GET", PREFIX + "/config")
                if os.environ.get("UVR_TEST_LOCALE_SWITCH") == "1" and not switched and any(
                    isinstance(value, list) and len(value) > 3 and isinstance(value[3], dict)
                    and value[3].get("state") == "separating" for value in job["progress"]
                ):
                    switch_index = len(job["progress"])
                    self.switch_locale("en", job["session"], 1)
                    switched = True
        assert not failures and len(results) == 1, [str(error) for error in failures]
        assert observed, "UVR was never marked busy during the actual callback"
        assert self.wait_idle(), "The completed callback left a stale busy marker"
        self.check("busy_covers_real_separation", samples=samples, returned_to_idle=True)
        if os.environ.get("UVR_TEST_LOCALE_SWITCH") == "1":
            assert switched, "The real separation never reached the locale switch"
            assert any(isinstance(value, list) and len(value) > 2 and "Separating" in str(value[2])
                       for value in job["progress"][switch_index:]), "Progress did not follow the new locale"
            assert "Completed" in str(results[0]["data"][2]), "Completion did not keep the latest locale"
            translated = self.switch_locale("zh-CN", job["session"], 2)
            dependency, _, _ = self.endpoint("open_service_locale")
            status_id = next(item["id"] for item in self.config["components"] if item["props"].get("elem_id") == "uvr-status")
            assert "完成" in str(translated[dependency["outputs"].index(status_id)]), "The existing result did not retranslate"
            self.check("real_cuda_locale_switch_preserves_job_and_retranslates_result", session_preserved=True)
        return results[0]

    def switch_locale(self, locale, session, revision):
        dependency, _, _ = self.endpoint("open_service_locale")
        assert dependency["queue"] is False
        _, body = self.api_request("locale_" + locale, "POST", "/run/open_service_locale", data={
            "data": [json.dumps({"locale": locale, "revision": revision})], "session_hash": session,
        })
        result = json.loads(body)["data"]
        assert result[-1] == locale, "The native locale callback did not acknowledge the selected language"
        return result

    def wait_idle(self, timeout=10):
        deadline = time.monotonic() + timeout
        while self.busy():
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.2)
        return True

    def audio(self, path):
        import numpy as np
        import soundfile as sf
        data, rate = sf.read(path, dtype="float32", always_2d=True)
        rms = float(np.sqrt(np.mean(np.square(data, dtype="float64"))))
        assert data.size and np.isfinite(data).all() and math.isfinite(rms) and rms > 1e-7
        return data, {"path": str(path), "sha256": digest_file(path), "bytes": path.stat().st_size,
                      "frames": len(data), "sample_rate": rate, "channels": data.shape[1],
                      "seconds": len(data) / rate, "rms": rms, "peak": float(np.max(np.abs(data))), "finite": True}

    def validate_result(self, result, expected_profile):
        import numpy as np
        assert result["terminal"] == "complete"
        data = result["data"]
        assert isinstance(data, list) and len(data) == 6 and isinstance(data[3], dict)
        report = data[3]
        assert report["ok"] and report["state"] == "completed"
        assert report["model_sha256"] == EXPECTED_MODEL_SHA and report["config_sha256"] == EXPECTED_CONFIG_SHA
        assert report["separator_version"] == "0.48.0" and report["torch_version"].startswith("2.11.")
        assert str(report["device"]).startswith("cuda") and report["device_name"]
        assert report["peak_allocated_bytes"] > 0 and report["peak_reserved_bytes"] >= report["peak_allocated_bytes"]
        assert report["batch_size"] == 1 and report["overlap"] == 4 and report["autocast"]
        assert report["torch_compile"] is False and report["profile"] == expected_profile
        assert report["chunk_samples"] == (960000 if expected_profile == "quality" else 409600)
        assert report["input"]["frames"] / report["input"]["sample_rate"] >= 30
        outputs = {}
        arrays = []
        for index, name in enumerate(("vocals", "instrumental")):
            returned = data[index]
            if isinstance(returned, dict) and "value" in returned:
                returned = returned["value"]
            path = returned.get("path") if isinstance(returned, dict) else returned
            assert isinstance(path, str)
            artifact = safe_path(self.workspace, path)
            published = safe_path(self.workspace, self.workspace / report["outputs"][name]["path"])
            assert published.is_relative_to(self.workspace / "audios" / ("uvr_" + ("vocals" if name == "vocals" else "instrumentals")))
            assert artifact == published or artifact.is_relative_to(self.workspace / ".runtime" / "gradio")
            assert digest_file(artifact) == digest_file(published)
            audio, metadata = self.audio(published)
            metadata["response_path"] = path
            assert metadata["sample_rate"] == 44100 and metadata["channels"] == 2 and metadata["seconds"] >= 30
            assert metadata["sha256"] == report["outputs"][name]["sha256"]
            download_path = PREFIX + self.api + "/file=" + quote(path, safe="/")
            _, body = self.request("download_" + name, "GET", download_path)
            assert hashlib.sha256(body).hexdigest() == metadata["sha256"]
            destination = self.output / (name + "-download.wav")
            with destination.open("xb") as stream:
                stream.write(body)
            range_headers, partial = self.request("range_" + name, "GET", download_path,
                headers={"Range": "bytes=0-127", "Accept-Encoding": "gzip"}, expected=206)
            assert partial == body[:128] and range_headers["content-range"].startswith("bytes 0-127/")
            assert not range_headers.get("content-encoding")
            self.request("anonymous_" + name + "_denied", "GET", download_path, authenticated=False, expected=401)
            outputs[name] = metadata
            arrays.append(audio)
        assert outputs["vocals"]["sha256"] != outputs["instrumental"]["sha256"]
        assert arrays[0].shape == arrays[1].shape
        difference = float(np.sqrt(np.mean(np.square(arrays[0] - arrays[1], dtype="float64"))))
        assert difference > 1e-6, "Both stems unexpectedly contain the same audio"
        report_path = safe_path(self.workspace, self.workspace / ".runtime/uvr-jobs" / report["job_id"] / "report.json")
        stored = json.loads(report_path.read_text(encoding="utf-8"))
        assert stored["ok"] and stored["outputs"] == report["outputs"]
        self.report["separation"] = {"metadata": report, "outputs": outputs,
                                     "stem_difference_rms": difference, "stored_report": str(report_path)}
        self.check("actual_cuda_and_two_valid_stems", profile=expected_profile,
                   peak_allocated_bytes=report["peak_allocated_bytes"], peak_reserved_bytes=report["peak_reserved_bytes"])
        return outputs

    def cancellation(self):
        uploaded = self.upload(self.full_fixture, "cancel-long-" + self.run_id + ".mp3")
        values = self.uvr_inputs(uploaded, os.environ.get("UVR_TEST_PROFILE", "quality"))
        session = self.session + "-cancel"
        job = self.submit("uvr_separate", values, session)
        results, failures = [], []
        def drain():
            try:
                results.append(self.complete(job))
            except BaseException as error:
                failures.append(error)
        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        deadline = time.monotonic() + 90
        def separating():
            return any(isinstance(event, list) and len(event) > 3 and isinstance(event[3], dict)
                       and event[3].get("state") == "separating" for event in job["progress"])
        while reader.is_alive() and not separating() and time.monotonic() < deadline:
            time.sleep(0.2)
        assert reader.is_alive() and separating() and self.busy(), "The long cancellation job did not reach actual separation"
        wrong = self.invoke("uvr_cancel", [], session=self.session + "-unrelated")
        assert wrong["terminal"] == "complete"
        assert reader.is_alive() and self.busy(), "Another session cancelled the active task"
        started = time.monotonic()
        right = self.invoke("uvr_cancel", [], session=session)
        assert right["terminal"] == "complete"
        reader.join(20)
        assert not reader.is_alive() and not failures and len(results) == 1
        data = results[0]["data"]
        assert len(data) == 6 and data[0] is None and data[1] is None
        assert data[3]["cancelled"] and data[3]["state"] == "cancelled"
        assert self.wait_idle(), "Cancellation left the workspace busy"
        self.request("native_config_after_cancel", "GET", PREFIX + "/config")
        self.report["cancel"] = {"session_isolation": True, "metadata": data[3],
                                 "seconds": round(time.monotonic() - started, 3), "native_survived": True}
        self.check("cancel_only_own_session_and_preserve_native_service", seconds=self.report["cancel"]["seconds"])

    def boundaries(self):
        for path in ("/etc/passwd", "/workspace/../outside.wav"):
            inputs = self.uvr_inputs({"path": path, "orig_name": "outside.wav", "meta": {"_type": "gradio.FileData"}}, "quality")
            outcome = self.invoke("uvr_separate", inputs, session=self.session + "-invalid", allow_error=True)
            assert outcome["terminal"] == "error", "An audio path outside the workspace was accepted"
        model = Path("/public/uvr5_models/bs_roformer_ft1_anvuew_sdr_12.55.ckpt")
        assert model.is_file() and digest_file(model) == EXPECTED_MODEL_SHA
        try:
            stream = model.open("ab")
        except OSError:
            pass
        else:
            stream.close()
            raise AssertionError("The shared model pool is writable")
        assert not self.busy()
        self.check("outside_audio_paths_denied_and_public_model_read_only")

    def rvc(self, input_path):
        model_path = os.environ.get("UVR_TEST_RVC_MODEL")
        assert model_path, "Provide the retained synthetic RVC test export for this regression"
        model = safe_path(self.workspace / "models", model_path)
        assert model.is_file() and model.stat().st_size > 1024
        tree = ast.parse(Path("/app/tabs/inference/inference.py").read_text(encoding="utf-8"))
        bindings = []
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            kwargs = {item.arg: item.value for item in node.keywords}
            function, inputs, outputs = kwargs.get("fn"), kwargs.get("inputs"), kwargs.get("outputs")
            if isinstance(function, ast.Name) and function.id == "enforce_terms" and isinstance(inputs, ast.List) and isinstance(outputs, ast.List):
                names = [item.id for item in inputs.elts if isinstance(item, ast.Name)]
                if len(names) == len(inputs.elts) and len(outputs.elts) == 2 and "audio" in names:
                    bindings.append(names)
        assert len(bindings) == 1
        names = bindings[0]
        dependencies = [item for item in self.config["dependencies"] if re.fullmatch(r"enforce_terms(?:_\d+)?", str(item.get("api_name")))
                        and len(item["inputs"]) == len(names) and len(item["outputs"]) == 2]
        assert len(dependencies) == 1
        dependency = dependencies[0]
        components = {item["id"]: item for item in self.config["components"]}
        output = self.workspace / "outputs" / ("uvr-rvc-" + self.run_id + ".wav")
        overrides = {"terms_checkbox": True, "pitch": 0, "index_rate": 0, "f0_method": "rmvpe", "audio": input_path,
                     "output_path": str(output), "model_file": str(model), "index_file": "", "export_format": "WAV",
                     "embedder_model": "contentvec", "autotune": False, "proposed_pitch": False,
                     "formant_shifting": False, "cleanup_mode": "off"}
        assert set(overrides).issubset(names)
        values = [overrides.get(name, components[identifier]["props"].get("value"))
                  for name, identifier in zip(names, dependency["inputs"], strict=True)]
        outcome = self.invoke(dependency["api_name"], values, session=self.session + "-rvc")
        assert outcome["terminal"] == "complete"
        audio, metadata = self.audio(safe_path(self.workspace, output))
        assert metadata["sample_rate"] == 32000 and metadata["seconds"] >= 30
        returned = outcome["data"][1]
        assert isinstance(returned, dict) and isinstance(returned.get("path"), str)
        response_path = safe_path(self.workspace, returned["path"])
        assert response_path == output or response_path.is_relative_to(self.workspace / ".runtime" / "gradio")
        assert digest_file(response_path) == metadata["sha256"]
        _, body = self.request("download_rvc_after_uvr", "GET", PREFIX + self.api + "/file=" + quote(str(response_path), safe="/"))
        assert hashlib.sha256(body).hexdigest() == metadata["sha256"]
        self.report["rvc_after_uvr"] = {"model_sha256": digest_file(model), "audio": metadata}
        self.check("actual_rvc_inference_after_uvr_and_cancel", output_bytes=metadata["bytes"])

    def run(self):
        scopes = [value.strip() for value in os.environ.get("UVR_TEST_SCOPES", "separate,cancel,boundaries,rvc").split(",")]
        assert set(scopes).issubset({"discover", "separate", "cancel", "boundaries", "rvc"})
        self.report["scopes"] = scopes
        _, body = self.request("login", "POST", "/api/auth/login", data={
            "email": os.environ["APPLIO_TEST_EMAIL"], "password": os.environ["APPLIO_TEST_PASSWORD"]}, authenticated=False)
        self.token = json.loads(body)["token"]
        self.request("anonymous_native_denied", "GET", PREFIX + "/config", authenticated=False, expected=401)
        _, body = self.request("native_config", "GET", PREFIX + "/config")
        self.config = json.loads(body)
        assert self.config["protocol"] == "sse_v3" and self.config["version"] == "6.20.0"
        self.api = self.config["api_prefix"]
        _, body = self.api_request("native_api_info", "GET", "/info")
        self.info = json.loads(body)
        self.save("native-config.json", self.config)
        self.save("native-info.json", self.info)
        self.endpoint("uvr_separate")
        dependency, _, _ = self.endpoint("uvr_cancel")
        assert not dependency["inputs"]
        if scopes == ["discover"]:
            return
        _, fixture = self.audio(self.fixture)
        assert fixture["seconds"] >= 30 and fixture["sample_rate"] == 44100
        self.report["fixture"] = fixture
        outputs = None
        if "separate" in scopes:
            profile = os.environ.get("UVR_TEST_PROFILE", "quality")
            assert profile in {"quality", "low_memory"}
            uploaded = self.upload(self.fixture, "uvr-music-" + self.run_id + ".wav")
            job = self.submit("uvr_separate", self.uvr_inputs(uploaded, profile))
            outputs = self.validate_result(self.run_monitored(job), profile)
        if "cancel" in scopes:
            self.cancellation()
        if "boundaries" in scopes:
            self.boundaries()
        if "rvc" in scopes:
            if outputs:
                rvc_input = outputs["vocals"]["path"]
            else:
                source_report = safe_path(Path("/test-output"), os.environ["UVR_TEST_PREVIOUS_REPORT"])
                previous = json.loads(source_report.read_text(encoding="utf-8"))
                assert previous["run_id"] == self.run_id and previous["app_image"] == self.report["app_image"]
                assert previous["cancel"]["native_survived"] and previous["idle_after_failure"]
                vocal = previous["separation"]["outputs"]["vocals"]
                rvc_input = str(safe_path(self.workspace, vocal["path"]))
                assert digest_file(Path(rvc_input)) == vocal["sha256"]
                self.report["previous_separation_and_cancel_report"] = str(source_report)
            self.rvc(rvc_input)

    def execute(self):
        try:
            self.run()
            self.report["ok"] = True
        except BaseException as error:
            self.report["error"] = type(error).__name__ + ": " + str(error)
            traceback.print_exc()
        finally:
            if self.token:
                if not self.report["ok"]:
                    for session in list(self.active_uvr_sessions):
                        try:
                            self.invoke("uvr_cancel", [], session=session)
                        except BaseException:
                            self.report["failure_cancel_incomplete"] = True
                    try:
                        self.report["idle_after_failure"] = self.wait_idle()
                    except BaseException:
                        self.report["idle_after_failure"] = False
                try:
                    self.request("logout", "POST", "/api/auth/logout")
                except BaseException:
                    self.report["logout_failed"] = True
                    self.report["ok"] = False
                self.token = None
            self.save("uvr-workflow-report.json", self.report)
            print(json.dumps({"ok": self.report["ok"], "error": self.report.get("error"),
                              "checks": len(self.report["checks"]), "scopes": self.report["scopes"],
                              "report": str(self.output / "uvr-workflow-report.json")}, ensure_ascii=False), flush=True)
        return 0 if self.report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(Workflow().execute())
