// copied from cloudhost:~/meta-lister-pilot/vac.mjs 2026-12-04, sanitized; review before running
import { PGlite } from '@electric-sql/pglite';
const dir = process.argv[2]; const db = new PGlite(dir);
const q = async (s) => (await db.query(s)).rows;
const size = async () => (await q(`SELECT pg_size_pretty(sum(pg_total_relation_size(c.oid))) AS s FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'`))[0].s;
const tables = (await q(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY pg_total_relation_size(c.oid) DESC`)).map((r) => r.relname);
console.log('before', await size(), tables.length, 'tables');
const counts = {}; for (const t of tables) counts[t] = (await q(`SELECT count(*)::int n FROM "${t}"`))[0].n;
const all = Date.now();
for (const t of tables) await db.exec(`VACUUM (FULL, ANALYZE) "${t}"`);
console.log('all tables', Date.now() - all, 'ms; after', await size());
for (const t of tables) { const n = (await q(`SELECT count(*)::int n FROM "${t}"`))[0].n; if (n !== counts[t]) { console.log('ROW COUNT CHANGED', t, counts[t], n); process.exitCode = 3; } }
await db.close();
