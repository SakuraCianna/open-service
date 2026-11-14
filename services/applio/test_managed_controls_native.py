"""Serve the full native UI with isolated samples for empty-selection and style tests."""
import os
from pathlib import Path
import struct
import wave

import open_service_bootstrap as bootstrap

if os.environ.get("MANAGED_CONTROLS_FIXTURE") != "1":
    raise RuntimeError("Run this fixture only in an isolated Docker workspace")

bootstrap.prepare_workspace(Path("/app"), Path("/workspace"), Path("/public"))
bootstrap.install_download_tracking(Path("/workspace"))
from assets.i18n.patch_gradio import patch

patch()
for name in ("sample_test-first.wav", "sample_test-second.wav", "explicit-upload.wav"):
    with wave.open(str(Path("/workspace/audios") / name), "wb") as sample:
        sample.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        sample.writeframes(struct.pack("<h", 0) * 8000)

import torch

torch.save({"speakers_id": 2}, "/workspace/models/controls-fixture.pth")
import app
from assets.i18n import managed
from tabs.inference.inference import output_path_fn

assert output_path_fn(None) == ""
assert output_path_fn("") == ""


def component(kind, label):
    return next(item for item in app.Applio.blocks.values()
                if item.get_block_class() == kind and item.label == managed.ui(label))


audio = component("dropdown", "Select Audio")
output = component("textbox", "Output Path")
model = component("dropdown", "Voice Model")
index = component("dropdown", "Index File")
upload = component("audio", "Upload Audio")
assert audio.value is None and len(audio.choices) >= 2
assert output.value == ""
assert model.value and "controls-fixture" in model.value
assert upload.visible is False
assert not any(any(tuple(trigger) == (upload._id, "upload") for trigger in dependency.targets)
               for dependency in app.Applio.fns.values())
audio.elem_id = "controls-audio"
output.elem_id = "controls-output"
model.elem_id = "controls-model"
index.elem_id = "controls-index"
upload.elem_id = "controls-upload"
component("accordion", "Output Settings").open = True
component("accordion", "Advanced Settings").open = True
refresh = next(item for item in app.Applio.blocks.values()
               if item.get_block_class() == "button"
               and item.value == managed.ui("Refresh models and indexes"))
refresh.elem_id = "controls-refresh"
page = next(item for item in app.Applio.blocks.values()
            if item.elem_id == "applio-page-inference")

with app.Applio:
    with page:
        with app.gr.Column(elem_classes="applio-card", elem_id="controls-fields"):
            app.gr.Textbox(label=managed.ui("Filter"), lines=1, max_lines=1,
                           interactive=True, elem_id="controls-textbox")
            app.gr.Textbox(label=managed.ui("Output Path"), lines=3,
                           interactive=True, elem_id="controls-textarea")
            app.gr.Number(label=managed.ui("Pitch"), value=0,
                          interactive=True, elem_id="controls-number")
            clear = app.gr.Button("Clear fixture selection", elem_id="controls-clear")
            clear.click(lambda: None, outputs=audio, queue=False)

app.Applio.launch(server_name="0.0.0.0", server_port=7860,
                  i18n=managed.translations(), js=managed.javascript(),
                  css=app.app_css, theme=app.my_applio)
