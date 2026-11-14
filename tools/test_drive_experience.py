"""Run the real Core/Drive HTTP workflow in a Docker-only, disposable workspace."""
import hashlib
import http.client
import io
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import time
from urllib.parse import urlencode
import uuid
import zipfile


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


def main():
    assert Path('/.dockerenv').exists(), 'This test must run inside Docker'
    project = Path(__file__).resolve().parents[1]
    output = project / 'target' / ('drive-integration-' + uuid.uuid4().hex)
    assert not (project / '.env').exists(), 'Never run against a real environment file'
    assert output.parent.resolve() == project / 'target'
    output.mkdir()
    core_port, drive_port = free_port(), free_port()
    while drive_port == core_port:
        drive_port = free_port()
    environment = dict(os.environ, CORE_INTERNAL_PORT=str(core_port), DRIVE_INTERNAL_PORT=str(drive_port),
                       DRIVE_INTERNAL_URL=f'http://127.0.0.1:{drive_port}',
                       CORE_DATA_DIR=str(output / 'core'), DRIVE_DATA_DIR=str(output / 'drive'),
                       STORAGE_ROOT_PATH=str(output / 'storage'), WEB_DIST_DIR=str(project / 'gateway/web/dist'),
                       ADMIN_EMAIL='drive-admin@example.test', ADMIN_INITIAL_PASSWORD='test-only123456',
                       PUBLIC_BASE_URL=f'http://127.0.0.1:{core_port}', SMTP_USERNAME='', SMTP_AUTH_CODE='')
    binaries = Path(environment.get('DRIVE_TEST_BIN_DIR') or str(Path(environment['CARGO_TARGET_DIR']) / 'debug'))
    assert binaries.resolve().is_relative_to(project), 'Fixture binaries must remain inside the project'
    checks, processes, logs = [], [], []

    def request(method, path, data=None, cookie=None, expected=(200,), headers=None, raw=None):
        connection = http.client.HTTPConnection('127.0.0.1', core_port, timeout=20)
        supplied = dict(headers or {})
        supplied.setdefault('Accept-Language', 'en')
        if cookie:
            supplied['Cookie'] = cookie + '; os_locale=en'
        if data is not None:
            raw = json.dumps(data).encode()
            supplied['Content-Type'] = 'application/json'
        try:
            connection.request(method, path, body=raw, headers=supplied)
            response = connection.getresponse()
            body = response.read()
            assert response.status in expected, (method, path, response.status, body[:600])
            checks.append({'method': method, 'path': path, 'status': response.status})
            return dict(response.getheaders()), body
        finally:
            connection.close()

    def api(method, path, data=None, cookie=None, expected=(200,), headers=None):
        return json.loads(request(method, path, data, cookie, expected, headers)[1])

    def login(email, password):
        headers, body = request('POST', '/api/auth/login', {'email': email, 'password': password})
        jar = SimpleCookie()
        jar.load(next(value for key, value in headers.items() if key.lower() == 'set-cookie'))
        return 'os_session=' + jar['os_session'].value, json.loads(body)['user']

    def mkdir(cookie, path, scope='personal'):
        api('POST', '/api/drive/mkdir', {'scope': scope, 'path': path}, cookie)

    def listing(cookie, path='', scope='personal'):
        return api('GET', '/api/drive/files?' + urlencode({'scope': scope, 'path': path}), cookie=cookie)

    def upload(cookie, path, content, scope='personal'):
        parent, _, name = path.rpartition('/')
        session = api('POST', '/api/drive/upload/init', {
            'scope': scope, 'target_dir': parent, 'filename': name,
            'total_size': len(content), 'file_sha256': hashlib.sha256(content).hexdigest()}, cookie)
        size = session['chunk_size']
        for index, offset in enumerate(range(0, len(content), size)):
            request('PUT', f"/api/drive/upload/chunk/{session['upload_id']}/{index}", cookie=cookie,
                    raw=content[offset:offset + size], headers={'Content-Type': 'application/octet-stream'})
        return api('POST', '/api/drive/upload/complete/' + session['upload_id'], cookie=cookie)

    def move(cookie, paths, target, scope='personal', expected=(200,), headers=None):
        return api('POST', '/api/drive/move', {'scope': scope, 'paths': paths, 'target_dir': target},
                   cookie, expected, headers)

    def share(cookie, path):
        return api('POST', '/api/drive/shares', {'scope': 'personal', 'path': path, 'expires_in_days': 1}, cookie)['token']

    def revoked(token):
        api('GET', '/api/public/share/' + token + '/info', expected=(404, 410))

    try:
        for name in ['open-service-drive', 'open-service-core']:
            log = (output / (name + '.log')).open('wb')
            logs.append(log)
            processes.append(subprocess.Popen([str(binaries / name)], cwd=project, env=environment,
                                              stdout=log, stderr=subprocess.STDOUT, start_new_session=True))
        for _ in range(200):
            if any(process.poll() is not None for process in processes):
                raise AssertionError('Service exited; inspect logs in ' + str(output))
            try:
                api('GET', '/api/health')
                break
            except (OSError, AssertionError):
                time.sleep(0.1)
        else:
            raise AssertionError('Core did not become ready')
        admin, admin_user = login(environment['ADMIN_EMAIL'], environment['ADMIN_INITIAL_PASSWORD'])
        assert not admin_user['must_change_password']
        for email in ['drive-a@example.test', 'drive-b@example.test']:
            invitation = api('POST', '/api/admin/users/invite', {'email': email, 'quota_gb': 1}, admin)
            assert not invitation['email_sent'], 'SMTP must remain unconfigured'
        first, first_user = login('drive-a@example.test', '123456')
        second, second_user = login('drive-b@example.test', '123456')
        assert first_user['must_change_password'] and second_user['must_change_password']
        other_first, _ = login('drive-a@example.test', '123456')
        assert api('GET', '/api/auth/me', cookie=first)['must_change_password']
        for password in ['short', '123456']:
            api('POST', '/api/auth/initial-password', {'new_password': password}, first, expected=(400,))
        changed = api('POST', '/api/auth/initial-password', {'new_password': 'fixture-updated-password'}, first)['user']
        assert changed['id'] == first_user['id'] and not changed['must_change_password']
        assert not api('GET', '/api/auth/me', cookie=first)['must_change_password']
        api('GET', '/api/auth/me', cookie=other_first, expected=(401,))
        api('POST', '/api/auth/login', {'email': 'drive-a@example.test', 'password': '123456'}, expected=(401,))
        _, relogin = login('drive-a@example.test', 'fixture-updated-password')
        assert not relogin['must_change_password']
        api('POST', '/api/auth/initial-password', {'new_password': 'another-fixture-password'}, first, expected=(409,))
        api('POST', '/api/auth/initial-password', {'new_password': 'another-fixture-password'}, admin, expected=(409,))
        api('POST', '/api/auth/initial-password', {'new_password': 'another-fixture-password'}, expected=(401,))
        request('GET', '/api/toolbox/documents/capabilities', cookie=admin, expected=(404,))
        request('POST', '/api/toolbox/documents', cookie=admin, expected=(404, 405))
        api('POST', '/api/drive/move', {'scope': 'personal', 'paths': ['private.txt'], 'target_dir': ''}, expected=(401,))
        mkdir(first, 'target')
        upload(first, 'song.txt', b'original audio fixture')
        upload(first, 'target/song.txt', b'keep existing target')
        upload(second, 'private.txt', b'second account must remain unchanged')
        reservation = api('POST', '/api/drive/upload/init', {
            'scope': 'personal', 'target_dir': 'target', 'filename': 'song.txt',
            'total_size': 1, 'file_sha256': hashlib.sha256(b'x').hexdigest()}, first)
        assert reservation['filename'] == 'song(1).txt'
        token = share(first, 'song.txt')
        used = listing(first)['used_bytes']
        result = move(first, ['song.txt'], 'target')
        assert result['succeeded'] == 1 and result['failed'] == 0, result
        assert result['results'][0]['rel_path'] == 'target/song(2).txt', result
        assert listing(first)['used_bytes'] == used
        revoked(token)
        move(first, ['target/song(2).txt'], '')
        revoked(token)
        assert next(item for item in listing(first, 'target')['items'] if item['name'] == 'song.txt')['size'] == len(b'keep existing target')
        mkdir(first, 'album')
        mkdir(first, 'album/disc')
        upload(first, 'album/disc/track.txt', b'nested track')
        nested_share = share(first, 'album/disc/track.txt')
        folder_used = listing(first)['used_bytes']
        moved = move(first, ['album'], 'target')
        assert moved['succeeded'] == 1
        assert listing(first)['used_bytes'] == folder_used
        assert listing(first, 'target/album/disc')['items'][0]['name'] == 'track.txt'
        revoked(nested_share)
        move(first, ['target/album'], '')
        revoked(nested_share)
        no_op_share = share(first, 'album/disc/track.txt')
        assert move(first, ['album/disc/track.txt'], 'album/disc')['failed'] == 0
        api('GET', '/api/public/share/' + no_op_share + '/info')
        mkdir(first, 'DÉR')
        mkdir(first, 'DÉR/child')
        upload(first, 'DÉR/voice.txt', b'Unicode directory fixture')
        user_root = output / 'storage/users' / first_user['storage_dir']
        case_alias = (user_root / 'dér').exists()
        unicode_share = share(first, 'dér/voice.txt' if case_alias else 'DÉR/voice.txt')
        if case_alias:
            move(first, ['DÉR'], 'dér/child', expected=(400, 404))
            rejected = move(first, ['dér'], 'target')
            assert rejected['succeeded'] == 0 and rejected['failed'] == 1
            assert (user_root / 'DÉR/voice.txt').read_bytes() == b'Unicode directory fixture'
            assert not (user_root / 'target/DÉR').exists()
            api('GET', '/api/public/share/' + unicode_share + '/info')
            legacy_upload = api('POST', '/api/drive/upload/init', {
                'scope': 'personal', 'target_dir': 'dér/child', 'filename': 'pending.txt',
                'total_size': 1, 'file_sha256': hashlib.sha256(b'x').hexdigest()}, first)
            blocked = move(first, ['DÉR'], 'target')
            assert blocked['failed'] == 1 and blocked['results'][0]['code'] == 'drive.move_upload_active'
            request('PUT', f"/api/drive/upload/chunk/{legacy_upload['upload_id']}/0", cookie=first,
                    raw=b'x', headers={'Content-Type': 'application/octet-stream'})
            api('POST', '/api/drive/upload/complete/' + legacy_upload['upload_id'], cookie=first)
        assert move(first, ['DÉR'], 'target')['succeeded'] == 1
        revoked(unicode_share)
        assert move(first, ['target/DÉR'], '')['succeeded'] == 1
        revoked(unicode_share)
        upload(first, 'partial.txt', b'partial success')
        partial = move(first, ['missing.txt', 'partial.txt'], 'target')
        assert partial['succeeded'] == 1 and partial['failed'] == 1, partial
        for paths, target in [(['../private.txt'], 'target'), (['/etc/passwd'], 'target'),
                              (['C:\\outside.txt'], 'target'), (['album'], 'album/disc'),
                              (['album', 'album/disc'], 'target'), (['album', 'album'], 'target'), ([''], 'target')]:
            move(first, paths, target, expected=(400, 403, 409))
        move(first, ['album'], '../escape', expected=(400, 403))
        move(first, ['album'], 'missing-target', expected=(400, 404))
        move(first, ['private.txt'], 'target', headers={'x-auth-storage-dir': second_user['storage_dir'], 'x-auth-role': 'admin'})
        headers, private = request('GET', '/api/drive/download?' + urlencode({'scope': 'personal', 'path': 'private.txt'}), cookie=second)
        assert private == b'second account must remain unchanged'
        mkdir(admin, 'shared-target', 'public')
        upload(admin, 'shared.txt', b'public admin data', 'public')
        move(first, ['shared.txt'], 'shared-target', 'public', expected=(403,))
        assert move(admin, ['shared.txt'], 'shared-target', 'public')['succeeded'] == 1
        user_root = output / 'storage/users' / first_user['storage_dir']
        sentinel = output / 'sentinel'
        sentinel.mkdir()
        (sentinel / 'keep.txt').write_text('untouched', encoding='utf-8')
        (user_root / 'redirect').symlink_to(sentinel, target_is_directory=True)
        blocked = move(first, ['redirect'], 'target', expected=(200, 400, 403))
        assert blocked.get('succeeded', 0) == 0
        mkdir(first, 'unsafe-tree')
        (user_root / 'unsafe-tree/link').symlink_to(sentinel, target_is_directory=True)
        blocked = move(first, ['unsafe-tree'], 'target', expected=(200, 400, 403))
        assert blocked.get('succeeded', 0) == 0
        assert (sentinel / 'keep.txt').read_text() == 'untouched'
        assert not (user_root / 'target/unsafe-tree').exists()
        upload(first, 'preview.pdf', b'%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF')
        pdf_headers, pdf = request('GET', '/api/drive/download?' + urlencode({'scope': 'personal', 'path': 'preview.pdf', 'inline': 1}), cookie=first)
        assert any(key.lower() == 'content-type' and value.startswith('application/pdf') for key, value in pdf_headers.items())
        assert pdf.startswith(b'%PDF')
        _, ranged = request('GET', '/api/drive/download?' + urlencode({'scope': 'personal', 'path': 'preview.pdf', 'inline': 1}),
                            cookie=first, headers={'Range': 'bytes=0-3'}, expected=(206,))
        assert ranged == b'%PDF'
        request('DELETE', '/api/drive/item?' + urlencode({'scope': 'personal', 'path': 'target/partial.txt'}), cookie=first)
        request('DELETE', '/api/drive/item?' + urlencode({'scope': 'personal', 'path': 'album'}), cookie=first)
        revoked(no_op_share)

        def search(cookie, text, scope='personal', kind='all'):
            return api('GET', '/api/drive/search?' + urlencode({'scope': scope, 'q': text, 'kind': kind}), cookie=cookie)

        def archive(paths, cookie=first, scope='personal', expected=(200,)):
            return request('GET', '/api/drive/archive?' + urlencode({'scope': scope, 'paths': json.dumps(paths)}), cookie=cookie, expected=expected)

        def trash(cookie=first, scope='personal'):
            return api('GET', '/api/drive/trash?' + urlencode({'scope': scope}), cookie=cookie)

        mkdir(first, 'library/空目录')
        mkdir(first, 'library/子目录')
        unicode_path = 'library/子目录/声轨.wav'
        original = b'UTF-8 path and ZIP content fixture'
        upload(first, unicode_path, original)
        upload(first, 'standalone.txt', b'separate selected item')
        found = search(first, '声轨')
        assert [item['rel_path'] for item in found['items']] == [unicode_path]
        assert not found['truncated'] and found['scanned_entries'] > 0
        assert search(first, '', kind='audio')['items'][0]['rel_path'] == unicode_path
        assert search(second, '声轨')['items'] == []
        assert search(first, 'shared', 'public')['items'][0]['rel_path'] == 'shared-target'
        assert search(first, 'keep')['items'] == [], 'Recursive search must not follow an outside link'
        api('GET', '/api/drive/search?q=private', expected=(401,))
        _, packed = archive(['library', 'standalone.txt'])
        with zipfile.ZipFile(io.BytesIO(packed)) as zipped:
            assert zipped.testzip() is None
            assert zipped.read(unicode_path) == original
            assert zipped.read('standalone.txt') == b'separate selected item'
            assert 'library/空目录/' in zipped.namelist()
            assert all(item.compress_type == zipfile.ZIP_STORED for item in zipped.infolist())
            assert all(not item.filename.startswith('/') and '..' not in item.filename.split('/') for item in zipped.infolist())
        for paths in [['../sentinel/keep.txt'], ['/etc/passwd'], ['library', unicode_path], ['unsafe-tree'], ['redirect']]:
            archive(paths, expected=(400, 403, 409))
        archive(['private.txt'], cookie=second)
        archive(['private.txt'], expected=(404,))
        _, public_zip = archive(['shared-target'], scope='public')
        with zipfile.ZipFile(io.BytesIO(public_zip)) as zipped:
            assert zipped.read('shared-target/shared.txt') == b'public admin data'
        api('GET', '/api/drive/trash?scope=public', cookie=first, expected=(403,))
        request('DELETE', '/api/drive/trash?scope=public', cookie=first, expected=(403,))

        token = share(first, unicode_path)
        removed = api('DELETE', '/api/drive/item?' + urlencode({'path': 'library'}), cookie=first)
        removed_id = removed['trash_id']
        retained = trash()
        retained_entry = next(item for item in retained['items'] if item['id'] == removed_id)
        assert retained['retention_days'] == 7 and retained_entry['original_path'] == 'library'
        assert retained_entry['is_dir'] and retained_entry['size'] == len(original)
        assert retained_entry['expires_at'] - retained_entry['deleted_at'] == 7 * 24 * 60 * 60
        assert removed_id not in {item['id'] for item in trash(second)['items']}
        assert search(first, '声轨')['items'] == []
        revoked(token)
        hidden = f'.trash/{removed_id}/payload/子目录/声轨.wav'
        for endpoint in ['files', 'download']:
            request('GET', '/api/drive/' + endpoint + '?' + urlencode({'path': hidden}), cookie=first, expected=(403,))
        archive([hidden], expected=(400, 403))
        api('POST', '/api/applio/import', {'kind': 'audio', 'path': hidden}, first, expected=(400, 403))
        api('POST', f'/api/drive/trash/{removed_id}/restore', {'scope': 'personal'}, second, expected=(404,))

        # Restart only the fixture Drive to prove that recovery does not depend on its memory.
        os.killpg(processes[0].pid, signal.SIGTERM)
        processes[0].wait(timeout=10)
        processes[0] = subprocess.Popen([str(binaries / 'open-service-drive')], cwd=project, env=environment,
                                        stdout=logs[0], stderr=subprocess.STDOUT, start_new_session=True)
        for _ in range(100):
            try:
                assert any(item['id'] == removed_id for item in trash()['items'])
                break
            except (OSError, AssertionError):
                time.sleep(0.1)
        else:
            raise AssertionError('Trash did not survive the fixture Drive restart')
        mkdir(first, 'library')
        upload(first, 'library/existing.txt', b'keep collision target')
        restored = api('POST', f'/api/drive/trash/{removed_id}/restore', {'scope': 'personal'}, first)
        assert restored['rel_path'] == 'library(1)'
        _, restored_bytes = request('GET', '/api/drive/download?' + urlencode({'path': restored['rel_path'] + '/子目录/声轨.wav'}), cookie=first)
        assert restored_bytes == original
        assert (user_root / 'library/existing.txt').read_bytes() == b'keep collision target'
        revoked(token)
        purge_id = api('DELETE', '/api/drive/item?path=standalone.txt', cookie=first)['trash_id']
        retained_bytes = listing(first)['used_bytes']
        request('DELETE', f'/api/drive/trash/{purge_id}?scope=personal', cookie=second, expected=(404,))
        request('DELETE', f'/api/drive/trash/{purge_id}?scope=personal', cookie=first)
        assert listing(first)['used_bytes'] < retained_bytes
        assert purge_id not in {item['id'] for item in trash()['items']}
        request('DELETE', '/api/drive/trash?scope=personal', cookie=first)
        assert trash()['items'] == [] and (sentinel / 'keep.txt').read_text() == 'untouched'

        scratch = '.applio-imports/' + str(uuid.uuid4())
        used_before_scratch = listing(first)['used_bytes']
        upload(first, scratch + '/temporary.txt', b'temporary import')
        request('DELETE', '/api/drive/item?' + urlencode({'path': scratch}), cookie=first)
        assert not (user_root / scratch).exists() and trash()['items'] == []
        assert listing(first)['used_bytes'] == used_before_scratch
        pending_scratch = '.applio-imports/' + str(uuid.uuid4())
        pending = api('POST', '/api/drive/upload/init', {'scope': 'personal', 'target_dir': pending_scratch,
                      'filename': 'unfinished.txt', 'total_size': 3, 'file_sha256': hashlib.sha256(b'abc').hexdigest()}, first)
        request('PUT', f"/api/drive/upload/chunk/{pending['upload_id']}/0", cookie=first, raw=b'abc', headers={'Content-Type': 'application/octet-stream'})
        request('DELETE', '/api/drive/item?' + urlencode({'path': pending_scratch}), cookie=first)
        api('POST', '/api/drive/upload/complete/' + pending['upload_id'], cookie=first, expected=(404,))
        assert not (user_root / pending_scratch).exists() and trash()['items'] == []
        assert not (output / 'drive/chunks_tmp' / pending['upload_id']).exists()

        # Closing a ZIP body must release its producer without holding the mutation lock.
        sparse = user_root / 'cancel-archive.bin'
        with sparse.open('wb') as file:
            file.truncate(32 * 1024 * 1024)
        connection = http.client.HTTPConnection('127.0.0.1', core_port, timeout=10)
        try:
            connection.request('GET', '/api/drive/archive?' + urlencode({'paths': json.dumps(['cancel-archive.bin'])}), headers={'Cookie': first})
            response = connection.getresponse()
            assert response.status == 200 and response.read(1024)
        finally:
            connection.close()
        started = time.monotonic()
        mkdir(first, 'after-archive-cancel')
        assert time.monotonic() - started < 5, 'Aborted ZIP must not block uploads or mutations'
        assert (sentinel / 'keep.txt').read_text() == 'untouched'
        report = {'ok': True, 'http_checks': len(checks), 'windows_case_alias_exercised': case_alias,
                  'recursive_search': True, 'zip_crc_utf8_empty_dirs': True, 'trash_restart_restore': True,
                  'trash_quota_and_isolation': True, 'zip_disconnect_releases_lock': True,
                  'import_scratch_not_trashed': True, 'interrupted_scratch_upload_cancelled': True, 'checks': checks}
        (output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps({'ok': True, 'http_checks': len(checks), 'report': str(output / 'report.json')}))
    finally:
        for process in reversed(processes):
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        for log in logs:
            log.close()


if __name__ == '__main__':
    main()
