"""Exercise UVR path, publication, thread and cancellation boundaries."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest import mock

from tabs.plugins.installed.UVR import model, runtime


FAKE_WORKER = r'''
import argparse,json,os,pathlib,signal,subprocess,sys,time
p=argparse.ArgumentParser();p.add_argument('--request');args=p.parse_args()
job=pathlib.Path(args.request).parent
if os.environ.get('UVR_TEST_WAIT'):
    signal.signal(signal.SIGTERM,signal.SIG_IGN)
    child=subprocess.Popen([sys.executable,'-c','import signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(60)'])
    pathlib.Path(os.environ['UVR_TEST_CHILDREN']).write_text(json.dumps([os.getpid(),child.pid]))
    print('UVR_EVENT '+json.dumps({'type':'stage','stage':'separating'}),flush=True)
    time.sleep(60)
else:
    for name in ('vocals','instrumental'):
        (job/'stems'/(name+'.wav')).write_bytes(b'RIFF'+name.encode()*20)
    print('UVR_EVENT '+json.dumps({'type':'result','report':{'device':'cuda','peak_allocated_bytes':1,'duration_seconds':1}}),flush=True)
'''


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        root = Path(os.environ["UVR_TEST_ROOT"])
        root.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=root)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.workspace = self.root / "workspace"
        self.public = self.root / "public"
        for path in (self.workspace / "audios", self.public / "uvr5_models"):
            path.mkdir(parents=True)
        self.input = self.workspace / "audios/中文.wav"
        self.input.write_bytes(b"RIFF" + b"input" * 20)
        environment = mock.patch.dict(os.environ, {
            "APPLIO_WORKSPACE": str(self.workspace), "APPLIO_PUBLIC_ROOT": str(self.public),
            "APPLIO_CODE_ROOT": "/app", "APPLIO_TRUSTED_LINKS": "{}",
            "UVR_TEST_CHILDREN": str(self.workspace / "children.json"),
        })
        environment.start()
        self.addCleanup(environment.stop)
        fake = self.root / "fake_worker.py"
        fake.write_text(FAKE_WORKER, encoding="utf-8")
        patch = mock.patch.multiple(runtime, PYTHON=sys.executable, WORKER=fake)
        patch.start()
        self.addCleanup(patch.stop)
        spec = importlib.util.spec_from_file_location("open_service_bootstrap", os.environ["UVR_TEST_BOOTSTRAP"])
        self.bootstrap = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.bootstrap)
        modules = mock.patch.dict(sys.modules, {"open_service_bootstrap": self.bootstrap})
        modules.start()
        self.addCleanup(modules.stop)

    def test_paths_links_and_hardlinks_cannot_be_used_as_audio(self):
        outside = self.root / "outside.wav"
        outside.write_bytes(b"private")
        link = self.workspace / "audios/link.wav"
        link.symlink_to(outside)
        for value in (outside, link):
            with self.assertRaises(runtime.UvrError):
                runtime.choose_input(str(value), None)
        hardlink = self.workspace / "audios/hard.wav"
        os.link(outside, hardlink)
        with self.assertRaises(runtime.UvrError):
            runtime.choose_input(str(hardlink), None)
        with self.assertRaises(runtime.UvrError):
            runtime.choose_input(str(self.input), str(self.input))
        self.assertEqual(runtime.choose_input(str(self.input), None), self.input)

    def test_portal_input_uses_only_checked_personal_audio_choices(self):
        choices, selected = runtime.portal_audio_choice("applio/audios/中文.wav")
        self.assertEqual(selected, str(self.input))
        self.assertIn(("中文.wav", selected), choices)
        for value in (None, "../outside.wav", "/workspace/audios/中文.wav", "applio/audios/../中文.wav",
                      "applio/audios/./中文.wav", "applio/audios//中文.wav", "applio/audios/C:\\中文.wav",
                      "applio/audios/missing.wav", "applio/outputs/中文.wav"):
            with self.subTest(value=value), self.assertRaises(runtime.UvrError):
                runtime.portal_audio_choice(value)
        link = self.workspace / "audios/link.wav"
        link.symlink_to(self.input)
        with self.assertRaises(runtime.UvrError):
            runtime.portal_audio_choice("applio/audios/link.wav")

    def test_repeated_outputs_preserve_existing_files_and_remove_payloads(self):
        first = list(runtime.separate(str(self.input), None, "quality", "a"))[-1]
        second = list(runtime.separate(str(self.input), None, "quality", "a"))[-1]
        self.assertEqual(first["type"], "complete")
        self.assertEqual(Path(first["vocals"]).name, "中文.wav")
        self.assertEqual(Path(second["vocals"]).name, "中文(1).wav")
        self.assertEqual(Path(first["instrumental"]).name, "中文.wav")
        self.assertTrue(Path(first["vocals"]).is_file())
        self.assertFalse(self.bootstrap.busy_status(self.workspace))
        for job in (self.workspace / ".runtime/uvr-jobs").iterdir():
            self.assertEqual({entry.name for entry in job.iterdir()}, {"report.json"})
            self.assertTrue(json.loads((job / "report.json").read_text())["ok"])

    def test_generator_can_resume_on_different_threads_without_owning_the_gpu_lock(self):
        generator = runtime.separate(str(self.input), None, "quality", "threaded")
        executors = [ThreadPoolExecutor(max_workers=1) for _ in range(2)]
        try:
            events = []
            index = 0
            while True:
                try:
                    events.append(executors[index % 2].submit(next, generator).result(timeout=10))
                except StopIteration:
                    break
                index += 1
            self.assertEqual(events[-1]["type"], "complete")
            self.assertNotIn("threaded", runtime.JOBS)
            self.assertFalse(self.bootstrap.busy_status(self.workspace))
        finally:
            for executor in executors:
                executor.shutdown()

    def test_cancel_while_rvc_holds_the_lock_finishes_without_interrupting_rvc(self):
        with self.bootstrap.workspace_operation(self.workspace, "rvc"):
            generator = runtime.separate(str(self.input), None, "quality", "waiting")
            self.assertEqual(next(generator)["stage"], "waiting")
            started = time.monotonic()
            self.assertFalse(runtime.request_cancel("another-session"))
            self.assertTrue(runtime.request_cancel("waiting"))
            self.assertEqual(list(generator)[-1]["type"], "cancelled")
            self.assertLess(time.monotonic() - started, 2)
            self.assertTrue(self.bootstrap.busy_status(self.workspace))
        self.assertFalse(self.bootstrap.busy_status(self.workspace))
        self.assertEqual(list(runtime.separate(str(self.input), None, "quality", "next"))[-1]["type"], "complete")

    def test_cancel_kills_only_the_own_worker_process_group_and_cleans_busy_state(self):
        with mock.patch.dict(os.environ, {"UVR_TEST_WAIT": "1"}):
            generator = runtime.separate(str(self.input), None, "quality", "running")
            self.assertEqual(next(generator)["stage"], "waiting")
            children_file = self.workspace / "children.json"
            deadline = time.monotonic() + 10
            while not children_file.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(children_file.is_file())
            pids = json.loads(children_file.read_text())
            self.assertTrue(self.bootstrap.busy_status(self.workspace))
            self.assertTrue(runtime.request_cancel("running"))
            self.assertEqual(list(generator)[-1]["type"], "cancelled")
            self.assertFalse(self.bootstrap.busy_status(self.workspace))
            for pid in pids:
                proc = Path(f"/proc/{pid}/stat")
                self.assertTrue(not proc.exists() or proc.read_text().rsplit(")", 1)[1].split()[0] == "Z")
            self.assertEqual(list((self.workspace / "audios").glob("uvr_*/*.wav")), [])

    def test_disconnect_cancels_the_worker_and_releases_its_marker(self):
        with mock.patch.dict(os.environ, {"UVR_TEST_WAIT": "1"}):
            generator = runtime.separate(str(self.input), None, "quality", "disconnect")
            next(generator)
            generator.close()
            self.assertNotIn("disconnect", runtime.JOBS)
            self.assertFalse(self.bootstrap.busy_status(self.workspace))

    def test_a_linked_job_directory_neither_escapes_nor_leaks_a_session(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.workspace / ".runtime").mkdir()
        (self.workspace / ".runtime/uvr-jobs").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(runtime.UvrError):
            list(runtime.separate(str(self.input), None, "quality", "poisoned"))
        self.assertNotIn("poisoned", runtime.JOBS)
        self.assertEqual(list(outside.iterdir()), [])

    def test_manifest_accepts_only_verified_files_in_the_public_pool(self):
        weight = self.public / "uvr5_models/model.ckpt"
        config = self.public / "uvr5_models/model.yaml"
        weight.write_bytes(b"weights")
        config.write_bytes(b"model: true")
        item = {"id": "fixed", "filename": weight.name, "config_filename": config.name,
                "weight_size": weight.stat().st_size, "config_size": config.stat().st_size,
                "weight_sha256": hashlib.sha256(weight.read_bytes()).hexdigest(),
                "config_sha256": hashlib.sha256(config.read_bytes()).hexdigest()}
        manifest = self.root / "models.json"
        manifest.write_text(json.dumps({"schema_version": 1, "default_model": "fixed", "models": [item]}))
        selected = model.default_model(manifest)
        self.assertEqual(model.model_files(selected), (weight, config))
        weight.write_bytes(b"changed")
        with self.assertRaises(ValueError):
            model.model_files(selected)
        item["filename"] = "../escape.ckpt"
        manifest.write_text(json.dumps({"schema_version": 1, "default_model": "fixed", "models": [item]}))
        with self.assertRaises(ValueError):
            model.default_model(manifest)

    def test_real_gradio_builds_the_plugin_without_starting_the_engine(self):
        import gradio as gr
        from tabs.plugins.installed.UVR import plugin
        with mock.patch.object(runtime.subprocess, "Popen") as spawned:
            with gr.Blocks(analytics_enabled=False) as app:
                plugin.applio_plugin()
            spawned.assert_not_called()
        config = app.get_config_file()
        components = {component["id"]: component for component in config["components"]}
        separate = next(event for event in config["dependencies"] if event["api_name"] == "uvr_separate")
        cancel = next(event for event in config["dependencies"] if event["api_name"] == "uvr_cancel")
        self.assertEqual([components[index]["props"]["elem_id"] for index in separate["inputs"]],
                         ["uvr-upload", "uvr-personal-audio", "uvr-profile"])
        self.assertEqual(len(separate["outputs"]), 6)
        self.assertFalse(cancel["queue"])
        self.assertFalse(components[separate["outputs"][3]]["props"]["visible"])


if __name__ == "__main__":
    unittest.main()
