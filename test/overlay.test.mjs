// The controls bar script in a fake page: Paste and Undo show main's status, never their own completion text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../src/renderer/overlay.mjs', import.meta.url), 'utf8');
function bar(answer) {
  const elements = {}, handlers = {}, sent = [];
  const document = { body: { dataset: { mode: 'rest', edge: 'bottom' } }, addEventListener() {}, getElementById: id => (elements[id] ??= { textContent: '', disabled: false, hidden: false, style: {}, children: Array.from({ length: 9 }, () => ({ style: {} })), setPointerCapture() {}, getBoundingClientRect: () => ({ top: 0, height: 34 }) }) };
  const nuttype = { on: (channel, handler) => { handlers[channel] = handler; }, call: (action, input) => { if (action === 'bar') { sent.push(input.mode ?? input.act); return Promise.resolve(true); } return action === 'state' ? Promise.resolve({ status: { phase: 'idle' }, settings: { dictationShortcut: 'Control+Super' }, bar: { edge: 'bottom', at: 0.5 }, canPaste: true, canUndo: true, undoDestination: 'external' }) : answer(action); } };
  vm.runInNewContext(source, { document, window: { nuttype, addEventListener: (type, handler) => { handlers[type] = handler; } }, setTimeout, clearTimeout });
  return { handlers, elements, sent, document, body: document.body, status: (phase, message, raised = false) => handlers.status({ phase, message, raised }), result: result => handlers.result(result) };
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

test('One bar, one mode at a time: pill, tools on hover, waveform while dictating, a message only when it is needed', async () => {
  const page = bar(() => Promise.resolve(true)), { sent, body, elements } = page;
  elements.bar.onmousemove(); await settle(); assert.equal(body.dataset.mode, 'open');
  // The pointer slips off and back on: the bar stays open, without a resize.
  elements.bar.onmouseleave(); elements.bar.onmousemove(); await new Promise(resolve => setTimeout(resolve, 250)); assert.deepEqual(sent, ['open']);
  elements.bar.onmouseleave(); await new Promise(resolve => setTimeout(resolve, 250)); assert.equal(body.dataset.mode, 'rest');
  page.status('recording', 'Listening…', true); await settle(); assert.equal(body.dataset.mode, 'live'); assert.equal(elements.stop.hidden, false);
  page.status('processing', 'Transcribing…', true); await settle(); assert.equal(body.dataset.mode, 'live'); assert.equal(elements.stop.hidden, true);
  page.status('idle', 'Words ready.'); await settle(); assert.equal(body.dataset.mode, 'rest');
  page.status('idle', 'Target changed.', true); await settle(); assert.equal(body.dataset.mode, 'note');
  // Work that is not a dictation (relay, meetings) leaves the pill alone.
  page.status('processing', 'Detecting meeting speakers locally…'); await settle(); assert.equal(body.dataset.mode, 'rest');
  assert.deepEqual(sent, ['open', 'rest', 'live', 'rest', 'note', 'rest']);
});

test('Dragging from the Dictate button moves the bar and never dictates; a small wobble still taps', async () => {
  const page = bar(() => Promise.resolve(true)), { sent, elements } = page, at = (x, y) => ({ button: 0, pointerId: 1, screenX: x, screenY: y, clientX: 30, clientY: 60, target: elements.bar });
  elements.bar.onmousemove(); await settle(); sent.length = 0;
  elements.dictate.onpointerdown(at(100, 100)); elements.bar.onpointerdown(at(100, 100));
  page.document.onpointermove(at(110, 100)); await new Promise(resolve => setTimeout(resolve, 350)); // a pause: the capture has not moved over yet
  elements.dictate.onlostpointercapture(at(110, 100)); page.document.onpointermove(at(300, 40));
  page.document.onpointerup(at(300, 40)); elements.dictate.onclick(); await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(sent, ['drag', 'drag', 'drop', 'rest']);
  sent.length = 0; elements.dictate.onpointerdown(at(100, 100)); elements.bar.onpointerdown(at(100, 100)); page.document.onpointermove(at(102, 101));
  elements.dictate.onpointerup(at(102, 101)); page.document.onpointerup(at(102, 101)); elements.dictate.onclick(); await settle();
  assert.deepEqual(sent, ['toggle']);
});

test('Hold to talk on the bar keeps its button until release, then shows the work', async () => {
  const page = bar(() => Promise.resolve(true)), { sent, body, elements } = page, event = { button: 0, pointerId: 1, screenX: 0, screenY: 0 };
  elements.bar.onmousemove(); await settle(); elements.dictate.onpointerdown(event); await new Promise(resolve => setTimeout(resolve, 320));
  page.status('recording', 'Listening…', true); await settle(); assert.equal(body.dataset.mode, 'open');
  elements.dictate.onpointerup(event); await settle(); assert.equal(body.dataset.mode, 'live'); assert.deepEqual(sent, ['open', 'press', 'release', 'live']);
});

test('While the closing window settles, no pointer event reopens the bar; one still on the pill afterwards does', async () => {
  const page = bar(() => Promise.resolve(true)), { body, elements, handlers } = page, wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const close = async () => { elements.bar.onmousemove(); await settle(); assert.equal(body.dataset.mode, 'open'); elements.bar.onmouseleave(); await wait(220); assert.equal(body.dataset.mode, 'rest'); };
  await close(); elements.bar.onmousemove(); elements.bar.onmouseleave(); await wait(220); assert.equal(body.dataset.mode, 'rest'); // came and went
  await close(); await wait(100); handlers.resize(); elements.bar.onmousemove(); await wait(100); assert.equal(body.dataset.mode, 'rest'); // the wait restarts with the resize
  await wait(100); assert.equal(body.dataset.mode, 'open');
});
