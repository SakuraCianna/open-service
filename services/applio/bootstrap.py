"""Bind Applio's writable paths to one workspace and track verified model downloads."""

import argparse
import ast
from contextlib import contextmanager
import errno
from functools import wraps
import hashlib
import importlib
import json
import os
from pathlib import Path, PurePosixPath
import runpy
import shutil
import stat
import sys
import tempfile
import threading
import uuid
import zipfile


DOWNLOAD_LOCK = threading.RLock()
OPERATION_STATE = threading.local()


def private_directory(workspace, relative):
    target = workspace
    for part in Path(relative).parts:
        if part in (".", "..") or Path(part).is_absolute():
            raise ValueError("Invalid workspace directory")
        target = target / part
        if target.is_symlink():
            raise ValueError("Private directories cannot be symbolic links")
        target.mkdir(exist_ok=True)
        if not target.resolve().is_relative_to(workspace):
            raise ValueError("Private directory escapes workspace")
    return target


def replace_app_link(app, relative, target, preserve=False):
    destination = app / relative
    if not destination.parent.resolve().is_relative_to(app):
        raise ValueError("Application link escapes application directory")
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists() and os.path.samefile(destination, target):
        return
    if destination.is_mount():
        raise ValueError("Unexpected application mount; refusing to replace mounted data")
    if destination.is_symlink():
        if destination.resolve() == target.resolve():
            return
        destination.unlink()
    elif destination.exists():
        if destination.is_dir():
            if preserve:
                shutil.copytree(destination, target, dirs_exist_ok=True,
                                ignore=shutil.ignore_patterns(".gitkeep"),
                                copy_function=lambda src, dst: dst if Path(dst).exists() else shutil.copy2(src, dst))
            backup = app / ".open-service-image" / relative
            backup.parent.mkdir(parents=True, exist_ok=True)
            if backup.exists() or backup.is_symlink():
                backup = backup.with_name(backup.name + "." + uuid.uuid4().hex)
            try:
                destination.rename(backup)
            except OSError as error:
                if error.errno != errno.EXDEV:
                    raise
                # OverlayFS can reject renaming image-layer directories. The mount
                # guard above has already excluded writable user bind mounts.
                shutil.copytree(destination, backup, symlinks=True)
                shutil.rmtree(destination)
        else:
            destination.unlink()
    destination.symlink_to(target, target_is_directory=target.is_dir())


def link_public_files(source, destination, trusted=None):
    if not source.is_dir():
        return
    source_root = source.resolve()
    for entry in source.iterdir():
        # Public pools may contain administrator-created links; never follow them out of the pool.
        if entry.is_symlink() or not entry.resolve().is_relative_to(source_root):
            continue
        target = destination / entry.name
        if entry.is_dir():
            if target.is_symlink() or (target.exists() and not target.is_dir()):
                continue
            target.mkdir(exist_ok=True)
            link_public_files(entry, target, trusted)
        elif entry.is_file():
            if not target.exists() and not target.is_symlink():
                target.symlink_to(entry.resolve())
            if trusted is not None and target.is_symlink() and target.resolve() == entry.resolve():
                trusted[str(target)] = str(entry.resolve())


def remove_legacy_audio_placeholder(workspace):
    if sys.platform != "linux":
        return False
    workspace = Path(workspace).absolute()
    if ".." in workspace.parts:
        return False
    opened = []
    try:
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        directory = os.open(workspace.anchor, flags)
        opened.append(directory)
        for part in (*workspace.parts[1:], "audios", "audio-others"):
            directory = os.open(part, flags, dir_fd=directory)
            opened.append(directory)
        marker = os.open(".gitkeep", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory)
        opened.append(marker)
        metadata = os.fstat(marker)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size != 0:
            return False
        current = os.stat(".gitkeep", dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISREG(current.st_mode) or current.st_size != 0 or (current.st_dev, current.st_ino) != (metadata.st_dev, metadata.st_ino):
            return False
        # Only this image-seeded entry is eligible; user directories are never scanned.
        os.unlink(".gitkeep", dir_fd=directory)
        return True
    except OSError:
        return False
    finally:
        for descriptor in reversed(opened):
            os.close(descriptor)


def prepare_workspace(app, workspace, public):
    app = app.resolve(strict=True)
    workspace_input = workspace
    workspace = workspace.resolve(strict=True)
    if workspace == app or workspace.is_relative_to(app):
        raise ValueError("Workspace must be mounted separately from application code")
    directories = [
        "models", "audios/uvr_vocals", "audios/uvr_instrumentals", "outputs", "datasets",
        ".runtime/cache", ".runtime/config", ".runtime/tmp", ".runtime/gradio", ".runtime/home",
        ".runtime/pretraineds/hifi-gan", ".runtime/pretraineds/refinegan",
        ".runtime/pretraineds/custom", ".runtime/predictors", ".runtime/embedders/contentvec",
        ".runtime/embedders/embedders_custom", ".runtime/uvr5",
        ".runtime/presets", ".runtime/formant_shift", ".runtime/formant", ".runtime/work",
    ]
    for relative in directories:
        private_directory(workspace, relative)
    runtime = workspace / ".runtime"
    for key, value in {
        "APPLIO_LOGS_DIR": workspace / "models",
        "APPLIO_ROOT": app,
        "APPLIO_CODE_ROOT": app,
        "APPLIO_WORKSPACE": workspace,
        "APPLIO_PUBLIC_ROOT": public.resolve(),
        "APPLIO_WORK_DIR": runtime / "work",
        "APPLIO_MANAGED": "1",
        "APPLIO_BOOTSTRAP_FILE": Path(__file__).resolve(),
        "APPLIO_INFER_PID_FILE": runtime / "infer.pid",
        "APPLIO_CONFIG_FILE": runtime / "config/applio.json",
        "HOME": runtime / "home",
        "XDG_CACHE_HOME": runtime / "cache",
        "XDG_CONFIG_HOME": runtime / "config",
        "HF_HOME": runtime / "cache/huggingface",
        "TORCH_HOME": runtime / "cache/torch",
        "TORCHINDUCTOR_CACHE_DIR": runtime / "cache/torchinductor",
        "TRITON_CACHE_DIR": runtime / "cache/triton",
        "CUDA_CACHE_PATH": runtime / "cache/cuda",
        "PIP_CACHE_DIR": runtime / "cache/pip",
        "NUMBA_CACHE_DIR": runtime / "cache/numba",
        "MPLCONFIGDIR": runtime / "config/matplotlib",
        "GRADIO_TEMP_DIR": runtime / "gradio",
        "TMPDIR": runtime / "tmp",
        "TEMP": runtime / "tmp",
        "TMP": runtime / "tmp",
        "UVR_OUTPUT_DIR": workspace / "audios",
        "PYTHONPYCACHEPREFIX": runtime / "cache/python",
    }.items():
        os.environ[key] = str(value)
    tempfile.tempdir = str(runtime / "tmp")
    sys.pycache_prefix = str(runtime / "cache/python")

    config = runtime / "config/applio.json"
    if config.is_symlink():
        raise ValueError("Workspace configuration cannot be a symbolic link")
    if not config.exists():
        template = app / "assets/config_template.json"
        data = json.loads(template.read_text(encoding="utf-8")) if template.exists() else {}
    else:
        data = json.loads(config.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Invalid Applio configuration")
    data["logs_dir"] = str(workspace / "models")
    data.pop("logs_move_from", None)
    config.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    links = {
        "logs": "models", "assets/audios": "audios", "audios": "audios",
        "outputs": "outputs", "assets/datasets": "datasets", "datasets": "datasets",
        "uvr_vocals_out": "audios/uvr_vocals", "uvr_instrumentals_out": "audios/uvr_instrumentals",
        "rvc/models/pretraineds": ".runtime/pretraineds",
        "rvc/models/predictors": ".runtime/predictors",
        "rvc/models/embedders": ".runtime/embedders",
        "rvc/models/uvr5": ".runtime/uvr5",
        "rvc/models/formant": ".runtime/formant",
        "assets/presets": ".runtime/presets", "assets/formant_shift": ".runtime/formant_shift",
    }
    trusted = {}
    for relative, target in links.items():
        replace_app_link(app, relative, workspace / target, preserve=True)
        trusted[str(app / relative)] = str((workspace / target).resolve())
    remove_legacy_audio_placeholder(workspace_input)
    replace_app_link(app, "assets/config.json", config)
    trusted[str(app / "assets/config.json")] = str(config.resolve())
    # Scripts keep their relative resource names, while incidental outputs and
    # subprocess-created caches land in the private working directory.
    work = runtime / "work"
    for name, target in {"assets": app / "assets", "rvc": app / "rvc",
                         "logs": workspace / "models", "audios": workspace / "audios",
                         "outputs": workspace / "outputs", "datasets": workspace / "datasets"}.items():
        link = work / name
        if link.is_symlink() and link.resolve() == target.resolve():
            trusted[str(link)] = str(target.resolve())
            continue
        if link.exists() or link.is_symlink():
            raise ValueError("Unexpected entry in the managed script working directory")
        link.symlink_to(target, target_is_directory=True)
        trusted[str(link)] = str(target.resolve())
    for pool, target in [("pretraineds", "pretraineds"), ("predictors", "predictors"), ("embedders", "embedders")]:
        link_public_files(public / "applio_pretrained" / pool, runtime / target, trusted)
    link_public_files(public / "uvr5_models", runtime / "uvr5", trusted)
    public_models = public / "applio_models"
    alias = workspace / "models/_public"
    if public_models.is_dir() and not public_models.is_symlink() and not alias.exists() and not alias.is_symlink():
        alias.symlink_to(public_models.resolve(), target_is_directory=True)
    if public_models.is_dir() and alias.is_symlink() and alias.resolve() == public_models.resolve():
        trusted[str(alias)] = str(public_models.resolve())
    os.environ["APPLIO_TRUSTED_LINKS"] = json.dumps(trusted, separators=(",", ":"))
    print("[open-service-applio] Private workspace initialized", flush=True)


@contextmanager
def registry_lock(workspace, relative=".downloaded_models.lock", cancel_event=None):
    path = workspace / relative
    if path.is_symlink():
        raise ValueError("Download registry lock cannot be a symbolic link")
    with path.open("a+b") as stream:
        if os.name == "posix":
            import fcntl
            if cancel_event is None:
                fcntl.flock(stream, fcntl.LOCK_EX)
            else:
                while True:
                    if cancel_event.is_set():
                        raise InterruptedError("Operation cancelled while waiting for the GPU")
                    try:
                        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if cancel_event.wait(0.1):
                            raise InterruptedError("Operation cancelled while waiting for the GPU")
        else:
            import msvcrt
            stream.seek(0, os.SEEK_END)
            if stream.tell() == 0:
                stream.write(b"\0")
                stream.flush()
            stream.seek(0)
            if cancel_event is None:
                msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)
            else:
                while True:
                    if cancel_event.is_set():
                        raise InterruptedError("Operation cancelled while waiting for the GPU")
                    try:
                        msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                        break
                    except OSError as error:
                        if error.errno not in (errno.EACCES, errno.EAGAIN):
                            raise
                        if cancel_event.wait(0.1):
                            raise InterruptedError("Operation cancelled while waiting for the GPU")
        try:
            if cancel_event is not None and cancel_event.is_set():
                raise InterruptedError("Operation cancelled while waiting for the GPU")
            yield
        finally:
            if os.name == "posix":
                fcntl.flock(stream, fcntl.LOCK_UN)
            else:
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)


def record_download_result(workspace, result, download_root=None):
    if not isinstance(result, (tuple, list)) or len(result) != 2:
        raise ValueError("The official model downloader did not return model paths")
    model_root = (workspace / "models").resolve(strict=True)
    records = {}
    for group in result:
        if not isinstance(group, (tuple, list)):
            raise ValueError("Invalid official downloader path list")
        for value in group:
            path = Path(value).resolve(strict=True)
            if not path.is_relative_to(model_root) or not path.is_file() or path.suffix.lower() not in (".pth", ".index"):
                raise ValueError("Downloaded model path escapes the personal model directory")
            if download_root is not None and not path.is_relative_to(download_root):
                raise ValueError("The downloader returned a pre-existing model outside its new download directory")
            before = path.stat()
            hasher = hashlib.sha256()
            with path.open("rb") as stream:
                for block in iter(lambda: stream.read(64 * 1024), b""):
                    hasher.update(block)
            after = path.stat()
            if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                raise ValueError("Downloaded model changed while hashing")
            key = "applio/models/" + path.relative_to(model_root).as_posix()
            records[key] = hasher.hexdigest()
    if not records:
        raise ValueError("The official downloader did not return any model files")
    manifest = workspace / ".downloaded_models.json"
    with registry_lock(workspace):
        if manifest.is_symlink():
            raise ValueError("Download registry cannot be a symbolic link")
        data = json.loads(manifest.read_text(encoding="utf-8")) if manifest.exists() else {}
        if not isinstance(data, dict):
            raise ValueError("Invalid download registry")
        data.update(records)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=workspace, prefix=".downloads-", delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(data, stream, ensure_ascii=False, sort_keys=True)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, manifest)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


def assert_model_path(model_root, path):
    if not path.is_relative_to(model_root):
        raise ValueError("Archive output escapes the personal model directory")
    current = model_root
    for part in path.relative_to(model_root).parts:
        current = current / part
        try:
            metadata = current.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & 0x400:
            raise ValueError("Archive output contains a link or reparse point")
        if current != path and not current.is_dir():
            raise ValueError("Archive output parent is not a directory")


def safe_extract(workspace, zipfile_path, unzips_path, extraction_root=None):
    temporary = None
    try:
        model_root = (workspace / "models").resolve(strict=True)
        allowed_root = model_root if extraction_root is None else extraction_root
        archive = Path(zipfile_path).absolute()
        if archive.is_symlink() or not archive.resolve(strict=True).is_relative_to(allowed_root):
            raise ValueError("Archive is outside the personal model directory")
        destination_raw = Path(unzips_path).absolute()
        # The app/logs entry itself is an intentional personal bind or alias; all
        # components beneath the resolved private root must remain ordinary paths.
        if destination_raw.is_relative_to(model_root):
            assert_model_path(model_root, destination_raw)
        destination = destination_raw.resolve()
        assert_model_path(model_root, destination)
        if not destination.is_relative_to(allowed_root) or destination == allowed_root:
            raise ValueError("Archives require a dedicated model subdirectory")
        if destination.exists():
            for current, directories, files in os.walk(destination, followlinks=False):
                for name in directories + files:
                    assert_model_path(model_root, Path(current) / name)
        entries = []
        kinds = {}
        with zipfile.ZipFile(archive) as package:
            for member in package.infolist():
                name = member.orig_filename
                if not name or name.startswith("/") or "\\" in name or ":" in name \
                        or any(ord(character) < 32 for character in name) \
                        or any(part == ".." for part in name.split("/")):
                    raise ValueError("Archive contains an unsafe member name")
                mode = member.external_attr >> 16
                if stat.S_ISLNK(mode) or stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR):
                    raise ValueError("Archive contains a link or special file")
                relative = PurePosixPath(name)
                target = destination.joinpath(*relative.parts)
                assert_model_path(model_root, target)
                if not target.resolve().is_relative_to(destination):
                    raise ValueError("Archive member escapes extraction directory")
                if target in kinds and kinds[target] != member.is_dir():
                    raise ValueError("Archive contains conflicting paths")
                kinds[target] = member.is_dir()
                entries.append((member, target))
            for target, is_directory in kinds.items():
                for parent in target.parents:
                    if parent == model_root:
                        break
                    if parent in kinds and not kinds[parent]:
                        raise ValueError("Archive has a file as a parent directory")
                if target.exists() and target.is_dir() != is_directory:
                    raise ValueError("Archive conflicts with an existing path")
            # No directory or file is created until every archive member has passed validation.
            for member, target in entries:
                parent = target if member.is_dir() else target.parent
                private_directory(model_root, parent.relative_to(model_root))
                if member.is_dir():
                    continue
                assert_model_path(model_root, target)
                with tempfile.NamedTemporaryFile(dir=parent, prefix=".extract-", delete=False) as output:
                    temporary = Path(output.name)
                    with package.open(member) as source:
                        shutil.copyfileobj(source, output, length=64 * 1024)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, target)
                temporary = None
        archive.unlink()
        return True
    except Exception as error:
        print(f"[open-service-applio] Unsafe or damaged model archive: {type(error).__name__}", flush=True)
        return False
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def process_identity(pid):
    if os.name != "posix":
        return None
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[19]
    except (OSError, IndexError):
        return None


def process_alive(pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        kernel.OpenProcess.restype = ctypes.c_void_p
        kernel.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            return bool(kernel.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def busy_status(workspace):
    directory = workspace / ".active_jobs"
    if not directory.exists():
        return False
    if directory.is_symlink() or not directory.resolve().is_relative_to(workspace.resolve()):
        raise ValueError("Invalid active-job directory")
    for marker in directory.glob("*.json"):
        if marker.is_symlink():
            raise ValueError("Active-job markers cannot be symbolic links")
        try:
            job = json.loads(marker.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return True
        if not isinstance(job, dict):
            return True
        pid = job.get("pid")
        identity = job.get("process_start")
        if process_alive(pid) and (identity is None or process_identity(pid) == identity):
            return True
        marker.unlink(missing_ok=True)
    return False


@contextmanager
def workspace_operation(workspace, operation, cancel_event=None):
    if cancel_event is None:
        DOWNLOAD_LOCK.acquire()
    else:
        while not DOWNLOAD_LOCK.acquire(timeout=0.1):
            if cancel_event.is_set():
                raise InterruptedError("Operation cancelled while waiting for the GPU")
    try:
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("Operation cancelled while waiting for the GPU")
        depth = getattr(OPERATION_STATE, "depth", 0)
        if depth:
            OPERATION_STATE.depth = depth + 1
            try:
                yield
            finally:
                OPERATION_STATE.depth = depth
            return
        private_directory(workspace, ".runtime")
        directory = private_directory(workspace, ".active_jobs")
        with registry_lock(workspace, ".runtime/gpu-operation.lock", cancel_event=cancel_event):
            marker = directory / (uuid.uuid4().hex + ".json")
            with marker.open("x", encoding="utf-8") as stream:
                json.dump({"pid": os.getpid(), "operation": operation, "process_start": process_identity(os.getpid())}, stream)
            OPERATION_STATE.depth = 1
            try:
                yield
            finally:
                OPERATION_STATE.depth = 0
                marker.unlink(missing_ok=True)
    finally:
        DOWNLOAD_LOCK.release()


def tracked_pipeline(workspace):
    module = importlib.import_module("rvc.lib.tools.model_download")
    module.extract = lambda archive, destination: safe_extract(workspace, archive, destination)
    original = module.model_download_pipeline

    @wraps(original)
    def download(url, *args, **kwargs):
        with workspace_operation(workspace, "download"):
            model_root = (workspace / "models").resolve(strict=True)
            isolated = private_directory(model_root, Path("downloads") / uuid.uuid4().hex)
            zips = private_directory(isolated, "zips")
            absent = object()
            saved = {name: getattr(module, name, absent) for name in ("file_path", "zips_path", "get_logs_dir", "extract")}
            previous_cwd = Path.cwd()
            module.file_path = str(isolated)
            module.zips_path = str(zips)
            module.get_logs_dir = lambda: str(isolated)
            module.extract = lambda archive, destination: safe_extract(workspace, archive, destination, extraction_root=isolated)
            try:
                result = original(url, *args, **kwargs)
                record_download_result(workspace, result, download_root=isolated)
                return result
            finally:
                for name, value in saved.items():
                    if value is absent:
                        delattr(module, name)
                    else:
                        setattr(module, name, value)
                os.chdir(previous_cwd)

    module.model_download_pipeline = download
    return download


def install_download_tracking(workspace):
    download = tracked_pipeline(workspace)
    core = importlib.import_module("core")
    original = core.run_download_script

    @wraps(original)
    def run_download_script(model_link):
        try:
            download(model_link)
            return "Model downloaded successfully."
        except Exception as error:
            print(f"[open-service-applio] Model download failed: {type(error).__name__}", flush=True)
            return "An error occurred downloading the model. Please check the console logs for more details."

    core.run_download_script = run_download_script
    for name in ("run_infer_script", "run_batch_infer_script", "run_train_script",
                 "run_preprocess_script", "run_extract_script", "run_index_script", "run_tts_script",
                 "run_prerequisites_script"):
        original_job = getattr(core, name, None)
        if original_job is None:
            continue

        def wrap_job(function, operation):
            @wraps(function)
            def run(*args, **kwargs):
                with workspace_operation(workspace, operation):
                    return function(*args, **kwargs)
            return run

        setattr(core, name, wrap_job(original_job, name))


def app_arguments(app_path, extra):
    constants = {node.value for node in ast.walk(ast.parse(app_path.read_text(encoding="utf-8")))
                 if isinstance(node, ast.Constant) and isinstance(node.value, str)}
    args = list(extra)
    if "--port" not in args:
        args.extend(["--port", "7860"])
    if "--server-name" in constants:
        if "--server-name" not in args:
            args.extend(["--server-name", "0.0.0.0"])
    elif "--listen" in constants:
        if "--server-name" in args:
            position = args.index("--server-name")
            del args[position:position + 2]
        if "--listen" not in args:
            args.append("--listen")
    else:
        raise RuntimeError("This Applio version has no supported external-listen option")
    return [str(app_path), *args]


def runtime_paths():
    if os.name != "posix" or not Path("/.dockerenv").is_file():
        raise RuntimeError("Launch the sandbox bootstrap inside the managed Docker container")
    return Path("/app"), Path("/workspace"), Path("/public")


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--download")
    parser.add_argument("--prepare", action="store_true")
    parser.add_argument("--busy", action="store_true")
    args, extra = parser.parse_known_args(argv)
    app, workspace, public = runtime_paths()
    if args.busy:
        print("busy" if busy_status(workspace) else "idle")
        return 0
    prepare_workspace(app, workspace, public)
    os.chdir(app)
    sys.path.insert(0, str(app))
    if args.prepare:
        return 0
    if args.download:
        try:
            tracked_pipeline(workspace)(args.download)
            return 0
        except Exception as error:
            print(f"[open-service-applio] Model download failed: {type(error).__name__}", file=sys.stderr)
            return 1
    sys.modules["open_service_bootstrap"] = sys.modules[__name__]
    install_download_tracking(workspace)
    app_path = app / "app.py"
    sys.argv = app_arguments(app_path, extra)
    runpy.run_path(str(app_path), run_name="__main__")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
