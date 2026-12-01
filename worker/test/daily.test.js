// The Broadcast page's day-by-day report: what went out each day and when, what is left, and the coming days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { usage, dailyHistory, waitingQueue, recentSends, planSending, applyRecipientStatus, listCampaigns, siteClock, siteDay } from '../src/lib/campaigns.js';

const dir = new URL('../migrations/', import.meta.url);
function setup() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  db.exec("INSERT INTO tenants (id, business_name, phone_number_id, access_token_enc, api_key_hash, admin_phone) VALUES ('t', 'A', 'p', 'x', 'h', '91'), ('u', 'B', 'q', 'x', 'i', '91')");
  const stmt = (s, args = []) => ({ bind: (...a) => stmt(s, a), first: async () => db.prepare(s).get(...args) ?? null, all: async () => ({ results: db.prepare(s).all(...args) }), run: async () => db.prepare(s).run(...args) });
  let i = 0;
  return { db, env: { DB: { prepare: (s) => stmt(s) } },
    msg: (at, status, by = 'broadcast', t = 't') => db.prepare("INSERT INTO messages (id, tenant_id, phone, direction, sent_by, type, text, status, created_at) VALUES (?, ?, '91', 'out', ?, 'template', 'x', ?, ?)").run(`m${i++}`, t, by, status, at),
    camp: (id, status, start = '2026-12-01T04:00:00.000Z') => db.prepare("INSERT INTO campaigns (id, tenant_id, name, template_name, template_lang, status, start_at, created_at, updated_at) VALUES (?, 't', 'n', 'tp', 'en', ?, ?, ?, ?)").run(id, status, start, start, start),
    rec: (c, phone, status, x = {}) => db.prepare('INSERT INTO campaign_recipients (campaign_id, tenant_id, phone, status, sent_at, next_at, wa_message_id, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(c, 't', phone, status, x.sent || null, x.next || null, x.wa || null, x.attempts || 0) };
}
const IST = '+05:30'; const at = (s) => Date.parse(s); const S = { startHour: 9, endHour: 20 };

test('daily history: India days, first and last time, per hour; held-back messages stay on their day; only broadcasts', async () => {
  const { env, msg } = setup();
  msg('2026-11-30T18:29:00.000Z', 'read');      // 11:59 PM on the 30th in India
  msg('2026-11-30T18:31:00.000Z', 'delivered'); // 12:01 AM on the 1st
  msg('2026-12-01T05:38:00.000Z', 'failed'); msg('2026-12-01T05:56:00.000Z', 'read'); msg('2026-12-01T06:40:00.000Z', 'sent');
  msg('2026-12-01T06:00:00.000Z', 'read', 'bot'); msg('2026-12-01T06:00:00.000Z', 'read', 'broadcast', 'u'); msg('2026-11-01T06:00:00.000Z', 'read');
  const h = await dailyHistory(env, 't', { offset: IST, now: at('2026-12-01T12:00:00Z') });
  assert.deepEqual(h.map((d) => d.day), ['2026-12-01', '2026-11-30']);
  const d = h[0];
  assert.deepEqual([d.sent, d.reached, d.read, d.failed, d.first, d.last], [4, 2, 1, 1, '12:01 AM', '12:10 PM']);
  assert.deepEqual(d.hours, [{ hour: 0, sent: 1, failed: 0 }, { hour: 11, sent: 2, failed: 1 }, { hour: 12, sent: 1, failed: 0 }]);
  assert.equal(siteClock(at('2026-12-01T06:30:00Z'), IST), '12:00 PM');
  assert.equal(siteDay(at('2026-12-01T18:30:00Z'), IST), '2026-12-02');
});

test('waiting: due now, retries at their time, scheduled at its start; paused apart; finished ones wait for nobody', async () => {
  const { env, camp, rec } = setup(); const now = at('2026-12-01T06:00:00Z');
  camp('a', 'sending'); rec('a', '1', 'waiting'); rec('a', '2', 'waiting', { next: '2026-12-02T05:38:16.000Z' }); rec('a', '3', 'sent', { sent: '2026-12-01T05:00:00.000Z' });
  camp('b', 'scheduled', '2026-12-03T04:00:00.000Z'); rec('b', '4', 'waiting');
  camp('c', 'paused'); rec('c', '5', 'waiting');
  camp('d', 'done'); rec('d', '6', 'waiting', { next: '2026-11-30T00:00:00.000Z' });
  const w = await waitingQueue(env, 't', now);
  assert.deepEqual([w.waiting, w.paused], [3, 1]);
  assert.deepEqual(w.queue.map((x) => [new Date(x.at).toISOString(), x.n, !!x.retry]).sort(), [['2026-12-01T06:00:00.000Z', 1, false], ['2026-12-02T05:39:00.000Z', 1, true], ['2026-12-03T04:00:00.000Z', 1, false]]);
});

test('plan: what is left today, the rest when the 24 hours and the sending hours allow; nobody is lost', () => {
  const now = at('2026-12-01T06:00:00Z'); // 11:30 AM
  const p = planSending({ now, queue: [{ at: now, n: 600 }], recent: [{ t: at('2026-12-01T05:00:00Z'), n: 100 }], limit: 250, settings: S, offset: IST });
  assert.deepEqual([p[0].day, p[0].n, p[0].from], ['2026-12-01', 150, '11:30 AM']);
  assert.deepEqual([p[1].day, p[1].n, p[1].from], ['2026-12-02', 250, '10:30 AM'], 'from when yesterday\'s 100 leave');
  assert.equal(p.reduce((a, d) => a + d.n, 0), 600);
  const night = planSending({ now: at('2026-12-01T16:00:00Z'), queue: [{ at: at('2026-12-01T16:00:00Z'), n: 10 }], recent: [], limit: 250, settings: S, offset: IST });
  assert.deepEqual([night[0].day, night[0].from, night[0].n], ['2026-12-02', '9:00 AM', 10]);
  assert.deepEqual(planSending({ now, queue: [], recent: [], limit: 250, settings: S, offset: IST }), []);
  assert.equal(planSending({ now, queue: [{ at: now, n: 900 }], recent: [], limit: Infinity, settings: S, offset: IST })[0].n, 900);
});

test('room again: someone messaged twice leaves with the later message; above a lowered limit, when enough have left', async () => {
  const { env, camp, rec } = setup(); const now = at('2026-12-01T12:00:00Z'); const h = (n) => new Date(now - n * 3600e3).toISOString();
  camp('a', 'sending'); camp('b', 'sending');
  rec('a', '1', 'sent', { sent: h(20) }); rec('b', '1', 'sent', { sent: h(2) }); rec('a', '2', 'read', { sent: h(10) }); rec('a', '3', 'read', { sent: h(5) });
  assert.deepEqual(await usage(env, 't', now), { used: 3, freesAt: at(h(10)) + 864e5 + 60000 });
  assert.equal((await usage(env, 't', now, 3)).freesAt, at(h(10)) + 864e5 + 60000);
  assert.equal((await usage(env, 't', now, 1)).freesAt, at(h(2)) + 864e5 + 60000, '3 used, limit 1: all three must leave before one can be sent');
  assert.equal((await recentSends(env, 't', now)).reduce((a, x) => a + x.n, 0), 3);
});

test('held back after the campaign finished: it goes on until the retry; a cancelled one does not', async () => {
  const { db, env, camp, rec } = setup();
  camp('a', 'done'); rec('a', '1', 'sent', { sent: new Date().toISOString(), wa: 'w1', attempts: 1 });
  camp('x', 'cancelled'); rec('x', '2', 'sent', { sent: new Date().toISOString(), wa: 'w2', attempts: 1 });
  for (const w of ['w1', 'w2']) await applyRecipientStatus(env, 't', w, 'failed', { code: 131049, message: 'cap' });
  assert.equal(db.prepare("SELECT status FROM campaigns WHERE id = 'a'").get().status, 'sending');
  assert.equal(db.prepare("SELECT status FROM campaigns WHERE id = 'x'").get().status, 'cancelled');
  assert.equal(db.prepare("SELECT status FROM campaign_recipients WHERE phone = '2'").get().status, 'capped');
  const [a] = await listCampaigns(env, 't', { ids: ['a'] });
  assert.ok(Date.parse(a.retryAt) > Date.now() + 23 * 3600e3, 'shows when it tries again'); assert.equal(a.stats.waiting, 1);
  db.exec("UPDATE campaigns SET status = 'done' WHERE id = 'a'");
  const [d] = await listCampaigns(env, 't', { ids: ['a'] });
  assert.deepEqual([d.stats.waiting, d.stats.capped, d.retryAt], [0, 1, null]);
});
