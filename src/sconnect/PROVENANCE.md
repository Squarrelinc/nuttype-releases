# Vendored sconnect agent

Source: repository `Squarrelinc/sconnect`, commit `4d73bee`, directory `agent/`. NutType runs the agent
inside its own process to give the desktop app a built-in sign-in (Windows). `host.mjs`,
`client.mjs` and `write-defaults.mjs` are NutType's own; everything else below comes from the source commit.

| File | Source | Source blob | State |
| --- | --- | --- | --- |
| `crypto.mjs` | `agent/crypto.mjs` | `0ece256e902a711ffe20799aad19338771fc5765` | unchanged |
| `clerk.mjs` | `agent/clerk.mjs` | `9fcb6682c0e2b53e053132c0f1eec56ffd86131f` | edited |
| `relay.mjs` | `agent/relay.mjs` | `5742d80fbc448da58d848b6f45ba7e87674deb7b` | edited |
| `replay.mjs` | `agent/replay.mjs` | `bc93266a5793d362791d17a78588a447f3a54f8e` | edited |
| `server.mjs` | `agent/server.mjs` | `aff85909b85067a59cf77716516f0d37748c659e` | edited |
| `state.mjs` | `agent/state.mjs` | `aca304074e2f5255e85492e21ba3ccbe9d4bfed6` | edited |
| `tunnel.mjs` | `agent/tunnel.mjs` | `df90d50ad07849951fa0d9e31866b5c0f5a8cc98` | edited |
| `run.mjs` | `agent/cli.mjs` | `edf6cec7d93e7ab86f1b95ff11f6b004cd01d2c3` | `relayCtx`, `NotLinked`, `startRun` only, edited |

Tests: `test/sconnect-{state,relay,server,tunnel}.test.mjs` and `test/sconnect-testkit.mjs` come from the
same `agent/` files with imports repointed. Dropped: the README config case and the `takeLock` cases
(state), the CLI `run` case (tunnel), `signals`, `apptoken` and `live` tests (CLI and live harness).
Linux-only cases skip on Windows.

## Edits (each marked `NutType:` in the code)

- `clerk.mjs`: `deviceLogin` takes `onPrompt({url, code})` and `signal`; every Clerk request takes the
  operation's signal; Cancel is never treated as a network error.
- `relay.mjs`: `call()` and the cleanup/unlink loops honour `ctx.signal` (deadline, Cancel, Quit).
- `replay.mjs`, `state.mjs`: directory fsync is a no-op on Windows; POSIX mode and owner checks skip on
  Windows; `loadConfig` split into `parseConfig` (accepts a Clerk origin `fapi` and a Windows path);
  `takeLock` removed.
- `server.mjs`: optional `connectUpstream` replaces the loopback socket and `/proc` owner check.
- `tunnel.mjs`: on Windows cloudflared is not detached and is killed through its handle; it gets
  `SystemRoot`.
- `run.mjs`: `relayCtx` takes `signal`; `startRun` takes `appTokens`, `onRegistered`,
  `connectUpstream`, and closes the agent server when its port is busy.
