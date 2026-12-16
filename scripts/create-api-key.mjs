import { createApiKey, initSchema, openDb } from '../packages/shared/dist/index.js';

// Usage: npm run apikey:create -- <tenant_id> [name]
const [tenantId, ...nameParts] = process.argv.slice(2);
if (!tenantId) {
  console.error('Usage: npm run apikey:create -- <tenant_id> [name]');
  process.exit(1);
}
const db = openDb();
initSchema(db);
const key = createApiKey(db, tenantId, nameParts.join(' ') || 'report key');
console.log(`Report API key for tenant ${tenantId} (shown once, only its hash is stored):`);
console.log(key);
db.close();
