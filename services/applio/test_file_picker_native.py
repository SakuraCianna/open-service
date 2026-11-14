"""Exercise managed file selectors in an isolated, CPU-only native UI."""

import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import threading
import unittest
import wave

import open_service_bootstrap as bootstrap

if os.environ.get("APPLIO_PICKER_FIXTURE") != "1":
    raise RuntimeError("Run only in the isolated Docker picker fixture")

ROOT = Path("/workspace")
bootstrap.prepare_workspace(Path("/app"), ROOT, Path("/public"))
bootstrap.install_download_tracking(ROOT)
assert not (ROOT / "audios/audio-others/.gitkeep").exists(), "Bootstrap must remove the known image seed"
from assets.i18n.patch_gradio import patch

patch()
from assets.file_picker import TARGETS, portal_path
from rvc.lib.audio_inputs import audio_directory_files, batch_audio_outputs, training_audio_entries


def wav(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as sample:
        sample.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        sample.writeframes(struct.pack("<h", 20) * 800)
    return path


class InputTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="picker-unit-", dir=ROOT / "audios")
        self.audio = Path(self.temporary.name)
        wav(self.audio / "nested" / "sample.wav")
        self.relative = "applio/audios/" + self.audio.name

    def tearDown(self):
        self.temporary.cleanup()

    def test_recursive_audio_types(self):
        for extension, codec in (("m4a", "aac"), ("opus", "libopus")):
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(self.audio / "nested/sample.wav"),
                            "-c:a", codec, str(self.audio / "nested" / f"sample.{extension}")], check=True)
        files = audio_directory_files(self.audio)
        self.assertEqual({file.suffix for file in files}, {".wav", ".m4a", ".opus"})
        self.assertEqual(portal_path("batch-input", self.relative), str(self.audio))

    def test_fixed_targets(self):
        self.assertEqual(set(TARGETS), {"voice-model", "index", "inference-audio", "blend-a", "blend-b", "batch-input", "dataset"})
        with self.assertRaises(ValueError):
            portal_path("arbitrary-component", self.relative)

    def test_reject_unsafe_or_wrong_family_paths(self):
        for path in ("/workspace/audios/x.wav", "../x.wav", "applio/audios/../models/x.pth",
                     "applio//audios/x.wav", "applio/audios/./x.wav", "applio\\audios\\x.wav",
                     "C:/x.wav", "applio/audios/https:x.wav", "applio/audios/x\x00.wav",
                     "applio/audios/x\x7f.wav", "applio/outputs/x.wav", "applio/models/x.wav"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                portal_path("inference-audio", path)

    def test_reject_non_audio_and_empty_files(self):
        document = self.audio / "nested/notes.pdf"
        document.write_bytes(b"document")
        with self.assertRaises(ValueError):
            portal_path("batch-input", self.relative)
        document.unlink()
        empty = self.audio / "empty.wav"
        empty.touch()
        with self.assertRaises(ValueError):
            portal_path("inference-audio", self.relative + "/empty.wav")

    def test_reject_links_even_within_workspace(self):
        link = self.audio / "alias.wav"
        link.symlink_to(self.audio / "nested/sample.wav")
        with self.assertRaises(ValueError):
            portal_path("batch-input", self.relative)
        with self.assertRaises(ValueError):
            portal_path("inference-audio", self.relative + "/alias.wav")

    def test_reject_empty_directory(self):
        (self.audio / "empty").mkdir()
        with self.assertRaises(ValueError):
            portal_path("batch-input", self.relative + "/empty")

    def test_nested_speaker_ids(self):
        wav(self.audio / "2/inner/speaker.wav")
        wav(self.audio / "narration/plain.wav")
        entries = training_audio_entries(self.audio)
        self.assertEqual(len(entries), 3)
        self.assertEqual([entry[1] for entry in entries], [0, 1, 2])
        speakers = {Path(path).relative_to(self.audio).as_posix(): speaker for path, _, speaker in entries}
        self.assertEqual(speakers["2/inner/speaker.wav"], 2)
        self.assertEqual(speakers["narration/plain.wav"], 0)
        self.assertEqual(speakers["nested/sample.wav"], 0)

    def test_batch_preserves_hierarchy_and_same_stem(self):
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(self.audio / "nested/sample.wav"),
                        str(self.audio / "nested/sample.mp3")], check=True)
        output = ROOT / "outputs" / self.audio.name
        entries = batch_audio_outputs(self.audio, output)
        self.assertEqual(len(entries), 2)
        names = {Path(result).relative_to(output).as_posix() for _, result in entries}
        self.assertEqual(names, {"nested/sample_output.wav", "nested/sample_output(1).wav"})
        self.assertFalse(output.exists(), "Enumeration has no output side effects")

    def test_batch_does_not_overwrite_existing_exports(self):
        with tempfile.TemporaryDirectory(prefix="picker-output-", dir=ROOT / "outputs") as directory:
            output = Path(directory)
            (output / "nested").mkdir()
            original = output / "nested/sample_output.mp3"
            original.write_bytes(b"keep")
            entries = batch_audio_outputs(self.audio, output, "MP3")
            self.assertEqual(Path(entries[0][1]).name, "sample_output(1).wav")
            self.assertEqual(original.read_bytes(), b"keep")

    def test_batch_rejects_unsafe_output(self):
        for output in (self.audio, self.audio / "outputs", Path("/tmp/escaped"), Path("/public/outputs")):
            with self.subTest(output=str(output)), self.assertRaises(ValueError):
                batch_audio_outputs(self.audio, output)


result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(InputTests))
if not result.wasSuccessful():
    raise RuntimeError("Managed input tests failed")

import torch

assert not torch.cuda.is_available(), "The picker fixture must have no GPU"
for name in ("original.pth", "selected.pth"):
    torch.save({"speakers_id": 2}, ROOT / "models" / name)
(ROOT / "models/selected.index").write_bytes(b"picker index fixture")
(ROOT / "models/selected.onnx").write_bytes(b"selector fixture, never used for inference")
(ROOT / "models/G_training.pth").write_bytes(b"training checkpoint")
wav(ROOT / "audios/original.wav")
wav(ROOT / "audios/imported.wav")
wav(ROOT / "audios/batch/nested/source.wav")
wav(ROOT / "datasets/samples/narration/source.wav")
wav(ROOT / "datasets/samples/2/nested/speaker.wav")
assert portal_path("batch-input", "applio/audios") == "/workspace/audios"
assert portal_path("dataset", "applio/datasets") == "/workspace/datasets"
for target, path in {"voice-model": "models/selected.pth", "index": "models/selected.index",
                     "inference-audio": "audios/imported.wav", "blend-a": "models/selected.pth",
                     "blend-b": "models/selected.pth", "batch-input": "audios/batch", "dataset": "datasets/samples"}.items():
    assert portal_path(target, "applio/" + path) == str(ROOT / path)
for target, path in (("blend-a", "applio/models/selected.onnx"), ("voice-model", "applio/models/G_training.pth")):
    try:
        portal_path(target, path)
    except ValueError:
        pass
    else:
        raise AssertionError("The target accepted an incompatible model")

import app
from assets.i18n import managed
from tabs.inference.inference import output_path_fn

assert output_path_fn(None) == ""
assert output_path_fn("") == ""


def component(kind, label):
    return next(item for item in app.Applio.blocks.values()
                if item.get_block_class() == kind and item.label == managed.ui(label))


labels = {"voice-model": "Voice Model", "index": "Index File", "inference-audio": "Select Audio",
          "blend-a": "First model", "blend-b": "Second model", "batch-input": "Input Folder", "dataset": "Dataset Path"}
for target, label in labels.items():
    component("dropdown", label).elem_id = "fixture-" + target
    for source in ("drive", "upload"):
        assert any(item.elem_id == f"picker-{target}-{source}" for item in app.Applio.blocks.values())
assert component("dropdown", "Select Audio").value is None
assert component("audio", "Upload Audio").visible is False
assert not any(any(trigger[0] == component("audio", "Upload Audio")._id
                   and trigger[1] in ("upload", "stop_recording") for trigger in dependency.targets)
               for dependency in app.Applio.fns.values())
assert component("dropdown", "First model").value is None
assert component("dropdown", "Second model").value is None
component("accordion", "Output Settings").open = True
component("accordion", "Advanced Settings").open = True
component("textbox", "Output Path").elem_id = "fixture-output"
next(item for item in app.Applio.blocks.values() if item.get_block_class() == "button"
     and item.value == managed.ui("Refresh models and indexes")).elem_id = "fixture-refresh"
with app.Applio:
    with next(item for item in app.Applio.blocks.values() if item.elem_id == "applio-page-inference"):
        clear = app.gr.Button("Clear fixture selection", elem_id="fixture-clear")
        clear.click(lambda: None, outputs=component("dropdown", "Select Audio"), queue=False)

web, _, _ = app.Applio.launch(server_name="0.0.0.0", server_port=7860, prevent_thread_lock=True,
                            i18n=managed.translations(), js=managed.javascript(), css=app.app_css,
                            theme=app.my_applio, allowed_paths=app.gradio_allowed_paths())
from fastapi.responses import HTMLResponse


@web.get("/picker-parent", response_class=HTMLResponse)
async def parent_page():
    return """<!doctype html><html><head><meta charset=utf-8><title>Picker fixture</title></head>
<body style="margin:0"><iframe title="Applio" src="/" style="width:100%;height:100vh;border:0"></iframe>
<script>window.requests=[];window.acks=[];window.addEventListener('message',event=>{
if(event.origin!==location.origin||event.source!==document.querySelector('iframe').contentWindow)return;
if(event.data?.type==='open-service:pick-file')requests.push(event.data);
if(event.data?.type==='open-service:file-selected')acks.push(event.data);
});</script></body></html>"""

(ROOT / "native-unit-report.json").write_text(json.dumps({"tests": result.testsRun, "passed": True,
    "no_gpu": True, "seven_targets": True}), encoding="utf-8")
threading.Event().wait()
