// Growing: the daily backup (and putting it back), the chat archive, campaign totals, and more than one database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { runBackup, lastBackup } from '../src/lib/backup.js';
import { archiveOld } from '../src/lib/archive.js';
import { forgetCustomer, applyRetention } from '../src/lib/privacy.js';
import { listMessages } from '../src/lib/db.js';
import { listCampaigns } from '../src/lib/campaigns.js';
import { forwardWebhook, otherCells, FORWARDED } from '../src/lib/cells.js';
import { restoreSql } from '../scripts/restore-backup.mjs';

const dir = new URL('../migrations/', import.meta.url);
const ago = (days, plus = 0) => new Date(Date.now() - days * 864e5 + plus).toISOString();

function setup({ failPut = () => false } = {}) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  db.exec("INSERT INTO tenants (id, business_name, phone_number_id, access_token_enc, api_key_hash, admin_phone) VALUES ('t1', 'A', 'p1', 'x', 'h1', '91'), ('t2', 'It''s B', 'p2', 'x', 'h2', '91')");
  let queries = 0;
  const stmt = (s, args = []) => ({
    bind: (...a) => stmt(s, a),
    first: async () => { queries++; return db.prepare(s).get(...args) ?? null; },
    all: async () => { queries++; return { results: db.prepare(s).all(...args) }; },
    run: async () => { queries++; return { meta: { changes: Number(db.prepare(s).run(...args).changes) } }; },
  });
  const files = new Map();
  const R2 = {
    put: async (k, v) => { if (failPut(k)) throw new Error('storage down'); files.set(k, Buffer.from(typeof v === 'string' ? v : new Uint8Array(v))); },
    get: async (k) => (files.has(k) ? { arrayBuffer: async () => files.get(k) } : null),
    delete: async (k) => { for (const x of [].concat(k)) files.delete(x); },
    list: async ({ prefix, limit }) => ({ objects: [...files.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit).map((key) => ({ key })) }),
  };
  const DB = { prepare: (s) => stmt(s), batch: async (l) => { queries++; db.exec('BEGIN'); try { const r = []; for (const x of l) r.push(await x.all()); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
  const env = { DB, PRIVATE_MEDIA: R2, SITE_UTC_OFFSET: '+05:30', CONVERSATION: { idFromName: (n) => n, get: () => ({ forget: async () => {} }) } };
  const lead = (phone, t = 't1') => db.prepare('INSERT INTO leads (id, tenant_id, phone, name) VALUES (?, ?, ?, ?)').run(`l-${t}-${phone}`, t, phone, "O'Neil 🏠");
  const msg = (id, phone, at, extra = {}) => db.prepare("INSERT INTO messages (id, tenant_id, phone, direction, sent_by, type, text, meta, status, created_at) VALUES (?, ?, ?, 'in', 'customer', 'text', ?, ?, 'received', ?)")
    .run(id, extra.t || 't1', phone, extra.text || `msg ${id}\nline 2`, extra.media ? JSON.stringify({ media: extra.media }) : null, at);
  return { db, env, files, lead, msg, queries: () => queries };
}
const NOON = Date.parse('2026-12-01T06:30:00Z'); // 12:00 in India

test('backup → restore: every table comes back exactly, with correct totals', async () => {
  const { db, env, files, lead, msg } = setup();
  for (let i = 0; i < 2500; i++) lead(`91${i}`, i % 2 ? 't1' : 't2');
  for (let i = 0; i < 1000; i++) msg(`m${i}`, `91${i * 2 + 1}`, ago(1, i));
  db.exec("UPDATE leads SET status = 'QUALIFIED', unread_count = 2 WHERE phone LIKE '%7'");
  const r = await runBackup(env, { now: NOON });
  assert.equal(r.done, true);
  assert.equal((await lastBackup(env)).day, '2026-12-01');
  assert.equal(await runBackup(env, { now: NOON + 6e5 }), null, 'once a day');
  const manifest = JSON.parse(files.get('backups/2026-12-01/manifest.json').toString());
  assert.equal(manifest.rows.leads, 2500); assert.equal(manifest.parts.leads, 3);
  const { sql } = restoreSql(manifest, (n) => files.get(`backups/2026-12-01/${n}`));
  const back = new DatabaseSync(':memory:');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) back.exec(readFileSync(new URL(f, dir), 'utf8'));
  back.exec(sql);
  for (const t of Object.keys(manifest.rows)) {
    const all = (d) => JSON.stringify(d.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    assert.equal(all(back), all(db), t);
  }
  const totals = (d) => JSON.stringify(d.prepare('SELECT * FROM lead_counts WHERE n != 0 ORDER BY 1, 2, 3, 4').all());
  assert.equal(totals(back), totals(db), 'the restored database has the same running totals');
});

test('backup: works in small steps, waits for the night, survives a storage failure, keeps 14 days', async () => {
  let down = false;
  const { env, files, lead } = setup({ failPut: () => down });
  for (let i = 0; i < 3300; i++) lead(`91${i}`);
  files.set('backups/2026-11-10/manifest.json', Buffer.from('{}')); files.set('backups/2026-11-25/manifest.json', Buffer.from('{}')); files.set('inbound/t1/photo.jpg', Buffer.from('x'));
  assert.equal(await runBackup(env, { now: Date.parse('2026-11-30T19:30:00Z') }), null, '1 AM in India: too early');
  let steps = 0; let r;
  down = true; await assert.rejects(runBackup(env, { now: NOON, pages: 60 })); down = false;
  do { r = await runBackup(env, { now: NOON, pages: 3 }); steps++; } while (!r.done && steps < 100);
  assert.ok(steps > 3, `${steps} steps`);
  assert.equal(JSON.parse(files.get('backups/2026-12-01/manifest.json').toString()).rows.leads, 3300);
  assert.equal(files.has('backups/2026-11-10/manifest.json'), false); assert.equal(files.has('backups/2026-11-25/manifest.json'), true);
  assert.equal(files.has('inbound/t1/photo.jpg'), true, 'customers\' files are not touched');
});

test('archive: old messages leave the database and still show in the Inbox, page by page, in order', async () => {
  const { db, env, lead, msg } = setup();
  lead('911'); lead('922');
  for (let i = 0; i < 700; i++) msg(`old${i}`, '911', ago(120, i * 1000));
  for (let i = 0; i < 5; i++) msg(`new${i}`, '911', ago(1, i * 1000));
  msg('other', '922', ago(1));
  const before = []; let cur = null;
  for (;;) { const p = await listMessages(env, 't1', '911', { limit: 100, before: cur }); before.unshift(...p.data.map((m) => m._id)); cur = p.data[0]?.createdAt; if (!p.hasMore) break; }
  let moved = 0; for (let i = 0; i < 5; i++) moved += await archiveOld(env, 90);
  assert.equal(moved, 700);
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 6);
  const after = []; cur = null;
  for (;;) { const p = await listMessages(env, 't1', '911', { limit: 100, before: cur }); after.unshift(...p.data.map((m) => m._id)); cur = p.data[0]?.createdAt; if (!p.hasMore) break; }
  assert.equal(after.length, 705); assert.deepEqual(after, before);
  assert.equal((await listMessages(env, 't2', '911')).data.length, 0, 'another business never sees them');
});

test('archive: a storage failure loses nothing; doing it twice doubles nothing', async () => {
  let down = true;
  const { db, env, files, lead, msg } = setup({ failPut: () => down });
  lead('911'); for (let i = 0; i < 10; i++) msg(`o${i}`, '911', ago(100, i));
  await assert.rejects(archiveOld(env, 90));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 10);
  down = false;
  const batch = env.DB.batch; env.DB.batch = async () => { throw new Error('database down'); }; // saved to storage, then it stops
  await assert.rejects(archiveOld(env, 90));
  env.DB.batch = batch;
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 10);
  assert.equal(await archiveOld(env, 90), 10); assert.equal(await archiveOld(env, 90), 0);
  assert.equal([...files.keys()].filter((k) => k.startsWith('archive/')).length, 1);
  assert.equal((await listMessages(env, 't1', '911')).data.length, 10);
});

test('archive: deleting a customer, and the one-year limit, also clear the archive and its files', async () => {
  const { db, env, files, lead, msg } = setup();
  lead('911'); lead('922');
  msg('a', '911', ago(100), { media: 'voice.ogg' }); msg('b', '922', ago(100), { media: 'keep.ogg' }); msg('ghost', '933', ago(100)); // no lead: already deleted
  files.set('inbound/t1/voice.ogg', Buffer.from('x')); files.set('inbound/t1/keep.ogg', Buffer.from('x'));
  await archiveOld(env, 90);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
  assert.equal([...files.keys()].some((k) => k.includes('/933/')), false, 'nothing is kept about a customer who was deleted');
  const r = await forgetCustomer(env, 't1', '911');
  assert.deepEqual(r, { messages: 1, files: 1, lead: true });
  assert.equal([...files.keys()].some((k) => k.includes('/911/') || k.includes('voice')), false);
  assert.equal((await listMessages(env, 't1', '922')).data.length, 1);
  db.exec(`UPDATE archives SET last_at = '${ago(400)}'`);
  assert.equal(await applyRetention(env, 365), 1);
  assert.equal(files.size, 0);
});

test('archive: a run never makes too many queries', async () => {
  const { env, lead, msg, queries } = setup();
  for (let i = 0; i < 400; i++) { lead(`91${i}`); msg(`m${i}`, `91${i}`, ago(100, i)); }
  const before = queries(); await archiveOld(env, 90);
  assert.ok(queries() - before < 600, `${queries() - before} queries`);
});

test('campaign totals equal a real count through random changes', async () => {
  const { db, env } = setup();
  db.exec("INSERT INTO campaigns (id, tenant_id, name, template_name, template_lang, status, start_at, created_at, updated_at) VALUES ('c1', 't1', 'One', 'x', 'en', 'sending', '2026-11-30', '2026-11-30', '2026-11-30'), ('c2', 't1', 'Two', 'x', 'en', 'done', '2026-11-29', '2026-11-29', '2026-11-29')");
  let seed = 3; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const ST = ['waiting', 'sent', 'delivered', 'read', 'failed', 'cancelled'];
  for (let i = 0; i < 2000; i++) {
    const c = `c${1 + rnd(2)}`; const p = `91${rnd(200)}`; const w = rnd(8);
    if (w < 3) db.prepare('INSERT OR IGNORE INTO campaign_recipients (campaign_id, tenant_id, phone) VALUES (?, ?, ?)').run(c, 't1', p);
    else if (w < 6) db.prepare('UPDATE campaign_recipients SET status = ? WHERE campaign_id = ? AND phone = ?').run(ST[rnd(6)], c, p);
    else if (w < 7) db.prepare('UPDATE campaign_recipients SET replied_at = ? WHERE campaign_id = ? AND phone = ?').run(rnd(2) ? '2026-11-30' : null, c, p);
    else db.prepare('DELETE FROM campaign_recipients WHERE campaign_id = ? AND phone = ?').run(c, p);
  }
  const real = db.prepare('SELECT campaign_id, status, COUNT(*) AS n, SUM(replied_at IS NOT NULL) AS replied FROM campaign_recipients GROUP BY 1, 2 ORDER BY 1, 2').all();
  assert.deepEqual(db.prepare('SELECT * FROM campaign_counts WHERE n != 0 ORDER BY 1, 2').all(), real);
  const [one] = await listCampaigns(env, 't1');
  assert.equal(one.stats.total, real.filter((r) => r.campaign_id === 'c1').reduce((a, r) => a + r.n, 0));
});

test('a second database: messages for its numbers are passed on, signed and untouched; a failure asks Meta to retry', async () => {
  const got = [];
  const cell = (status = 200) => ({ fetch: async (url, init) => { got.push(init); return new Response('', { status }); } });
  const raw = new TextEncoder().encode('{"entry":[]}').buffer;
  assert.equal(await forwardWebhook({ DB: {}, CELL_LIMIT: 'text' }, raw, 'sha256=abc'), 0, 'no second database: nothing happens');
  assert.equal(await forwardWebhook({ CELL_2: cell(), CELL_3: cell() }, raw, 'sha256=abc'), 2);
  assert.equal(got[0].body, raw); assert.equal(got[0].headers['x-hub-signature-256'], 'sha256=abc'); assert.equal(got[0].headers[FORWARDED], '1');
  await assert.rejects(forwardWebhook({ CELL_2: cell(), CELL_3: cell(500) }, raw, 's'));
  assert.deepEqual(otherCells({ CELL_3: cell(), CELL_2: cell(), HUB: cell() }), ['CELL_2', 'CELL_3']);
});
