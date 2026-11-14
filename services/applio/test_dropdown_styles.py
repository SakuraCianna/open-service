"""Serve native Gradio controls with the managed stylesheet, without an engine."""
import os
from pathlib import Path

if os.environ.get("APPLIO_STYLE_FIXTURE") != "1" or not Path("/.dockerenv").is_file():
    raise RuntimeError("Run this fixture only in an isolated Docker workspace")

import gradio as gr

from assets.app_shell import create_theme, stylesheet
from assets.i18n import managed


with gr.Blocks() as controls:
    with gr.Column(elem_classes="applio-page"):
        with gr.Column(elem_classes="applio-card"):
            gr.Markdown("## Native controls")
            with gr.Row():
                with gr.Column(min_width=180):
                    model = gr.Dropdown(
                        label=managed.ui("Voice Model"),
                        choices=[(f"Model {index:02}", f"/workspace/models/model-{index:02}.pth")
                                 for index in range(1, 31)],
                        value=None, allow_custom_value=True, interactive=True,
                        elem_id="style-model",
                    )
                with gr.Column(min_width=180):
                    gr.Dropdown(label=managed.ui("Index File"), choices=[], value=None,
                                allow_custom_value=True, interactive=True, elem_id="style-empty")
            selected = gr.Textbox(label=managed.ui("Output Path"), value="", interactive=False,
                                  elem_id="style-selection")
            model.change(lambda value: value, inputs=model, outputs=selected, queue=False)
        with gr.Column(elem_classes="applio-card"):
            gr.Textbox(label=managed.ui("Model Name"), value="", placeholder="Model name",
                       lines=1, max_lines=1, interactive=True, elem_id="style-textbox")
            gr.Textbox(label=managed.ui("Output Path"), value="First line\nSecond line",
                       lines=3, interactive=True, elem_id="style-textarea")
            gr.Number(label=managed.ui("Pitch"), value=0, interactive=True, elem_id="style-number")

managed.localize_blocks(controls)
controls.launch(server_name="0.0.0.0", server_port=7860, i18n=managed.translations(),
                js=managed.javascript(), css=stylesheet(), theme=create_theme())
