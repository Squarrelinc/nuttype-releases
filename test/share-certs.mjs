// Test certificates for Share, made with the openssl CLI (OpenSSL 3.0 and later). `openssl ca` takes explicit start and
// end dates, so expired certificates need no clock tricks. Returns PEM text in the shape `tailscale cert` prints.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function opensslPath() {
  for (const candidate of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']) {
    try { execFileSync(candidate, ['version'], { stdio: 'ignore' }); return candidate; } catch {}
  }
  return null;
}

const stamp = date => date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z';

export function makeCerts(dir, host) {
  const openssl = opensslPath();
  if (!openssl) throw new Error('openssl not found');
  fs.mkdirSync(dir, { recursive: true });
  const file = name => path.join(dir, name);
  const run = args => execFileSync(openssl, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const read = name => fs.readFileSync(file(name), 'utf8');
  fs.writeFileSync(file('index.txt'), ''); fs.writeFileSync(file('serial'), '1000\n');
  fs.writeFileSync(file('ca.cnf'), '[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nnew_certs_dir=.\nserial=serial\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n');
  fs.writeFileSync(file('ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  const leafExt = name => { fs.writeFileSync(file(`${name}.ext`), `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${name === 'wrong' ? 'other.example.ts.net' : host}\n`); return `${name}.ext`; };
  const key = name => run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`]);
  const root = name => { key(name); run(['req', '-x509', '-new', '-key', `${name}.key`, '-subj', `/CN=${name}`, '-days', '3650', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', `${name}.pem`]); };
  const now = Date.now(), day = 86_400_000;
  const sign = (name, keyName, ca, ext, start, end) => {
    run(['req', '-new', '-key', `${keyName}.key`, '-subj', `/CN=${name}`, '-out', `${name}.csr`]);
    run(['ca', '-batch', '-config', 'ca.cnf', '-cert', `${ca}.pem`, '-keyfile', `${ca}.key`, '-in', `${name}.csr`, '-out', `${name}.pem`, '-extfile', ext, '-startdate', stamp(new Date(start)), '-enddate', stamp(new Date(end)), '-notext']);
    return read(`${name}.pem`);
  };
  root('rootA'); root('rootB');
  key('int');
  const int = sign('int', 'int', 'rootA', 'ca.ext', now - day, now + 365 * day);
  const intExpired = sign('intExpired', 'int', 'rootA', 'ca.ext', now - 60 * day, now - 30 * day);
  for (const name of ['leaf', 'rotated', 'expired', 'wrong', 'impostor', 'soon']) key(name);
  const soon = sign('soon', 'soon', 'int', leafExt('soon'), now - day, now + 10 * day);
  const leaf = sign('leaf', 'leaf', 'int', leafExt('leaf'), now - day, now + 60 * day);
  const rotated = sign('rotated', 'rotated', 'int', leafExt('rotated'), now - day, now + 90 * day);
  const expired = sign('expired', 'expired', 'int', leafExt('expired'), now - 60 * day, now - 30 * day);
  const wrong = sign('wrong', 'wrong', 'int', leafExt('wrong'), now - day, now + 60 * day);
  const impostor = sign('impostor', 'impostor', 'rootB', leafExt('impostor'), now - day, now + 60 * day);
  const pkcs8 = run(['pkcs8', '-topk8', '-nocrypt', '-in', 'rotated.key']).toString();
  return {
    rootA: read('rootA.pem'), rootB: read('rootB.pem'),
    good: leaf + int + read('leaf.key'),
    soon: soon + int + read('soon.key'),
    rotated: rotated + int + pkcs8,
    expiredIntermediate: leaf + intExpired + read('leaf.key'),
    expiredLeaf: expired + int + read('expired.key'),
    wrongHost: wrong + int + read('wrong.key'),
    missingIntermediate: leaf + read('leaf.key'),
    impostor: impostor + read('rootB.pem') + read('impostor.key'),
    leafKey: read('leaf.key'), int,
  };
}
