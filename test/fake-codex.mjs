// Fake Codex CLI for tests. Behaviour comes from <CODEX_HOME>/fake-codex.json (CODEX_HOME survives NutType's env
// allowlist); every call is appended to <CODEX_HOME>/fake-codex.log as one JSON line.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.CODEX_HOME;
const config = (() => { try { return JSON.parse(fs.readFileSync(path.join(home, 'fake-codex.json'), 'utf8')); } catch { return {}; } })();
const log = entry => fs.appendFileSync(path.join(home, 'fake-codex.log'), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const args = process.argv.slice(2);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const flag = name => args[args.indexOf(name) + 1];

if (args[0] === '--version') {
  log({ mode: 'version' });
  process.stdout.write(config.versionText ?? `codex-cli ${config.version ?? '0.172.0'}\n`);
} else if (args[0] === 'app-server') {
  log({ mode: 'app-server', argv: args });
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
      if (message.method === 'initialize') process.stdout.write(`${JSON.stringify({ id: message.id, result: { codexHome: home } })}\n`);
      if (message.method === 'account/read') {
        if (config.accountDelayMs) await sleep(config.accountDelayMs);
        if (config.floodLine) process.stdout.write('x'.repeat(config.floodLine));
        const result = config.accountResult ?? { account: { type: 'chatgpt', planType: config.plan ?? 'pro', email: 'person@example.com', workspaceName: null }, workspaceRouting: { backendOrigin: 'https://chatgpt.com' } };
        process.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else if (args[0] === 'exec') {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { stdin += chunk; });
  process.stdin.on('end', async () => {
    log({ mode: 'exec', argv: args, stdin, env: process.env, start: Date.now() });
    if (config.orphanWithPipes) {
      // The launcher exits at once while a descendant keeps NutType's stdout and stderr pipes open.
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
      fs.writeFileSync(path.join(home, 'grandchild.pid'), String(child.pid));
      process.exit(0);
    }
    if (config.grandchild) {
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(home, 'grandchild.pid'), String(child.pid));
    }
    if (config.execDelayMs) await sleep(config.execDelayMs);
    // Pipe writes are asynchronous on POSIX: wait for each flood to flush, or process.exit would drop it.
    const flush = (stream, data) => new Promise(resolve => stream.write(data, resolve));
    if (config.stdoutFlood) await flush(process.stdout, 'o'.repeat(config.stdoutFlood));
    if (config.stderrFlood) await flush(process.stderr, 'e'.repeat(config.stderrFlood));
    if (!config.noHeader) process.stderr.write(`OpenAI Codex v0.172.0\n--------\nmodel: ${config.model ?? 'gpt-5.6-luna'}\nprovider: ${config.provider ?? 'openai'}\napproval: never\nsandbox: read-only\n--------\n`);
    if (config.echo) process.stderr.write(`user\n${stdin}\n`); // real Codex prints its input after the header
    const dictation = JSON.parse(stdin).dictation;
    const out = config.rawOutput ?? JSON.stringify({ transcription: config.output ?? `Cleaned: ${dictation}` });
    fs.writeFileSync(flag('-o'), out);
    log({ mode: 'exec-done', end: Date.now() });
    if (config.exitDelayMs) await sleep(config.exitDelayMs);
    process.exit(config.exitCode ?? 0);
  });
} else {
  log({ mode: 'unknown', argv: args });
  process.exit(2);
}
