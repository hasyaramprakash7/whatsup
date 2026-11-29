// Fills the LOCAL database (npx wrangler dev) with a demo real-estate business, its projects and two agents, to try
// the bot and the dashboard on this computer. Nothing reaches WhatsApp. Run with `npm run dev` already running:
//   node scripts/seed-local.mjs
// The agents' sign-in keys are saved in worker/.dev.keys (never committed).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TENANT, ITEMS } from '../test/fixtures/realestate.js';

const LOCAL = process.env.LOCAL_URL || 'http://127.0.0.1:8787';
const vars = Object.fromEntries(fs.readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').split(/\r?\n/)
  .map((l) => l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${vars.ADMIN_API_KEY}` };
const call = async (method, path, body) => {
  const r = await fetch(LOCAL + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path}: ${d.error || r.status}`);
  return d;
};

const NAME = 'Demo Realty (local)';
const existing = (await call('GET', '/api/tenants')).data.find((t) => t.businessName === NAME);
const tenant = existing || (await call('POST', '/api/tenants', {
  businessName: NAME, industry: 'real_estate', phoneNumberId: '100000000000001',
  accessToken: 'local-no-whatsapp', adminNotificationPhone: '919000000000',
})).data;
// The demo flow (it has Telugu wording, like the live one; other languages are translated automatically on first use).
const { i18n, ...flow } = TENANT.flow;
await call('PATCH', `/api/tenants/${tenant._id}`, { flow: { ...flow, i18n }, ai: { ...TENANT.ai, enabled: true, languages: [] }, profile: { ...TENANT.profile, displayName: 'Demo Realty' } });

const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const sql = ITEMS.map((it, i) => `INSERT OR REPLACE INTO catalog_items (id, tenant_id, name, category, description, price, active, sort, layout, details) VALUES (${[it._id, tenant._id, it.name, it.category, it.description, it.price].map(q).join(', ')}, 1, ${i}, ${q(it.layout || 'real_estate')}, ${q(JSON.stringify(it.details || {}))});`).join('\n');
const file = new URL('../.local-seed.sql', import.meta.url);
fs.writeFileSync(file, sql);
execFileSync('npx', ['wrangler', 'd1', 'execute', 'whatsapp-agent', '--local', '--file', `"${fileURLToPath(file)}"`], { stdio: 'ignore', shell: true });
fs.unlinkSync(file);

// Two agents and an owner with personal keys, and "in turn" sharing so new leads alternate between the agents.
const team = await call('GET', `/api/team/${tenant._id}`);
const keys = [];
for (const [name, role] of [['Ravi (agent)', 'agent'], ['Priya (agent)', 'agent'], ['Owner (local)', 'owner']]) {
  if (team.members.some((m) => m.name === name && !m.revokedAt)) continue;
  const { key } = await call('POST', `/api/team/${tenant._id}`, { name, role });
  keys.push(`${name}: ${key}`);
}
await call('PUT', `/api/tenants/${tenant._id}/assignment`, { mode: 'turn', fallback: 'turn', rules: [] });
if (keys.length) fs.appendFileSync(new URL('../.dev.keys', import.meta.url), `${keys.join('\n')}\n`);

console.log(`Local demo ready: ${LOCAL}  (business "${NAME}", ${ITEMS.length} projects, 2 agents, leads shared in turn).`);
console.log('Sign in with ADMIN_API_KEY from worker/.dev.vars, or an agent key from worker/.dev.keys.');
console.log('Chat as a customer: node scripts/chat-local.mjs');
