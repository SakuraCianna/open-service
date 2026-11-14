"""Fixed, per-workspace input targets for the portal's Drive picker."""

import json
import os
from pathlib import Path
import re

import gradio as gr

from rvc.lib.workspace import checked_path, managed
from rvc.lib.audio_inputs import AUDIO_EXTENSIONS, audio_directory_files


TARGETS = {
    "voice-model": ("models", frozenset({".pth", ".onnx"})),
    "index": ("models", frozenset({".index"})),
    "inference-audio": ("audios", AUDIO_EXTENSIONS),
    "blend-a": ("models", frozenset({".pth"})),
    "blend-b": ("models", frozenset({".pth"})),
    "batch-input": ("audios", None),
    "dataset": ("datasets", None),
}
_BINDINGS = {}


def portal_path(target, relative):
    if target not in TARGETS or not isinstance(relative, str) or len(relative) > 4096:
        raise ValueError("Invalid file selection")
    directory, extensions = TARGETS[target]
    parts = relative.split("/")
    if len(parts) < (2 if extensions is None else 3) or any(not part or part in (".", "..") for part in parts):
        raise ValueError("Invalid file selection")
    if any(character in relative for character in ("\\", ":")) or any(ord(character) < 32 or ord(character) == 127 for character in relative):
        raise ValueError("Invalid file selection")
    if parts[:2] != ["applio", directory]:
        raise ValueError("Choose a file from your workspace")
    workspace = Path(os.environ["APPLIO_WORKSPACE"]).resolve(strict=True)
    selected = Path(checked_path(workspace.joinpath(*parts[1:]), recursive=extensions is None))
    if not selected.is_relative_to(workspace / directory):
        raise ValueError("Choose a file from your workspace")
    if extensions is None:
        audio_directory_files(selected)
    elif not selected.is_file() or selected.suffix.lower() not in extensions or selected.stat().st_size == 0:
        raise ValueError("Choose a supported input file")
    if target in ("voice-model", "blend-a", "blend-b") and selected.name.lower().startswith(("g_", "d_")):
        raise ValueError("Choose an inference voice model")
    return str(selected)


def _dropdown_update(component, selected, choices, target):
    values = list(choices() if choices is not None else component.choices or [])
    selected_value = selected
    for item in values:
        value = item[1] if isinstance(item, (tuple, list)) else item
        try:
            if checked_path(value) == selected:
                selected_value = value
                break
        except (ValueError, OSError, TypeError):
            continue
    if not any((item[1] if isinstance(item, (tuple, list)) else item) == selected_value for item in values):
        values.append((Path(selected).name, selected_value))
    return gr.update(choices=values, value=selected_value, interactive=True, info=None)


def picker_actions(target, component, i18n, *, choices=None, also=()):
    if not managed():
        return
    if target not in TARGETS or target in _BINDINGS:
        raise ValueError("Invalid picker target")
    _BINDINGS[target] = (component, choices, tuple(also))
    with gr.Row():
        choose = gr.Button(i18n("Choose from Drive"), size="sm", elem_id=f"picker-{target}-drive")
        upload = gr.Button(i18n("Import from computer"), size="sm", elem_id=f"picker-{target}-upload")
    for button, source in ((choose, "drive"), (upload, "upload")):
        button.click(fn=None, inputs=None, outputs=None, queue=False, api_name=False,
                     js=f"() => {{ window.__openServiceFilePicker?.request('{target}', '{source}'); }}")


def picker_output(target, component, builder):
    if managed():
        selected, choices, also = _BINDINGS[target]
        _BINDINGS[target] = (selected, choices, (*also, (component, builder)))


def install_picker_bridge():
    if not managed():
        return
    bindings = dict(_BINDINGS)
    _BINDINGS.clear()
    outputs = []
    for component, _, also in bindings.values():
        for output in (component, *(item[0] for item in also)):
            if output not in outputs:
                outputs.append(output)
    handoff = gr.Textbox(value="", visible="hidden", elem_id="open-service-picker-input")
    select = gr.Button("", visible="hidden", elem_id="open-service-picker-select")
    ack = gr.Textbox(value="", visible="hidden", interactive=True)

    def receive(payload):
        request_id = target = None
        updates = [gr.skip() for _ in outputs]
        try:
            data = json.loads(payload)
            request_id, target = data.get("requestId"), data.get("target")
            if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,80}", request_id):
                raise ValueError("Invalid request")
            if target not in bindings:
                raise ValueError("Invalid picker target")
            selected = portal_path(target, data.get("path"))
            component, choices, also = bindings[target]
            value = _dropdown_update(component, selected, choices, target) if component.get_block_class() == "dropdown" else selected
            updates[outputs.index(component)] = value
            for output, builder in also:
                updates[outputs.index(output)] = builder(selected)
            result = {"requestId": request_id, "target": target, "ok": True}
        except (ValueError, TypeError, KeyError, AttributeError, OSError):
            updates = [gr.skip() for _ in outputs]
            result = {"requestId": request_id, "target": target, "ok": False}
        return [*updates, json.dumps(result)]

    select.click(receive, inputs=handoff, outputs=[*outputs, ack], queue=False,
                 show_progress="hidden", api_name=False).then(
        fn=None, inputs=ack, outputs=None, queue=False,
        js="""payload => {
            try { window.__openServiceFilePicker?.complete(JSON.parse(payload)); } catch {}
        }""",
    )
