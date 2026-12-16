import { timingSafeEqual, createHash } from 'node:crypto';
import { DEMO_READ_KEY } from './apikeys.js';

/**
 * Secrets have dev defaults only under `npm run dev` (scripts/dev.mjs sets MGA_DEV_MODE=1).
 * Any other start (npm run start, PM2, systemd) must configure them explicitly, or the
 * service refuses to start, so a deployment never runs on a publicly known token.
 */
export function isDevMode(): boolean {
  return process.env.MGA_DEV_MODE === '1';
}

export const DEV_SECRET_DEFAULTS = {
  MGA_MSSQL_API_TOKEN: 'dev-token-change-me',
  MGA_ADMIN_TOKEN: 'admin-dev-token',
  MGA_DASHBOARD_API_KEY: DEMO_READ_KEY,
} as const;

export type SecretName = keyof typeof DEV_SECRET_DEFAULTS;

const KNOWN_DEFAULTS = new Set<string>(Object.values(DEV_SECRET_DEFAULTS));

/** Why `value` is unusable as a production secret, or null if it is fine. */
export function secretProblem(value: string | undefined, minLength: number): string | null {
  if (!value || !value.trim()) return 'not set';
  if (KNOWN_DEFAULTS.has(value)) return 'still the public dev default';
  if (/^<.*>$/.test(value) || /change[-_]?me|change[-_]in[-_]production/i.test(value)) {
    return 'still a placeholder value';
  }
  if (value.length < minLength) return `too short (min ${minLength} chars)`;
  return null;
}

/**
 * Resolve required secrets for `service`. Dev mode falls back to dev defaults; otherwise every
 * problem is printed at once and the process exits with code 1.
 */
export function requireSecrets<N extends SecretName>(
  service: string,
  specs: Record<N, { minLength: number }>
): Record<N, string> {
  const out = {} as Record<N, string>;
  const problems: string[] = [];
  for (const name of Object.keys(specs) as N[]) {
    const value = process.env[name];
    if (isDevMode()) {
      out[name] = value || DEV_SECRET_DEFAULTS[name];
      continue;
    }
    const problem = secretProblem(value, specs[name].minLength);
    if (problem) problems.push(`  - ${name}: ${problem}`);
    else out[name] = value as string;
  }
  if (problems.length) {
    console.error(
      `[${service}] Refusing to start: required secrets are missing or insecure:\n` +
        problems.join('\n') +
        '\n  Set them in the service environment (.env via PM2 env_file / systemd EnvironmentFile).' +
        '\n  Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64url\'))"' +
        '\n  (Local development: use `npm run dev`, which supplies dev defaults.)'
    );
    process.exit(1);
  }
  return out;
}

/** Constant-time string comparison (hashing first equalizes lengths). */
export function safeEqual(a: string | undefined, b: string): boolean {
  if (typeof a !== 'string') return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
