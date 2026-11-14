import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { en, zh } from '../src/i18n/resources.ts';

const variables = (text) => [...text.matchAll(/{{\s*([^} ]+)\s*}}/g)].map((match) => match[1]).sort();

test('every portal namespace has both languages and matching interpolation parameters', () => {
  assert.deepEqual(Object.keys(zh).sort(), [
    'app', 'applio', 'audiotools', 'auth', 'clipboard', 'common', 'downloader',
    'embeddedtool', 'imagetools', 'lazypanel', 'publicshare', 'taskDock', 'toolbox', 'watchparty',
  ].sort(), 'The catalog must cover the active portal features');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const [namespace, entries] of Object.entries(zh)) {
    assert.deepEqual(Object.keys(en[namespace]).sort(), Object.keys(entries).sort(), namespace);
    for (const [key, text] of Object.entries(entries)) {
      assert.equal(typeof en[namespace][key], 'string', namespace + '.' + key);
      assert.ok(en[namespace][key].length);
      assert.deepEqual(variables(text), variables(en[namespace][key]), namespace + '.' + key);
      if (!['languageChinese', 'languageChineseAction'].includes(key)) {
        assert.doesNotMatch(en[namespace][key], /\p{Script=Han}/u, namespace + '.' + key);
      }
    }
  }
});

test('portal source has no untranslated Chinese labels or missing literal translation keys', async () => {
  const root = path.resolve(import.meta.dirname, '../src');
  const files = (await readdir(root, { recursive: true })).filter((file) =>
    /\.(tsx|ts)$/.test(file) && !file.replaceAll('\\', '/').startsWith('i18n/'));
  const missing = [];
  const untranslated = [];
  for (const file of files) {
    const source = await readFile(path.join(root, file), 'utf8');
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    function visit(node) {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)) &&
          /\p{Script=Han}/u.test(node.text)) {
        untranslated.push(file + ':' + (tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1));
      }
      if (ts.isTemplateExpression(node) && /\p{Script=Han}/u.test(node.head.text + node.templateSpans.map((span) => span.literal.text).join(''))) {
        untranslated.push(file + ':' + (tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1));
      }
      if (ts.isCallExpression(node) && ['tr', 'msg'].includes(node.expression.getText(tree)) &&
          ts.isStringLiteral(node.arguments[0])) {
        const [namespace, key] = node.arguments[0].text.split('.');
        if (!Object.hasOwn(zh[namespace] || {}, key)) missing.push(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  assert.deepEqual(untranslated, []);
  assert.deepEqual(missing, []);
});
