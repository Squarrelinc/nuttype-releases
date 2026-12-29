import test from 'node:test';
import assert from 'node:assert/strict';
import { rowState, latestOnly, newestChoice } from '../src/renderer/model-row.mjs';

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

test('overlapping choices: the newest one asked reports; one that was no choice hands the report back to the newest still waiting', () => {
  const c = newestChoice(), a = c.ask('computer:a'), b = c.ask('computer:b'), codex = c.ask('codex');
  assert.deepEqual([c.reports(a), c.reports(b), c.reports(codex)], [false, false, true]);
  assert.equal(c.end(a, true), undefined, 'an older one that ends changes nothing');
  // Cancel in the Codex dialog: the computer still being asked reports again, and its value shows.
  assert.equal(c.end(codex, true), 'computer:b'); assert.equal(c.reports(b), true);
  // A real choice asked after that takes the report for good, under a number never used before.
  const off = c.ask('off'); assert.ok(off > codex); assert.equal(c.end(off), undefined);
  assert.equal(c.end(b), undefined); assert.equal(c.reports(b), false);
  // Nothing else waits: a Cancel hands nothing back.
  assert.equal(c.end(c.ask('codex'), true), undefined);
});
