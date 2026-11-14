"""Run the real native Applio workflow through an isolated Core, in Docker.

The runner requires the Applio image's installed libraries and source. It does
not import app/core callbacks: every operation is submitted to the Core proxy.
"""

import ast
import functools
import hashlib
import http.client
import http.server
import json
import math
import os
from pathlib import Path
import re
import threading
import time
import traceback
from urllib.parse import quote, urlsplit
import zipfile


BASE = os.environ["APPLIO_TEST_BASE_URL"].rstrip("/")
RUN_ID = os.environ["APPLIO_TEST_RUN_ID"]
assert re.fullmatch(r"[a-z0-9-]+", RUN_ID)
OUT = Path(os.environ.get("APPLIO_TEST_OUTPUT", "/test-output")).resolve()
assert OUT.is_relative_to("/test-output")
OUT.mkdir(parents=True, exist_ok=True)
WORKSPACE = Path("/workspace")
PREFIX = "/applio/gradio"
TOKEN = None
CHECKS = []
CONFIG = None
INFO = None
API = None
REPORT = {"ok": False, "run_id": RUN_ID, "checks": CHECKS,
          "app_image": os.environ.get("APPLIO_TEST_IMAGE_ID")}


def save(name, value):
    with (OUT / name).open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)


def request(name, method, path, *, data=None, raw=None, headers=None, expected=200, stream=False):
    address = urlsplit(BASE)
    connection = http.client.HTTPConnection(address.hostname, address.port, timeout=2400)
    supplied = dict(headers or {})
    if TOKEN:
        supplied.setdefault("Authorization", "Bearer " + TOKEN)
    if data is not None:
        raw = json.dumps(data).encode()
        supplied["Content-Type"] = "application/json"
    started = time.monotonic()
    connection.request(method, path, raw, supplied)
    response = connection.getresponse()
    allowed = expected if isinstance(expected, tuple) else (expected,)
    if response.status not in allowed:
        body = response.read()
        connection.close()
        raise AssertionError(f"{name}: HTTP {response.status}: {body[:800]!r}")
    if stream:
        return connection, response
    body = response.read()
    record = {"name": name, "status": response.status, "bytes": len(body),
              "seconds": round(time.monotonic() - started, 3)}
    CHECKS.append(record)
    response_headers = dict((key.lower(), value) for key, value in response.getheaders())
    connection.close()
    return response_headers, body


def api_request(name, method, path, **kwargs):
    return request(name, method, PREFIX + API + path, **kwargs)


def callback(source, function, output_count, overrides=None, required_input=None):
    """Match source UI bindings to both live config and the advertised API."""
    tree = ast.parse(Path("/app", source).read_text(encoding="utf-8"))
    bindings = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        keywords = {item.arg: item.value for item in node.keywords}
        fn = keywords.get("fn")
        inputs = keywords.get("inputs")
        outputs = keywords.get("outputs")
        if not isinstance(fn, ast.Name) or fn.id != function:
            continue
        if not isinstance(inputs, ast.List) or not isinstance(outputs, ast.List):
            continue
        names = [item.id for item in inputs.elts if isinstance(item, ast.Name)]
        if len(names) == len(inputs.elts) and len(outputs.elts) == output_count:
            if required_input is None or required_input in names:
                bindings.append(names)
    assert len(bindings) == 1, (source, function, bindings)
    names = bindings[0]
    components = {component["id"]: component for component in CONFIG["components"]}
    candidates = [dependency for dependency in CONFIG["dependencies"]
                  if re.fullmatch(re.escape(function) + r"(?:_\d+)?", str(dependency.get("api_name")))
                  and len(dependency["inputs"]) == len(names)
                  and len(dependency["outputs"]) == output_count]
    assert len(candidates) == 1, (function, names, candidates)
    dependency = candidates[0]
    endpoint = "/" + dependency["api_name"]
    parameters = INFO["named_endpoints"][endpoint]["parameters"]
    assert len(parameters) == len(names), (endpoint, parameters)
    overrides = dict(overrides or {})
    assert not (set(overrides) - set(names)), (endpoint, overrides, names)
    values = []
    evidence = []
    for name, identifier, parameter in zip(names, dependency["inputs"], parameters, strict=True):
        component = components[identifier]
        props = component["props"]
        value = overrides.get(name, props.get("value"))
        values.append(value)
        evidence.append({"source_input": name, "component_id": identifier,
                         "label": props.get("label"), "parameter": parameter.get("parameter_name"),
                         "value": value})
    return endpoint, values, evidence


def submit(endpoint, values, evidence=None):
    _, raw = api_request("submit_" + endpoint, "POST", "/call" + endpoint, data={"data": values})
    event_id = json.loads(raw)["event_id"]
    return {"endpoint": endpoint, "event_id": event_id, "inputs": evidence or [], "started": time.monotonic()}


def complete(job):
    connection, response = api_request("stream_" + job["endpoint"], "GET",
                                       "/call" + job["endpoint"] + "/" + quote(job["event_id"], safe=""), stream=True)
    events = []
    event = None
    result = None
    try:
        assert response.getheader("content-type", "").startswith("text/event-stream")
        with (OUT / (job["endpoint"].lstrip("/") + "-" + job["event_id"] + ".sse")).open("xb") as log:
            while line := response.readline():
                log.write(line)
                log.flush()
                text = line.decode().strip()
                if text.startswith("event:"):
                    event = text[6:].strip()
                    events.append(event)
                elif text.startswith("data:") and event in {"complete", "error"}:
                    result = json.loads(text[5:].strip())
                    assert event == "complete", (job["endpoint"], result)
                    break
        assert result is not None, "SSE closed without a result"
        CHECKS.append({"name": "callback" + job["endpoint"], "event_id": job["event_id"],
                       "inputs": job["inputs"], "events": events, "result": result,
                       "seconds": round(time.monotonic() - job["started"], 3)})
        if job["endpoint"] != REPORT.get("terminal_endpoint"):
            print(json.dumps({"callback": job["endpoint"], "result": result}, ensure_ascii=False), flush=True)
        return result
    finally:
        connection.close()


def invoke(source, function, output_count, overrides=None, required_input=None):
    endpoint, values, evidence = callback(source, function, output_count, overrides, required_input)
    return complete(submit(endpoint, values, evidence))


def succeeded(result):
    assert isinstance(result, list) and result and isinstance(result[0], str), result
    assert not re.search(r"error|failed", result[0], re.I), result


def train_with_progress(overrides):
    terminals = [name for name, endpoint in INFO["named_endpoints"].items()
                 if re.fullmatch(r"/refresh(?:_\d+)?", name) and not endpoint["parameters"]
                 and any(item.get("label") == "Terminal" for item in endpoint["returns"])]
    assert len(terminals) == 1, terminals
    REPORT["terminal_endpoint"] = terminals[0]
    endpoint, values, evidence = callback("tabs/train/train.py", "enforce_terms", 1, overrides)
    job = submit(endpoint, values, evidence)
    results, errors = [], []
    def drain():
        try:
            results.append(complete(job))
        except BaseException as error:
            errors.append(error)
    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    progress = []
    while reader.is_alive():
        reader.join(1)
        captured = complete(submit(terminals[0], []))
        if captured and isinstance(captured[0], str):
            progress.append(captured[0])
    assert not errors and results, errors
    captured = complete(submit(terminals[0], []))
    if captured and isinstance(captured[0], str):
        progress.append(captured[0])
    text = "\n".join(progress)
    (OUT / "training-terminal.log").write_text(text, encoding="utf-8")
    match = re.search(r"successfully completed with 1 epoch, (\d+) steps and ([0-9.eE+-]+) loss gen", text)
    assert match and int(match[1]) > 0 and math.isfinite(float(match[2])), "Terminal did not show completed optimizer steps"
    assert re.search(r"epoch=1.*batch=\d+/\d+", text), "No real batch progress through the proxied Terminal callback"
    REPORT["training_progress"] = {"samples": len(progress), "optimizer_steps": int(match[1]),
                                    "generator_loss": float(match[2]), "terminal_via_core_sse": True}
    return results[0]


def verify_audio(path):
    import numpy as np
    import soundfile as sf
    audio, rate = sf.read(path)
    rms = float(np.sqrt(np.mean(np.square(audio))))
    assert audio.size and bool(np.isfinite(audio).all()) and math.isfinite(rms) and rms > 1e-9
    return {"path": str(path), "bytes": Path(path).stat().st_size, "sample_rate": rate,
            "duration": len(audio) / rate, "rms": rms, "peak": float(np.max(np.abs(audio))), "finite": True}


def models():
    _, raw = request("workspace_model_library", "GET", "/api/applio/workspace")
    return json.loads(raw)["models"]


def run():
    global TOKEN, CONFIG, INFO, API
    _, raw = request("login", "POST", "/api/auth/login", data={
        "email": os.environ["APPLIO_TEST_EMAIL"], "password": os.environ["APPLIO_TEST_PASSWORD"]})
    TOKEN = json.loads(raw)["token"]
    _, raw = request("native_config", "GET", PREFIX + "/config")
    CONFIG = json.loads(raw)
    assert CONFIG["protocol"] == "sse_v3"
    API = CONFIG["api_prefix"]
    _, raw = api_request("native_info", "GET", "/info")
    INFO = json.loads(raw)
    save("config.json", CONFIG)
    save("info.json", INFO)
    if os.environ.get("APPLIO_TEST_DISCOVER_ONLY") == "1":
        return {"discovered_endpoints": list(INFO["named_endpoints"])}

    previous = None
    if resume_report := os.environ.get("APPLIO_TEST_RESUME_REPORT"):
        resume_path = Path(resume_report).resolve(strict=True)
        assert resume_path.is_relative_to("/test-output")
        previous = json.loads(resume_path.read_text())
        assert previous["training_progress"]["optimizer_steps"] > 0
        assert previous["trained"]["finite"]
        model_name = Path(previous["trained"]["path"]).parent.name
        REPORT["previous_training_report"] = str(resume_path)
        REPORT["previous_training_image"] = os.environ["APPLIO_TEST_PREVIOUS_IMAGE"]
        REPORT["training_progress"] = previous["training_progress"]
    else:
        model_name = "CoreSmoke" + RUN_ID.replace("-", "")
    model_root = WORKSPACE / "models" / model_name
    train_source = "tabs/train/train.py"
    infer_source = "tabs/inference/inference.py"
    if previous is None:
        assert not model_root.exists(), "Refusing to overwrite an existing model"
        preprocess = invoke(train_source, "_preprocess_with_toast", 1, {
            "model_name": model_name, "dataset_path": "/workspace/datasets/synthetic-speech",
            "sampling_rate": "32000", "cpu_cores": 2})
        succeeded(preprocess)
    slices = sorted((model_root / "sliced_audios").glob("*.wav"))
    assert slices
    REPORT["preprocess"] = {"wav_count": len(slices), "audio": [verify_audio(path) for path in slices]}
    if previous is None:
        extracted = invoke(train_source, "_extract_with_toast", 1, {
            "model_name": model_name, "f0_method": "rmvpe", "cpu_cores": 2, "gpu": "0",
            "sampling_rate": "32000", "embedder_model": "contentvec", "include_mutes": 0})
        succeeded(extracted)
    import numpy as np
    groups = {}
    for group in ("f0", "f0_voiced", "extracted"):
        arrays = list((model_root / group).glob("*.npy"))
        assert arrays and all((data := np.load(path, allow_pickle=False)).size and np.isfinite(data).all() for path in arrays)
        groups[group] = len(arrays)
    REPORT["extracted_finite_arrays"] = groups
    if previous is None:
        trained = train_with_progress({
            "terms_checkbox": True, "model_name": model_name, "save_every_epoch": 1,
            "save_only_latest": False, "save_every_weights": True, "total_epoch": 1,
            "sampling_rate": "32000", "batch_size": 1, "gpu": "0", "pretrained": False,
            "cleanup": False, "cache_dataset_in_gpu": False, "custom_pretrained": False,
            "vocoder": "HiFi-GAN", "checkpointing": True, "shutdown_check": False})
        succeeded(trained)
    import torch
    exports = list(model_root.glob(model_name + "_1e_*s.pth"))
    indexes = list(model_root.glob("*.index"))
    assert exports and indexes and all(path.stat().st_size for path in indexes)
    checkpoint = torch.load(exports[-1], map_location="cpu", weights_only=False)
    tensors = [value for value in checkpoint["weight"].values() if torch.is_tensor(value)]
    assert tensors and all(bool(torch.isfinite(value).all()) for value in tensors)
    REPORT["trained"] = {"path": str(exports[-1]), "bytes": exports[-1].stat().st_size,
                         "tensor_count": len(tensors), "finite": True,
                         "indexes": [{"path": str(path), "bytes": path.stat().st_size} for path in indexes]}
    del checkpoint, tensors

    # Exercise Gradio's upload route and its original audio-import callback.
    boundary = "ApplioSmoke" + RUN_ID
    upload_name = "core-smoke-" + RUN_ID + ".wav"
    audio = WORKSPACE / "datasets/synthetic-speech/voice.wav"
    payload = ("--" + boundary + '\r\nContent-Disposition: form-data; name="files"; filename="' + upload_name + '"\r\nContent-Type: audio/wav\r\n\r\n').encode() + audio.read_bytes() + ("\r\n--" + boundary + "--\r\n").encode()
    _, raw = api_request("upload_audio", "POST", "/upload", raw=payload,
                         headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
    uploaded = json.loads(raw)
    assert uploaded and isinstance(uploaded[0], str)
    imported = invoke(infer_source, "save_to_wav2", 2, {"upload_audio": {
        "path": uploaded[0], "orig_name": upload_name, "meta": {"_type": "gradio.FileData"}}})
    input_audio = imported[0]
    if isinstance(input_audio, dict):
        input_audio = input_audio.get("value", input_audio.get("path"))
    assert isinstance(input_audio, str) and input_audio
    output = WORKSPACE / "outputs" / ("core-smoke-" + RUN_ID + ".wav")
    inferred = invoke(infer_source, "enforce_terms", 2, {
        "terms_checkbox": True, "pitch": 0, "index_rate": 0, "f0_method": "rmvpe",
        "audio": input_audio, "output_path": str(output), "model_file": str(exports[-1]),
        "index_file": "", "export_format": "WAV", "embedder_model": "contentvec",
        "autotune": False, "proposed_pitch": False, "formant_shifting": False,
        "cleanup_mode": "off"}, required_input="audio")
    succeeded(inferred)
    REPORT["inference"] = verify_audio(output)
    audio_result = inferred[1]
    assert isinstance(audio_result, dict) and audio_result.get("path"), inferred
    download_path = PREFIX + API + "/file=" + quote(audio_result["path"], safe="/")
    response_headers, downloaded = request("download_inference", "GET", download_path)
    assert hashlib.sha256(downloaded).digest() == hashlib.sha256(output.read_bytes()).digest()
    assert downloaded[:4] == b"RIFF" and downloaded[8:12] == b"WAVE"
    (OUT / "downloaded-inference.wav").write_bytes(downloaded)
    range_headers, partial = request("range_inference", "GET", download_path,
                                      headers={"Range": "bytes=0-127"}, expected=206)
    assert partial == downloaded[:128] and range_headers["content-range"].startswith("bytes 0-127/")
    request("anonymous_result_denied", "GET", download_path,
            headers={"Authorization": "Bearer invalid"}, expected=401)

    # The archive contains a genuine exported inference checkpoint and index.
    source = OUT / "source"
    source.mkdir()
    fixture = WORKSPACE / "models/GpuSmoke/GpuSmoke_1e_13s.pth"
    archive = source / ("NativeDownload" + RUN_ID.replace("-", "") + ".zip")
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_STORED) as zipped:
        zipped.write(fixture, "SmokeModel.pth")
        zipped.write(WORKSPACE / "models/GpuSmoke/GpuSmoke.index", "SmokeModel.index")
    server = http.server.ThreadingHTTPServer(("0.0.0.0", 8765), functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(source)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        downloaded_model = invoke("tabs/download/download.py", "_download_with_toast", 1,
                                  {"model_link": "http://127.0.0.1:8765/" + archive.name})
        succeeded(downloaded_model)
    finally:
        server.shutdown()
        server.server_close()
    ledger = json.loads((WORKSPACE / ".downloaded_models.json").read_text())
    source_hash = hashlib.sha256(fixture.read_bytes()).hexdigest()
    entries = models()
    personal = [entry for entry in entries if entry["scope"] == "personal" and "NativeDownload" in entry["rel_path"] and entry["name"].endswith(".pth")]
    assert len(personal) == 1, personal
    entry = personal[0]
    assert entry["origin"] == "downloaded" and entry["can_publish"] and not entry["published"]
    assert ledger[entry["rel_path"]] == source_hash
    _, raw = request("publish_downloaded_model", "POST", "/api/applio/models/publish", data={"rel_path": entry["rel_path"]})
    assert json.loads(raw)["ok"]
    public = [item for item in models() if item["scope"] == "public" and item["name"] == entry["name"]]
    assert len(public) == 1
    shared = Path("/public") / public[0]["rel_path"]
    assert hashlib.sha256(shared.read_bytes()).hexdigest() == source_hash
    refreshed = invoke(infer_source, "change_choices", 5, {"model_file": str(exports[-1])})
    choices = [item[1] if isinstance(item, list) else item for item in refreshed[0]["choices"]]
    public_choices = [item for item in choices if "_public/" in item and item.endswith("/" + entry["name"])]
    assert len(public_choices) == 1, public_choices
    public_output = WORKSPACE / "outputs" / ("core-public-" + RUN_ID + ".wav")
    public_inferred = invoke(infer_source, "enforce_terms", 2, {
        "terms_checkbox": True, "pitch": 0, "index_rate": 0, "f0_method": "rmvpe",
        "audio": input_audio, "output_path": str(public_output), "model_file": public_choices[0],
        "index_file": "", "export_format": "WAV", "embedder_model": "contentvec",
        "autotune": False, "proposed_pitch": False, "formant_shifting": False,
        "cleanup_mode": "off"}, required_input="audio")
    succeeded(public_inferred)
    REPORT["public_inference"] = verify_audio(public_output)
    try:
        with shared.open("ab") as stream:
            stream.write(b"should-never-be-written")
    except OSError:
        pass
    else:
        raise AssertionError("Public models unexpectedly writable from Applio")
    _, raw = request("withdraw_public_model", "POST", "/api/applio/models/unpublish", data={"model_id": entry["model_id"]})
    assert json.loads(raw)["ok"] and not shared.exists()
    refreshed = invoke(infer_source, "change_choices", 5, {"model_file": str(exports[-1])})
    assert not any("_public/" in str(item) and entry["name"] in str(item) for item in refreshed[0]["choices"])
    remaining = models()
    assert any(item["model_id"] == entry["model_id"] and not item["published"] for item in remaining)
    private = next(item for item in remaining if item["rel_path"].endswith(exports[-1].name))
    request("trained_model_stays_private", "POST", "/api/applio/models/publish",
            data={"rel_path": private["rel_path"]}, expected=403)
    REPORT["native_download"] = {"archive": str(archive), "bytes": archive.stat().st_size,
                                  "model_sha256": source_hash, "ledger_path": entry["rel_path"],
                                  "published_and_withdrawn": True, "public_readonly": True}

    # Request stop while the first of three short files is being converted.
    batch_input = WORKSPACE / "datasets" / ("batch-" + RUN_ID)
    batch_output = WORKSPACE / "outputs" / ("batch-" + RUN_ID)
    batch_input.mkdir()
    batch_output.mkdir()
    import soundfile as sf
    samples, rate = sf.read(audio)
    for index in range(3):
        sf.write(batch_input / f"{index}.wav", samples[:rate * 5], rate)
    endpoint, values, evidence = callback(infer_source, "enforce_terms_batch", 1, {
        "terms_checkbox_batch": True, "pitch_batch": 0, "index_rate_batch": 0,
        "f0_method_batch": "rmvpe", "input_folder_batch": str(batch_input),
        "output_folder_batch": str(batch_output), "model_file": str(exports[-1]), "index_file": "",
        "export_format_batch": "WAV", "embedder_model_batch": "contentvec", "autotune_batch": False,
        "proposed_pitch_batch": False, "formant_shifting_batch": False, "cleanup_mode_batch": "off"})
    job = submit(endpoint, values, evidence)
    # Opening the SSE reader triggers processing for the simple-call protocol.
    result_holder = []
    failure_holder = []
    def drain():
        try:
            result_holder.append(complete(job))
        except BaseException as error:
            failure_holder.append(error)
    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    marker = ("Converting audio '" + str(batch_input) + "/").encode()
    deadline = time.monotonic() + 90
    started_audio = False
    while reader.is_alive() and time.monotonic() < deadline:
        for log in (WORKSPACE / ".runtime/tmp").glob("applio-terminal-*/session.log"):
            with log.open("rb") as stream:
                stream.seek(max(0, log.stat().st_size - 64 * 1024))
                if marker in stream.read():
                    started_audio = True
                    break
        if started_audio:
            break
        time.sleep(0.01)
    assert started_audio, "Batch did not reach actual first-audio conversion"
    invoke(infer_source, "stop_infer", 0)
    reader.join(240)
    assert not reader.is_alive() and not failure_holder, failure_holder
    assert result_holder and "停止" in result_holder[0][0], result_holder
    results = sorted(batch_output.glob("*.wav"))
    assert 0 < len(results) < 3, results
    REPORT["batch_cancel"] = {"stop_after_audio_started": True, "completed_files": len(results),
                              "audio": [verify_audio(path) for path in results]}
    request("config_after_cancel", "GET", PREFIX + "/config")
    return {"gradio_version": CONFIG["version"], "protocol": CONFIG["protocol"], "model_name": model_name}


try:
    REPORT["native"] = run()
    REPORT["ok"] = True
except BaseException as error:
    REPORT["error"] = type(error).__name__ + ": " + str(error)
    traceback.print_exc()
finally:
    if TOKEN:
        try:
            request("logout", "POST", "/api/auth/logout")
        except BaseException:
            REPORT["logout_failed"] = True
            REPORT["ok"] = False
    save("workflow-report.json", REPORT)
    summary = {key: REPORT[key] for key in ("ok", "run_id", "error", "native", "training_progress",
                                            "inference", "public_inference", "native_download", "batch_cancel") if key in REPORT}
    summary["report_path"] = str(OUT / "workflow-report.json")
    summary["checks"] = len(CHECKS)
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
raise SystemExit(0 if REPORT["ok"] else 1)
