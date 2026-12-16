import { initSchema, openDb, rebuildDailyAggregates } from '../packages/shared/dist/index.js';

// Recompute daily (site time zone) and hourly (UTC) aggregates from event_raw.
// Stop `npm run dev` first so the Mock MSSQL API isn't writing aggregates concurrently.
const db = openDb();
initSchema(db);
const result = rebuildDailyAggregates(db);
console.log('Aggregates rebuilt:', result);
db.close();
