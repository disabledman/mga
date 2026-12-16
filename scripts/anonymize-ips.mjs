import { anonymizeIp, initSchema, openDb, withTransaction } from '../packages/shared/dist/index.js';

// One-off: anonymize client_ip already stored by older versions (event_raw, queue, DLQ).
// Stop `npm run dev` first. With MGA_IP_MODE=none, IPs are removed instead.
const removeAll = (process.env.MGA_IP_MODE ?? '').toLowerCase() === 'none';
const fix = (ip) => (removeAll ? null : anonymizeIp(ip) ?? null);

const db = openDb();
initSchema(db);
let raw = 0;
let queued = 0;
withTransaction(db, () => {
  const ips = db.prepare(`SELECT DISTINCT client_ip FROM event_raw WHERE client_ip IS NOT NULL`).all();
  const upd = db.prepare(`UPDATE event_raw SET client_ip = ? WHERE client_ip = ?`);
  for (const { client_ip } of ips) {
    const next = fix(client_ip);
    if (next !== client_ip) raw += Number(upd.run(next, client_ip).changes);
  }
  for (const table of ['event_queue', 'event_dlq']) {
    const rows = db.prepare(`SELECT id, payload FROM ${table}`).all();
    const updPayload = db.prepare(`UPDATE ${table} SET payload = ? WHERE id = ?`);
    for (const row of rows) {
      let ev;
      try {
        ev = JSON.parse(row.payload);
      } catch {
        continue;
      }
      if (!ev?.client_ip) continue;
      const next = fix(ev.client_ip);
      if (next === ev.client_ip) continue;
      if (next) ev.client_ip = next;
      else delete ev.client_ip;
      updPayload.run(JSON.stringify(ev), row.id);
      queued += 1;
    }
  }
});
console.log(`Anonymized client_ip: event_raw rows=${raw}, queue/DLQ payloads=${queued}`);
db.close();
