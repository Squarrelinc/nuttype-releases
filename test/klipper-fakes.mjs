// Fake KDE Klipper on a fake session bus, for LinuxDesktop's paste clipboard. Records every call.
// contents: the clipboard text now. missing: no Klipper on the bus. hang: calls never answered (a member name, or true
// for every call). sticks: false when a set never takes (another app keeps the clipboard). gate(member): awaited first.
// Like Klipper, an empty set is ignored: only clearClipboardContents empties the clipboard.
export function fakeKlipper({ contents = 'earlier copy', missing = false, hang = false, sticks = true, gate } = {}) {
  const klipper = { contents, calls: [] };
  klipper.call = async message => {
    assert(message.destination === 'org.kde.klipper' && message.path === '/klipper' && message.interface === 'org.kde.klipper.klipper');
    klipper.calls.push([message.member, ...message.body]);
    await gate?.(message.member);
    if (missing) throw new Error('The name org.kde.klipper was not provided by any .service files');
    if (hang === true || hang === message.member) return new Promise(() => {});
    if (message.member === 'getClipboardContents') return { body: [klipper.contents] };
    if (message.member === 'setClipboardContents') { assert(message.signature === 's'); if (sticks && message.body[0]) klipper.contents = message.body[0]; return { body: [] }; }
    if (message.member === 'clearClipboardContents') { assert(message.signature === ''); if (sticks) klipper.contents = ''; return { body: [] }; }
    throw new Error(`unexpected ${message.member}`);
  };
  return klipper;
}
function assert(ok) { if (!ok) throw new Error('bad Klipper call'); }
