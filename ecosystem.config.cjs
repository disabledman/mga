// PM2 process file for production: `npm run build`, fill in .env, then
//   pm2 start ecosystem.config.cjs && pm2 save
//
// Every service reads .env itself (node --env-file), so after editing .env a plain
// `pm2 restart ecosystem.config.cjs` applies it. A variable already set in the environment PM2
// was started from wins over .env.
//
// mock-mssql-api (SQLite storage) is started only while MGA_MSSQL_API_URL points at it, i.e. is
// unset or on localhost; once it points at the company's MSSQL API the mock is left out.
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseEnv } = require('node:util');

const ROOT = __dirname;
const ENV_FILE = join(ROOT, '.env');

if (!existsSync(ENV_FILE)) {
  throw new Error(`[mga] ${ENV_FILE} not found. Copy .env.example to .env and fill in the secrets first.`);
}
const env = { ...parseEnv(readFileSync(ENV_FILE, 'utf8')), ...process.env };

function usesMockStorage() {
  const raw = (env.MGA_MSSQL_API_URL || '').trim();
  if (!raw) return true;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(raw).hostname);
  } catch {
    return true; // malformed URL: the writer will report it; keep the mock so nothing else changes
  }
}

function service(name, script) {
  const path = join(ROOT, script);
  if (!existsSync(path)) {
    throw new Error(`[mga] ${script} not found. Run \`npm run build\` first.`);
  }
  return {
    name,
    cwd: ROOT,
    script: path,
    node_args: [`--env-file=${ENV_FILE}`],
    exec_mode: 'fork', // one process per service: they share one SQLite database
    instances: 1,
    autorestart: true,
    // A service that refuses to start (missing secret, port in use) backs off instead of
    // restarting in a tight loop: 100 ms doubling up to 15 s.
    exp_backoff_restart_delay: 100,
    max_memory_restart: '512M',
    time: true, // timestamp each log line
  };
}

const apps = [
  service('mga-collector', 'services/collector/dist/index.js'),
  service('mga-writer', 'services/writer/dist/index.js'),
  service('mga-query', 'services/query-api/dist/index.js'),
  service('mga-dashboard', 'apps/dashboard/server.mjs'),
];
if (usesMockStorage()) apps.splice(2, 0, service('mga-mssql', 'services/mock-mssql-api/dist/index.js'));

module.exports = { apps };
