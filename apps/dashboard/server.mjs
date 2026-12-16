import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MGA_DASHBOARD_PORT ?? 7808);
const QUERY_API = process.env.MGA_QUERY_URL ?? 'http://localhost:7100';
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

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

  if (url.pathname.startsWith('/api/')) {
    const target = QUERY_API + url.pathname.replace('/api', '/v1/reports') + url.search;
    try {
      const apiRes = await fetch(target, {
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      const body = await apiRes.text();
      res.writeHead(apiRes.status, { 'Content-Type': 'application/json' });
      res.end(body);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err) }));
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

server.listen(PORT, () => {
  console.log(`Dashboard http://localhost:${PORT}`);
});
