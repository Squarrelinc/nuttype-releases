import test from 'node:test';
import assert from 'node:assert/strict';
import { modifierOf, keyOf, accelerator, overlapping } from '../src/renderer/shortcut.mjs';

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

test('shortcuts may not contain each other', () => {
  assert.equal(overlapping(['Control+Super+Space', 'Control+Super+D', 'Control+Super+E']), false);
  assert.equal(overlapping(['Control+Super', 'Control+Super+D']), true, 'subset fires with the larger one');
  assert.equal(overlapping(['Control+Alt+K', 'control+alt+k']), true, 'duplicate');
  assert.equal(overlapping(['Ctrl+K', 'Control+Alt+K']), true, 'Ctrl and Control are one key to the helper');
  assert.equal(overlapping(['Win+D', 'Control+Super+D']), true, 'Win and Super too');
});
