// The controls bar script in a fake page: Paste and Undo show main's status, never their own completion text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../src/renderer/overlay.mjs', import.meta.url), 'utf8');
function bar(answer) {
  const elements = {}, handlers = {};
  const document = { body: { dataset: {} }, getElementById: id => (elements[id] ??= { textContent: '', disabled: false, hidden: false, value: 0 }) };
  const nuttype = { on: (channel, handler) => { handlers[channel] = handler; }, call: action => action === 'state' ? Promise.resolve({ status: { phase: 'idle' }, canPaste: true, canUndo: true, undoDestination: 'external' }) : answer(action) };
  vm.runInNewContext(source, { document, window: { nuttype } });
  return { elements, status: (phase, message) => handlers.status({ phase, message }), result: result => handlers.result(result) };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

for (const action of ['paste', 'undo']) {
  test(`${action}: a late reply leaves main's newer status in place, success or failure`, async () => {
    for (const reply of ['resolve', 'reject']) {
      let done;
      const page = bar(() => new Promise((resolve, reject) => { done = reply === 'resolve' ? resolve : () => reject(new Error('Cancelled.')); }));
      page.elements[action].onclick();
      page.status('pasting', 'Pasting…'); page.status('idle', 'Cancelled.');
      page.status('idle', 'Focus your writing field, then click Paste.');
      done(true); await settle();
      assert.equal(page.elements.message.textContent, 'Focus your writing field, then click Paste.');
    }
  });
}

test('A clipboard warning in the status stays visible after the Paste reply', async () => {
  let done;
  const page = bar(() => new Promise(resolve => { done = resolve; }));
  page.elements.paste.onclick();
  page.status('idle', 'Pasted, but the clipboard was not restored: busy');
  done(true); await settle();
  assert.equal(page.elements.message.textContent, 'Pasted, but the clipboard was not restored: busy');
});

test('A refusal that started nothing (no status change) shows on the bar', async () => {
  const page = bar(() => Promise.reject(new Error('Finish current action first.')));
  page.elements.paste.onclick(); await settle();
  assert.equal(page.elements.message.textContent, 'Finish current action first.');
});

test('Copy on the bar: a refused copy (Klipper missing) shows its error', async () => {
  const page = bar(action => action === 'copy' ? Promise.reject(new Error('NutType cannot copy to the KDE clipboard (Klipper: missing).')) : Promise.resolve(true));
  page.elements.copy.onclick(); await settle();
  assert.equal(page.elements.message.textContent, 'NutType cannot copy to the KDE clipboard (Klipper: missing).');
});

test('Copy on the bar never offers older words: a new dictation clears the cached text until its own result', async () => {
  const page = bar(() => Promise.resolve(true));
  page.result({ text: 'previous words', warning: 'Pasted, but the clipboard was not restored: busy' });
  assert.equal(page.elements.copy.hidden, false);
  for (const phase of ['recording', 'processing']) page.status(phase, '');
  page.status('idle', 'Pasted, but the clipboard was not restored: busy');
  assert.equal(page.elements.copy.hidden, true);
});
