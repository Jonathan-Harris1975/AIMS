import { createServer } from 'node:http';

const TARGET = 'https://confirm.jonathan-harris.online/newsletter/unsubscribe/';
const TOKEN_PATH = /^\/([A-Za-z0-9_-]{43})$/;

// Koyeb strips the public route prefix /newsletter/unsubscribe. This listener
// has no application/router/API imports and must never proxy a request.
export function legacyUnsubscribeRedirect(req, res) {
  const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
  const match = TOKEN_PATH.exec(req.url || '');
  const hasBody = req.headers['transfer-encoding'] !== undefined ||
    (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0');
  if (!['GET', 'HEAD'].includes(req.method) || hasBody || !match) {
    res.writeHead(404, headers);
    res.end();
    return;
  }
  res.writeHead(302, { ...headers, location: TARGET + match[1] });
  res.end();
}

export function startLegacyUnsubscribeRedirect({ env = process.env, host = '0.0.0.0', port = 3001, report = () => {} } = {}) {
  if (env.AIMS_LEGACY_UNSUBSCRIBE_REDIRECT_ENABLED !== 'true') return undefined;
  const listener = createServer({ requestTimeout: 5_000, headersTimeout: 5_000, maxHeaderSize: 8192 }, legacyUnsubscribeRedirect);
  // No request targets, headers, tokens or native error objects in logs.
  listener.on('error', () => report('listener_failed'));
  listener.on('clientError', (_err, socket) => socket.destroy());
  listener.listen(port, host, () => report('listener_ready'));
  return { listener, stop: () => new Promise(resolve => listener.close(() => resolve())) };
}
