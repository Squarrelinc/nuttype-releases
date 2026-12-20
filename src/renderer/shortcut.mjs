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
// Shortcut sets must not contain each other: the native helper fires every binding whose keys are all down.
export function overlapping(shortcuts) {
  const sets = shortcuts.map(s => new Set(s.toLowerCase().split('+').map(k => ALIASES[k] ?? k)));
  return sets.some((a, i) => sets.some((b, j) => i !== j && [...a].every(k => b.has(k))));
}
