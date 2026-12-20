// Press-to-set shortcuts: a keyboard event becomes the accelerator string main and the native helpers bind.
// Keys: modifiers, A-Z, 0-9, F1-F24, Space. Anything else is unsupported (null), so a saved shortcut always binds.
export const MODIFIERS = ['Control', 'Alt', 'Shift', 'Super'];
const MODIFIER_CODES = { ControlLeft: 'Control', ControlRight: 'Control', AltLeft: 'Alt', AltRight: 'Alt', ShiftLeft: 'Shift', ShiftRight: 'Shift', MetaLeft: 'Super', MetaRight: 'Super', OSLeft: 'Super', OSRight: 'Super' };
// Same spellings the Windows helper treats as one key.
const ALIASES = { ctrl: 'control', commandorcontrol: 'control', win: 'super', meta: 'super' };

export const modifierOf = code => MODIFIER_CODES[code];
// Letters follow the key cap (`key`), as Windows virtual keys and portal triggers do; a non-Latin cap falls back to position.
export function keyOf(code, key = '') {
  if (/^Key[A-Z]$/.test(code)) return /^[a-z]$/i.test(key) ? key.toUpperCase() : code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return code === 'Space' ? 'Space' : null;
}
// held: modifier names down during this press. key: the main key or undefined. Typing keys need Ctrl, Alt or Win:
// Shift+A would fire on every capital A, because the helper watches keys without taking them.
export function accelerator(held, key) {
  const parts = MODIFIERS.filter(name => held.has(name));
  if (!parts.length || parts.length + (key ? 1 : 0) < 2) return null;
  if (key && /^([A-Z0-9]|Space)$/.test(key) && !parts.some(name => name !== 'Shift')) return null;
  return [...parts, ...(key ? [key] : [])].join('+');
}
// One accelerator as a set of lowercase key names, aliases folded.
export const keysOf = accelerator => new Set(accelerator.toLowerCase().split('+').map(k => ALIASES[k] ?? k));
const MODIFIER_KEYS = new Set(MODIFIERS.map(name => name.toLowerCase()));
// Modifiers only (Control+Super): a hold. The native helpers fire it only while exactly its keys are down,
// and cancel it when any other key joins, so Control+Super+E still reaches its own shortcut or app.
export const isHold = keys => [...keys].every(k => MODIFIER_KEYS.has(k));
// Only push to talk may be a hold: other actions fire on press, so a key joining could not take them back.
export const holdRefused = (setting, accelerator) => setting !== 'dictationShortcut' && isHold(keysOf(accelerator));
// Shortcut sets ({setting: accelerator}) must not contain each other: the native helper fires every binding whose keys are all down.
// Exception: the Push to talk hold inside a set that adds a non-modifier key, because that key cancels the hold.
// Only Push to talk: an older saved hold on another action fires on press and cannot be taken back.
export function overlapping(shortcuts) {
  const sets = Object.entries(shortcuts).map(([setting, value]) => [setting, keysOf(value)]);
  return sets.some(([setting, a], i) => sets.some(([, b], j) => i !== j && [...a].every(k => b.has(k)) && !(setting === 'dictationShortcut' && isHold(a) && !isHold(b))));
}
