"""Own one cancellable UVR child process and publish its two output files."""

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import queue
import re
import shutil
import signal
import subprocess
import threading
import time
import uuid

from rvc.lib.workspace import checked_path, managed

from .model import digest_file, regular_file


PYTHON = "/app/.venv-uvr/bin/python"
WORKER = Path(__file__).resolve().with_name("worker.py")
AUDIO_EXTENSIONS = {".wav", ".mp3", ".flac", ".ogg", ".opus", ".m4a", ".mp4", ".aac", ".aif", ".aiff"}
EVENT_PREFIX = "UVR_EVENT "
JOBS = {}
JOBS_LOCK = threading.Lock()


class UvrError(Exception):
    def __init__(self, code, detail=""):
        super().__init__(detail or code)
        self.code = code
        self.detail = detail


class UvrCancelled(Exception):
    pass


@dataclass
class Operation:
    cancelled: threading.Event = field(default_factory=threading.Event)
    consumer_gone: threading.Event = field(default_factory=threading.Event)
    finished: threading.Event = field(default_factory=threading.Event)
    process: subprocess.Popen | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)

    def cancel(self):
        self.cancelled.set()
        with self.lock:
            if self.process is not None and self.process.poll() is None:
                try:
                    os.killpg(self.process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass


def private_directory(path):
    path = Path(checked_path(path, write=True))
    workspace = Path(os.environ["APPLIO_WORKSPACE"]).resolve(strict=True)
    relative = path.relative_to(workspace)
    current = workspace
    for part in relative.parts:
        current = current / part
        checked_path(current, write=True)
        current.mkdir(exist_ok=True)
        checked_path(current, write=True)
        if not current.is_dir():
            raise UvrError("workspace_invalid")
    return path


def personal_audio_choices():
    if not managed():
        return []
    root = Path(os.environ["APPLIO_WORKSPACE"]) / "audios"
    if not root.is_dir():
        return []
    result = []
    for current, directories, files in os.walk(root, followlinks=False):
        directories[:] = [name for name in directories if not (Path(current) / name).is_symlink() and not name.startswith(".")]
        for filename in files:
            path = Path(current) / filename
            if path.suffix.lower() not in AUDIO_EXTENSIONS or filename.startswith("."):
                continue
            try:
                path = regular_file(path)
            except (OSError, ValueError):
                continue
            result.append((str(path.relative_to(root)), str(path)))
    return sorted(result)


def portal_audio_choice(relative):
    """Resolve portal input through the same checked choices as the picker."""
    prefix = "applio/audios/"
    if not isinstance(relative, str) or not relative.startswith(prefix):
        raise UvrError("input_invalid")
    parts = relative[len(prefix):].split("/")
    if any(not part or part in (".", "..") or any(char in part for char in "\\:\x00") for part in parts):
        raise UvrError("input_invalid")
    choices = personal_audio_choices()
    for label, value in choices:
        if label.replace(os.sep, "/") == "/".join(parts):
            choose_input(None, value)
            return choices, value
    raise UvrError("input_invalid")


def choose_input(uploaded, personal):
    if bool(uploaded) == bool(personal):
        raise UvrError("choose_audio")
    try:
        selected = regular_file(uploaded or personal)
    except (OSError, ValueError, TypeError) as error:
        raise UvrError("input_invalid") from error
    workspace = Path(os.environ["APPLIO_WORKSPACE"]).resolve(strict=True)
    if not selected.is_relative_to(workspace) or selected.suffix.lower() not in AUDIO_EXTENSIONS or selected.stat().st_size == 0:
        raise UvrError("input_invalid")
    return selected


def worker_environment(job):
    environment = dict(os.environ)
    paths = {name: private_directory(job / name) for name in ("home", "tmp", "cache", "config", "work")}
    for key in ("HOME",):
        environment[key] = str(paths["home"])
    for key in ("TMPDIR", "TMP", "TEMP"):
        environment[key] = str(paths["tmp"])
    for key in ("XDG_CACHE_HOME", "TORCH_HOME", "HF_HOME", "NUMBA_CACHE_DIR", "MPLCONFIGDIR", "CUDA_CACHE_PATH", "TORCHINDUCTOR_CACHE_DIR", "TRITON_CACHE_DIR", "PYTHONPYCACHEPREFIX"):
        environment[key] = str(private_directory(paths["cache"] / key.lower()))
    environment.update({
        "XDG_CONFIG_HOME": str(paths["config"]),
        "PYTHONPATH": os.environ["APPLIO_CODE_ROOT"],
        "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1",
        "AUDIO_SEPARATOR_MODEL_DIR": str(private_directory(Path(os.environ["APPLIO_WORKSPACE"]) / ".runtime/uvr5")),
        "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
        "OMP_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "1",
    })
    return environment, paths["work"]


def stop_process(operation):
    with operation.lock:
        process = operation.process
    if process is None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    if process.poll() is None:
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
    # The leader may exit before an FFmpeg child; its process group still belongs
    # to this operation and must be empty before releasing the GPU marker.
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    if process.stdout:
        process.stdout.close()


def reserve_output(directory, stem):
    directory = private_directory(directory)
    safe_stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", stem).strip(" .") or "audio"
    while len(safe_stem.encode("utf-8")) > 180:
        safe_stem = safe_stem[:-1]
    for suffix in range(10000):
        name = f"{safe_stem}{f'({suffix})' if suffix else ''}.wav"
        target = directory / name
        checked_path(target, write=True)
        try:
            stream = target.open("xb")
            return target, stream
        except FileExistsError:
            continue
    raise UvrError("output_conflict")


def publish_outputs(job, source, operation):
    workspace = Path(os.environ["APPLIO_WORKSPACE"])
    created = []
    result = {}
    try:
        for kind, folder in (("vocals", "uvr_vocals"), ("instrumental", "uvr_instrumentals")):
            staged = regular_file(job / "stems" / f"{kind}.wav", write=True)
            if staged.stat().st_size <= 44:
                raise UvrError("output_invalid")
            target, stream = reserve_output(workspace / "audios" / folder, source.stem)
            created.append(target)
            with stream, staged.open("rb") as input_stream:
                while block := input_stream.read(1024 * 1024):
                    if operation.cancelled.is_set():
                        raise UvrCancelled()
                    stream.write(block)
            result[kind] = str(target)
        return result
    except BaseException:
        for target in created:
            try:
                Path(checked_path(target, write=True)).unlink(missing_ok=True)
            except (OSError, ValueError):
                pass
        raise


def cleanup_job(job):
    for name in ("home", "tmp", "cache", "config", "work", "stems"):
        path = job / name
        if path.exists():
            try:
                checked_path(path, write=True, recursive=True)
                shutil.rmtree(path)
            except (OSError, ValueError):
                pass
    for name in ("request.json", "engine.log"):
        path = job / name
        try:
            checked_path(path, write=True)
            path.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass


def request_cancel(session):
    with JOBS_LOCK:
        operation = JOBS.get(session)
    if operation is None:
        return False
    operation.cancel()
    return True


def _child_events(job, source, profile, operation):
    environment, work = worker_environment(job)
    private_directory(job / "stems")
    request = job / "request.json"
    with request.open("x", encoding="utf-8") as stream:
        json.dump({"job_id": job.name, "input_path": str(source), "profile": profile}, stream)
    reader_stop = threading.Event()
    lines = queue.Queue(maxsize=128)
    result = None
    try:
        with (job / "engine.log").open("x", encoding="utf-8") as engine_log:
            process = subprocess.Popen([PYTHON, "-B", str(WORKER), "--request", str(request)],
                cwd=work, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=engine_log, text=True, encoding="utf-8", errors="replace", start_new_session=True)
            with operation.lock:
                operation.process = process
            if operation.cancelled.is_set():
                operation.cancel()
            lines = queue.Queue(maxsize=128)
            def read_output():
                try:
                    for line in process.stdout:
                        if line.startswith(EVENT_PREFIX):
                            while not reader_stop.is_set():
                                try:
                                    lines.put(line[len(EVENT_PREFIX):], timeout=0.1)
                                    break
                                except queue.Full:
                                    continue
                except (OSError, ValueError):
                    pass
            reader = threading.Thread(target=read_output, daemon=True)
            reader.start()
            cancelled_at = None
            while process.poll() is None or reader.is_alive() or not lines.empty():
                if operation.cancelled.is_set():
                    cancelled_at = cancelled_at or time.monotonic()
                    if process.poll() is None and time.monotonic() - cancelled_at > 2:
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                try:
                    serialized = lines.get(timeout=0.1)
                except queue.Empty:
                    continue
                try:
                    event = json.loads(serialized)
                except (ValueError, TypeError) as error:
                    raise UvrError("separation_failed", "Invalid UVR worker event") from error
                if event.get("type") == "error":
                    raise UvrError(event.get("code", "separation_failed"), event.get("detail", ""))
                if event.get("type") == "result":
                    result = event["report"]
                else:
                    yield event
            if operation.cancelled.is_set():
                raise UvrCancelled()
            if process.wait() != 0 or result is None:
                engine_log.flush()
                with (job / "engine.log").open("rb") as stream:
                    stream.seek(max(0, (job / "engine.log").stat().st_size - 1500))
                    detail = stream.read().decode("utf-8", errors="replace")
                raise UvrError("separation_failed", detail)
            yield {"type": "worker_result", "report": result}
    finally:
        reader_stop.set()
        # A new GPU operation must not begin until this process group is gone.
        stop_process(operation)


def _run_operation(source, profile, session, operation, events):
    workspace = Path(os.environ["APPLIO_WORKSPACE"])
    job = None
    report = {"ok": False, "state": "waiting", "profile": profile}
    outcome = None
    def send(event):
        while not operation.consumer_gone.is_set():
            try:
                events.put(event, timeout=0.1)
                return
            except queue.Full:
                if event["type"] == "progress":
                    return
    def log_failure(code, detail):
        detail = str(detail)[:1500].replace(str(workspace), "[工作区]")
        detail = detail.replace(os.environ.get("APPLIO_PUBLIC_ROOT", "/public"), "[公共模型]")
        detail = "".join(character for character in detail if ord(character) >= 32 or character in "\n\t")
        print(f"[UVR] {code}: {detail}", flush=True)
    try:
        job = private_directory(workspace / ".runtime/uvr-jobs" / uuid.uuid4().hex)
        report["job_id"] = job.name
        send({"type": "stage", "stage": "waiting"})
        from open_service_bootstrap import workspace_operation
        # This thread owns the RLock and marker for the entire operation. Gradio
        # may resume the public generator on another AnyIO thread after each yield.
        with workspace_operation(workspace, "uvr", cancel_event=operation.cancelled):
            if operation.cancelled.is_set():
                raise UvrCancelled()
            for event in _child_events(job, source, profile, operation):
                if event["type"] == "worker_result":
                    report.update(event["report"])
                else:
                    send(event)
            published = publish_outputs(job, source, operation)
            report.update({"ok": True, "state": "completed", "outputs": {
                name: {"path": str(Path(path).relative_to(workspace)), "sha256": digest_file(Path(path))}
                for name, path in published.items()}})
            outcome = {"type": "complete", "vocals": published["vocals"], "instrumental": published["instrumental"], "report": report}
    except (UvrCancelled, InterruptedError):
        report.update({"state": "cancelled", "cancelled": True})
        outcome = {"type": "cancelled", "report": report}
    except UvrError as error:
        report.update({"state": "failed", "code": error.code, "detail": error.detail})
        outcome = {"type": "error", "code": error.code, "detail": error.detail}
        log_failure(error.code, error.detail)
    except Exception as error:
        report.update({"state": "failed", "code": "separation_failed", "detail": str(error)[:1500]})
        outcome = {"type": "error", "code": "separation_failed", "detail": str(error)[:1500]}
        log_failure("separation_failed", str(error))
    finally:
        stop_process(operation)
        if job is not None:
            try:
                report_path = Path(checked_path(job / "report.json", write=True))
                with report_path.open("x", encoding="utf-8") as stream:
                    json.dump(report, stream, ensure_ascii=False, indent=2)
            except (OSError, ValueError):
                report["report_error"] = True
            cleanup_job(job)
        with JOBS_LOCK:
            if JOBS.get(session) is operation:
                del JOBS[session]
        if outcome is not None:
            send(outcome)
        operation.finished.set()


def separate(uploaded, personal, profile, session):
    if not managed() or os.name != "posix":
        raise UvrError("managed_required")
    if profile not in ("quality", "low_memory"):
        raise UvrError("profile_invalid")
    source = choose_input(uploaded, personal)
    if not Path(PYTHON).is_file():
        raise UvrError("engine_missing")
    operation = Operation()
    with JOBS_LOCK:
        if session in JOBS:
            raise UvrError("already_running")
        JOBS[session] = operation
    events = queue.Queue(maxsize=128)
    thread = threading.Thread(target=_run_operation, args=(source, profile, session, operation, events), daemon=True)
    thread.start()
    received_outcome = False
    try:
        while not operation.finished.is_set() or not events.empty():
            try:
                event = events.get(timeout=0.1)
            except queue.Empty:
                continue
            if event["type"] == "error":
                received_outcome = True
                raise UvrError(event["code"], event.get("detail", ""))
            if event["type"] in ("complete", "cancelled"):
                received_outcome = True
            yield event
    finally:
        operation.consumer_gone.set()
        if not received_outcome:
            operation.cancel()
        thread.join(timeout=10)
