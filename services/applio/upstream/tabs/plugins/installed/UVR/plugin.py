"""Applio's managed UVR interface."""

import json
import re

import gradio as gr

from rvc.lib.workspace import managed
from assets.i18n.managed import message
from . import runtime


TEXT = {
    "Audio": "Upload audio",
}


def text(key):
    return TEXT.get(key, key)


ERRORS = {
    "choose_audio": "Upload or choose one audio file",
    "input_invalid": "Invalid audio file. Choose another file.",
    "profile_invalid": "Invalid separation mode",
    "workspace_invalid": "Your workspace is unavailable",
    "engine_missing": "The UVR engine is not installed",
    "managed_required": "Start Applio from the portal to use UVR",
    "already_running": "A separation is already running in this page",
    "cuda_unavailable": "CUDA is unavailable. Check the GPU status.",
    "gpu_out_of_memory": "Not enough VRAM. Try low memory mode.",
    "output_invalid": "The separation output is invalid. Try again.",
    "output_conflict": "Too many files have this name. Rename the input file.",
    "separation_failed": "Separation failed. Check the terminal output.",
}


def session_key(request):
    return request.session_hash or "stateless-api"


def separate_audio(uploaded, personal, profile, request: gr.Request, progress=gr.Progress()):
    try:
        for event in runtime.separate(uploaded, personal, profile, session_key(request)):
            kind = event["type"]
            if kind == "complete":
                report = event["report"]
                memory = report["peak_allocated_bytes"] / (1024 ** 3)
                status = message("Completed · {seconds:.1f}s · Peak VRAM {memory:.2f} GB", seconds=report["duration_seconds"], memory=memory)
                yield event["vocals"], event["instrumental"], status, report, gr.update(interactive=True), gr.update(interactive=False)
            elif kind == "cancelled":
                yield None, None, message("Cancelled"), event["report"], gr.update(interactive=True), gr.update(interactive=False)
            else:
                if kind == "progress":
                    completed, total = event["completed"], event["total"]
                    status = message("Separating {completed}/{total}", completed=completed, total=total)
                    if total:
                        progress((completed, total), desc=message("Separating"))
                else:
                    status = message({"waiting": "Waiting for GPU", "decoding": "Reading audio", "loading": "Loading model", "separating": "Separating"}[event["stage"]])
                yield None, None, status, {"state": event.get("stage", "separating")}, gr.update(interactive=False), gr.update(interactive=True)
    except runtime.UvrError as error:
        error_message = message(ERRORS.get(error.code, ERRORS["separation_failed"]))
        yield None, None, error_message, {"ok": False, "code": error.code}, gr.update(interactive=True), gr.update(interactive=False)
        raise gr.Error(error_message) from error


def cancel_audio(request: gr.Request):
    return message("Cancelling" if runtime.request_cancel(session_key(request)) else "No separation is running")


def select_portal_audio(payload):
    request_id = None
    try:
        data = json.loads(payload)
        request_id = data.get("requestId")
        if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,80}", request_id):
            raise ValueError("Invalid request")
        choices, selected = runtime.portal_audio_choice(data.get("path"))
        return gr.update(choices=choices, value=selected), None, json.dumps({"requestId": request_id, "ok": True})
    except (ValueError, TypeError, AttributeError, OSError, runtime.UvrError):
        return gr.skip(), gr.skip(), json.dumps({"requestId": request_id, "ok": False})


def applio_plugin():
    with gr.Row():
        uploaded = gr.File(label=text("Audio"), file_types=["audio"], type="filepath", elem_id="uvr-upload")
        with gr.Column():
            personal = gr.Dropdown(label=text("Personal audio"), choices=runtime.personal_audio_choices(), value=None, elem_id="uvr-personal-audio")
            refresh = gr.Button(text("Refresh"), size="sm")
            profile = gr.Radio(label=text("Mode"), choices=[(text("Quality"), "quality"), (text("Low memory"), "low_memory")], value="quality", elem_id="uvr-profile")
    with gr.Row():
        start = gr.Button(text("Separate"), variant="primary", interactive=managed(), elem_id="uvr-start")
        cancel = gr.Button(text("Cancel"), interactive=False, elem_id="uvr-cancel")
    status = gr.Markdown(value="", elem_id="uvr-status")
    with gr.Row():
        vocals = gr.Audio(label=text("Vocals"), interactive=False, elem_id="uvr-vocals")
        instrumental = gr.Audio(label=text("Instrumental"), interactive=False, elem_id="uvr-instrumental")
    diagnostics = gr.JSON(visible=False, elem_id="uvr-report")
    if managed():
        handoff = gr.Textbox(value="", visible="hidden", elem_id="uvr-portal-input")
        select = gr.Button("", visible="hidden", elem_id="uvr-portal-select")
        ack = gr.Textbox(value="", visible="hidden", interactive=True)
        select.click(select_portal_audio, inputs=handoff, outputs=[personal, uploaded, ack],
                     queue=False, show_progress="hidden", api_name=False).then(
            fn=None, inputs=ack, outputs=None, queue=False,
            js="""payload => {
                try { window.__openServiceUVRBridge?.complete(JSON.parse(payload)); } catch {}
            }""",
        )
    refresh.click(lambda: gr.update(choices=runtime.personal_audio_choices()), outputs=personal, queue=False, api_name=False)
    uploaded.upload(lambda: gr.update(value=None), outputs=personal, queue=False, api_name=False)
    personal.input(lambda: gr.update(value=None), outputs=uploaded, queue=False, api_name=False)
    start.click(separate_audio, inputs=[uploaded, personal, profile],
        outputs=[vocals, instrumental, status, diagnostics, start, cancel],
        api_name="uvr_separate", concurrency_limit=1, concurrency_id="uvr")
    cancel.click(cancel_audio, outputs=status, queue=False, api_name="uvr_cancel")
