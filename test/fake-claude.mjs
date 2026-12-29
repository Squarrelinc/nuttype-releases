// Fake Claude Code for tests. Behaviour comes from <CLAUDE_CONFIG_DIR>/fake-claude.json (CLAUDE_CONFIG_DIR survives
// NutType's env allowlist); every call is appended to <CLAUDE_CONFIG_DIR>/fake-claude.log as one JSON line.
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.CLAUDE_CONFIG_DIR;
const config = (() => { try { return JSON.parse(fs.readFileSync(path.join(home, 'fake-claude.json'), 'utf8')); } catch { return {}; } })();
const log = entry => fs.appendFileSync(path.join(home, 'fake-claude.log'), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const args = process.argv.slice(2);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

if (args[0] === '--version') {
  log({ mode: 'version' });
  process.stdout.write(config.versionText ?? `${config.version ?? '2.1.358'} (Claude Code)\n`);
} else if (args[0] === 'auth') {
  log({ mode: 'auth', argv: args });
  const status = config.status ?? { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: config.plan ?? 'max', email: 'person@example.com' };
  // As the real program: the fields are printed also when signed out, with exit code 1.
  process.stdout.write(config.statusText ?? JSON.stringify(status), () => process.exit(config.authExit ?? (status.loggedIn ? 0 : 1)));
} else if (args[0] === '-p') {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { stdin += chunk; });
  process.stdin.on('end', async () => {
    log({ mode: 'run', argv: args, stdin, env: process.env });
    // As the real program with `--output-format stream-json --verbose`: one JSON object per line; the start line comes
    // before the request, the answer and the result after it. `start` replaces start-line fields (null: a field that
    // says nothing).
    const model = config.model ?? 'claude-haiku-5-5', line = item => `${JSON.stringify(item)}\n`;
    if (!config.noStart) process.stdout.write(line({ type: 'system', subtype: 'ui_invalidate' }) + line({ type: 'system', subtype: 'init', model, apiKeySource: 'none', served_by_anthropic: true, tools: ['StructuredOutput'], ...config.start }));
    if (config.runDelayMs) await wait(config.runDelayMs);
    // `provider: null` leaves the field out, as a Claude Code that does not report it.
    const usage = { [model]: { inputTokens: 1, outputTokens: 1, ...(config.provider === null ? {} : { provider: config.provider ?? 'firstParty' }) }, ...(config.secondModel ? { [config.secondModel]: { provider: 'firstParty' } } : {}) };
    // `apiError`: the real program's own error text comes as an answer by "<synthetic>", with no usage.
    const answer = config.apiError ? { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 400' }] } } : { type: 'assistant', message: { model: config.answerModel ?? model, content: [] } };
    const result = { type: 'result', subtype: 'success', is_error: config.isError ?? !!config.apiError, modelUsage: config.noUsage || config.apiError ? {} : usage,
      ...(config.noAnswer || config.apiError ? {} : { structured_output: { transcription: config.output ?? `Cleaned: ${JSON.parse(stdin).dictation}` } }) };
    process.stdout.write(config.rawOutput ?? line(answer) + line({ type: 'user' }) + line(result), async () => {
      log({ mode: 'run-done' });
      if (config.exitDelayMs) await wait(config.exitDelayMs); // everything printed, the program still open
      process.exit(config.exitCode ?? (config.apiError ? 1 : 0));
    });
  });
} else {
  log({ mode: 'unknown', argv: args });
  process.exit(2);
}
