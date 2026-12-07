// Consent for cloud cleanup. Own file, main process only: never in nuttype.json, so export, backup and Restore backup
// cannot carry it. Every Off and every new On bumps `generation`; work started under an older generation can neither
// send text nor revoke a newer consent.
import fs from 'node:fs';

export const PROBE = { level: 'light', language: 'en', category: 'other', style: 'formal', dictation: 'um so this is a quick test', spellings: '' };

export class CloudConsent {
  constructor({ file, cli, onChange = () => {} }) {
    Object.assign(this, { file, cli, onChange });
    this.generation = 0;
  }

  current() {
    try { const value = JSON.parse(fs.readFileSync(this.file, 'utf8')); return value?.provider === 'codex' ? value : null; } catch { return null; }
  }

  // `confirm`: the native dialog. Consent is written only if no Off or other On happened since the call began.
  async enable(confirm) {
    const started = this.generation;
    if (!await confirm() || this.generation !== started) return false;
    await this.cli.run(PROBE, { authorized: () => this.generation === started });
    if (this.generation !== started) return false;
    this.generation++;
    fs.writeFileSync(this.file, JSON.stringify({ provider: 'codex', at: new Date().toISOString() }), { mode: 0o600 });
    this.onChange();
    return true;
  }

  disable() {
    this.generation++;
    fs.rmSync(this.file, { force: true });
    this.onChange();
  }

  // The cleanup function for one dictation, or undefined when consent is off. Captures the generation now.
  cloudFor() {
    if (!this.current()) return undefined;
    const captured = this.generation;
    const authorized = () => this.generation === captured && !!this.current();
    return (payload, signal) => this.cli.run(payload, { signal, authorized }).catch(error => {
      if (error.revoke && this.generation === captured) this.disable();
      throw error;
    });
  }
}
