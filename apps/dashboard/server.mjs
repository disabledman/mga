import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MGA_DASHBOARD_PORT ?? 7808);
const QUERY_API = process.env.MGA_QUERY_URL ?? 'http://127.0.0.1:7100';
// Loopback only by default: the dashboard has no login and its proxy adds the report API key,
// so anyone who can reach it can read the reports.
const HOST = (process.env.MGA_DASHBOARD_HOST || '').trim() || '127.0.0.1';
// Report API key stays on the server; the browser only talks to this proxy.
// The demo key is only allowed under `npm run dev` (MGA_DEV_MODE=1); see @mga/shared secrets.ts.
const DEMO_KEY = 'rk_demo_change_in_production';
const DEV_MODE = process.env.MGA_DEV_MODE === '1';
const API_KEY = process.env.MGA_DASHBOARD_API_KEY || (DEV_MODE ? DEMO_KEY : '');
if (!DEV_MODE && (!API_KEY || API_KEY === DEMO_KEY || /^<.*>$/.test(API_KEY))) {
  console.error(
    '[dashboard] Refusing to start: MGA_DASHBOARD_API_KEY is ' +
      (API_KEY ? 'the public demo key or a placeholder' : 'not set') +
      '.\n  Create one with: npm run apikey:create -- <tenant_id> "dashboard"' +
      '\n  (Local development: use `npm run dev`.)'
  );
  process.exit(1);
}

// Site shown first when the browser has not picked one (?site= or its last choice).
// Unset: the tenant's first active site.
const DEFAULT_SITE_ID = (process.env.MGA_DASHBOARD_SITE_ID || '').trim();

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

// Upstream protection: a slow Query API must not make this proxy pile up open requests.
const UPSTREAM_TIMEOUT_MS = Number(process.env.MGA_DASHBOARD_UPSTREAM_TIMEOUT_MS ?? 15000);
const MAX_INFLIGHT = Number(process.env.MGA_DASHBOARD_MAX_INFLIGHT ?? 20);
let inflight = 0;

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

  if (url.pathname.startsWith('/api/')) {
    if (inflight >= MAX_INFLIGHT) {
      res.setHeader('Retry-After', '5');
      return sendJson(res, 503, { error: 'dashboard_busy' });
    }
    // /api/sites → /v1/sites (site picker); every other /api/* → /v1/reports/*.
    const isSites = url.pathname === '/api/sites';
    const target = isSites
      ? QUERY_API + '/v1/sites'
      : QUERY_API + url.pathname.replace('/api', '/v1/reports') + url.search;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('upstream_timeout')), UPSTREAM_TIMEOUT_MS);
    // Browser went away (tab closed, its own timeout): stop waiting on the Query API too.
    res.on('close', () => {
      if (!res.writableEnded) controller.abort(new Error('client_closed'));
    });
    inflight += 1;
    try {
      const apiRes = await fetch(target, {
        headers: { Authorization: `Bearer ${API_KEY}` },
        signal: controller.signal,
      });
      let body = await apiRes.text();
      if (isSites && apiRes.ok) {
        body = JSON.stringify({ ...JSON.parse(body), default_site_id: DEFAULT_SITE_ID || null });
      }
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(apiRes.status, { 'Content-Type': 'application/json' });
        res.end(body);
      }
    } catch (err) {
      const timedOut = controller.signal.aborted && controller.signal.reason?.message === 'upstream_timeout';
      sendJson(res, timedOut ? 504 : 502, { error: timedOut ? 'upstream_timeout' : 'upstream_unreachable' });
    } finally {
      clearTimeout(timer);
      inflight -= 1;
    }
    return;
  }

  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const path = join(__dirname, 'public', file);
  try {
    const data = await readFile(path);
    const ext = file.slice(file.lastIndexOf('.'));
    res.writeHead(200, { 'Content-Type': mime[ext] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

// Inbound limits: slow or idle clients cannot hold sockets indefinitely. server.timeout (socket
// inactivity) is the one that reliably closes a stalled client; the others are kept as backup.
const INBOUND_TIMEOUT_MS = Number(process.env.MGA_HTTP_REQUEST_TIMEOUT_MS ?? 30_000);
server.timeout = INBOUND_TIMEOUT_MS;
server.headersTimeout = Math.min(15_000, INBOUND_TIMEOUT_MS);
server.requestTimeout = INBOUND_TIMEOUT_MS;

server.listen(PORT, HOST, () => {
  console.log(`Dashboard http://${HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST}:${PORT}`);
  if (HOST !== '127.0.0.1' && HOST !== '::1' && HOST !== 'localhost') {
    console.warn(
      `[dashboard] WARNING: listening on ${HOST}. The dashboard has no login; anyone who can reach ` +
        'this address can read the reports. Prefer 127.0.0.1 with an SSH tunnel or a reverse proxy with auth.'
    );
  }
});
