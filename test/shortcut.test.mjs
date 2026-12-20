import test from 'node:test';
import assert from 'node:assert/strict';
import { modifierOf, keyOf, accelerator, overlapping, keysOf, isHold, holdRefused } from '../src/renderer/shortcut.mjs';

test('press-to-set turns held keys into bindable accelerators', () => {
  assert.equal(accelerator(new Set(['Super', 'Control']), 'Space'), 'Control+Super+Space', 'fixed modifier order');
  assert.equal(accelerator(new Set(['Control', 'Super'])), 'Control+Super', 'modifier-only needs two modifiers');
  assert.equal(accelerator(new Set(['Alt']), 'F8'), 'Alt+F8');
  assert.equal(accelerator(new Set(['Shift']), 'F8'), 'Shift+F8', 'Shift is enough for a key nobody types');
  assert.equal(accelerator(new Set(['Shift']), 'K'), null, 'Shift+K would fire on every capital K');
  assert.equal(accelerator(new Set(['Shift', 'Alt']), 'K'), 'Alt+Shift+K');
  assert.equal(accelerator(new Set(['Control'])), null, 'one modifier alone');
  assert.equal(accelerator(new Set(), 'A'), null, 'key without modifier');
  assert.equal(keyOf('KeyY', 'z'), 'Z', 'German layout: the key cap, which Windows virtual keys follow');
  assert.equal(keyOf('KeyZ', 'я'), 'Z', 'non-Latin cap falls back to the position');
  assert.deepEqual(['KeyQ', 'Digit7', 'F1', 'F24', 'Space', 'F25', 'Enter', 'Minus'].map(keyOf), ['Q', '7', 'F1', 'F24', 'Space', null, null, null]);
  assert.deepEqual(['ControlRight', 'MetaLeft', 'OSRight', 'AltLeft', 'KeyA'].map(modifierOf), ['Control', 'Super', 'Super', 'Alt', undefined]);
});

// First accelerator is Push to talk, then other actions.
const set = (...values) => Object.fromEntries(values.map((value, i) => [['dictationShortcut', 'toggleShortcut', 'commandShortcut'][i], value]));
test('shortcuts may not contain each other', () => {
  assert.equal(overlapping(set('Control+Super+Space', 'Control+Super+D', 'Control+Super+E')), false);
  assert.equal(overlapping(set('Control+Super+D', 'Control+Shift+Super+D')), true, 'subset fires with the larger one');
  assert.equal(overlapping(set('Control+Super', 'Control+Super+D')), false, 'a hold: D joining cancels it');
  assert.equal(overlapping(set('Ctrl+Win', 'Control+Alt+Super')), true, 'a hold inside a larger hold');
  assert.equal(overlapping(set('Control+Super', 'Super+Control')), true, 'same hold twice');
  assert.equal(overlapping({ toggleShortcut: 'Control+Alt', scratchpadShortcut: 'Control+Alt+K' }), true, 'older saved hold on another action: no new chord beside it');
  assert.equal(overlapping({ scratchpadShortcut: 'Control+Alt+K', dictationShortcut: 'Control+Alt' }), false, 'any order');
  assert.equal(overlapping(set('Control+Alt+K', 'control+alt+k')), true, 'duplicate');
  assert.equal(overlapping(set('Ctrl+K', 'Control+Alt+K')), true, 'Ctrl and Control are one key to the helper');
  assert.equal(overlapping(set('Win+D', 'Control+Super+D')), true, 'Win and Super too');
});

test('holds are modifier-only shortcuts', () => {
  assert.deepEqual([...keysOf('Ctrl+Win+K')], ['control', 'super', 'k']);
  assert.deepEqual(['Control+Super', 'Control+Alt', 'Control+Super+Space', 'Escape'].map(s => isHold(keysOf(s))), [true, true, false, false]);
});

test('only push to talk may be a hold', () => {
  assert.equal(holdRefused('dictationShortcut', 'Control+Super'), false);
  assert.deepEqual(['toggleShortcut', 'commandShortcut', 'polishShortcut', 'scratchpadShortcut'].map(key => holdRefused(key, 'Ctrl+Win')), [true, true, true, true]);
  assert.equal(holdRefused('scratchpadShortcut', 'Control+Super+S'), false);
});
