// Android source rules no JVM run can see: dictation results never leave the app process, and an empty transcript
// still answers the user. A receiver registered at run time is exported below Android 13 (minSdk 28), so any app
// could forge a RESULT that the bubble or keyboard types into the focused field.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = 'mobile/android';
const sources = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const file = path.join(dir, entry.name);
  return entry.isDirectory() ? sources(file) : file.endsWith('.java') ? [file] : [];
});
const read = file => fs.readFileSync(file, 'utf8');
const java = [...sources(path.join(root, 'src')), ...sources(path.join(root, 'crypto'))];

test('android: no run-time receivers and no broadcasts in app code', () => {
  assert.ok(java.length > 10);
  for (const file of java) {
    assert.doesNotMatch(read(file), /\bregisterReceiver\s*\(/, `${file} registers a receiver: exported below Android 13`);
    assert.doesNotMatch(read(file), /\bsend(Ordered|Sticky)?Broadcast\s*\(/, `${file} broadcasts: use RecordingService.listeners`);
  }
});

test('android: in-process delivery needs one process and every listener removed again', () => {
  assert.doesNotMatch(read(path.join(root, 'AndroidManifest.xml')), /android:process=/);
  const users = java.filter(file => /RecordingService\.listeners\.add\(/.test(read(file)));
  assert.deepEqual(users.map(file => path.basename(file)).sort(), ['BubbleService.java', 'MainActivity.java', 'NutTypeIme.java']);
  for (const file of users) assert.match(read(file), /RecordingService\.listeners\.remove\(receiver\)/, `${file} never removes its listener`);
  assert.match(read(path.join(root, 'src/com/squarrel/nuttype/RecordingService.java')), /new Handler\(Looper\.getMainLooper\(\)\)\.post\(/);
});

test('android: an empty transcript reaches the user as an error', () => {
  const service = read(path.join(root, 'src/com/squarrel/nuttype/RecordingService.java'));
  assert.match(service, /if\(text\.isEmpty\(\)&&warning\.isEmpty\(\)\)warning="No speech detected\.";/);
  assert.match(service, /result\(text,text\.isEmpty\(\)\?warning:""\)/);
  // The bubble toasts any non-empty error.
  assert.match(read(path.join(root, 'src/com/squarrel/nuttype/BubbleService.java')), /if\(error!=null&&!error\.isEmpty\(\)\)\{Toast\.makeText/);
});

test('android: a retry without words keeps the saved audio and adds no History entry', () => {
  const retry = read(path.join(root, 'src/com/squarrel/nuttype/MainActivity.java')).match(/^  void retry\(\)\{.*$/m)[0];
  const at = part => { const index = retry.indexOf(part); assert.ok(index > 0, `${part} missing`); return index; };
  const empty = at('if(text.trim().isEmpty())return "No speech detected. Audio kept.');
  assert.ok(empty < at('Data.append(this,"history"') && at('Data.append(this,"history"') < at('if(file.lastModified()==saved)file.delete()'));
  // A newer recording saved at the same path during a slow retry is not this retry's to delete.
  assert.ok(at('long saved=file.lastModified()') < at('readFully'));
  assert.equal(retry.split('file.delete()').length, 2, 'one guarded delete');
});
