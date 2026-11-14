"""Load the full managed native UI in an isolated Docker workspace."""
import json
import os
from pathlib import Path
import sys
import open_service_bootstrap as bootstrap

bootstrap.prepare_workspace(Path('/app'), Path('/workspace'), Path('/public'))
bootstrap.install_download_tracking(Path('/workspace'))
from assets.i18n.patch_gradio import patch
patch()
if os.environ.get('I18N_TEST_MODEL') == '1':
    import torch
    torch.save({'speakers_id': 2}, '/workspace/models/locale-check.pth')
import app
from assets.i18n import managed
model = next(component for component in app.Applio.blocks.values()
             if component.get_block_class() == 'dropdown' and component.label == managed.ui('Voice Model'))
with app.Applio:
    probe_button = app.gr.Button('', visible='hidden', elem_id='i18n-test-probe')
    probe_output = app.gr.JSON(visible='hidden', elem_id='i18n-test-state')
    def probe(value, request: app.gr.Request):
        return {'model': value, 'session': request.session_hash}
    probe_button.click(probe, model, probe_output, queue=False, api_name='i18n_test_state')
Path('/workspace/i18n-audit.json').write_text(json.dumps({
    'missing': sorted(managed._MISSING),
    'components': len(app.Applio.blocks),
    'resources': managed._RESOURCES,
}, ensure_ascii=False, indent=2))
app.Applio.launch(server_name='0.0.0.0', server_port=7860, i18n=managed.translations(),
                  js=managed.javascript(), css=app.app_css, theme=app.my_applio)
