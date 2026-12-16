import { createHash, randomBytes } from 'node:crypto';
import type { MgaDatabase } from './db.js';

/**
 * Report (read) API keys. Each key belongs to exactly one tenant; the Query API derives the
 * tenant from the key instead of trusting a client-supplied header. Only SHA-256 hashes are
 * stored, so a leaked DB does not leak usable keys.
 */

export const API_KEY_PREFIX = 'rk_';

/** Dev-only key seeded for t_demo on a fresh DB (same spirit as wk_demo_change_in_production). */
export const DEMO_READ_KEY = 'rk_demo_change_in_production';

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function generateApiKey(): string {
  return API_KEY_PREFIX + randomBytes(24).toString('base64url');
}

/** Create a key for `tenantId`; the plain key is returned once and never stored. */
export function createApiKey(db: MgaDatabase, tenantId: string, name: string): string {
  const key = generateApiKey();
  db.prepare(
    `INSERT INTO analytics_api_keys (key_hash, key_prefix, tenant_id, name, is_active)
     VALUES (?, ?, ?, ?, 1)`
  ).run(hashApiKey(key), key.slice(0, 8), tenantId, name);
  return key;
}

/** True if the public demo read key is still active (must not be in a deployed DB). */
export function isDemoReadKeyActive(db: MgaDatabase): boolean {
  const row = db
    .prepare(`SELECT 1 AS ok FROM analytics_api_keys WHERE key_hash = ? AND is_active = 1`)
    .get(hashApiKey(DEMO_READ_KEY));
  return Boolean(row);
}

/** Tenant of an active key, or null. */
export function resolveTenantByApiKey(db: MgaDatabase, key: string | undefined): string | null {
  if (!key || key.length < 8 || key.length > 128) return null;
  const row = db
    .prepare(`SELECT tenant_id FROM analytics_api_keys WHERE key_hash = ? AND is_active = 1`)
    .get(hashApiKey(key)) as { tenant_id: string } | undefined;
  return row?.tenant_id ?? null;
}
