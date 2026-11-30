// Running totals (lead_counts) must always equal a real count, whatever happens to the leads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { shareEverywhere } from '../src/lib/assign.js';
import { leadStats, listLeads } from '../src/lib/db.js';

const dir = new URL('../migrations/', import.meta.url);
const files = readdirSync(dir).filter((x) => x.endsWith('.sql')).sort();
const sql = (f) => readFileSync(new URL(f, dir), 'utf8');
const TENANTS = `INSERT INTO tenants (id, business_name, phone_number_id, access_token_enc, api_key_hash, admin_phone) VALUES ('t1', 'A', 'p1', 'x', 'h1', '91'), ('t2', 'B', 'p2', 'x', 'h2', '91');`;

/** The same totals, counted the slow way. */
const REAL = `
  SELECT tenant_id, 'status' AS kind, status AS value, COALESCE(assigned_to, '') AS who, COUNT(*) AS n FROM leads GROUP BY 1, 3, 4
  UNION ALL SELECT tenant_id, 'delivery', broadcast_status, COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE broadcast_status IS NOT NULL GROUP BY 1, 3, 4
  UNION ALL SELECT tenant_id, 'lang', language, COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE language IS NOT NULL AND language != 'en' GROUP BY 1, 3, 4
  UNION ALL SELECT tenant_id, 'unread', '', COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE unread_count > 0 GROUP BY 1, 4
  UNION ALL SELECT tenant_id, 'reply', '', COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE bot_paused = 1 AND last_message_direction = 'in' GROUP BY 1, 4
  UNION ALL SELECT tenant_id, 'waiting', '', '', COUNT(*) FROM leads WHERE assigned_to IS NULL AND status != 'COLD' AND last_inbound_at IS NOT NULL GROUP BY 1
  UNION ALL SELECT tenant_id, 'new', substr(created_at, 1, 13), COALESCE(assigned_to, ''), COUNT(*) FROM leads GROUP BY 1, 3, 4`;
const key = (r) => `${r.tenant_id}|${r.kind}|${r.value}|${r.who}=${r.n}`;
const check = (db, label) => assert.deepEqual(
  db.prepare('SELECT * FROM lead_counts WHERE n != 0').all().map(key).sort(), db.prepare(REAL).all().map(key).sort(), label);

let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
const pick = (a) => a[rnd(a.length)];
const V = {
  status: ['NEW', 'CONTACTED', 'ENGAGED', 'QUALIFIED', 'CONVERTED', 'COLD'], broadcast_status: [null, 'SENT', 'DELIVERED', 'READ', 'FAILED'],
  language: [null, 'en', 'te', 'hi'], unread_count: [0, 0, 1, 5], bot_paused: [0, 1], last_message_direction: [null, 'in', 'out'],
  last_inbound_at: [null, '2026-11-30T10:00:00Z'], assigned_to: [null, 'a1', 'a2', 'a3'],
};
const COLS = Object.keys(V);
const insert = (db, i) => db.prepare(`INSERT INTO leads (id, tenant_id, phone, created_at, ${COLS.join(',')}) VALUES (?, ?, ?, ?, ${COLS.map(() => '?').join(',')})
  ON CONFLICT (tenant_id, phone) DO UPDATE SET status = excluded.status, assigned_to = excluded.assigned_to, unread_count = leads.unread_count + 1`)
  .run(`l${i}`, pick(['t1', 't2']), `91${rnd(300)}`, `2026-11-30T${String(rnd(24)).padStart(2, '0')}:00:00.000Z`, ...COLS.map((c) => pick(V[c])));

test('totals start right for the leads that are already there', () => {
  const db = new DatabaseSync(':memory:');
  for (const f of files.filter((x) => x < '0016')) db.exec(sql(f));
  db.exec(TENANTS);
  for (let i = 0; i < 400; i++) insert(db, i);
  db.exec(sql('0016_lead_counts.sql'));
  check(db, 'after the migration');
});

test('totals stay exact through thousands of random changes', () => {
  const db = new DatabaseSync(':memory:');
  for (const f of files) db.exec(sql(f));
  db.exec(TENANTS);
  for (let i = 0; i < 4000; i++) {
    const what = rnd(10);
    if (what < 4) insert(db, i);
    else if (what < 8) { const c = pick(COLS); const d = pick(COLS.filter((x) => x !== c)); db.prepare(`UPDATE leads SET ${c} = ?, ${d} = ? WHERE phone = ?`).run(pick(V[c]), pick(V[d]), `91${rnd(300)}`); }
    else if (what < 9) db.prepare('UPDATE leads SET assigned_to = NULL WHERE tenant_id = ? AND assigned_to = ? AND phone LIKE ?').run(pick(['t1', 't2']), pick(['a1', 'a2']), `91${rnd(10)}%`);
    else db.prepare('DELETE FROM leads WHERE phone = ?').run(`91${rnd(300)}`);
    if (i % 200 === 0) check(db, `after ${i} changes`);
  }
  check(db, 'at the end');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lead_counts WHERE n < 0').get().n, 0);
  db.exec("PRAGMA foreign_keys = ON; DELETE FROM tenants WHERE id = 't1'"); // a business is deleted with its leads
  check(db, 'after deleting a business');
});

function env() {
  const db = new DatabaseSync(':memory:');
  for (const f of files) db.exec(sql(f));
  db.exec(TENANTS);
  const stmt = (s, args = []) => ({ bind: (...a) => stmt(s, a), first: async () => db.prepare(s).get(...args) ?? null, all: async () => ({ results: db.prepare(s).all(...args) }), run: async () => { db.prepare(s).run(...args); return {}; } });
  return { db, env: { DB: { prepare: (s) => stmt(s), batch: async (l) => Promise.all(l.map((x) => x.all())) } } };
}

test('Overview and the Leads list give the same numbers as counting', async () => {
  const { db, env: e } = env();
  for (let i = 0; i < 500; i++) insert(db, i);
  const n = (where) => db.prepare(`SELECT COUNT(*) AS n FROM leads WHERE tenant_id = 't1' AND ${where}`).get().n;
  for (const only of [null, 'a1']) {
    const mine = only ? " AND assigned_to = 'a1'" : '';
    const s = await leadStats(e, 't1', { only });
    assert.equal(s.total, n(`1${mine}`)); assert.equal(s.status.ENGAGED, n(`status = 'ENGAGED'${mine}`)); assert.equal(s.delivery.READ, n(`broadcast_status = 'READ'${mine}`));
    assert.equal(s.unreadChats, n(`unread_count > 0${mine}`)); assert.equal(s.needsReply, n(`bot_paused = 1 AND last_message_direction = 'in'${mine}`));
    assert.equal(s.unassigned, only ? 0 : n("assigned_to IS NULL AND status != 'COLD' AND last_inbound_at IS NOT NULL"));
  }
  for (const [o, where] of [[{}, '1'], [{ status: 'COLD' }, "status = 'COLD'"], [{ assigned: 'none' }, 'assigned_to IS NULL'], [{ assigned: 'a2', status: 'NEW' }, "assigned_to = 'a2' AND status = 'NEW'"], [{ only: 'a3' }, "assigned_to = 'a3'"],
    [{ only: 'a3', assigned: 'a1' }, "assigned_to = 'a3'"], [{ language: 'te' }, "language = 'te'"], [{ status: 'nonsense' }, '1']]) {
    assert.equal((await listLeads(e, 't1', o)).total, n(where), JSON.stringify(o));
  }
});

test('waiting leads: a big backlog is given out over several runs, and every business gets its turn', async () => {
  const { db, env: e } = env();
  db.exec("INSERT INTO team_members (id, tenant_id, name, role, key_hash, created_at) VALUES ('r1', 't1', 'R', 'agent', 'k1', '2026-01-01'), ('r2', 't2', 'S', 'agent', 'k2', '2026-01-01')");
  for (let i = 0; i < 300; i++) db.prepare("INSERT INTO leads (id, tenant_id, phone, status, last_inbound_at) VALUES (?, ?, ?, 'NEW', '2026-11-30T10:00:00Z')").run(`w${i}`, i < 250 ? 't1' : 't2', `91${i}`);
  let total = 0; const runs = [];
  for (let i = 0; i < 5 && total < 300; i++) { const n = await shareEverywhere(e); assert.ok(n <= 200); runs.push(n); total += n; }
  assert.equal(total, 300, runs.join(', '));
  assert.equal(await shareEverywhere(e), 0);
  check(db, 'after sharing');
});
