// Vendored files marked unchanged in src/sconnect/PROVENANCE.md still equal their source blob.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';

const dir = new URL('../src/sconnect/', import.meta.url);
const blob = buf => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

test('unchanged vendored files match their source blob ids', () => {
  const rows = fs.readFileSync(new URL('PROVENANCE.md', dir), 'utf8').split('\n').map(l => /^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{40})` \| unchanged \|$/.exec(l)).filter(Boolean);
  assert.ok(rows.length >= 1);
  for (const [, file, id] of rows) assert.equal(blob(fs.readFileSync(new URL(file, dir)).toString('utf8').replace(/\r\n/g, '\n')), id, file);
});
