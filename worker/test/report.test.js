// The delivery report: statuses and times, reasons, what happens next, filters, people still waiting, CSV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { cleanFilter, explain, errorCode, reportSummary, reportRows, reportCount, reportPeople, reportCsv, csvCell } from '../src/lib/report.js';
import { applyMessageStatus } from '../src/lib/db.js';
import { applyRecipientStatus } from '../src/lib/campaigns.js';

const dir = new URL('../migrations/', import.meta.url); const IST = '+05:30';
function setup() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  db.exec("INSERT INTO tenants (id, business_name, phone_number_id, access_token_enc, api_key_hash, admin_phone) VALUES ('t', 'A', 'p', 'x', 'h', '91'), ('u', 'B', 'q', 'x', 'i', '91')");
  const stmt = (s, args = []) => ({ bind: (...a) => stmt(s, a), first: async () => db.prepare(s).get(...args) ?? null, all: async () => ({ results: db.prepare(s).all(...args) }), run: async () => db.prepare(s).run(...args) });
  const env = { DB: { prepare: (s) => stmt(s), batch: async (l) => { for (const x of l) await x.run(); } } };
  const lead = (phone, name, status = 'CONTACTED', reach = null) => db.prepare("INSERT INTO leads (id, tenant_id, phone, name, status, reach_status) VALUES (?, 't', ?, ?, ?, ?)").run(`l${phone}`, phone, name, status, reach);
  const camp = (id, status, name = id) => db.prepare("INSERT INTO campaigns (id, tenant_id, name, template_name, template_lang, status, start_at, created_at, updated_at) VALUES (?, 't', ?, 'tp', 'en', ?, '2026-12-01T04:00:00.000Z', '2026-12-01T04:00:00.000Z', '2026-12-01T04:00:00.000Z')").run(id, name, status);
  const rec = (c, phone, status, x = {}) => db.prepare('INSERT INTO campaign_recipients (campaign_id, tenant_id, phone, name, status, sent_at, next_at, wa_message_id, attempts, error, replied_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(c, 't', phone, x.name || '', status, x.sent || null, x.next || null, x.wa || null, x.attempts || 1, x.error || null, x.replied || null);
  const msg = (wa, phone, status, at, x = {}) => db.prepare("INSERT INTO messages (id, tenant_id, phone, direction, sent_by, type, text, status, created_at, wa_message_id, error, campaign_id) VALUES (?, ?, ?, 'out', ?, 'template', 'Hi', ?, ?, ?, ?, ?)").run(`m-${wa}`, x.t || 't', phone, x.by || 'broadcast', status, at, wa, x.error || null, x.camp ?? 'c');
  return { db, env, lead, camp, rec, msg };
}
const CAP = '131049: In order to maintain a healthy ecosystem…';
function sample() {
  const s = setup();
  s.camp('c', 'sending', 'Skyline'); s.camp('d', 'done', 'Old');
  s.lead('911', 'Asha'); s.lead('912', 'Bala_1'); s.lead('913', 'Chitra'); s.lead('914', 'Dev', 'CONTACTED', 'invalid'); s.lead('915', 'Esha'); s.lead('916', 'Farid', 'COLD');
  s.msg('w1', '911', 'read', '2026-12-01T05:38:00.000Z'); s.rec('c', '911', 'read', { wa: 'w1', sent: '2026-12-01T05:38:00.000Z', replied: '2026-12-01T06:00:00.000Z' });
  s.msg('w2', '912', 'failed', '2026-12-01T05:39:00.000Z', { error: CAP }); s.rec('c', '912', 'waiting', { next: '2026-12-02T05:39:00.000Z', error: CAP });
  s.msg('w3', '913', 'failed', '2026-12-01T05:40:00.000Z', { error: CAP }); s.msg('w3b', '913', 'delivered', '2026-12-02T05:41:00.000Z'); s.rec('c', '913', 'delivered', { wa: 'w3b', sent: '2026-12-02T05:41:00.000Z' });
  s.msg('w4', '914', 'failed', '2026-12-01T05:42:00.000Z', { error: '131026: Message Undeliverable.' }); s.rec('c', '914', 'invalid', { wa: 'w4', sent: '2026-12-01T05:42:00.000Z', error: '131026: x' });
  s.msg('w5', '915', 'failed', '2026-12-01T05:43:00.000Z', { error: CAP }); s.rec('c', '915', 'capped', { wa: 'w5', sent: '2026-12-01T05:43:00.000Z', error: CAP, attempts: 2 });
  s.msg('x1', '911', 'read', '2026-12-01T05:38:00.000Z', { t: 'u' }); s.msg('x2', '911', 'read', '2026-12-01T05:38:00.000Z', { by: 'bot' });
  s.rec('c', '916', 'skipped', { error: 'Opted out', attempts: 0 }); s.rec('d', '915', 'waiting', { next: '2026-12-01T00:00:00.000Z', error: CAP, name: 'Esha' });
  return s;
}
const F = (q = {}) => cleanFilter({ from: '2026-12-01', to: '2026-12-01', ...q }, { offset: IST }).value;

test('filters are checked; reasons in plain words', () => {
  assert.ok(cleanFilter({ from: '2026-12-02', to: '2026-12-01' }).error); assert.ok(cleanFilter({ from: 'x' }).error);
  assert.ok(cleanFilter({ from: '2026-01-01', to: '2026-12-01' }).error, 'three months at most');
  assert.ok(cleanFilter({ status: "x' OR 1" }).error); assert.ok(cleanFilter({ reason: 'nope' }).error);
  assert.equal(cleanFilter({}, { now: Date.parse('2026-12-01T19:00:00Z'), offset: IST }).value.from, '2026-12-02', 'today in India');
  assert.equal(explain(CAP).group, 'held'); assert.equal(explain('131026: x').again, false); assert.equal(explain('999999: ?').group, 'other'); assert.equal(explain(null).group, 'other');
  assert.equal(errorCode('131049'), 131049); assert.equal(errorCode('failed'), null);
});

test('totals, people, reasons and hours; another business and the bot are not counted', async () => {
  const { env } = sample();
  const r = await reportSummary(env, 't', F(), IST);
  assert.deepEqual(r.totals, { sent: 5, people: 5, reached: 1, delivered: 1, read: 1, replied: 1, failed: 4, pending: 0 });
  assert.deepEqual(r.reasons.map((x) => [x.group, x.n]), [['held', 3], ['unreachable', 1]]);
  assert.deepEqual(r.hours.map((h) => ({ ...h })), [{ hour: 11, sent: 5, delivered: 1, failed: 4 }]);
  const empty = await reportSummary(env, 't', F({ from: '2026-11-01', to: '2026-11-02' }), IST);
  assert.equal(empty.totals.sent, 0); assert.deepEqual(empty.reasons, []);
});

test('each message: what happens next, and who may be sent to again', async () => {
  const { env } = sample();
  const by = Object.fromEntries((await reportRows(env, 't', F(), IST)).map((r) => [r.phone, r]));
  assert.equal(by['911'].next, null); assert.ok(by['911'].repliedAt); assert.equal(by['911'].campaign, 'Skyline');
  assert.deepEqual([by['912'].next.kind, by['912'].next.at, by['912'].again], ['retry', '2026-12-02T05:39:00.000Z', false]);
  assert.deepEqual([by['913'].next.kind, by['913'].again], ['later', false], 'delivered on the second try');
  assert.deepEqual([by['914'].why.group, by['914'].again], ['unreachable', false]);
  assert.deepEqual([by['915'].next.kind, by['915'].again], ['stopped', true]);
});

test('status, reason, search and campaign filters; pages', async () => {
  const { env } = sample(); const n = async (q) => [await reportCount(env, 't', F(q), IST), (await reportRows(env, 't', F(q), IST)).length];
  assert.deepEqual(await n({ status: 'failed' }), [4, 4]); assert.deepEqual(await n({ status: 'replied' }), [1, 1]); assert.deepEqual(await n({ status: 'sent' }), [0, 0]);
  assert.deepEqual(await n({ reason: 'held' }), [3, 3]); assert.deepEqual(await n({ reason: 'other' }), [0, 0]);
  assert.deepEqual(await n({ q: 'asha' }), [1, 1]); assert.deepEqual(await n({ q: '914' }), [1, 1]); assert.deepEqual(await n({ q: '_' }), [1, 1], 'an underscore is only an underscore');
  assert.deepEqual(await n({ campaign: 'd' }), [0, 0]); assert.deepEqual([await reportCount(env, 't', { ...F({ to: '2026-12-02' }), phone: '913' }, IST)], [2]);
  assert.ok(cleanFilter({ phone: '913' }).error); assert.deepEqual(await n({ q: 'అ'.repeat(60) }), [0, 0], 'a very long search still works');
  assert.equal((await reportRows(env, 't', F({ page: '2' }), IST, { limit: 3 })).length, 2);
});

test('people without a message: waiting, and left out with the reason', async () => {
  const { env } = sample();
  const w = await reportPeople(env, 't', 'waiting'); assert.deepEqual([w.total, w.data[0].phone, w.data[0].nextAt], [1, '912', '2026-12-02T05:39:00.000Z']);
  const s = await reportPeople(env, 't', 'skipped');
  assert.deepEqual(s.data.map((x) => [x.phone, x.again]).sort(), [['915', true], ['916', false]]);
  assert.equal((await reportPeople(env, 'u', 'waiting')).total, 0);
});

test('CSV: India times, reasons, and no formulas', async () => {
  const { env, db } = sample(); db.exec("UPDATE leads SET name = '=HYPERLINK(\"x\")' WHERE phone = '911'");
  const csv = await reportCsv(env, 't', F(), IST); const lines = csv.split('\r\n');
  assert.equal(lines.length, 6); assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`)); assert.ok(csv.includes('2026-12-01 11:08 AM')); assert.ok(csv.includes('Held by WhatsApp'));
  assert.equal(csvCell('@a'), `"'@a"`);
});

test('delivery times are kept; read means delivered; a late "delivered" corrects the time', async () => {
  const { env, db } = setup();
  const add = (wa) => db.prepare("INSERT INTO messages (id, tenant_id, phone, direction, sent_by, type, status, wa_message_id) VALUES (?, 't', '91', 'out', 'broadcast', 'template', 'sent', ?)").run(wa, wa);
  const get = (wa) => ({ ...db.prepare('SELECT status, delivered_at, read_at, failed_at FROM messages WHERE id = ?').get(wa) });
  add('a'); await applyMessageStatus(env, 't', 'a', 'delivered', null, 'T1'); await applyMessageStatus(env, 't', 'a', 'read', null, 'T2');
  assert.deepEqual(get('a'), { status: 'read', delivered_at: 'T1', read_at: 'T2', failed_at: null });
  add('b'); await applyMessageStatus(env, 't', 'b', 'read', null, 'T5'); await applyMessageStatus(env, 't', 'b', 'delivered', null, 'T3');
  assert.deepEqual(get('b'), { status: 'read', delivered_at: 'T3', read_at: 'T5', failed_at: null });
  add('c'); await applyMessageStatus(env, 't', 'c', 'failed', CAP, 'T4'); assert.deepEqual(get('c'), { status: 'failed', delivered_at: null, read_at: null, failed_at: 'T4' });
  assert.equal(await applyMessageStatus(env, 't', 'a', 'sent', null, 'T9'), null);
});

test('payment or restriction: the person waits in a paused campaign (also after it finished), not lost; never in a cancelled one', async () => {
  const { env, db, camp, rec } = setup(); camp('c', 'sending'); camp('d', 'done'); camp('x', 'cancelled');
  rec('c', '1', 'sent', { wa: 'a', sent: new Date().toISOString() }); rec('d', '2', 'sent', { wa: 'b', sent: new Date().toISOString() }); rec('x', '3', 'sent', { wa: 'e', sent: new Date().toISOString() });
  const r = await applyRecipientStatus(env, 't', 'a', 'failed', { code: 131042, message: 'pay' }); assert.equal(r.paused, true);
  await applyRecipientStatus(env, 't', 'b', 'failed', { code: 131048, message: 'spam' }); await applyRecipientStatus(env, 't', 'e', 'failed', { code: 131048, message: 'spam' });
  const st = (p) => db.prepare('SELECT r.status AS r, c.status AS c, c.paused_reason AS why FROM campaign_recipients r JOIN campaigns c ON c.id = r.campaign_id WHERE r.phone = ?').get(p);
  assert.deepEqual({ ...st('1') }, { r: 'waiting', c: 'paused', why: 'payment' }); assert.deepEqual({ ...st('2') }, { r: 'waiting', c: 'paused', why: 'meta' }); assert.deepEqual({ ...st('3') }, { r: 'failed', c: 'cancelled', why: null });
});
