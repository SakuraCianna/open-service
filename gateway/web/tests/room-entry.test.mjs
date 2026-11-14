import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRoomEntry } from '../src/utils/roomEntry.ts';

const base = 'https://portal.example.invalid';
test('room entry accepts a code and changes only the code case', () => {
  assert.deepEqual(parseRoomEntry('  abc234  ', base), { code: 'ABC234' });
  assert.deepEqual(parseRoomEntry('/watch/abc234', base), { code: 'ABC234' });
});
test('room invitation preserves its opaque token and only extracts a local API identity', () => {
  const token = 'aBcD'.repeat(16);
  assert.deepEqual(parseRoomEntry(`https://other.example.invalid/watch/aBc234#invite=${token}`, base), { code: 'ABC234', inviteToken: token });
  assert.deepEqual(parseRoomEntry(`/watch/abc234/#invite=${encodeURIComponent('aB+c/D=')}`, base), { code: 'ABC234', inviteToken: 'aB+c/D=' });
});
test('invalid or ambiguous links never become a room request', () => {
  for (const value of ['', 'abc', '../abc234', '/rooms/abc234', 'javascript:alert(1)', 'https://user:password@portal.example.invalid/watch/abc234', '/watch/abc234#invite=', '/watch/abc234#invite=a&invite=b']) {
    assert.equal(parseRoomEntry(value, base), null, value);
  }
});
