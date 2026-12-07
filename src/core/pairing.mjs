// QR pairing (E4): the desktop shows a one-time invite as a QR code; the phone creates an attempt bound to its own
// verifier and shows a server-assigned code; the user types that code on the desktop; the phone fetches its new device
// token with the verifier. All state is in memory. Owner decisions D4 (scheme-claim risk accepted) and P2 (typed code).
import crypto from 'node:crypto';

const INVITE_MS = 10 * 60_000, RESULT_MS = 10 * 60_000, MAX_PENDING = 5, MAX_RESULTS = 8, MAX_DRAWS = 20, MAX_WRONG = 5;
const GONE = { status: 404, body: { error: 'Pairing link expired or unknown.' } };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const id = /^[A-Za-z0-9_-]{16,64}$/;

export function pairLink({ scheme = 'com.squarrel.nuttype', url, invite, secret }) {
  return `${scheme}://pair?u=${encodeURIComponent(url)}&i=${invite}&s=${secret}`;
}

export class Pairing {
  // live(listener): that listener is the host's current, admitting listener. grant(): current consent grant or null.
  // generation(): the host's listener generation. addDevice(name) -> token (a synchronous store write).
  // admitting(): the host admits connections right now (live listener, deadlines not passed); QR creation and approval need it.
  constructor({ addDevice, deviceExists, live, admitting = () => true, grant, generation, now = Date.now, random = crypto.randomBytes, digits = n => crypto.randomInt(0, n) }) {
    Object.assign(this, { addDevice, deviceExists, live, admitting, grant, generation, now, random, digits });
    this.active = null; this.results = new Map();
  }

  #token(bytes) { return this.random(bytes).toString('base64url'); }

  #valid(invite) { return !!invite && invite === this.active && this.now() < invite.expiresAt && invite.generation === this.generation(); }

  invite(url, scheme) {
    this.cancel();
    const invite = { id: this.#token(16), secret: this.#token(32), generation: this.generation(), expiresAt: this.now() + INVITE_MS, attempts: new Map(), consumed: false, wrongCodes: 0 };
    this.active = invite;
    return { link: pairLink({ scheme, url, invite: invite.id, secret: invite.secret }), invite: invite.id, expiresAt: invite.expiresAt };
  }

  // Ends the invite; its pending attempts can no longer be polled. Approved results stay until their own checks fail.
  cancel() { this.active = null; }

  // Stop sharing, Restore, relay off: also drops every result not yet fetched.
  clear() { this.active = null; this.results.clear(); }

  pending() {
    const invite = this.active;
    if (!this.#valid(invite) || invite.consumed) return null;
    return { invite: invite.id, expiresAt: invite.expiresAt, requests: [...invite.attempts.values()].filter(a => a.state === 'pending').map(({ name, createdAt }) => ({ name, createdAt })) };
  }

  // One synchronous step: validate, write the device, then consume. A failed write changes nothing.
  approve(inviteId, code) {
    const invite = this.active;
    if (!this.admitting()) throw new Error('Share with your tailnet first.');
    if (!this.#valid(invite) || invite.consumed || invite.id !== inviteId) throw new Error('Pairing link expired. Show a new QR code.');
    const attempt = [...invite.attempts.values()].find(a => a.state === 'pending' && a.code === String(code ?? '').trim());
    if (!attempt) {
      if (++invite.wrongCodes >= MAX_WRONG) { this.cancel(); throw new Error('Too many wrong codes. Show a new QR code.'); }
      throw new Error('No request with that code.');
    }
    const token = this.addDevice(attempt.name);
    invite.consumed = true; attempt.state = 'approved';
    for (const other of invite.attempts.values()) if (other.state === 'pending') other.state = 'rejected';
    this.results.set(attempt.id, { verifierHash: attempt.verifierHash, token, name: attempt.name, grant: this.grant(), expiresAt: this.now() + RESULT_MS });
    while (this.results.size > MAX_RESULTS) this.results.delete(this.results.keys().next().value);
    return { name: attempt.name };
  }

  // POST /v1/pair/attempt {invite, secret, name, verifierHash}
  attempt(listener, input) {
    if (!this.live(listener)) return GONE;
    const invite = this.active, name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 100 || typeof input.verifierHash !== 'string' || !/^[0-9a-f]{64}$/.test(input.verifierHash)) return { status: 400, body: { error: 'Invalid pairing request.' } };
    if (!this.#valid(invite) || invite.consumed || !same(input.invite, invite.id) || !same(input.secret, invite.secret)) return GONE;
    const pending = [...invite.attempts.values()].filter(a => a.state === 'pending');
    if (pending.length >= MAX_PENDING) return { status: 429, body: { error: 'Too many pairing requests. Show a new QR code.' } };
    let code;
    for (let i = 0; i < MAX_DRAWS && (!code || pending.some(a => a.code === code)); i++) code = String(this.digits(1_000_000)).padStart(6, '0');
    if (pending.some(a => a.code === code)) return { status: 503, body: { error: 'Try again.' } };
    const attempt = { id: this.#token(16), code, name, verifierHash: input.verifierHash, state: 'pending', createdAt: new Date(this.now()).toISOString() };
    invite.attempts.set(attempt.id, attempt);
    return { status: 200, body: { attempt: attempt.id, code, pollMs: invite.expiresAt - this.now() + RESULT_MS } };
  }

  // POST /v1/pair/status {attempt, verifier}: approved results are checked on their own, apart from the invite.
  status(listener, input) {
    if (!this.live(listener)) return GONE;
    if (typeof input?.attempt !== 'string' || !id.test(input.attempt) || typeof input.verifier !== 'string' || !id.test(input.verifier)) return GONE;
    const hash = sha(input.verifier), result = this.results.get(input.attempt);
    if (result) {
      if (this.now() >= result.expiresAt) { this.results.delete(input.attempt); return GONE; }
      if (!same(hash, result.verifierHash) || result.grant !== this.grant() || !this.deviceExists(result.token)) return GONE;
      return { status: 200, body: { state: 'approved', token: result.token, name: result.name } };
    }
    const invite = this.active, attempt = invite?.attempts.get(input.attempt);
    if (!this.#valid(invite) || !attempt || attempt.state === 'approved' || !same(hash, attempt.verifierHash)) return GONE;
    return { status: 200, body: { state: attempt.state } };
  }
}
