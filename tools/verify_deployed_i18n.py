"""Run on stdin inside Core; verify the deployed UI without sending mail or files."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import time
import urllib.error
import urllib.request
import uuid

assert Path('/.dockerenv').is_file(), 'Run this verifier in the Docker Core container'
BASE = 'http://127.0.0.1:3000'
PUBLIC = 'https://mashiro.tail13585c.ts.net'
assert os.environ.get('PUBLIC_BASE_URL') == PUBLIC, 'The public URL changed'
token = None
checks = []

def request(path, data=None, *, authenticated=True, locale='zh-CN', expected=200):
    headers = {'Origin': PUBLIC, 'Cookie': 'os_locale=' + locale}
    if authenticated and token:
        headers['Authorization'] = 'Bearer ' + token
    if data is not None:
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(BASE + path, data=json.dumps(data).encode() if data is not None else None, headers=headers)
    try:
        response = urllib.request.urlopen(req, timeout=45)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        payload = response.read()
        assert response.status == expected, f'{path}: unexpected HTTP {response.status}'
        checks.append({'path': path, 'locale': locale, 'status': response.status})
        return response.headers, json.loads(payload) if response.headers.get('Content-Type', '').startswith('application/json') else payload

try:
    request('/api/health', authenticated=False)
    _, login = request('/api/auth/login', {'email': os.environ['ADMIN_EMAIL'], 'password': os.environ['ADMIN_INITIAL_PASSWORD']}, authenticated=False)
    token = login['token']
    _, me = request('/api/auth/me')
    assert me['role'] == 'admin'
    request('/api/applio/runtime', {'action': 'start_docker'})
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        _, workspace = request('/api/applio/workspace')
        if workspace.get('runtime_state') == 'ready' and workspace.get('gradio_running'):
            break
        time.sleep(1)
    else:
        raise AssertionError('Applio did not become ready')
    _, config = request('/applio/gradio/config')
    assert config['version'] == '6.20.0'
    ids = {item['props'].get('elem_id') for item in config['components']}
    assert {'uvr-upload', 'uvr-start', 'uvr-cancel', 'uvr-vocals', 'uvr-instrumental', 'open-service-locale-input'} <= ids
    assert not any('realtime' in str(value).lower() or 'tensorboard' in str(value).lower() for value in ids)
    locales = [entry for entry in config['dependencies'] if entry.get('api_name') == 'open_service_locale']
    assert len(locales) == 1 and locales[0]['queue'] is False
    session = 'deployment-language-' + uuid.uuid4().hex
    for revision, locale in enumerate(('en', 'zh-CN'), 1):
        _, result = request('/applio/gradio' + config['api_prefix'] + '/run/open_service_locale', {
            'data': [json.dumps({'locale': locale, 'revision': revision})], 'session_hash': session,
        }, locale=locale)
        assert result['data'][-1] == locale
    messages = []
    for locale in ('zh-CN', 'en'):
        headers, error = request('/api/services', authenticated=False, locale=locale, expected=401)
        assert headers.get('Content-Language') == locale and isinstance(error.get('params'), dict)
        messages.append(error)
        request('/toolbox/convert/healthcheck', locale=locale)
        request('/toolbox/data/', locale=locale)
    assert messages[0]['code'] == messages[1]['code'] and messages[0]['error'] != messages[1]['error']
    db_path = Path('/app/data/core.db')
    assert db_path.is_file() and not db_path.is_symlink()
    with sqlite3.connect('file:' + str(db_path) + '?mode=ro', uri=True) as db:
        accounts = db.execute('SELECT count(*), sum(is_active) FROM users').fetchone()
        integrity = db.execute('PRAGMA integrity_check').fetchone()[0]
    assert accounts[0] >= 2 and accounts[1] >= 1 and integrity == 'ok'
    image = subprocess.run(['docker', 'inspect', '--format', '{{.Image}}', 'open-service-applio'], capture_output=True, text=True, timeout=15, check=True).stdout.strip()
    print(json.dumps({'ok': True, 'checks': len(checks), 'runtime': 'ready', 'gradio': config['version'], 'uvr_visible': True,
                      'hidden_unused_entries': True, 'locale_acknowledgements': ['en', 'zh-CN'], 'accounts': accounts,
                      'integrity': integrity, 'applio_image': image, 'public_base_url': PUBLIC}), flush=True)
finally:
    if token:
        request('/api/auth/logout', {})
