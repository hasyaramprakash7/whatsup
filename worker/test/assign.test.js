// Sharing the work: new leads go to agents (in turn, least busy, by rules); an agent sees only their own leads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { autoAssign, setAssignee, shareUnassigned, shareEverywhere, releaseMember, validateAssign, canSee, onlyFor, workload } from '../src/lib/assign.js';
import { listLeads, listChats, leadStats, getLead } from '../src/lib/db.js';
import { agentMayDo } from '../src/lib/team.js';
import { agentFrame } from '../src/lib/live.js';

/** A real SQLite database with every migration, behind the small part of the D1 API the code uses. */
function d1() {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
  });
  return { db, DB: { prepare: (s) => stmt(s), batch: async (list) => Promise.all(list.map((s) => s.all())) } };
}

function setup(team = {}) {
  const { db, DB } = d1();
  db.exec(`INSERT INTO tenants (id, business_name, phone_number_id, access_token_enc, api_key_hash, admin_phone) VALUES ('t1', 'Sunrise', 'p1', 'x', 'h', '919000000000');
    INSERT INTO team_members (id, tenant_id, name, role, key_hash, created_at) VALUES
      ('ravi', 't1', 'Ravi', 'agent', 'k1', '2026-01-01'), ('priya', 't1', 'Priya', 'agent', 'k2', '2026-01-02'),
      ('boss', 't1', 'Owner', 'owner', 'k3', '2026-01-03'), ('gone', 't1', 'Old', 'agent', 'k4', '2026-01-04');
    UPDATE team_members SET revoked_at = '2026-02-01' WHERE id = 'gone';`);
  const lead = (phone, extra = {}) => {
    db.prepare(`INSERT INTO leads (id, tenant_id, phone, name, status, data, language, last_message_at, last_inbound_at) VALUES (?, 't1', ?, ?, ?, ?, ?, ?, ?)`)
      .run(`id-${phone}`, phone, extra.name || '', extra.status || 'ENGAGED', JSON.stringify(extra.data || {}), extra.language || null, '2026-11-29T10:00:00Z', extra.neverWrote ? null : '2026-11-29T10:00:00Z');
    return { phone, assignedTo: null, data: extra.data || {}, language: extra.language || null };
  };
  return { db, env: { DB }, tenant: { _id: 't1', team }, lead };
}

test('off: nobody gets new leads automatically', async () => {
  const { env, tenant, lead } = setup({ mode: 'off' });
  const l = await autoAssign(env, tenant, lead('911'), 'new');
  assert.equal(l.assignedTo, null);
});

test('in turn: leads alternate between the available agents; removed people and owners never get one', async () => {
  const { env, tenant, lead } = setup({ mode: 'turn' });
  const got = [];
  for (const p of ['911', '912', '913', '914']) got.push((await autoAssign(env, tenant, lead(p), 'new')).assignedTo);
  assert.deepEqual(got, ['ravi', 'priya', 'ravi', 'priya']);
});

test('an away agent gets no new leads; their own leads stay theirs', async () => {
  const { db, env, tenant, lead } = setup({ mode: 'turn' });
  db.exec("UPDATE team_members SET available = 0 WHERE id = 'ravi'");
  assert.equal((await autoAssign(env, tenant, lead('911'), 'new')).assignedTo, 'priya');
  assert.equal((await autoAssign(env, tenant, lead('912'), 'new')).assignedTo, 'priya');
});

test('least busy: the agent with fewer open leads gets the next one (won / lost leads do not count)', async () => {
  const { env, tenant, lead } = setup({ mode: 'least' });
  lead('901'); lead('902'); lead('903', { status: 'CONVERTED' }); lead('904', { status: 'CONVERTED' });
  await setAssignee(env, 't1', '901', 'ravi'); await setAssignee(env, 't1', '902', 'ravi');
  await setAssignee(env, 't1', '903', 'priya'); await setAssignee(env, 't1', '904', 'priya');
  assert.equal((await autoAssign(env, tenant, lead('911'), 'new')).assignedTo, 'priya', 'Priya has 0 open, Ravi 2');
});

test('rules: by language and by an answer; no match waits, then the fallback once the chat is done', async () => {
  const team = { mode: 'rules', fallback: 'turn', rules: [{ kind: 'language', value: 'ta', memberId: 'priya' }, { kind: 'field', field: 'area', value: 'kokapet', memberId: 'ravi' }] };
  const { env, tenant, lead } = setup(team);
  assert.equal((await autoAssign(env, tenant, lead('911', { language: 'ta' }), 'new')).assignedTo, 'priya');
  assert.equal((await autoAssign(env, tenant, lead('912', { data: { area: 'Kokapet, Hyderabad' } }), 'update')).assignedTo, 'ravi');
  const none = lead('913', { data: { area: 'Gachibowli' } });
  assert.equal((await autoAssign(env, tenant, none, 'update')).assignedTo, null, 'no rule fits yet: the owners have it');
  assert.ok((await autoAssign(env, tenant, none, 'final')).assignedTo, 'conversation done: shared out by the fallback');
  const { env: env2, tenant: t2, lead: lead2 } = setup({ ...team, fallback: 'none' });
  assert.equal((await autoAssign(env2, t2, lead2('914'), 'final')).assignedTo, null, 'fallback "none": stays with the owners');
});

test('one lead is never given to two people (two messages at the same moment)', async () => {
  const { env, tenant, lead } = setup({ mode: 'turn' });
  const l = lead('911');
  const [a, b] = await Promise.all([autoAssign(env, tenant, l, 'new'), autoAssign(env, tenant, { ...l }, 'new')]);
  const row = await getLead(env, 't1', '911');
  assert.ok([a.assignedTo, b.assignedTo].includes(row.assignedTo));
});

test('an agent sees only their own leads: lists, chats, stats, single chats, live updates', async () => {
  const { env, lead } = setup();
  lead('911', { name: 'A' }); lead('912', { name: 'B' }); lead('913', { name: 'C' });
  await setAssignee(env, 't1', '911', 'ravi'); await setAssignee(env, 't1', '912', 'priya');
  const ravi = { role: 'tenant', tenantId: 't1', memberId: 'ravi', memberRole: 'agent' };
  const owner = { role: 'tenant', tenantId: 't1', memberId: 'boss', memberRole: 'owner' };
  assert.equal(onlyFor(owner), null);
  assert.deepEqual((await listLeads(env, 't1', { only: onlyFor(ravi) })).data.map((l) => l.phone), ['911']);
  assert.deepEqual((await listChats(env, 't1', { only: onlyFor(ravi) })).data.map((l) => l.phone), ['911']);
  assert.equal((await listLeads(env, 't1', {})).total, 3, 'owners see everyone');
  assert.deepEqual((await listLeads(env, 't1', { assigned: 'none' })).data.map((l) => l.phone), ['913'], 'owner filter: not assigned');
  assert.equal((await leadStats(env, 't1', { only: 'ravi' })).total, 1);
  assert.equal((await leadStats(env, 't1')).unassigned, 1);
  assert.equal(canSee(ravi, await getLead(env, 't1', '912')), false);
  assert.equal(canSee(owner, await getLead(env, 't1', '912')), true);
  const mine = await getLead(env, 't1', '911'); const theirs = await getLead(env, 't1', '912');
  assert.equal(JSON.parse(agentFrame('message:new', { lead: mine, message: {} }, 'ravi')).event, 'message:new');
  assert.deepEqual(JSON.parse(agentFrame('message:new', { lead: theirs, message: { text: 'secret' } }, 'ravi')), { event: 'lead:removed', data: { phone: '912' } });
  assert.equal(agentFrame('alert', { assignedTo: 'priya' }, 'ravi'), null);
  assert.equal(agentFrame('campaign:update', {}, 'ravi'), null, 'broadcasts are for owners');
});

test('agents cannot assign, see broadcasts or the team page; they can reply and go away / back', () => {
  assert.equal(agentMayDo('POST', '/api/leads/t1/assign'), false);
  assert.equal(agentMayDo('POST', '/api/leads/t1/share-out'), false);
  assert.equal(agentMayDo('PUT', '/api/tenants/t1/assignment'), false);
  assert.equal(agentMayDo('GET', '/api/campaigns/t1'), false);
  assert.equal(agentMayDo('GET', '/api/team/t1'), false);
  assert.equal(agentMayDo('POST', '/api/chats/t1/911/messages'), true);
  assert.equal(agentMayDo('POST', '/api/me/available'), true);
  assert.equal(agentMayDo('GET', '/api/leads/t1'), true);
});

test('share out now, and a removed agent’s leads go to the others', async () => {
  const { env, tenant, lead } = setup({ mode: 'turn' });
  for (const p of ['911', '912', '913', '914']) lead(p);
  assert.equal(await shareUnassigned(env, tenant, 'turn'), 4);
  const w = await workload(env, 't1');
  assert.equal(w.ravi.open, 2); assert.equal(w.priya.open, 2);
  await env.DB.prepare("UPDATE team_members SET revoked_at = 'now' WHERE id = 'ravi'").run();
  const r = await releaseMember(env, tenant, 'ravi');
  assert.deepEqual(r, { released: 2, shared: 2 });
  assert.equal((await workload(env, 't1')).priya.open, 4);
});

test('rules are checked: an agent that is not in the business, a missing answer', () => {
  assert.match(validateAssign({ mode: 'rules', rules: [{ kind: 'language', value: 'ta', memberId: 'x' }] }, ['ravi']).errors[0], /agents/);
  assert.match(validateAssign({ mode: 'rules', rules: [{ kind: 'field', field: 'area', value: '', memberId: 'ravi' }] }, ['ravi']).errors[0], /answer/);
  assert.deepEqual(validateAssign({ mode: 'least' }, ['ravi']).errors, []);
});

test('never set up: every new lead is shared in turn; no agents → the owners take turns', async () => {
  const { db, env, tenant, lead } = setup({});
  assert.equal((await autoAssign(env, tenant, lead('911'), 'new')).assignedTo, 'ravi');
  db.exec("UPDATE team_members SET revoked_at = 'x' WHERE role = 'agent'");
  assert.equal((await autoAssign(env, tenant, lead('912'), 'new')).assignedTo, 'boss', 'only owners left');
});

test('every 10 minutes: customers who wrote and have nobody are given out; imported contacts and "by hand" businesses are not', async () => {
  const { db, env, lead } = setup({});
  lead('911', { status: 'CONVERTED' }); lead('912'); lead('913', { neverWrote: true }); lead('914', { status: 'COLD' });
  assert.equal(await shareEverywhere(env), 2);
  assert.equal((await getLead(env, 't1', '913')).assignedTo, null, 'never wrote');
  assert.equal((await getLead(env, 't1', '914')).assignedTo, null, 'opted out');
  db.exec(`UPDATE tenants SET team = '{"mode":"off"}'`); lead('915');
  assert.equal(await shareEverywhere(env), 0, 'by hand only: left for the owner');
});

test('team changes reach dashboards live: owners see all; an agent hears only about themself', () => {
  const removed = { action: 'removed', memberId: 'ravi', name: 'Ravi' };
  assert.equal(JSON.parse(agentFrame('team:update', removed, 'ravi')).data.action, 'removed', 'Ravi is told (then signed out)');
  assert.equal(agentFrame('team:update', removed, 'priya'), null, 'other agents are not told about the team');
  assert.equal(JSON.parse(agentFrame('team:update', { action: 'available', memberId: 'priya', available: false }, 'priya')).data.available, false);
});

test('schedule: bookings + reminders by date; an agent sees only theirs; a due reminder goes out once', async () => {
  const { scheduleBetween, setFollowUp, dueReminders } = await import('../src/lib/schedule.js');
  const { db, env, lead } = setup();
  lead('911'); lead('912'); lead('913');
  await setAssignee(env, 't1', '911', 'ravi'); await setAssignee(env, 't1', '912', 'priya');
  db.exec("UPDATE leads SET booked_at = '2026-12-03T05:30:00.000Z' WHERE phone = '912'");
  await setFollowUp(env, 't1', '911', '2026-12-03T09:00:00.000Z', 'Call about price');
  await setFollowUp(env, 't1', '913', '2026-12-10T09:00:00.000Z');
  const all = await scheduleBetween(env, 't1', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z');
  assert.deepEqual(all.map((x) => [x.kind, x.lead.phone]), [['booking', '912'], ['reminder', '911'], ['reminder', '913']]);
  assert.deepEqual((await scheduleBetween(env, 't1', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z', { only: 'ravi' })).map((x) => x.lead.phone), ['911']);
  assert.deepEqual((await scheduleBetween(env, 't1', '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z', { person: 'none' })).map((x) => x.lead.phone), ['913']);
  const due = await dueReminders(env, new Date('2026-12-03T09:05:00.000Z'));
  assert.deepEqual(due.map((l) => [l.phone, l.followUpNote, l.assignedTo]), [['911', 'Call about price', 'ravi']]);
  assert.equal((await dueReminders(env, new Date('2026-12-03T09:15:00.000Z'))).length, 0, 'only once');
});

test('manager: runs the work (broadcasts, CSV, giving leads out, schedule, flow) but not the people, keys or account', async () => {
  const { managerMayDo } = await import('../src/lib/team.js');
  for (const [m, p] of [['POST', '/api/campaigns/t1'], ['POST', '/api/leads/t1/assign'], ['POST', '/api/leads/t1/share-out'], ['PUT', '/api/schedule/t1/911'],
    ['PATCH', '/api/tenants/t1'], ['PUT', '/api/tenants/t1/assignment'], ['POST', '/api/catalog/t1'], ['PATCH', '/api/team/t1/ravi'], ['GET', '/api/team/t1']]) assert.equal(managerMayDo(m, p), true, `${m} ${p}`);
  for (const [m, p] of [['POST', '/api/team/t1'], ['DELETE', '/api/team/t1/ravi'], ['POST', '/api/tenants/t1/rotate-key'], ['POST', '/api/tenants/t1/shared-key/off'],
    ['POST', '/api/tenants/t1/meta-setup'], ['DELETE', '/api/chats/t1/911']]) assert.equal(managerMayDo(m, p), false, `${m} ${p}`);
  const manager = { role: 'tenant', tenantId: 't1', memberId: 'm1', memberRole: 'manager' };
  assert.equal(onlyFor(manager), null, 'a manager sees every lead');
});
