// Fake KDE Klipper on a fake session bus, for Copy on KDE Wayland (klipperBoard). Records every call.
// contents: the clipboard text now. missing: no Klipper on the bus. hang: calls never answered (a member name, or true
// for every call).
export function fakeKlipper({ contents = 'earlier copy', missing = false, hang = false } = {}) {
  const klipper = { contents, calls: [] };
  klipper.call = async message => {
    assert(message.destination === 'org.kde.klipper' && message.path === '/klipper' && message.interface === 'org.kde.klipper.klipper');
    klipper.calls.push([message.member, ...message.body]);
    if (missing) throw new Error('The name org.kde.klipper was not provided by any .service files');
    if (hang === true || hang === message.member) return new Promise(() => {});
    if (message.member === 'setClipboardContents') { assert(message.signature === 's'); klipper.contents = message.body[0]; return { body: [] }; }
    throw new Error(`unexpected ${message.member}`);
  };
  return klipper;
}
function assert(ok) { if (!ok) throw new Error('bad Klipper call'); }
