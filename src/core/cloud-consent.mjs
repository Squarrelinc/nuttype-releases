// Consent for cloud cleanup. Own file, main process only: never in nuttype.json, so export, backup and Restore backup
// cannot carry it. Every Off and every new On bumps `generation`; work started under an older generation can neither
// send text nor revoke a newer consent.
import fs from 'node:fs';

export const PROBE = { level: 'light', language: 'en', category: 'other', style: 'formal', dictation: 'um so this is a quick test', spellings: '' };

export class CloudConsent {
  // `cli`: the Codex route. `claude`: the Claude Code route. One consent at a time; its `provider` names the route.
  constructor({ file, cli, claude, onChange = () => {} }) {
    Object.assign(this, { file, clis: { codex: cli, claude }, onChange });
    this.generation = 0;
  }

  // A provider this build has no route for counts as off.
  current() {
    try { const value = JSON.parse(fs.readFileSync(this.file, 'utf8')); return Object.hasOwn(this.clis, value?.provider) && this.clis[value.provider] ? value : null; } catch { return null; }
  }

  // `confirm`: the native dialog. Consent is written only if no Off or other On happened since its yes.
  // A yes ends the consent that exists, before the probe: an On that then fails leaves cloud cleanup off, as its message says.
  // That includes a consent another On wrote while this dialog was open. An Off in that time (no consent left) still wins.
  // `before`: what has to be gone before this consent exists (a cleanup computer's choice). It runs after the probe passed;
  // when it rejects there is no consent.
  async enable(confirm, before = () => {}, provider = 'codex') {
    let started = this.generation;
    if (!await confirm() || (this.generation !== started && !this.current())) return false;
    this.forget(); started = this.generation;
    await this.clis[provider].run(PROBE, { authorized: () => this.generation === started });
    if (this.generation !== started) return false;
    await before();
    if (this.generation !== started) return false;
    this.generation++;
    fs.writeFileSync(this.file, JSON.stringify({ provider, at: new Date().toISOString() }), { mode: 0o600 });
    this.onChange();
    return true;
  }

  disable() {
    this.generation++;
    fs.rmSync(this.file, { force: true });
    this.onChange();
  }

  // Ends the consent that exists, also one whose file cannot be read right now: text stops on the missing file. Unlike
  // disable() it leaves an On that is still on its way alone (a dialog asked after the choice that ends this consent).
  forget() {
    fs.rmSync(this.file, { force: true });
    this.onChange();
  }

  // The cleanup function for one dictation, or undefined when consent is off. Captures the generation now.
  cloudFor() {
    const provider = this.current()?.provider;
    if (!provider) return undefined;
    const captured = this.generation;
    const authorized = () => this.generation === captured && this.current()?.provider === provider;
    return (payload, signal) => this.clis[provider].run(payload, { signal, authorized }).catch(error => {
      // A consent that another choice already ended (forget) has nothing left to revoke: an On asked since stays valid.
      if (error.revoke && this.generation === captured && fs.existsSync(this.file)) this.disable();
      throw error;
    });
  }
}
