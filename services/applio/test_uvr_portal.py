"""Serve the real Gradio UVR picker behind a small same-origin test portal."""
import os
from pathlib import Path
import time

import gradio as gr
from fastapi.responses import HTMLResponse

from assets.i18n import managed
from tabs.plugins.installed.UVR.plugin import applio_plugin

root = Path(os.environ["APPLIO_WORKSPACE"])
audio = root / "audios/中文"
audio.mkdir(parents=True, exist_ok=True)
(audio / "下载(1).wav").write_bytes(b"RIFF" + b"fixture" * 20)
link = root / "audios/link.wav"
if link.is_symlink():
    assert link.readlink() == audio / "下载(1).wav"
else:
    link.symlink_to(audio / "下载(1).wav")

with gr.Blocks() as blocks:
    nav = gr.Button("Plugins", elem_classes="applio-nav-plugins")
    with gr.Tabs(selected="inference") as pages:
        with gr.Tab("Convert Audio", id="inference"):
            gr.Textbox(label="Audio", value="Keep this draft")
        with gr.Tab("Plugins", id="plugins"):
            applio_plugin()
    nav.click(lambda: gr.Tabs(selected="plugins"), outputs=pages, queue=False)
managed.localize_blocks(blocks)
app, _, _ = blocks.launch(server_name="0.0.0.0", server_port=7860, prevent_thread_lock=True,
                         js=managed.javascript(), i18n=managed.translations())


@app.get("/portal", response_class=HTMLResponse)
def portal():
    return """<!doctype html><title>Isolated UVR portal</title>
    <iframe id="native" src="/" style="width:100%;height:900px"></iframe>
    <script>
    window.results=[];
    window.addEventListener('message', e => {
      if(e.origin===location.origin && e.source===document.querySelector('iframe').contentWindow)
        window.results.push(e.data);
    });
    </script>"""


while True:
    time.sleep(1)
