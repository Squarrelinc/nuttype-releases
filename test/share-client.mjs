// The desktop Speech server client (production fetch path) in its own process, so NODE_EXTRA_CA_CERTS and
// NODE_TLS_REJECT_UNAUTHORIZED apply as they would in the app. The test host name resolves to the given address.
// Usage: node test/share-client.mjs <url> <host> <address>; prints {"error": "..."} or {"text": "..."}.
import dns from 'node:dns';
import { remoteTranscribe } from '../src/core/remote.mjs';

const [url, host, address] = process.argv.slice(2);
const lookup = dns.lookup;
dns.lookup = (name, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (name !== host) return lookup(name, options, callback);
  return options.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4);
};
try { const result = await remoteTranscribe({ url, token: 'T'.repeat(43), audio: new Float32Array(1600).buffer }); console.log(JSON.stringify({ text: result.text })); }
catch (error) { console.log(JSON.stringify({ error: error.message })); }
