import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Chords, KeyMonitor, parseEvents, isKeyboard, nameOf, EVENT_SIZE } from '../src/platform/keyboard.mjs';

const CTRL = 29, RCTRL = 97, SUPER = 125, RSUPER = 126, E = 18, D = 32, SPACE = 57, SHIFT = 42;
const event = (type, code, value) => { const b = Buffer.alloc(EVENT_SIZE); b.writeUInt16LE(type, EVENT_SIZE - 8); b.writeUInt16LE(code, EVENT_SIZE - 6); b.writeInt32LE(value, EVENT_SIZE - 4); return b; };
const mask = codes => { const words = [0n, 0n]; for (const c of codes) words[c >> 6] |= 1n << BigInt(c & 63); return words.reverse().map(w => w.toString(16)).join(' '); };
// A chord driver: press/release key codes, collect what fires.
function rig(bindings, held = []) {
  const fired = [], down = new Set(held), chords = new Chords((name, action) => fired.push(`${name} ${action}`));
  const names = () => new Set([...down].map(nameOf));
  chords.bind(bindings, names());
  const key = (code, on) => { on ? down.add(code) : down.delete(code); chords.update(names()); };
  return { fired, press: code => key(code, true), release: code => key(code, false), chords };
}

test('input_event parsing reads type, code and value after the timeval', () => {
  assert.equal(EVENT_SIZE, 24, 'x86_64 and arm64');
  const events = parseEvents(Buffer.concat([event(1, SUPER, 1), event(0, 0, 0), event(1, SUPER, 2), event(1, SUPER, 0), Buffer.alloc(5)]));
  assert.deepEqual(events, [{ type: 1, code: SUPER, value: 1 }, { type: 0, code: 0, value: 0 }, { type: 1, code: SUPER, value: 2 }, { type: 1, code: SUPER, value: 0 }], 'trailing partial event ignored');
  assert.deepEqual([CTRL, RCTRL, SUPER, RSUPER, 30, 11, 59, 88, 194, 1, 57, 240].map(nameOf), ['control', 'control', 'super', 'super', 'a', '0', 'f1', 'f12', 'f24', 'escape', 'space', '#240']);
});

test('keyboard detection needs Escape, Control, A, Z and Space key bits', () => {
  assert.equal(isKeyboard(mask([1, 29, 30, 44, 57, 125])), true);
  assert.equal(isKeyboard(mask([113, 114, 115])), false, 'volume keys only');
  assert.equal(isKeyboard('0'), false);
  assert.equal(isKeyboard('1000000000000 0 0 0 0 0 ' + mask([1, 29, 30, 44, 57])), true, 'long mask, high words first');
});

test('modifier-only hold fires on exactly its keys and releases when one goes up', () => {
  const r = rig({ dictate: 'Control+Super', toggle: 'Control+Super+D' });
  r.press(CTRL); assert.deepEqual(r.fired, []);
  r.press(SUPER); assert.deepEqual(r.fired, ['pressed dictate']);
  r.release(CTRL); assert.deepEqual(r.fired, ['pressed dictate', 'released dictate']);
  r.release(SUPER); r.press(SUPER); r.press(CTRL); r.release(SUPER);
  assert.deepEqual(r.fired.slice(2), ['pressed dictate', 'released dictate'], 'either order');
});

test('left and right modifiers are one key', () => {
  const r = rig({ dictate: 'Ctrl+Win' });
  r.press(RCTRL); r.press(RSUPER); r.press(CTRL); r.release(RCTRL);
  assert.deepEqual(r.fired, ['pressed dictate'], 'one side still down');
  r.release(CTRL); assert.deepEqual(r.fired, ['pressed dictate', 'released dictate']);
});

test('another key joining a hold cancels it, and the other chord still fires', () => {
  const r = rig({ dictate: 'Control+Super', command: 'Control+Super+E', toggle: 'Control+Super+D' });
  r.press(CTRL); r.press(SUPER); r.press(E);
  assert.deepEqual(r.fired, ['pressed dictate', 'cancelled dictate', 'pressed command'], 'cancel before the next shortcut');
  r.release(E); assert.deepEqual(r.fired.slice(3), ['released command'], 'back to exactly Control+Super: no new hold');
  r.release(SUPER); r.release(CTRL); assert.equal(r.fired.length, 4);
  r.press(CTRL); r.press(SUPER); r.press(SHIFT); r.release(SHIFT); r.release(SUPER);
  assert.deepEqual(r.fired.slice(4), ['pressed dictate', 'cancelled dictate'], 'any extra key, an unbound modifier too');
  r.release(CTRL); r.press(SPACE); r.press(CTRL); r.press(SUPER); r.release(SPACE);
  assert.equal(r.fired.length, 6, 'a key held before the hold blocks it');
});

test('keys still held at bind fire nothing until released, unsupported keys refuse the bind', () => {
  const r = rig({ dictate: 'Control+Super', toggle: 'Control+Super+D' }, [CTRL, SUPER, D]);
  r.release(D); r.release(SUPER); assert.deepEqual(r.fired, []);
  r.press(SUPER); assert.deepEqual(r.fired, ['pressed dictate']);
  assert.throws(() => r.chords.bind({ dictate: 'Control+Minus' }, new Set()), /Unsupported shortcut key: minus/);
  r.release(SUPER); assert.deepEqual(r.fired, ['pressed dictate', 'released dictate'], 'refused bind keeps the old set');
  const plain = rig({ dictate: 'Control+Super+Space', cancel: 'Escape' });
  plain.press(CTRL); plain.press(SUPER); plain.press(SHIFT); plain.press(SPACE); plain.press(1);
  assert.deepEqual(plain.fired, ['pressed dictate', 'pressed cancel'], 'a chord with a key still allows extra keys');
});

test('monitor reads keyboard nodes, skips other devices and drops vanished ones', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-keys-')), sys = path.join(root, 'sys'), dev = path.join(root, 'dev');
  const node = (name, mask) => { fs.mkdirSync(path.join(sys, name, 'device/capabilities'), { recursive: true }); fs.writeFileSync(path.join(sys, name, 'device/capabilities/key'), mask); fs.mkdirSync(dev, { recursive: true }); fs.writeFileSync(path.join(dev, name), ''); };
  try {
    node('event3', `${mask([1, 29, 30, 44, 57, 125])}\n`); node('event7', '0'); node('mouse0', mask([1, 29, 30, 44, 57]));
    const fired = [], monitor = new KeyMonitor((name, action) => fired.push(`${name} ${action}`), { dev, sys });
    assert.equal(monitor.start({ dictate: 'Control+Super' }), true); clearInterval(monitor.timer);
    assert.deepEqual([...monitor.devices.keys()], ['event3']);
    fs.appendFileSync(path.join(dev, 'event3'), Buffer.concat([event(1, CTRL, 1), event(1, SUPER, 1), event(1, SUPER, 2), event(0, 0, 0)]));
    monitor.poll(); assert.deepEqual(fired, ['pressed dictate']);
    monitor.drop('event3'); assert.deepEqual(fired, ['pressed dictate', 'released dictate'], 'unplugged keyboard releases its keys');
    monitor.close();
    assert.equal(new KeyMonitor(() => {}, { dev, sys: path.join(root, 'none') }).start({ dictate: 'Control+Super' }), false, 'nothing readable: caller keeps the portal');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rebind during a held shortcut cancels it; a refused rebind changes nothing', () => {
  const r = rig({ dictate: 'Control+Super', toggle: 'Control+Super+D' });
  r.press(CTRL); r.press(SUPER);
  assert.throws(() => r.chords.bind({ dictate: 'Control+Minus' }, new Set(['control', 'super'])), /Unsupported/);
  assert.deepEqual(r.fired, ['pressed dictate'], 'refused bind: still held, nothing ended');
  r.chords.bind({}, new Set(['control', 'super'])); // Settings capture unbinds everything
  assert.deepEqual(r.fired, ['pressed dictate', 'cancelled dictate']);
  r.chords.bind({ dictate: 'Control+Super' }, new Set(['control', 'super'])); r.release(SUPER);
  assert.equal(r.fired.length, 2, 'keys still held at the new bind fire nothing');
});

test('keys still queued at a rebind fire nothing: the shortcut just saved needs a new press', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nuttype-keys-')), sys = path.join(root, 'sys'), dev = path.join(root, 'dev');
  fs.mkdirSync(path.join(sys, 'event3/device/capabilities'), { recursive: true }); fs.writeFileSync(path.join(sys, 'event3/device/capabilities/key'), mask([1, 29, 30, 44, 57]));
  fs.mkdirSync(dev); fs.writeFileSync(path.join(dev, 'event3'), '');
  try {
    const fired = [], monitor = new KeyMonitor((name, action) => fired.push(`${name} ${action}`), { dev, sys });
    assert.equal(monitor.start({}), true); clearInterval(monitor.timer); // Settings capture: nothing bound
    const ALT = 56, K = 37, queue = events => fs.appendFileSync(path.join(dev, 'event3'), Buffer.concat(events.map(([code, value]) => event(1, code, value))));
    queue([[CTRL, 1], [ALT, 1], [K, 1]]); // pressed to set the shortcut, not read yet
    assert.throws(() => monitor.bind({ toggle: 'Control+Minus' }), /Unsupported/);
    monitor.bind({ toggle: 'Control+Alt+K' });
    monitor.poll(); assert.deepEqual(fired, [], 'queued keys did not start toggle');
    queue([[K, 0], [K, 1]]); monitor.poll();
    assert.deepEqual(fired, ['pressed toggle'], 'a new press fires');
    monitor.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
