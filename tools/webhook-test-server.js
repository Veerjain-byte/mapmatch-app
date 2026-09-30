// Tiny webhook receiver for local testing.
//
//   node tools/webhook-test-server.js [--port 9999] [--secret <secret>] [--fail N] [--status CODE]
//
// Logs every POST with its headers and body and checks X-MapMatch-Signature
// (sha256=<hex HMAC-SHA256 of the raw body>) against --secret (or the
// WEBHOOK_SECRET environment variable).
//   good signature   200
//   bad signature    401  (so /api/webhooks/:id/test reports the mismatch)
//   no --secret      200, signature not checked
//   --fail N         answer the first N requests with 500, to watch retries
//   --status CODE    answer every request with CODE instead of 200
//
// Register it (an admin key may target localhost; fleet keys may not by default):
//   curl -X POST http://127.0.0.1:4173/api/webhooks -H "Authorization: Bearer <admin key>" \
//     -H "content-type: application/json" \
//     -d '{"url":"http://127.0.0.1:9999/hook","events":["low_confidence","geofence_enter","geofence_exit","device_offline","match_error"]}'
// then restart this with --secret <the secret from the response>.

import crypto from 'node:crypto';
import http from 'node:http';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const PORT = Number(args.get('port') ?? 9999);
const SECRET = args.get('secret') ?? process.env.WEBHOOK_SECRET ?? null;
let failRemaining = Number(args.get('fail') ?? 0);
const STATUS = Number(args.get('status') ?? 200);

const seen = new Set(); // delivery ids, to flag retries of the same delivery
let count = 0;

function verify(body, header) {
  if (!SECRET) return { checked: false };
  if (typeof header !== 'string' || !header.startsWith('sha256=')) return { checked: true, ok: false, reason: 'missing or malformed header' };
  const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex'));
  const given = Buffer.from(header);
  // timingSafeEqual needs equal lengths; a length mismatch is simply a mismatch.
  const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  return { checked: true, ok, reason: ok ? null : 'HMAC mismatch (wrong secret, or the body was altered)' };
}

const server = http.createServer((req, res) => {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 1024 * 1024) req.destroy();
    else chunks.push(c);
  });
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const n = ++count;
    const time = new Date().toISOString();
    if (req.method !== 'POST') {
      console.log(`\n#${n} ${time} ${req.method} ${req.url} (ignored: not a POST)`);
      res.writeHead(405).end();
      return;
    }
    const sig = verify(raw, req.headers['x-mapmatch-signature']);
    const delivery = req.headers['x-mapmatch-delivery'];
    const repeat = delivery && seen.has(delivery);
    if (delivery) seen.add(delivery);

    console.log(`\n#${n} ${time} POST ${req.url}  event=${req.headers['x-mapmatch-event'] ?? '?'}  attempt=${req.headers['x-mapmatch-attempt'] ?? '?'}${repeat ? '  (retry of an earlier delivery)' : ''}`);
    console.log('  headers');
    for (const [k, v] of Object.entries(req.headers)) console.log(`    ${k}: ${v}`);
    let pretty;
    try {
      pretty = JSON.stringify(JSON.parse(raw.toString('utf8')), null, 2);
    } catch {
      pretty = raw.toString('utf8');
    }
    console.log('  body');
    console.log(pretty.replace(/^/gm, '    '));
    console.log(`  signature: ${!sig.checked ? 'not checked (start with --secret <secret>)' : sig.ok ? 'VALID' : `INVALID, ${sig.reason}`}`);

    let status = STATUS;
    if (sig.checked && !sig.ok) status = 401;
    else if (failRemaining > 0) {
      failRemaining--;
      status = 500;
      console.log(`  replying 500 on purpose (--fail; ${failRemaining} left)`);
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ received: true, signature: sig.checked ? (sig.ok ? 'valid' : 'invalid') : 'unchecked' }));
  });
});

server.listen(PORT, () => {
  console.log(`webhook test server on http://127.0.0.1:${PORT}/  (any path)`);
  console.log(SECRET ? 'verifying signatures with the given secret' : 'no --secret: signatures are logged but not verified');
});
