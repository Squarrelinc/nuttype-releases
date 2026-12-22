// Linux global shortcuts from the keyboard itself (evdev): /dev/input/event* nodes, read only, never grabbed.
// Needs read access to those nodes (udev uaccess). Keeps only the set of keys held now: no key is logged or stored.
import fs from 'node:fs';
import path from 'node:path';
import { keysOf, isHold } from '../renderer/shortcut.mjs';

// struct input_event: timeval (two longs), u16 type, u16 code, s32 value. Long is 8 bytes on 64-bit kernels.
const LONG = ['x64', 'arm64', 'ppc64', 'riscv64', 's390x', 'loong64'].includes(process.arch) ? 8 : 4;
export const EVENT_SIZE = 2 * LONG + 8;
const EV_SYN = 0, EV_KEY = 1, SYN_DROPPED = 3;

// Linux key codes (input-event-codes.h) of the keys a shortcut can name, by position on a US layout.
// shortcut: letters follow key position, not the key cap Settings records; differs only on layouts that move letters (QWERTZ, AZERTY), upgrade with an xkb keymap lookup if users ask.
const NAMES = { 29: 'control', 97: 'control', 56: 'alt', 100: 'alt', 42: 'shift', 54: 'shift', 125: 'super', 126: 'super', 57: 'space', 1: 'escape' };
[['qwertyuiop', 16], ['asdfghjkl', 30], ['zxcvbnm', 44]].forEach(([row, start]) => [...row].forEach((c, i) => { NAMES[start + i] = c; }));
[...'1234567890'].forEach((c, i) => { NAMES[2 + i] = c; });
for (let f = 1; f <= 24; f++) NAMES[f <= 10 ? 58 + f : f <= 12 ? 76 + f : 170 + f] = `f${f}`;
const KNOWN = new Set(Object.values(NAMES));
// Typing (keyState): every key, not only Ctrl, Alt, Shift and Super, since any key may be remapped to one (Caps Lock as
// Ctrl). Codes from BTN_MISC up are buttons, not keys.
const BTN_MISC = 0x100;
// Unnamed keys still count as held: they cancel a hold.
export const nameOf = code => NAMES[code] ?? `#${code}`;

export function parseEvents(buffer, length = buffer.length) {
  const events = [];
  for (let at = 0; at + EVENT_SIZE <= length; at += EVENT_SIZE) events.push({ type: buffer.readUInt16LE(at + 2 * LONG), code: buffer.readUInt16LE(at + 2 * LONG + 2), value: buffer.readInt32LE(at + 2 * LONG + 4) });
  return events;
}

// capabilities/key: hex longs, most significant first. A keyboard has Escape, Control, A, Z and Space.
const keyBits = mask => { const words = mask.trim().split(/\s+/).reverse().map(word => BigInt(`0x${word}`)); return code => ((words[Math.floor(code / (LONG * 8))] ?? 0n) >> BigInt(code % (LONG * 8))) & 1n; };
export const isKeyboard = mask => { const bit = keyBits(mask); return [1, 29, 30, 44, 57].every(code => bit(code)); };
// Any Ctrl, Shift, Alt or Super key (a macro pad, a foot pedal): watched for typing only, never for shortcuts.
const MODIFIER_CODES = [29, 97, 42, 54, 56, 100, 125, 126];
export const hasModifier = mask => { const bit = keyBits(mask); return MODIFIER_CODES.some(code => bit(code)); };

// A shortcut fires when all its keys are down. A hold (modifiers only) fires only when exactly its keys are down;
// any other key joining it ends it with 'cancelled' instead of 'released'. State per binding: idle, active, blocked.
export class Chords {
  constructor(emit) { this.emit = emit; this.list = []; }
  // Keys already down at bind (still held from setting the shortcut) never fire it: blocked until one is released.
  // A shortcut active at bind ends as cancelled: its release would never arrive. A refused bind changes nothing.
  static parse(bindings) {
    return Object.entries(bindings).filter(([, value]) => value).map(([action, value]) => {
      const keys = keysOf(value);
      for (const key of keys) if (!KNOWN.has(key)) throw new Error(`Unsupported shortcut key: ${key}`);
      return { action, keys, hold: isHold(keys), state: 'idle' };
    });
  }
  bind(bindings, held) {
    const list = Chords.parse(bindings);
    for (const b of this.list) if (b.state === 'active') this.emit('cancelled', b.action);
    this.list = list; this.update(held, true);
  }
  update(held, quiet = false) {
    const ends = [], starts = [];
    for (const b of this.list) {
      const all = [...b.keys].every(k => held.has(k)), extra = all && b.hold && held.size > b.keys.size;
      const next = !all ? 'idle' : b.state === 'idle' ? (quiet || extra ? 'blocked' : 'active') : b.state === 'active' && extra ? 'blocked' : b.state;
      if (next === b.state) continue;
      if (b.state === 'active') ends.push([next === 'blocked' ? 'cancelled' : 'released', b.action]);
      if (next === 'active') starts.push(['pressed', b.action]);
      b.state = next;
    }
    // Ends first: Control+Super+D drops the Control+Super hold before the D shortcut starts.
    for (const [event, action] of [...ends, ...starts]) this.emit(event, action);
  }
}

export class KeyMonitor {
  // quiet: ms without events before a keyboard's state counts as known (see unknown in poll).
  constructor(emit, { dev = '/dev/input', sys = '/sys/class/input', quiet = 1000 } = {}) {
    this.dev = dev; this.sys = sys; this.quiet = quiet; this.devices = new Map(); this.chords = new Chords(emit); this.buffer = Buffer.alloc(EVENT_SIZE * 64);
    this.presses = 0; this.unreadable = new Set(); this.ignored = new Map();
  }
  // For typing, read now (not at the next 20 ms tick): held while any key is down or a keyboard's state is not known
  // yet; presses counts key presses (and lost events) since start, so a press and release between two reads still
  // shows. undefined: no keyboard readable, or a keyboard NutType may not read (its keys would go unseen).
  // Scans first, so a keyboard connected since the last read is open (unknown, so held) or unreadable before the next key.
  // full: also reads again the capabilities of devices that matched nothing (a remap can add a modifier key to them).
  keyState(full = false) {
    this.scan(!full); this.poll(); if (!this.devices.size || this.unreadable.size) return undefined;
    const now = performance.now(); let held = false;
    for (const device of this.devices.values()) {
      if (device.unknown && now >= device.unknown) device.unknown = 0;
      if (device.unknown || [...device.held, ...device.repeating].some(code => code < BTN_MISC)) held = true;
    }
    return { held, presses: this.presses };
  }
  // Shortcuts: keyboards only, so a pedal's Ctrl never starts or ends one.
  held() { const names = new Set(); for (const device of this.devices.values()) if (device.keyboard) for (const code of device.held) names.add(nameOf(code)); return names; }
  // Opens every readable keyboard, and every other device with a modifier key (typing only), not open yet. Nodes it may
  // not read stay closed until a later scan, listed in unreadable. quick: other devices, remembered by name and sysfs
  // inode (a new device gets a new one), are not read again; a remap (EVIOCSKEYCODE, udev hwdb) changes a device's
  // capabilities in place, so a full scan reads them all. Returns the keyboards open.
  scan(quick = false) {
    let entries = []; try { entries = fs.readdirSync(this.sys).filter(name => /^event\d+$/.test(name)); } catch {}
    const unreadable = new Set(), ignored = new Map();
    for (const name of entries) {
      if (this.devices.has(name)) continue;
      let id, mask; try { id = fs.lstatSync(path.join(this.sys, name)).ino; } catch { continue; }
      if (quick && this.ignored.get(name) === id) { ignored.set(name, id); continue; }
      try { mask = fs.readFileSync(path.join(this.sys, name, 'device/capabilities/key'), 'utf8'); } catch { continue; }
      const keyboard = isKeyboard(mask);
      if (!keyboard && !hasModifier(mask)) { ignored.set(name, id); continue; }
      try { this.devices.set(name, { fd: fs.openSync(path.join(this.dev, name), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK), keyboard, held: new Set(), repeating: new Set(), unknown: performance.now() + this.quiet }); }
      catch { unreadable.add(name); }
    }
    this.unreadable = unreadable; this.ignored = ignored;
    return [...this.devices.values()].filter(device => device.keyboard).length;
  }
  // False when no keyboard is readable: the caller keeps its other shortcut route.
  start(bindings) {
    if (!this.scan()) { this.close(); return false; } // a pedal or pad alone may be open
    this.chords.bind(bindings, this.held());
    // Non-blocking reads on a timer: a blocking read would hold a libuv pool thread per keyboard. Rescan for hotplug every 2 s.
    let ticks = 0; this.timer = setInterval(() => { if (++ticks % 100 === 0) this.scan(); this.poll(); }, 20); this.timer.unref?.();
    return true;
  }
  // Events still queued (the keys just pressed to set this shortcut) are read while nothing is bound,
  // so they count as held at bind and fire nothing. Checked first: a refused bind changes nothing.
  bind(bindings) { Chords.parse(bindings); this.chords.bind({}, this.held()); this.poll(); this.chords.bind(bindings, this.held()); }
  poll() {
    for (const [name, device] of this.devices) {
      for (;;) {
        let length;
        try { length = fs.readSync(device.fd, this.buffer, 0, this.buffer.length, null); }
        catch (error) {
          if (error.code === 'EAGAIN') break;
          this.drop(name); break; // unplugged (ENODEV) or unreadable: its keys count as released
        }
        if (!length) break;
        for (const { type, code, value } of parseEvents(this.buffer, length)) {
          // A keyboard just opened, or one that lost events, may have keys down that sent nothing yet: unknown until it
          // sends nothing for quiet ms. A key held since then is the kernel's auto-repeat key (value 2 after 250 ms, then
          // every 33 ms), and a repeat counts it as held. shortcut: a key held from before, with another key pressed and
          // released after it, sends no repeat and stays unseen; only the kernel's key state (EVIOCGKEY ioctl) shows it.
          if (device.unknown) device.unknown = performance.now() + this.quiet;
          if (type === EV_SYN && code === SYN_DROPPED) { device.held.clear(); device.repeating.clear(); device.unknown = performance.now() + this.quiet; this.presses++; this.chords.update(this.held()); }
          if (type !== EV_KEY) continue;
          if (value === 2) { device.repeating.add(code); continue; } // auto-repeat: held, no new press; shortcuts ignore it
          if (value === 1 && code < BTN_MISC) this.presses++;
          if (!value) device.repeating.delete(code);
          if (value) device.held.add(code); else device.held.delete(code);
          this.chords.update(this.held());
        }
      }
    }
  }
  drop(name) { const device = this.devices.get(name); this.devices.delete(name); try { fs.closeSync(device.fd); } catch {} this.chords.update(this.held()); }
  close() { clearInterval(this.timer); for (const name of [...this.devices.keys()]) this.drop(name); }
}
