// Builds an offline deployment package: release/mga-<version>-<commit>.zip
//
// Each service and admin script is bundled by esbuild into one file with its npm dependencies
// (fastify, zod, ...) inside, so the target machine needs only Node.js 24 (+ PM2): no npm ci,
// no internet. The folder layout matches the repo, so ecosystem.config.cjs and the services'
// relative paths (SDK, demo page, data/) work unchanged.
//
// Usage: npm run release   (the prerelease hook runs `npm run build` first)
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

function gitCommit() {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'nogit';
  }
}

const NAME = `mga-${rootPkg.version}-${gitCommit()}`;
const RELEASE_DIR = join(ROOT, 'release');
const OUT = join(RELEASE_DIR, NAME);
const ZIP = join(RELEASE_DIR, `${NAME}.zip`);

rmSync(OUT, { recursive: true, force: true });
rmSync(ZIP, { force: true });
mkdirSync(OUT, { recursive: true });

// CommonJS dependencies bundled into ESM still call require(); give them a real one.
const banner = {
  js: "import { createRequire as __mgaCreateRequire } from 'node:module'; const require = __mgaCreateRequire(import.meta.url);",
};

const bundles = [
  ['services/collector/dist/index.js', 'services/collector/dist/index.js'],
  ['services/writer/dist/index.js', 'services/writer/dist/index.js'],
  ['services/query-api/dist/index.js', 'services/query-api/dist/index.js'],
  ['services/mock-mssql-api/dist/index.js', 'services/mock-mssql-api/dist/index.js'],
  ['scripts/init-db.mjs', 'scripts/init-db.mjs'],
  ['scripts/reset-db.mjs', 'scripts/reset-db.mjs'],
  ['scripts/create-api-key.mjs', 'scripts/create-api-key.mjs'],
  ['scripts/maintenance.mjs', 'scripts/maintenance.mjs'],
  ['scripts/rebuild-aggregates.mjs', 'scripts/rebuild-aggregates.mjs'],
  ['scripts/anonymize-ips.mjs', 'scripts/anonymize-ips.mjs'],
];

for (const [entry, outfile] of bundles) {
  const src = join(ROOT, entry);
  if (!existsSync(src)) throw new Error(`${entry} not found. Run \`npm run build\` first.`);
  await esbuild.build({
    entryPoints: [src],
    outfile: join(OUT, outfile),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner,
    legalComments: 'none',
    logLevel: 'warning',
  });
}

const copies = [
  'packages/sdk/dist/tracker.js',
  'packages/sdk/dist/tracker.js.map',
  'examples/demo.html',
  'apps/dashboard/server.mjs',
  'apps/dashboard/public',
  'ecosystem.config.cjs',
  '.env.example',
  'LICENSE',
];
for (const rel of copies) {
  const src = join(ROOT, rel);
  if (!existsSync(src)) throw new Error(`${rel} not found. Run \`npm run build\` first.`);
  cpSync(src, join(OUT, rel), { recursive: true });
}

// name "mga" is how the services find the project root (and data/mga.db) from their bundles.
// Admin scripts read .env here; the services get it from ecosystem.config.cjs.
const script = (file) => `node --env-file-if-exists=.env scripts/${file}`;
const pkg = {
  name: 'mga',
  version: rootPkg.version,
  private: true,
  type: 'module',
  description: `${rootPkg.description} (deployment package ${NAME})`,
  engines: rootPkg.engines,
  scripts: {
    'db:init': script('init-db.mjs'),
    'db:reset': script('reset-db.mjs'),
    'apikey:create': script('create-api-key.mjs'),
    'maintenance:purge': script('maintenance.mjs'),
    'db:rebuild-aggregates': script('rebuild-aggregates.mjs'),
    'db:anonymize-ips': script('anonymize-ips.mjs'),
  },
};
writeFileSync(join(OUT, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
writeFileSync(join(OUT, 'DEPLOY.md'), readFileSync(join(ROOT, 'docs/deploy-windows.md'), 'utf8'));
writeFileSync(join(OUT, 'VERSION'), `${NAME}\n`);

// PM2 for a machine without internet: installed under tools/pm2, run through pm2.cmd / pm2.sh.
const PM2_VERSION = '7.1.4';
const pm2Dir = join(OUT, 'tools', 'pm2');
mkdirSync(pm2Dir, { recursive: true });
writeFileSync(join(pm2Dir, 'package.json'), '{ "private": true }\n');
execFileSync(
  `npm install pm2@${PM2_VERSION} --omit=dev --no-audit --no-fund --no-package-lock --loglevel=error`,
  { cwd: pm2Dir, stdio: 'inherit', shell: true }
);
writeFileSync(join(OUT, 'pm2.cmd'), '@echo off\r\nnode "%~dp0tools\\pm2\\node_modules\\pm2\\bin\\pm2" %*\r\n');
writeFileSync(join(OUT, 'pm2.sh'), '#!/bin/sh\nexec node "$(dirname "$0")/tools/pm2/node_modules/pm2/bin/pm2" "$@"\n', {
  mode: 0o755,
});

// The files sit at the top of the zip (no wrapping folder), so extracting it into C:\mga\app puts
// .env.example and the rest straight into that folder.
// Windows 10+ ships bsdtar, which writes zip (-a picks the format from the extension). Call it by
// full path: in Git Bash `tar` is GNU tar, which cannot. Elsewhere use zip.
const entries = readdirSync(OUT);
if (process.platform === 'win32') {
  const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  execFileSync(tar, ['-a', '-c', '-f', ZIP, ...entries], { cwd: OUT, stdio: 'inherit' });
} else {
  execFileSync('zip', ['-r', '-q', ZIP, ...entries], { cwd: OUT, stdio: 'inherit' });
}
console.log(`Release folder: ${OUT}`);
console.log(`Release zip:    ${ZIP}`);
