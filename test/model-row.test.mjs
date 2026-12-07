import test from 'node:test';
import assert from 'node:assert/strict';
import { rowState, latestOnly } from '../src/renderer/model-row.mjs';

test('a running download or Download and use load shows Cancel before installed or selected actions', () => {
  const model = { id: 'm', installed: true, selected: false, damaged: false };
  assert.equal(rowState(model, { downloading: 'm' }), 'busy');
  assert.equal(rowState({ ...model, selected: true }, { downloading: 'm' }), 'busy');
  assert.equal(rowState({ ...model, damaged: true }, { downloading: 'm' }), 'busy');
  assert.equal(rowState(model, { downloading: 'other' }), 'installed');
  assert.equal(rowState({ ...model, selected: true }), 'selected');
  assert.equal(rowState({ ...model, damaged: true, installed: false }), 'damaged');
  assert.equal(rowState({ id: 'm' }), 'available');
});

test('only the newest catalog reply is used', async () => {
  const replies = [];
  const load = latestOnly(() => new Promise(resolve => replies.push(resolve)));
  const older = load(), newer = load();
  replies[1]('busy catalog'); replies[0]('idle catalog');
  assert.equal(await newer, 'busy catalog');
  assert.equal(await older, undefined);
});
