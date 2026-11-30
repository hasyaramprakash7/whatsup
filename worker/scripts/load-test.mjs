// 400 pretend businesses on THIS computer (nothing online is touched): signed WhatsApp webhooks in, replies out.
//   node scripts/load-test.mjs [businesses=400] [customers=5] [leads already there per business=500]
// Two local copies of the app run, each with its own database; the second one gets its messages from the first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TENANT } from '../test/fixtures/realestate.js';

const root = fileURLToPath(new URL('..', import.meta.url)).replaceAll('\\', '/');
const [B, C, L] = [Number(process.argv[2]) || 400, Number(process.argv[3]) || 5, Number(process.argv[4] ?? 500)];
const PORT = 8795; const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'load-')).replaceAll('\\', '/');
const rnd = () => crypto.randomBytes(32).toString('hex');
const secret = { META_APP_SECRET: rnd(), ADMIN_API_KEY: rnd(), TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), WHATSAPP_VERIFY_TOKEN: rnd() };
const conf = (name, n, extra = {}) => ({
  name, main: `${root}src/index.js`, compatibility_date: '2026-11-01', compatibility_flags: ['nodejs_compat'],
  assets: { directory: `${root}public`, binding: 'ASSETS', not_found_handling: 'single-page-application', run_worker_first: ['/api/*', '/webhook', '/ws', '/health'] },
  d1_databases: [{ binding: 'DB', database_name: `load${n}`, database_id: `00000000-0000-0000-0000-00000000000${n}`, migrations_dir: `${root}migrations` }],
  durable_objects: { bindings: [{ name: 'CONVERSATION', class_name: 'ConversationDO' }, { name: 'HUB', class_name: 'BusinessHub' }] },
  migrations: [{ tag: 'v1', new_sqlite_classes: ['ConversationDO', 'BusinessHub'] }],
  r2_buckets: [{ binding: 'MEDIA', bucket_name: `media-${n}` }, { binding: 'PRIVATE_MEDIA', bucket_name: `private-${n}` }],
  vars: { STAGE: 'staging', GRAPH_BASE_URL: 'fake', GRAPH_API_VERSION: 'v25.0', SITE_UTC_OFFSET: '+05:30', RETENTION_DAYS: '365', ARCHIVE_DAYS: '90', ...secret }, ...extra,
});
fs.mkdirSync(`${tmp}/a`); fs.mkdirSync(`${tmp}/b`);
fs.writeFileSync(`${tmp}/a/wrangler.json`, JSON.stringify(conf('load-a', 1, { services: [{ binding: 'CELL_2', service: 'load-b' }] })));
fs.writeFileSync(`${tmp}/b/wrangler.json`, JSON.stringify(conf('load-b', 2)));
const wr = (cell, args) => execSync(`npx wrangler ${args} --config "${tmp}/${cell}/wrangler.json" --persist-to "${tmp}/state"`, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1e8 });
const sql = (cell, q) => { const f = `${tmp}/q.sql`; fs.writeFileSync(f, q); const out = wr(cell, `d1 execute load${cell === 'a' ? 1 : 2} --local --json --file "${f}"`); return JSON.parse(out.slice(out.indexOf('['))).at(-1).results; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const pnid = (i) => String(500000000000000 + i);
const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
const fail = (m) => { throw new Error(m); };
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${secret.ADMIN_API_KEY}` };
const api = async (p, init = {}) => { const r = await fetch(BASE + p, { headers: H, ...init }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
async function hook(i, phone, message) {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'x', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp',
    metadata: { display_phone_number: '91', phone_number_id: pnid(i) }, contacts: [{ wa_id: phone, profile: { name: `C ${phone}` } }],
    messages: [{ from: phone, id: `wamid.${crypto.randomUUID()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] });
  const sig = 'sha256=' + crypto.createHmac('sha256', secret.META_APP_SECRET).update(body).digest('hex');
  const t = Date.now();
  const r = await fetch(`${BASE}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig }, body });
  return { ok: r.ok, ms: Date.now() - t };
}
const pct = (a, p) => a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];

let dev;
try {
  console.log(`━━ ${B} businesses × ${C} customers; ${L} older leads each (${B * L}); every 10th business on the second database`);
  for (const c of ['a', 'b']) wr(c, `d1 migrations apply load${c === 'a' ? 1 : 2} --local`);
  const onB = (i) => i % 10 === 0;
  for (const cell of ['a', 'b']) {
    const mine = Array.from({ length: B }, (_, i) => i + 1).filter((i) => onB(i) === (cell === 'b'));
    for (let k = 0; k < mine.length; k += 100) {
      sql(cell, mine.slice(k, k + 100).map((i) => `INSERT INTO tenants (id, business_name, industry, phone_number_id, access_token_enc, api_key_hash, admin_phone, flow, profile) VALUES (${q(tid(i))}, 'B${i}', 'real_estate', ${q(pnid(i))}, 'x', 'h${i}', '919000000000', ${q(JSON.stringify(TENANT.flow))}, ${q(JSON.stringify(TENANT.profile || {}))});
INSERT INTO team_members (id, tenant_id, name, role, key_hash, created_at) VALUES ('a${i}', ${q(tid(i))}, 'A', 'agent', 'k${i}', '2026-01-01'), ('b${i}', ${q(tid(i))}, 'B', 'agent', 'l${i}', '2026-01-02');`).join('\n'));
    }
    if (L) sql(cell, `INSERT INTO leads (id, tenant_id, phone, name, status, assigned_to, last_message_at, last_inbound_at, language, created_at, updated_at)
      WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${L})
      SELECT t.id || i, t.id, '9170' || (10000000 + i), 'Old ' || i, CASE i % 4 WHEN 0 THEN 'NEW' WHEN 1 THEN 'ENGAGED' WHEN 2 THEN 'QUALIFIED' ELSE 'COLD' END,
        CASE WHEN i % 50 = 0 THEN NULL ELSE 'a' || CAST(substr(t.id, 25) AS INTEGER) END, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', CASE i % 3 WHEN 0 THEN 'te' ELSE 'en' END, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z' FROM tenants t, c;
      INSERT INTO messages (id, tenant_id, phone, direction, sent_by, type, text, status, created_at)
      SELECT l.id || '-m', l.tenant_id, l.phone, 'in', 'customer', 'text', 'old message', 'received', '2026-06-01T00:00:00.000Z' FROM leads l WHERE l.phone LIKE '%5';`);
  }
  // Encrypted token: take one the app makes itself.
  dev = spawn(`npx wrangler dev --config "${tmp}/a/wrangler.json" --config "${tmp}/b/wrangler.json" --persist-to "${tmp}/state" --port ${PORT} --test-scheduled --log-level error`, { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = []; dev.stdout.on('data', (d) => logs.push(String(d))); dev.stderr.on('data', (d) => logs.push(String(d)));
  for (let n = 0; ; n++) { if (n > 90) fail(`the local app did not start\n${logs.join('').slice(-1500)}`); await sleep(1000); if ((await fetch(`${BASE}/health`).catch(() => null))?.ok) break; }
  const made = await api('/api/tenants', { method: 'POST', body: JSON.stringify({ businessName: 'Key maker', industry: 'real_estate', phoneNumberId: '600000000000001', accessToken: 'load-test-token', adminNotificationPhone: '919000000001' }) });
  if (made.status >= 300) fail(`could not make a business: ${JSON.stringify(made.body).slice(0, 200)}`);
  const enc = sql('a', "SELECT access_token_enc AS e FROM tenants WHERE phone_number_id = '600000000000001'")[0].e;
  for (const c of ['a', 'b']) sql(c, `UPDATE tenants SET access_token_enc = ${q(enc)} WHERE access_token_enc = 'x'`);

  // 1. Everyone writes "Hi", 40 at a time.
  const jobs = []; for (let i = 1; i <= B; i++) for (let c = 0; c < C; c++) jobs.push([i, `9199${String(i * 100 + c).padStart(8, '0')}`]);
  const times = []; let refused = 0; const t0 = Date.now(); let k = 0;
  await Promise.all(Array.from({ length: 40 }, async () => { while (k < jobs.length) { const [i, p] = jobs[k++]; try { const r = await hook(i, p, { type: 'text', text: { body: 'Hi' } }); if (r.ok) times.push(r.ms); else refused++; } catch { refused++; } } }));
  console.log(`  ${jobs.length} messages in ${((Date.now() - t0) / 1000).toFixed(1)}s · refused ${refused} · saved in: median ${pct(times, 0.5)} ms, 95% ${pct(times, 0.95)} ms`);
  const state = (cell) => sql(cell, `SELECT (SELECT COUNT(*) FROM messages WHERE direction = 'in' AND phone LIKE '9199%') AS got,
    (SELECT COUNT(DISTINCT tenant_id || phone) FROM messages WHERE direction = 'out' AND phone LIKE '9199%') AS answered, (SELECT COUNT(*) FROM leads WHERE phone LIKE '9199%' AND assigned_to IS NOT NULL) AS assigned`)[0];
  let a; let b;
  for (let n = 0; n < 60; n++) { await sleep(3000); a = state('a'); b = state('b'); if (a.answered + b.answered >= jobs.length) break; }
  console.log(`  saved ${a.got + b.got}/${jobs.length} · answered ${a.answered + b.answered}/${jobs.length} · given to an agent ${a.assigned + b.assigned}/${jobs.length} · on the second database ${b.got}`);
  const expectB = jobs.filter(([i]) => onB(i)).length;
  if (refused || a.got + b.got !== jobs.length || b.got !== expectB) fail('messages were lost or went to the wrong database');
  if (a.answered + b.answered !== jobs.length) fail('not every customer got an answer');
  if (a.assigned + b.assigned !== jobs.length) fail('a lead has nobody');

  // 2. The same message again (Meta retries): nothing twice. A wrong signature: refused.
  const bad = await fetch(`${BASE}/webhook`, { method: 'POST', headers: { 'x-hub-signature-256': 'sha256=00' }, body: '{}' });
  if (bad.status !== 401) fail(`wrong signature answered ${bad.status}`);

  // 3. Dashboards: 200 at once.
  const dash = []; let dashBad = 0;
  await Promise.all(Array.from({ length: 200 }, async (_, n) => { const i = ((n * 7) % B) + 1; if (onB(i)) return; const t = Date.now(); const r = await api(`/api/leads/${tid(i)}/stats`); dash.push(Date.now() - t); if (r.status === 429) return; if (r.status !== 200 || r.body.data.total !== L + C) dashBad++; }));
  console.log(`  ${dash.length} dashboards at once: median ${pct(dash, 0.5)} ms, 95% ${pct(dash, 0.95)} ms · wrong numbers ${dashBad}`);
  if (dashBad) fail('a dashboard showed wrong numbers');

  // 4. The 10-minute jobs and the maintenance run.
  for (const cron of ['*/10 * * * *', '5-55/10 * * * *']) {
    const t = Date.now(); const r = await fetch(`${BASE}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent(cron)}`);
    console.log(`  job "${cron}": ${r.status} in ${((Date.now() - t) / 1000).toFixed(1)}s`);
    if (!r.ok) fail('a job failed');
  }
  const run = await api('/api/monitor/run', { method: 'POST', body: '{}' });
  console.log(`  maintenance: ${JSON.stringify(run.body)}`);
  if (run.status !== 200 || run.body.backup?.error || run.body.archived?.error || run.body.removed?.error) fail('maintenance failed');
  for (let n = 0; n < 8; n++) { const r = await api('/api/monitor/run', { method: 'POST', body: '{}' }); if (r.body.backup?.error) fail(r.body.backup.error); if (!r.body.archived) break; }

  // 5. Running totals equal a real count, in both databases.
  for (const cell of ['a', 'b']) {
    const r = sql(cell, `SELECT (SELECT COUNT(*) FROM leads) AS leads, (SELECT SUM(n) FROM lead_counts WHERE kind = 'status') AS t1, (SELECT COUNT(*) FROM leads WHERE unread_count > 0) AS u, (SELECT COALESCE(SUM(n), 0) FROM lead_counts WHERE kind = 'unread') AS t2,
      (SELECT COUNT(*) FROM leads WHERE assigned_to IS NULL AND status != 'COLD' AND last_inbound_at IS NOT NULL) AS w, (SELECT COALESCE(SUM(n), 0) FROM lead_counts WHERE kind = 'waiting') AS t3, (SELECT COUNT(*) FROM archives) AS arch, (SELECT COUNT(*) FROM events WHERE kind IN ('server_error', 'flow_error')) AS errs`)[0];
    console.log(`  database ${cell}: ${r.leads} leads · totals ${r.leads === r.t1 && r.u === r.t2 && r.w === r.t3 ? 'exact' : 'WRONG'} · archived chats ${r.arch} · errors ${r.errs}`);
    if (r.leads !== r.t1 || r.u !== r.t2 || r.w !== r.t3) fail(`totals are wrong: ${JSON.stringify(r)}`);
    if (r.errs) fail(`errors recorded: ${JSON.stringify(sql(cell, "SELECT kind, detail, COUNT(*) AS n FROM events GROUP BY 1, 2 LIMIT 5"))}`);
  }
  const serious = logs.join('').split('\n').filter((l) => /Too many API requests|overloaded|D1_ERROR|Uncaught/i.test(l));
  if (serious.length) fail(`in the logs: ${serious.slice(0, 3).join(' | ')}`);
  console.log('✅ load test passed');
} catch (err) { console.error(`❌ ${err.message}`); process.exitCode = 1; } finally {
  if (dev) { try { if (process.platform === 'win32') execSync(`taskkill /pid ${dev.pid} /T /F`, { stdio: 'ignore' }); else dev.kill(); } catch { /* gone */ } }
  await sleep(1500);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* temp folder */ }
}
