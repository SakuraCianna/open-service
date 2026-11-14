"""Small real-Gradio fixture for the managed locale bridge browser check."""
import json
import time
import gradio as gr
from assets.i18n import managed

managed.validate_assets()
with gr.Blocks() as app:
    text = gr.Textbox(label="Audio", placeholder="Audio", value="user content", elem_id="poc-input")
    choice = gr.Radio(label="Mode", choices=[("Quality", "quality"), ("Low memory", "low_memory")], value="quality", elem_id="poc-choice")
    gr.HTML(managed.html_value(lambda t: "<h1>" + t("Voice") + "</h1>"), elem_id="poc-html")
    start = gr.Button("Separate", elem_id="poc-start")
    status = gr.Markdown("", elem_id="poc-status")
    result = gr.JSON(elem_id="poc-result")
    def run(value, profile, request: gr.Request):
        for count in range(1, 9):
            yield managed.message("Separating {completed}/{total}", completed=count, total=8), {"input": value, "profile": profile, "session": request.session_hash}
            time.sleep(.4)
        yield managed.message("Completed · {seconds:.1f}s · Peak VRAM {memory:.2f} GB", seconds=3.2, memory=1.25), {"input": value, "profile": profile, "session": request.session_hash}
    start.click(run, [text, choice], [status, result], api_name="poc_run")
report = managed.localize_blocks(app)
print(json.dumps(report), flush=True)
app.launch(server_name="0.0.0.0", server_port=7860, i18n=managed.translations(), js=managed.javascript())
