import hashlib
import ast
import errno
import io
import importlib.util
import json
import os
import re
import stat
import subprocess
import shutil
import sys
import threading
import time
from pathlib import Path
import tempfile
import types
import unittest
import zipfile
from contextlib import redirect_stdout
from urllib.parse import quote
from unittest import mock


SPEC = importlib.util.spec_from_file_location("open_service_bootstrap", Path(__file__).with_name("bootstrap.py"))
bootstrap = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bootstrap)

WORKSPACE_SPEC = importlib.util.spec_from_file_location("applio_workspace", Path(__file__).with_name("upstream") / "rvc/lib/workspace.py")
paths = importlib.util.module_from_spec(WORKSPACE_SPEC)
WORKSPACE_SPEC.loader.exec_module(paths)


def source_functions(relative, names, namespace, class_name=None):
    source = Path(__file__).with_name("upstream") / relative
    tree = ast.parse(source.read_text(encoding="utf-8"))
    body = tree.body
    if class_name:
        body = next(node.body for node in body if isinstance(node, ast.ClassDef) and node.name == class_name)
    selected = [node for node in body if isinstance(node, ast.FunctionDef) and node.name in names]
    if len(selected) != len(names):
        raise AssertionError("Missing production callback")
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(source), "exec"), namespace)
    return types.SimpleNamespace(**namespace)


class WorkspaceBoundaryTests(unittest.TestCase):
    def setUp(self):
        # Match bootstrap.main's code-root imports inside production callbacks.
        import_path = mock.patch.object(sys, "path", [str(Path(__file__).with_name("upstream").resolve()), *sys.path])
        import_path.start()
        self.addCleanup(import_path.stop)
        project = Path(__file__).resolve().parents[2]
        root = project / "target/applio-tests"
        root.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=root)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.workspace = self.root / "workspace"
        self.app = self.root / "app"
        self.public = self.root / "public"
        for directory in (self.workspace / "models", self.workspace / "outputs", self.workspace / ".runtime/work", self.app, self.public):
            directory.mkdir(parents=True, exist_ok=True)
        environment = mock.patch.dict(os.environ, {
            "APPLIO_WORKSPACE": str(self.workspace), "APPLIO_CODE_ROOT": str(self.app),
            "APPLIO_PUBLIC_ROOT": str(self.public), "APPLIO_WORK_DIR": str(self.workspace / ".runtime/work"),
            "HOME": str(self.workspace / ".runtime/home"), "TMPDIR": str(self.workspace / ".runtime/tmp"),
            "APPLIO_TRUSTED_LINKS": "{}",
        })
        environment.start()
        self.addCleanup(environment.stop)
        paths.BATCH_CANCEL.clear()
        self.addCleanup(paths.BATCH_CANCEL.clear)

    def trust_links(self, *links):
        trusted = json.loads(os.environ["APPLIO_TRUSTED_LINKS"])
        trusted.update({str(link): str(link.resolve()) for link in links})
        os.environ["APPLIO_TRUSTED_LINKS"] = json.dumps(trusted)

    def core(self, *names, **namespace):
        values = {"workspace_paths": paths.workspace_paths, "managed": paths.managed, "BATCH_CANCEL": paths.BATCH_CANCEL,
                  "subprocess_options": paths.subprocess_options, "os": os, "subprocess": subprocess,
                  "sys": sys, "logs_path": str(self.workspace / "models")}
        values.update(namespace)
        return source_functions("core.py", names, values)

    def test_controlled_app_links_and_public_weights_remain_readable(self):
        (self.app / "logs").symlink_to(self.workspace / "models", target_is_directory=True)
        (self.workspace / "models/_public").symlink_to(self.public, target_is_directory=True)
        self.trust_links(self.app / "logs", self.workspace / "models/_public")
        weight = self.public / "voice.pth"
        weight.write_bytes(b"public weight")
        self.assertEqual(paths.checked_path("logs/_public/voice.pth"), str(weight))
        self.assertEqual(paths.checked_path(str(weight)), str(weight))
        self.assertEqual(paths.checked_path("logs/voice.wav", write=True), str(self.workspace / "models/voice.wav"))

    def test_audio_list_includes_uvr_stems_but_excludes_outputs_and_untrusted_links(self):
        audio = self.workspace / "audios"
        for directory in (audio, audio / "uvr_vocals", audio / "uvr_instrumentals", audio / "other"):
            directory.mkdir(parents=True, exist_ok=True)
        original = audio / "original.WAV"
        vocals = audio / "uvr_vocals/song_vocals.wav"
        instrumental = audio / "uvr_instrumentals/song_instrumental.wav"
        for path in (original, vocals, instrumental, audio / "song_output.wav", audio / "other/hidden.wav"):
            path.write_bytes(b"audio")
        outside = self.root / "outside.wav"
        outside.write_bytes(b"outside")
        (audio / "linked.wav").symlink_to(outside)
        (audio / "inside-link.wav").symlink_to(original)
        self.assertEqual(paths.list_audio_paths(audio, {"wav"}), sorted(map(str, (original, vocals, instrumental))))

    def test_cancelling_a_queued_gpu_operation_does_not_wait_for_the_running_job(self):
        failures = []
        cancel = threading.Event()
        started = threading.Event()

        def waiting_operation():
            started.set()
            try:
                with bootstrap.workspace_operation(self.workspace, "uvr", cancel_event=cancel):
                    failures.append("unexpectedly_started")
            except InterruptedError:
                failures.append("cancelled")

        with bootstrap.workspace_operation(self.workspace, "training"):
            worker = threading.Thread(target=waiting_operation)
            worker.start()
            self.assertTrue(started.wait(1))
            cancel.set()
            worker.join(2)
            self.assertFalse(worker.is_alive())
            self.assertEqual(failures, ["cancelled"])
            self.assertTrue(bootstrap.busy_status(self.workspace))
        self.assertFalse(bootstrap.busy_status(self.workspace))

    @unittest.skipUnless(os.name == "posix", "GPU runtime uses Linux Docker")
    def test_cancelling_a_gpu_operation_waiting_for_a_file_lock_releases_its_thread_lock(self):
        failures = []
        cancel = threading.Event()
        (self.workspace / ".runtime").mkdir(exist_ok=True)

        def waiting_operation():
            try:
                with bootstrap.workspace_operation(self.workspace, "uvr", cancel_event=cancel):
                    failures.append("unexpectedly_started")
            except InterruptedError:
                failures.append("cancelled")

        with bootstrap.registry_lock(self.workspace, ".runtime/gpu-operation.lock"):
            worker = threading.Thread(target=waiting_operation)
            worker.start()
            time.sleep(0.2)
            cancel.set()
            worker.join(2)
            self.assertFalse(worker.is_alive())
        self.assertEqual(failures, ["cancelled"])
        with bootstrap.workspace_operation(self.workspace, "inference"):
            self.assertTrue(bootstrap.busy_status(self.workspace))
        self.assertFalse(bootstrap.busy_status(self.workspace))

    def test_gradio_allows_only_business_results_and_rejects_user_directory_links(self):
        expected = {str(self.workspace / name) for name in ("models", "audios", "outputs", "datasets")}
        self.assertEqual(set(paths.gradio_allowed_paths()), expected)
        library = self.public / "applio_models"
        library.mkdir()
        allowed = set(paths.gradio_allowed_paths())
        self.assertEqual(allowed, expected | {str(library)})
        for forbidden in (self.workspace, self.workspace / ".runtime", Path(os.environ["HOME"]), self.public, Path("/etc")):
            self.assertFalse(any(forbidden.is_relative_to(Path(root)) for root in allowed), str(forbidden))
        (self.workspace / "audios").symlink_to(self.workspace / "models", target_is_directory=True)
        with self.assertRaises(ValueError):
            paths.gradio_allowed_paths()
        with mock.patch.dict(os.environ, {"APPLIO_WORKSPACE": ""}):
            self.assertEqual(paths.gradio_allowed_paths(), ["logs"])

    def test_output_through_public_alias_or_external_link_is_rejected(self):
        for name, target in (("public", self.public), ("outside", self.root)):
            link = self.workspace / "models" / name
            link.symlink_to(target, target_is_directory=True)
            with self.assertRaises(ValueError):
                paths.checked_path(link / "overwrite.pth", write=True)
        self.assertFalse((self.public / "overwrite.pth").exists())

    def test_code_files_and_similarly_prefixed_directories_are_not_inputs(self):
        for candidate in (self.app / "core.py", self.root / "workspace-other/secret", self.root / "public-other/secret", "/etc/passwd"):
            with self.assertRaises(ValueError):
                paths.checked_path(str(candidate))

    def test_directory_inputs_reject_nested_external_links_before_callback(self):
        dataset = self.workspace / "dataset"
        dataset.mkdir()
        (dataset / "audio.wav").symlink_to(self.root / "private.wav")
        effect = mock.Mock()
        @paths.workspace_paths(read=("dataset",), directories=("dataset",))
        def process(dataset):
            effect(dataset)
        with self.assertRaises(ValueError):
            process(str(dataset))
        effect.assert_not_called()

    def test_callback_defaults_and_keyword_outputs_are_checked(self):
        effect = mock.Mock()
        @paths.workspace_paths(write=("output",))
        def save(value, output=str(self.public / "overwritten")):
            effect(value, output)
        with self.assertRaises(ValueError):
            save("data")
        with self.assertRaises(ValueError):
            save(value="data", output=str(self.app / "core.py"))
        save("data", output=str(self.workspace / "outputs/safe.wav"))
        effect.assert_called_once_with("data", str(self.workspace / "outputs/safe.wav"))

    def test_model_names_and_public_training_targets_are_rejected_before_spawn(self):
        spawn = mock.Mock()
        core = self.core("run_preprocess_script", run_quiet=spawn, current_script_directory=str(self.app), python=sys.executable)
        (self.workspace / "models/public").symlink_to(self.public, target_is_directory=True)
        for name in ("../outside", "/outside", "x/../../outside", "public"):
            with self.assertRaises(ValueError):
                core.run_preprocess_script(name, str(self.workspace), 32000, 1, "Simple", False, 3, 0.3)
        spawn.assert_not_called()

    def test_inference_rejects_private_file_reads_and_external_outputs_before_engine(self):
        engine = mock.Mock()
        core = self.core("run_infer_script", "_base_infer_kwargs", import_voice_converter=engine)
        arguments = dict(pitch=0, index_rate=0, volume_envelope=1, protect=0.33, f0_method="rmvpe",
                         input_path=str(self.workspace / "audio.wav"), output_path=str(self.workspace / "outputs/voice.wav"),
                         pth_path=str(self.public / "voice.pth"), index_path="", f0_autotune=False,
                         f0_autotune_strength=1, proposed_pitch=False, proposed_pitch_threshold=155,
                         export_format="WAV", embedder_model="contentvec")
        for key, value in (("input_path", "/etc/passwd"), ("output_path", str(self.public / "voice.wav")),
                           ("pth_path", str(self.app / "core.py")), ("embedder_model_custom", str(self.root / "private"))):
            with self.assertRaises(ValueError):
                core.run_infer_script(**{**arguments, key: value})
        engine.assert_not_called()
        core.run_infer_script(**arguments)
        engine.return_value.convert_audio.assert_called_once()

    def test_native_script_working_directory_is_private_without_changing_parent(self):
        core = self.core("run_quiet")
        previous = Path.cwd()
        script = "import json, os; from pathlib import Path; Path('child-output').write_text('private'); print(json.dumps({'cwd':os.getcwd(),'home':os.environ['HOME'],'tmp':os.environ['TMPDIR'],'pythonpath':os.environ['PYTHONPATH']}))"
        result = core.run_quiet([sys.executable, "-B", "-c", script], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        metadata = json.loads(result.stdout)
        self.assertEqual(Path(metadata["cwd"]), self.workspace / ".runtime/work")
        self.assertTrue(Path(metadata["home"]).is_relative_to(self.workspace))
        self.assertTrue(Path(metadata["tmp"]).is_relative_to(self.workspace))
        self.assertEqual(metadata["pythonpath"], str(self.app))
        self.assertEqual(Path.cwd(), previous)
        self.assertEqual((self.workspace / ".runtime/work/child-output").read_text(), "private")

    def test_managed_plugin_installer_and_auto_dependency_install_have_no_side_effects(self):
        effect = mock.Mock()
        gradio = types.SimpleNamespace(Error=ValueError)
        plugins = source_functions("tabs/plugins/plugins_core.py", ("save_plugin_dropbox", "check_new_folders"),
                                   {"managed": paths.managed, "gr": gradio, "subprocess": effect, "shutil": effect, "zipfile": effect})
        with self.assertRaises(ValueError):
            plugins.save_plugin_dropbox(str(self.workspace / "malicious.zip"))
        plugins.check_new_folders()
        self.assertEqual(effect.mock_calls, [])

    def test_preset_names_cannot_escape_and_existing_public_output_links_are_rejected(self):
        presets = self.workspace / "presets"
        presets.mkdir()
        (presets / "linked.json").symlink_to(self.public / "original.json")
        callback = source_functions("tabs/inference/inference.py", ("export_presets_button", "get_presets_data"),
                                    {"workspace_paths": paths.workspace_paths, "checked_path": paths.checked_path,
                                     "os": os, "json": json, "PRESETS_DIR": str(presets)})
        for name in ("../escape", "linked"):
            with self.assertRaises(ValueError):
                callback.export_presets_button(name, 0, 0.3, 1, 0.33)
        self.assertEqual(callback.export_presets_button("personal", 0, 0.3, 1, 0.33), "Export successful")
        self.assertEqual(json.loads((presets / "personal.json").read_text())["protect"], 0.33)

    def test_tensorboard_and_host_shutdown_cannot_start_in_managed_runtime(self):
        core = self.core("run_tensorboard_script", "shutdown_after_training")
        with self.assertRaises(ValueError):
            core.run_tensorboard_script()
        with self.assertRaises(ValueError):
            core.shutdown_after_training()

    def test_converted_audio_suffix_cannot_overwrite_a_public_file(self):
        (self.workspace / "outputs/voice.flac").symlink_to(self.public / "voice.flac")
        callback = mock.Mock()
        @paths.workspace_paths(write=("output",), audio_outputs=("output",))
        def convert(output, export_format="FLAC"):
            callback(output)
        with self.assertRaises(ValueError):
            convert(str(self.workspace / "outputs/voice.wav"))
        callback.assert_not_called()

    def test_http_resume_sidecars_cannot_follow_external_links(self):
        network = mock.Mock()
        downloader = source_functions("rvc/lib/tools/http_download.py", ("download_http",),
                                      {"Path": Path, "checked_path": paths.checked_path, "requests": network})
        destination = self.workspace / "models/model.pth"
        for suffix in (".part", ".part.json"):
            link = Path(str(destination) + suffix)
            link.symlink_to(self.root / "outside")
            with self.assertRaises(ValueError):
                downloader.download_http("https://example.test/voice.pth", destination)
            link.unlink()
        self.assertEqual(network.mock_calls, [])

    def test_training_filelist_paths_must_stay_within_allowed_roots(self):
        loader = source_functions("rvc/train/utils.py", ("load_filepaths_and_text",), {})
        module = types.ModuleType("rvc.lib.workspace")
        module.checked_path = paths.checked_path
        module.managed = paths.managed
        filelist = self.workspace / "models/filelist.txt"
        valid = [str(self.workspace / "voice.wav"), str(self.workspace / "voice.npy"),
                 str(self.public / "pitch.npy"), str(self.public / "pitchf.npy"), "0"]
        with mock.patch.dict("sys.modules", {"rvc.lib.workspace": module}):
            filelist.write_text("|".join(valid), encoding="utf-8")
            self.assertEqual(loader.load_filepaths_and_text(filelist), [valid])
            filelist.write_text("|".join(["/etc/passwd", *valid[1:]]), encoding="utf-8")
            with self.assertRaises(ValueError):
                loader.load_filepaths_and_text(filelist)

    def test_restart_keeps_bootstrap_security_and_runtime_flags(self):
        execute = mock.Mock()
        environment = {"APPLIO_BOOTSTRAP_FILE": "/app/open_service_bootstrap.py"}
        restart = source_functions("tabs/settings/sections/restart.py", ("restart_applio",),
                                   {"managed": paths.managed, "os": types.SimpleNamespace(environ=environment, execl=execute),
                                    "sys": types.SimpleNamespace(executable="/app/.venv/bin/python", argv=["/app/app.py", "--port", "7860"])})
        restart.restart_applio()
        execute.assert_called_once_with("/app/.venv/bin/python", "/app/.venv/bin/python", "/app/open_service_bootstrap.py", "--port", "7860")

    def test_local_fonts_use_encoded_file_urls_under_the_managed_prefix(self):
        root = self.app / "assets/ui space"
        font = root / "fonts/google-sans/latin.woff2"
        font.parent.mkdir(parents=True)
        font.write_bytes(b"fixture")
        (root / "fonts.css").write_text("@font-face {src:url(/fonts/google-sans/latin.woff2)}", encoding="utf-8")
        (root / "shell.css").write_text("body{}", encoding="utf-8")
        (root / "managed.css").write_text("body{color-scheme:light}", encoding="utf-8")
        gradio = types.SimpleNamespace(set_static_paths=mock.Mock())
        shell = source_functions("assets/app_shell.py", ("stylesheet",),
                                 {"_ROOT": root, "_ICONS": {}, "managed": paths.managed,
                                  "os": os, "re": re, "quote": quote, "gr": gradio})
        with mock.patch.dict(os.environ, {"GRADIO_ROOT_PATH": "/applio/gradio/"}):
            css = shell.stylesheet()
        self.assertIn('/applio/gradio/gradio_api/file=' + quote(str(font), safe="/"), css)
        self.assertIn("%20", css)
        self.assertNotIn("url(/fonts/", css)
        gradio.set_static_paths.assert_called_once_with(paths=[str(root / "fonts")])

    def test_custom_embedder_import_succeeds_through_the_bootstrap_alias(self):
        private_root = self.workspace / ".runtime/embedders/embedders_custom"
        private_root.mkdir(parents=True)
        alias = self.app / "rvc/models/embedders"
        alias.parent.mkdir(parents=True)
        alias.symlink_to(private_root.parent, target_is_directory=True)
        self.trust_links(alias)
        upload = self.workspace / ".runtime/gradio/upload"
        upload.mkdir(parents=True)
        model = upload / "pytorch_model.bin"
        config = upload / "config.json"
        model.write_bytes(b"embedder weights")
        config.write_text('{"model_type":"hubert"}', encoding="utf-8")
        for relative, name in (("tabs/inference/inference.py", "Inference"), ("tabs/train/train.py", "Training")):
            callback = source_functions(relative, ("create_folder_and_move_files",),
                                        {"workspace_paths": paths.workspace_paths, "checked_path": paths.checked_path,
                                         "Path": Path, "os": os, "shutil": shutil,
                                         "custom_embedder_root": str(alias / "embedders_custom")})
            with self.subTest(callback=relative):
                message = callback.create_folder_and_move_files(name, str(model), str(config))
                self.assertIn("Files moved", message)
                self.assertEqual((private_root / name / model.name).read_bytes(), model.read_bytes())
                self.assertEqual((private_root / name / config.name).read_bytes(), config.read_bytes())
                for invalid in ("../escaped", "/escaped"):
                    with self.assertRaises(ValueError):
                        callback.create_folder_and_move_files(invalid, str(model), str(config))
                with self.assertRaises(ValueError):
                    callback.create_folder_and_move_files("InvalidSource", "/etc/passwd", str(config))

    def test_unapproved_links_within_the_same_workspace_are_rejected(self):
        ordinary = self.workspace / "ordinary"
        ordinary.mkdir()
        weight = ordinary / "voice.pth"
        weight.write_bytes(b"personal")
        linked_file = self.workspace / "linked.pth"
        linked_file.symlink_to(weight)
        linked_directory = self.workspace / "linked-directory"
        linked_directory.symlink_to(ordinary, target_is_directory=True)
        (self.app / "logs").symlink_to(self.workspace / "models", target_is_directory=True)
        self.trust_links(self.app / "logs")
        nested = self.workspace / "models/nested"
        nested.symlink_to(ordinary, target_is_directory=True)
        for candidate in (linked_file, linked_directory / "voice.pth", "logs/nested/voice.pth"):
            for write in (False, True):
                with self.subTest(candidate=str(candidate), write=write), self.assertRaises(ValueError):
                    paths.checked_path(candidate, write=write)

    def test_controlled_link_cannot_be_retargeted_or_hide_an_unapproved_link(self):
        ordinary = self.workspace / "ordinary"
        ordinary.mkdir()
        alias = self.app / "logs"
        alias.symlink_to(self.workspace / "models", target_is_directory=True)
        self.trust_links(alias)
        alias.unlink()
        alias.symlink_to(ordinary, target_is_directory=True)
        with self.assertRaises(ValueError):
            paths.checked_path("logs/new.pth")
        hidden = self.workspace / "hidden"
        hidden.symlink_to(self.workspace / "models", target_is_directory=True)
        alias.unlink()
        alias.symlink_to(hidden, target_is_directory=True)
        with self.assertRaises(ValueError):
            paths.checked_path("logs/new.pth")

    def test_public_weight_links_seeded_by_bootstrap_remain_readable_after_restart(self):
        source = self.public / "applio_pretrained/embedders/contentvec"
        source.mkdir(parents=True)
        weight = source / "pytorch_model.bin"
        weight.write_bytes(b"public embedder")
        destination = self.workspace / ".runtime/embedders"
        destination.mkdir()
        for _ in range(2):
            trusted = {}
            bootstrap.link_public_files(source.parent, destination, trusted)
            os.environ["APPLIO_TRUSTED_LINKS"] = json.dumps(trusted)
            self.assertEqual(paths.checked_path(destination / "contentvec/pytorch_model.bin"), str(weight))
            with self.assertRaises(ValueError):
                paths.checked_path(destination / "contentvec/pytorch_model.bin", write=True)

    def test_prepared_workspace_preserves_app_work_and_public_link_chains(self):
        assets = self.app / "assets"
        assets.mkdir()
        (assets / "config_template.json").write_text("{}", encoding="utf-8")
        source = self.public / "applio_pretrained/embedders/contentvec"
        source.mkdir(parents=True)
        weight = source / "pytorch_model.bin"
        weight.write_bytes(b"public embedder")
        self.addCleanup(setattr, tempfile, "tempdir", tempfile.tempdir)
        self.addCleanup(setattr, sys, "pycache_prefix", sys.pycache_prefix)
        with redirect_stdout(io.StringIO()):
            bootstrap.prepare_workspace(self.app, self.workspace, self.public)
        self.assertEqual(paths.checked_path("rvc/models/embedders/contentvec/pytorch_model.bin"), str(weight))
        work = self.workspace / ".runtime/work"
        self.assertEqual(paths.checked_path(work / "rvc/models/embedders/contentvec/pytorch_model.bin"), str(weight))
        self.assertEqual(paths.checked_path(work / "assets/datasets/new/audio.wav", write=True), str(self.workspace / "datasets/new/audio.wav"))
        with redirect_stdout(io.StringIO()):
            bootstrap.prepare_workspace(self.app, self.workspace, self.public)
        self.assertEqual(paths.checked_path(work / "rvc/models/embedders/contentvec/pytorch_model.bin"), str(weight))

    def test_core_batch_result_reports_cancel_then_success_for_the_next_batch(self):
        dataset = self.workspace / "audios"
        dataset.mkdir()
        converter = mock.Mock()
        core = self.core("run_batch_infer_script", "_base_infer_kwargs", import_voice_converter=lambda: converter)
        arguments = dict(pitch=0, index_rate=0, volume_envelope=1, protect=0.33, f0_method="rmvpe",
                         input_folder=str(dataset), output_folder=str(self.workspace / "outputs"),
                         pth_path=str(self.public / "voice.pth"), index_path="", f0_autotune=False,
                         f0_autotune_strength=1, proposed_pitch=False, proposed_pitch_threshold=155,
                         export_format="WAV", embedder_model="contentvec")
        converter.convert_audio_batch.side_effect = lambda **_kwargs: paths.BATCH_CANCEL.set()
        cancelled = core.run_batch_infer_script(**arguments)
        self.assertIn("已停止", cancelled)
        self.assertNotIn("successfully", cancelled)
        self.assertTrue(paths.BATCH_CANCEL.is_set())
        converter.convert_audio_batch.side_effect = lambda **_kwargs: paths.BATCH_CANCEL.clear()
        resumed = core.run_batch_infer_script(**arguments)
        self.assertIn("inferred successfully", resumed)
        self.assertNotIn("已停止", resumed)
        self.assertFalse(paths.BATCH_CANCEL.is_set())
        self.assertEqual(converter.convert_audio_batch.call_count, 2)

    def test_managed_stop_is_cooperative_and_the_next_batch_can_run(self):
        from rvc.lib.audio_inputs import batch_audio_outputs

        process = mock.Mock()
        kill = mock.Mock()
        gradio = types.SimpleNamespace(Info=mock.Mock())
        stop = source_functions("tabs/settings/sections/restart.py", ("stop_infer",),
                                {"managed": paths.managed, "BATCH_CANCEL": paths.BATCH_CANCEL,
                                 "os": types.SimpleNamespace(kill=kill), "psutil": types.SimpleNamespace(Process=process), "gr": gradio})
        dataset = self.workspace / "audios"
        dataset.mkdir()
        for name in ("a.wav", "b.wav"):
            (dataset / name).write_bytes(b"fixture audio")
        batch = source_functions("rvc/infer/infer.py", ("convert_audio_batch",),
                                 {"workspace_paths": paths.workspace_paths, "managed": paths.managed,
                                  "checked_path": paths.checked_path, "BATCH_CANCEL": paths.BATCH_CANCEL,
                                  "batch_audio_outputs": batch_audio_outputs,
                                  "os": os, "time": time, "_toast": mock.Mock(), "now_dir": str(self.app)},
                                 class_name="VoiceConverter")
        calls = []
        def convert(**kwargs):
            calls.append(kwargs["audio_input_path"])
            Path(kwargs["audio_output_path"]).write_bytes(b"converted")
            stop.stop_infer()
        engine = types.SimpleNamespace(convert_audio=convert)
        with redirect_stdout(io.StringIO()):
            batch.convert_audio_batch(engine, str(dataset), str(self.workspace / "outputs"))
        self.assertEqual(len(calls), 1)
        self.assertTrue(paths.BATCH_CANCEL.is_set())
        process.assert_not_called()
        kill.assert_not_called()
        self.assertFalse((self.workspace / ".runtime/infer.pid").exists())
        next_output = self.workspace / "outputs/next"
        next_output.mkdir()
        def resume(**kwargs):
            calls.append(kwargs["audio_input_path"])
            Path(kwargs["audio_output_path"]).write_bytes(b"converted after cancel")
        engine.convert_audio = resume
        with redirect_stdout(io.StringIO()):
            batch.convert_audio_batch(engine, str(dataset), str(next_output))
        self.assertEqual(len(calls), 3)
        self.assertFalse(paths.BATCH_CANCEL.is_set())
        self.assertEqual(len(list(next_output.glob("*.wav"))), 2)


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        project = Path(__file__).resolve().parents[2]
        test_root = project / "target/applio-tests"
        if not test_root.resolve().is_relative_to(project):
            raise ValueError("Test directory escapes project")
        test_root.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=test_root)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.workspace = self.root / "workspace"
        (self.workspace / "models").mkdir(parents=True)

    def model(self, relative, content=b"downloaded"):
        path = self.workspace / "models" / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def registry(self):
        return json.loads((self.workspace / ".downloaded_models.json").read_text(encoding="utf-8"))

    def archive(self, members):
        path = self.workspace / "models/zips/download.zip"
        path.parent.mkdir(exist_ok=True)
        with zipfile.ZipFile(path, "w") as package:
            for name, data in members:
                if isinstance(name, str):
                    raw_name = name
                    name = zipfile.ZipInfo(raw_name)
                    name.filename = raw_name
                    name.orig_filename = raw_name
                package.writestr(name, data)
        return path

    def test_archive_is_checked_before_any_file_or_directory_is_created(self):
        target = self.workspace / "models/extracted"
        for unsafe in ["../escape.pth", "/absolute.pth", "sub\\escape.pth", "C:escape.pth"]:
            package = self.archive([("valid.pth", b"must not appear"), (unsafe, b"unsafe")])
            self.assertFalse(bootstrap.safe_extract(self.workspace, package, target))
            self.assertFalse(target.exists())
            self.assertFalse((self.workspace / "models/escape.pth").exists())

    def test_zip_symbolic_link_entries_are_rejected(self):
        entry = zipfile.ZipInfo("alias.pth")
        entry.create_system = 3
        entry.external_attr = (stat.S_IFLNK | 0o777) << 16
        package = self.archive([(entry, b"../../outside")])
        target = self.workspace / "models/extracted"
        self.assertFalse(bootstrap.safe_extract(self.workspace, package, target))
        self.assertFalse(target.exists())

    def test_archive_cannot_write_through_existing_directory_link(self):
        outside = self.root / "outside-model-scope"
        outside.mkdir()
        (outside / "keep.pth").write_bytes(b"original")
        link = self.workspace / "models/linked"
        if os.name == "nt":
            result = subprocess.run(["cmd", "/C", "mklink", "/J", str(link), str(outside)],
                                    cwd=Path(__file__).resolve().parents[2], capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.addCleanup(link.rmdir)
        else:
            link.symlink_to(outside, target_is_directory=True)
            self.addCleanup(link.unlink)
        package = self.archive([("new.pth", b"unsafe")])
        self.assertFalse(bootstrap.safe_extract(self.workspace, package, link))
        self.assertFalse((outside / "new.pth").exists())
        self.assertEqual((outside / "keep.pth").read_bytes(), b"original")

    def test_valid_archive_extracts_in_private_models_directory(self):
        package = self.archive([("voice/voice.pth", b"model"), ("voice/voice.index", b"index")])
        target = self.workspace / "models/extracted"
        self.assertTrue(bootstrap.safe_extract(self.workspace, package, target))
        self.assertEqual((target / "voice/voice.pth").read_bytes(), b"model")
        self.assertFalse(package.exists())

    def test_public_weights_seed_existing_runtime_folders_without_replacing_custom_directory(self):
        source = self.root / "public/pretraineds/hifi-gan"
        source.mkdir(parents=True)
        weight = source / "f0G48k.pth"
        weight.write_bytes(b"public weight")
        destination = self.workspace / ".runtime/pretraineds"
        (destination / "hifi-gan").mkdir(parents=True)
        custom = destination / "custom"
        custom.mkdir()
        with mock.patch.object(Path, "symlink_to") as link:
            bootstrap.link_public_files(source.parent, destination)
        link.assert_called_once_with(weight.resolve())
        (custom / "personal.pth").write_bytes(b"private pretrained")
        self.assertEqual((custom / "personal.pth").read_bytes(), b"private pretrained")

    def test_only_paths_returned_by_official_pipeline_are_recorded(self):
        model = self.model("pack/model.pth")
        index = self.model("pack/model.index", b"index")
        self.model("trained/private.pth", b"private")
        bootstrap.record_download_result(self.workspace, ([str(model)], [str(index)]))
        self.assertEqual(self.registry(), {
            "applio/models/pack/model.pth": hashlib.sha256(b"downloaded").hexdigest(),
            "applio/models/pack/model.index": hashlib.sha256(b"index").hexdigest(),
        })

    def test_outside_model_directory_is_not_registered(self):
        outside = self.root / "outside.pth"
        outside.write_bytes(b"private")
        with self.assertRaises(ValueError):
            bootstrap.record_download_result(self.workspace, ([str(outside)], []))
        self.assertFalse((self.workspace / ".downloaded_models.json").exists())

    def test_failed_or_empty_pipeline_output_is_not_registered(self):
        for result in ["Error", None, ([], []), ("path", [])]:
            with self.assertRaises(ValueError):
                bootstrap.record_download_result(self.workspace, result)
        self.assertFalse((self.workspace / ".downloaded_models.json").exists())

    def test_existing_registry_entries_survive_new_download(self):
        a = self.model("a.pth", b"a")
        b = self.model("b.pth", b"b")
        bootstrap.record_download_result(self.workspace, ([str(a)], []))
        bootstrap.record_download_result(self.workspace, ([str(b)], []))
        self.assertEqual(len(self.registry()), 2)

    def test_gradio_callback_uses_official_pipeline_and_records_paths(self):
        pipeline = types.ModuleType("rvc.lib.tools.model_download")
        def official_download(_url):
            self.assertTrue(bootstrap.busy_status(self.workspace))
            model = Path(pipeline.file_path) / "actual-returned-name.pth"
            model.write_bytes(b"downloaded")
            return ([str(model)], [])
        pipeline.model_download_pipeline = mock.Mock(side_effect=official_download)
        original = pipeline.model_download_pipeline
        core = types.ModuleType("core")
        core.run_download_script = lambda _url: "unused"
        with mock.patch.dict("sys.modules", {"rvc.lib.tools.model_download": pipeline, "core": core}):
            bootstrap.install_download_tracking(self.workspace)
            self.assertEqual(core.run_download_script("https://example.test/model.zip"), "Model downloaded successfully.")
        original.assert_called_once_with("https://example.test/model.zip")
        self.assertEqual(len(self.registry()), 1)
        key = next(iter(self.registry()))
        self.assertTrue(key.startswith("applio/models/downloads/"))
        self.assertTrue(key.endswith("/actual-returned-name.pth"))
        self.assertFalse(bootstrap.busy_status(self.workspace))

    def test_same_name_zip_download_does_not_register_or_replace_training_weights(self):
        trained = self.model("voice/voice_100e.pth", b"private trained model")
        module = types.ModuleType("rvc.lib.tools.model_download")
        module.file_path = str(self.workspace / "models")
        module.zips_path = str(self.workspace / "models/zips")
        module.get_logs_dir = lambda: str(self.workspace / "models")
        saved_globals = (module.file_path, module.zips_path, module.get_logs_dir)
        def official_download(_url):
            package = Path(module.zips_path) / "voice.zip"
            with zipfile.ZipFile(package, "w") as archive:
                archive.writestr("voice.pth", b"downloaded voice")
            target = Path(module.get_logs_dir()) / "voice"
            if not module.extract(package, target):
                return "Error"
            return ([str(path) for path in target.glob("*.pth")], [])
        module.model_download_pipeline = official_download
        with mock.patch.dict("sys.modules", {"rvc.lib.tools.model_download": module}):
            download = bootstrap.tracked_pipeline(self.workspace)
            first = download("https://example.test/voice.zip")
            second = download("https://example.test/voice.zip")
        self.assertEqual(trained.read_bytes(), b"private trained model")
        self.assertNotEqual(first[0], second[0])
        self.assertEqual(len(self.registry()), 2)
        self.assertTrue(all(key.startswith("applio/models/downloads/") and "100e" not in key for key in self.registry()))
        self.assertEqual((module.file_path, module.zips_path, module.get_logs_dir), saved_globals)

    def test_pipeline_cannot_register_an_old_model_even_if_returned(self):
        trained = self.model("trained.pth", b"private")
        module = types.ModuleType("rvc.lib.tools.model_download")
        module.model_download_pipeline = lambda _url: ([str(trained)], [])
        with mock.patch.dict("sys.modules", {"rvc.lib.tools.model_download": module}):
            with self.assertRaises(ValueError):
                bootstrap.tracked_pipeline(self.workspace)("https://example.test/model.zip")
        self.assertFalse((self.workspace / ".downloaded_models.json").exists())
        self.assertFalse(bootstrap.busy_status(self.workspace))

    def test_core_operations_record_busy_and_cleanup_on_error_with_nested_calls(self):
        module = types.ModuleType("rvc.lib.tools.model_download")
        module.model_download_pipeline = lambda _url: "unused"
        core = types.ModuleType("core")
        core.run_download_script = lambda _url: "unused"
        def infer(value):
            self.assertTrue(bootstrap.busy_status(self.workspace))
            self.assertEqual(len(list((self.workspace / ".active_jobs").glob("*.json"))), 1)
            if value == "error":
                raise ValueError("inference error")
            return value
        core.run_infer_script = infer
        core.run_batch_infer_script = lambda value: core.run_infer_script(value)
        core.run_prerequisites_script = lambda: infer("prerequisites ready")
        with mock.patch.dict("sys.modules", {"rvc.lib.tools.model_download": module, "core": core}):
            bootstrap.install_download_tracking(self.workspace)
            self.assertEqual(core.run_batch_infer_script("converted"), "converted")
            self.assertEqual(core.run_prerequisites_script(), "prerequisites ready")
            self.assertFalse(bootstrap.busy_status(self.workspace))
            with self.assertRaises(ValueError):
                core.run_infer_script("error")
        self.assertFalse(bootstrap.busy_status(self.workspace))

    def test_busy_status_removes_dead_or_reused_pid_markers(self):
        directory = self.workspace / ".active_jobs"
        directory.mkdir()
        dead = directory / "dead.json"
        dead.write_text('{"pid":0}', encoding="utf-8")
        reused = directory / "reused.json"
        reused.write_text(json.dumps({"pid": os.getpid(), "process_start": "not-this-process"}), encoding="utf-8")
        self.assertTrue(bootstrap.process_alive(os.getpid()))
        self.assertFalse(bootstrap.busy_status(self.workspace))
        self.assertFalse(dead.exists())
        self.assertFalse(reused.exists())

    def test_busy_cli_is_lightweight_and_does_not_prepare_or_import_core(self):
        output = io.StringIO()
        with mock.patch.object(bootstrap, "runtime_paths", return_value=(self.root / "app", self.workspace, self.root / "public")), \
                mock.patch.object(bootstrap, "prepare_workspace", side_effect=AssertionError("busy must not prepare")), \
                mock.patch.object(bootstrap, "install_download_tracking", side_effect=AssertionError("busy must not import core")), \
                redirect_stdout(output):
            self.assertEqual(bootstrap.main(["--busy"]), 0)
        self.assertEqual(output.getvalue(), "idle\n")

    def test_gpu_operation_lock_serializes_independent_processes(self):
        requested = self.workspace / "child-requested"
        entered = self.workspace / "child-entered"
        script = """import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('bootstrap', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
workspace = Path(sys.argv[2])
(workspace / 'child-requested').write_text('ready')
with module.workspace_operation(workspace, 'child'):
    (workspace / 'child-entered').write_text('entered')
"""
        process = None
        try:
            with bootstrap.workspace_operation(self.workspace, "parent"):
                process = subprocess.Popen([sys.executable, "-B", "-c", script,
                                            str(Path(__file__).with_name("bootstrap.py").resolve()), str(self.workspace)],
                                           cwd=Path(__file__).resolve().parents[2], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                deadline = time.monotonic() + 5
                while not requested.exists() and process.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(requested.exists(), "child did not reach the lock")
                self.assertFalse(entered.exists(), "child entered while the parent still held the GPU lock")
            output, error = process.communicate(timeout=10)
            self.assertEqual(process.returncode, 0, error.decode(errors="replace"))
            self.assertTrue(entered.exists())
            self.assertFalse(bootstrap.busy_status(self.workspace))
        finally:
            if process is not None and process.poll() is None:
                process.kill()
                process.communicate()

    def test_cli_reports_official_downloader_failure(self):
        with mock.patch.object(bootstrap, "runtime_paths", return_value=(self.root / "app", self.workspace, self.root / "public")), \
                mock.patch.object(bootstrap, "prepare_workspace"), mock.patch.object(bootstrap.os, "chdir"), \
                mock.patch.object(bootstrap, "tracked_pipeline", return_value=mock.Mock(side_effect=ValueError("bad download"))):
            self.assertEqual(bootstrap.main(["--download", "https://example.test/model.zip"]), 1)

    def test_native_invocation_fails_before_any_workspace_write(self):
        with mock.patch.object(Path, "is_file", return_value=False), mock.patch.object(bootstrap, "prepare_workspace") as prepare:
            with self.assertRaises(RuntimeError):
                bootstrap.main(["--prepare"])
        prepare.assert_not_called()

    def test_current_and_legacy_listen_arguments_follow_source(self):
        app = self.root / "app.py"
        app.write_text('parser.add_argument("--server-name")\nparser.add_argument("--port")\n', encoding="utf-8")
        self.assertEqual(bootstrap.app_arguments(app, []), [str(app), "--port", "7860", "--server-name", "0.0.0.0"])
        app.write_text('listen = "--listen" in sys.argv\n', encoding="utf-8")
        self.assertEqual(bootstrap.app_arguments(app, ["--server-name", "0.0.0.0"]), [str(app), "--port", "7860", "--listen"])

    def test_model_bind_mount_is_never_removed(self):
        app = self.root / "app"
        models = app / "logs"
        models.mkdir(parents=True)
        model = models / "keep.pth"
        model.write_bytes(b"personal model")
        with mock.patch.object(bootstrap.shutil, "copytree", side_effect=AssertionError("must not copy a model bind")):
            bootstrap.replace_app_link(app, "logs", models, preserve=True)
        self.assertEqual(model.read_bytes(), b"personal model")
        with mock.patch.object(Path, "is_mount", return_value=True):
            with self.assertRaises(ValueError):
                bootstrap.replace_app_link(app, "logs", self.workspace / "models")
        self.assertEqual(model.read_bytes(), b"personal model")

    def test_image_directory_is_backed_up_instead_of_deleted(self):
        app = self.root / "app"
        logs = app / "logs"
        logs.mkdir(parents=True)
        (logs / "image.pth").write_bytes(b"image model")
        with mock.patch.object(Path, "symlink_to"):
            bootstrap.replace_app_link(app, "logs", self.workspace / "models", preserve=True)
        self.assertEqual((app / ".open-service-image/logs/image.pth").read_bytes(), b"image model")
        self.assertEqual((self.workspace / "models/image.pth").read_bytes(), b"image model")

    def test_image_defaults_do_not_seed_gitkeep_or_remove_existing_user_markers(self):
        app = self.root / "app"
        source = app / "assets/audios"
        (source / "audio-others").mkdir(parents=True)
        (source / ".gitkeep").write_bytes(b"image placeholder")
        (source / "audio-others/.gitkeep").write_bytes(b"")
        (source / "audio-others/sample.wav").write_bytes(b"image audio")
        target = self.workspace / "audios"
        target.mkdir()
        (target / ".gitkeep").write_bytes(b"user-owned marker")
        bootstrap.replace_app_link(app, "assets/audios", target, preserve=True)
        self.assertEqual((target / ".gitkeep").read_bytes(), b"user-owned marker")
        self.assertFalse((target / "audio-others/.gitkeep").exists())
        self.assertEqual((target / "audio-others/sample.wav").read_bytes(), b"image audio")
        self.assertEqual((app / ".open-service-image/assets/audios/.gitkeep").read_bytes(), b"image placeholder")

    @unittest.skipUnless(sys.platform == "linux", "Cleanup is limited to the Linux Docker runtime")
    def test_prepare_removes_only_the_known_empty_audio_placeholder(self):
        app = self.root / "app"
        (app / "assets").mkdir(parents=True)
        (app / "assets/config_template.json").write_text("{}", encoding="utf-8")
        public = self.root / "public"
        public.mkdir()
        known = self.workspace / "audios/audio-others/.gitkeep"
        known.parent.mkdir(parents=True)
        known.write_bytes(b"")
        others = [self.workspace / "audios/.gitkeep", self.workspace / "models/.gitkeep",
                  self.workspace / "audios/audio-others/subfolder/.gitkeep"]
        for marker in others:
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_bytes(b"")
        audio = known.parent / "sample.wav"
        audio.write_bytes(b"user audio")
        self.addCleanup(setattr, tempfile, "tempdir", tempfile.tempdir)
        self.addCleanup(setattr, sys, "pycache_prefix", sys.pycache_prefix)
        with mock.patch.dict(os.environ), redirect_stdout(io.StringIO()):
            bootstrap.prepare_workspace(app, self.workspace, public)
        self.assertFalse(known.exists())
        for marker in others:
            self.assertTrue(marker.is_file(), str(marker))
        self.assertEqual(audio.read_bytes(), b"user audio")

    @unittest.skipUnless(sys.platform == "linux", "Cleanup is limited to the Linux Docker runtime")
    def test_legacy_cleanup_preserves_nonempty_special_and_linked_entries(self):
        marker = self.workspace / "audios/audio-others/.gitkeep"
        marker.parent.mkdir(parents=True)
        marker.write_bytes(b"user content")
        self.assertFalse(bootstrap.remove_legacy_audio_placeholder(self.workspace))
        self.assertEqual(marker.read_bytes(), b"user content")
        marker.unlink()
        marker.mkdir()
        self.assertFalse(bootstrap.remove_legacy_audio_placeholder(self.workspace))
        self.assertTrue(marker.is_dir())
        marker.rmdir()
        os.mkfifo(marker)
        self.assertFalse(bootstrap.remove_legacy_audio_placeholder(self.workspace))
        self.assertTrue(stat.S_ISFIFO(marker.lstat().st_mode))
        marker.unlink()

        outside = self.root / "outside"
        outside.mkdir()
        outside_marker = outside / ".gitkeep"
        outside_marker.write_bytes(b"")
        marker.symlink_to(outside_marker)
        self.assertFalse(bootstrap.remove_legacy_audio_placeholder(self.workspace))
        self.assertTrue(marker.is_symlink())
        self.assertTrue(outside_marker.is_file())
        marker.unlink()
        marker.parent.rmdir()
        marker.parent.symlink_to(outside, target_is_directory=True)
        self.assertFalse(bootstrap.remove_legacy_audio_placeholder(self.workspace))
        self.assertTrue(outside_marker.is_file())
        marker.parent.unlink()
        marker.parent.parent.rmdir()
        marker.parent.parent.symlink_to(outside, target_is_directory=True)
        (outside / "audio-others").mkdir()
        (outside / "audio-others/.gitkeep").write_bytes(b"")
        self.assertFalse(bootstrap.remove_legacy_audio_placeholder(self.workspace))
        self.assertTrue((outside / "audio-others/.gitkeep").is_file())

        workspace_link = self.root / "workspace-link"
        workspace_link.symlink_to(self.workspace, target_is_directory=True)
        self.assertFalse(bootstrap.remove_legacy_audio_placeholder(workspace_link))
        self.assertTrue((outside / "audio-others/.gitkeep").is_file())

    def test_legacy_cleanup_is_a_noop_outside_linux(self):
        marker = self.workspace / "audios/audio-others/.gitkeep"
        marker.parent.mkdir(parents=True)
        marker.write_bytes(b"")
        with mock.patch.object(bootstrap.sys, "platform", "win32"), mock.patch.object(bootstrap.os, "unlink") as unlink:
            self.assertFalse(bootstrap.remove_legacy_audio_placeholder(self.workspace))
        unlink.assert_not_called()
        self.assertTrue(marker.is_file())

    def test_exdev_image_directory_backup_preserves_user_files_and_previous_backup(self):
        app = self.root / "app"
        audios = app / "assets/audios"
        audios.mkdir(parents=True)
        (audios / "shared.wav").write_bytes(b"original image audio")
        (audios / "image.wav").write_bytes(b"bundled image audio")
        target = self.workspace / "audios"
        target.mkdir()
        (target / "shared.wav").write_bytes(b"existing user audio")
        previous = app / ".open-service-image/assets/audios"
        previous.mkdir(parents=True)
        (previous / "keep.wav").write_bytes(b"previous image backup")
        with mock.patch.object(Path, "rename", side_effect=OSError(errno.EXDEV, "Invalid cross-device link")), \
                mock.patch.object(Path, "symlink_to") as link:
            bootstrap.replace_app_link(app, "assets/audios", target, preserve=True)
        link.assert_called_once_with(target, target_is_directory=True)
        self.assertFalse(audios.exists())
        self.assertEqual((target / "shared.wav").read_bytes(), b"existing user audio")
        self.assertEqual((target / "image.wav").read_bytes(), b"bundled image audio")
        self.assertEqual((previous / "keep.wav").read_bytes(), b"previous image backup")
        backups = list(previous.parent.glob("audios.*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual((backups[0] / "shared.wav").read_bytes(), b"original image audio")
        self.assertEqual((backups[0] / "image.wav").read_bytes(), b"bundled image audio")

    def test_other_image_directory_rename_errors_do_not_copy_or_remove_source(self):
        app = self.root / "app"
        logs = app / "logs"
        logs.mkdir(parents=True)
        (logs / "image.pth").write_bytes(b"image model")
        with mock.patch.object(Path, "rename", side_effect=PermissionError(errno.EACCES, "Permission denied")), \
                mock.patch.object(bootstrap.shutil, "copytree") as copy, \
                mock.patch.object(bootstrap.shutil, "rmtree") as remove:
            with self.assertRaises(PermissionError):
                bootstrap.replace_app_link(app, "logs", self.workspace / "models")
        copy.assert_not_called()
        remove.assert_not_called()
        self.assertEqual((logs / "image.pth").read_bytes(), b"image model")

    def test_runtime_configuration_and_caches_stay_in_workspace(self):
        app = self.root / "app"
        (app / "assets").mkdir(parents=True)
        (app / "assets/config_template.json").write_text('{"version":"fixture"}', encoding="utf-8")
        previous_temp = tempfile.tempdir
        self.addCleanup(setattr, tempfile, "tempdir", previous_temp)
        self.addCleanup(setattr, sys, "pycache_prefix", sys.pycache_prefix)
        with mock.patch.dict(os.environ, {"HOME": str(self.root / "outside-home")}), mock.patch.object(bootstrap, "replace_app_link"), mock.patch.object(bootstrap, "link_public_files"):
            bootstrap.prepare_workspace(app, self.workspace, self.root / "public")
            for key in ["HOME", "TMPDIR", "TMP", "TEMP", "HF_HOME", "TORCH_HOME", "XDG_CACHE_HOME", "GRADIO_TEMP_DIR", "PYTHONPYCACHEPREFIX"]:
                self.assertTrue(Path(os.environ[key]).is_relative_to(self.workspace), key)
            self.assertEqual(Path(os.environ["HOME"]), self.workspace / ".runtime/home")
            self.assertTrue(Path(os.environ["HOME"]).is_dir())
            self.assertEqual(Path(os.environ["APPLIO_LOGS_DIR"]), self.workspace / "models")
            self.assertTrue((self.workspace / ".runtime/pretraineds/custom").is_dir())
            self.assertEqual(json.loads((self.workspace / ".runtime/config/applio.json").read_text(encoding="utf-8"))["logs_dir"], str(self.workspace / "models"))


if __name__ == "__main__":
    unittest.main()
