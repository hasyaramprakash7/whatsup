// Sharing the work between the business's team: each lead belongs to at most one agent, who then sees only their
// own leads (inbox, leads, bookings, notifications). The owner assigns by hand, or new leads are shared out:
//   turn  — in turn: the available agent who got a lead longest ago
//   least — least busy: the available agent with the fewest open leads
//   rules — by what the customer said (language, or an answer in the flow, e.g. area "Kokapet" → Ravi);
//           a lead no rule matches is shared out by the fallback (turn / least) once the conversation is done,
//           or stays with the owners ("none").
import { rowToLead } from './db.js';
import { isLang } from './i18n/languages.js';

export const ASSIGN_MODES = ['off', 'turn', 'least', 'rules'];
export const FALLBACKS = ['turn', 'least', 'none'];
const OPEN = "'NEW', 'CONTACTED', 'ENGAGED', 'QUALIFIED'"; // every status but CONVERTED and COLD
const now = () => new Date().toISOString();

/** The business's sharing settings (always a complete object). */
export function assignSettings(tenant) {
  const t = tenant?.team || {};
  return {
    // Never chosen: every new lead is given to someone, in turn. "By hand only" is 'off', chosen on purpose.
    mode: ASSIGN_MODES.includes(t.mode) ? t.mode : 'turn',
    fallback: FALLBACKS.includes(t.fallback) ? t.fallback : 'turn',
    rules: Array.isArray(t.rules) ? t.rules : [],
  };
}

/** Checks settings from the dashboard. memberIds: the business's agents (a rule must point at one of them). */
export function validateAssign(input, memberIds = []) {
  const errors = [];
  const a = input && typeof input === 'object' ? input : {};
  const value = { mode: ASSIGN_MODES.includes(a.mode) ? a.mode : 'off', fallback: FALLBACKS.includes(a.fallback) ? a.fallback : 'turn', rules: [] };
  for (const r of Array.isArray(a.rules) ? a.rules.slice(0, 50) : []) {
    const kind = r?.kind === 'language' ? 'language' : 'field';
    const rule = { kind, memberId: String(r?.memberId || ''), value: String(r?.value || '').trim().slice(0, 80), field: kind === 'field' ? String(r?.field || '').trim().slice(0, 60) : undefined };
    if (!memberIds.includes(rule.memberId)) { errors.push('Each rule needs one of your agents.'); continue; }
    if (kind === 'language' && !isLang(rule.value)) { errors.push('A language rule needs a language.'); continue; }
    if (kind === 'field' && (!rule.field || !rule.value)) { errors.push('An answer rule needs a question and the answer to look for.'); continue; }
    value.rules.push(rule);
  }
  if (value.mode === 'rules' && !value.rules.length) errors.push('Add at least one rule, or choose another way to share leads.');
  return { value, errors };
}

/** Does a rule fit this lead? Answers match when they contain the rule's words (case and spaces ignored). */
export function ruleMatches(rule, lead) {
  if (rule.kind === 'language') return !!lead?.language && lead.language === rule.value;
  const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const answer = norm(lead?.data?.[rule.field]);
  return !!answer && answer.includes(norm(rule.value));
}

/**
 * Who can get new leads now: the available agents (not removed, not away). A business without agents shares its
 * leads between its owners instead, so every lead always has one person.
 */
async function availableAgents(env, tenantId) {
  const { results } = await env.DB.prepare(`SELECT m.id, m.name, m.role, m.last_assigned_at,
      (SELECT COALESCE(SUM(k.n), 0) FROM lead_counts k WHERE k.tenant_id = m.tenant_id AND k.kind = 'status' AND k.value IN (${OPEN}) AND k.who = m.id) AS open
    FROM team_members m WHERE m.tenant_id = ? AND m.revoked_at IS NULL AND m.available = 1 ORDER BY m.created_at`).bind(tenantId).all();
  const agents = results.filter((m) => m.role === 'agent');
  return agents.length ? agents : results.filter((m) => m.role === 'owner');
}
/** Customers who wrote to the business (imported contacts who never replied are not "leads coming in"). */
const WROTE = "last_inbound_at IS NOT NULL AND status != 'COLD'";

/** The next agent by "turn" (longest since their last lead) or "least" (fewest open leads). */
export function pickAgent(agents, how) {
  if (!agents.length) return null;
  const since = (a) => a.last_assigned_at || '';
  // ties (same moment) go to whoever has fewer open leads
  const sorted = [...agents].sort((a, b) => (how === 'least' ? (a.open - b.open) : 0) || since(a).localeCompare(since(b)) || (a.open - b.open));
  return sorted[0];
}

/**
 * Gives a lead to a member (or null = back to the owners). onlyIfFree: only when nobody has it yet (two messages
 * at once never give one lead to two people). Returns the updated lead, or null when nothing changed.
 */
export async function setAssignee(env, tenantId, phone, memberId, { onlyIfFree = false } = {}) {
  const at = now();
  const row = await env.DB.prepare(`UPDATE leads SET assigned_to = ?, assigned_at = ?, updated_at = ? WHERE tenant_id = ? AND phone = ?${onlyIfFree ? ' AND assigned_to IS NULL' : ''} RETURNING *`)
    .bind(memberId || null, memberId ? at : null, at, tenantId, phone).first();
  if (row && memberId) await env.DB.prepare('UPDATE team_members SET last_assigned_at = ? WHERE id = ?').bind(at, memberId).run();
  return rowToLead(row);
}

/**
 * Shares out a lead nobody has yet, by the business's settings. stage: 'new' (first message), 'update' (an answer or
 * the language changed), 'final' (conversation done / handed to the team). Returns the lead (assigned or not).
 */
export async function autoAssign(env, tenant, lead, stage = 'new') {
  if (!lead || lead.assignedTo) return lead;
  const s = assignSettings(tenant);
  if (s.mode === 'off') return lead;
  const agents = await availableAgents(env, tenant._id);
  if (!agents.length) return lead;
  let who = null;
  if (s.mode === 'rules') {
    for (const r of s.rules) { if (ruleMatches(r, lead)) { who = agents.find((a) => a.id === r.memberId); if (who) break; } }
    if (!who && stage === 'final' && s.fallback !== 'none') who = pickAgent(agents, s.fallback);
  } else {
    who = pickAgent(agents, s.mode);
  }
  if (!who) return lead;
  return (await setAssignee(env, tenant._id, lead.phone, who.id, { onlyIfFree: true })) || lead;
}

/**
 * Shares out leads nobody has (the "Share out now" button, or the leads of someone who was removed).
 * how: 'turn' | 'least'. Returns how many were given out.
 */
export async function shareUnassigned(env, tenant, how = 'turn', { limit = 500, phones = null, quietFor = 0 } = {}) {
  const agents = await availableAgents(env, tenant._id);
  if (!agents.length) return 0;
  const before = new Date(Date.now() - quietFor).toISOString();
  const { results } = phones
    ? await env.DB.prepare(`SELECT phone FROM leads WHERE tenant_id = ? AND assigned_to IS NULL AND phone IN (${phones.map(() => '?').join(',')})`).bind(tenant._id, ...phones).all()
    : await env.DB.prepare(`SELECT phone FROM leads WHERE tenant_id = ? AND assigned_to IS NULL AND ${WROTE} AND last_inbound_at <= ? ORDER BY last_message_at DESC LIMIT ?`).bind(tenant._id, before, limit).all();
  let n = 0;
  for (const { phone } of results) {
    const who = pickAgent(agents, how);
    const lead = await setAssignee(env, tenant._id, phone, who.id, { onlyIfFree: true });
    if (!lead) continue;
    n++; who.open++; who.last_assigned_at = lead.assignedAt;
  }
  return n;
}

/**
 * Every 10 minutes (cron): any customer who wrote and still has nobody is given to someone, for every business that
 * shares leads — older chats from before sharing was on, or messages that came while nobody was available.
 * With rules, a chat is left 30 minutes for a rule to fit first. Returns how many were given out.
 */
export async function shareEverywhere(env, { perBusiness = 200, perRun = 200, businesses = 100 } = {}) {
  // Only businesses with someone waiting, and a fair share of them per run: one run may make at most 1,000 queries.
  const { results } = await env.DB.prepare(`SELECT t.id, t.team FROM tenants t WHERE t.is_active = 1
    AND t.id IN (SELECT tenant_id FROM lead_counts WHERE kind = 'waiting' AND n > 0) ORDER BY random() LIMIT ?`).bind(businesses).all();
  let n = 0;
  for (const r of results) {
    if (n >= perRun) break; // the rest in 10 minutes
    let team = {}; try { team = JSON.parse(r.team || '{}') || {}; } catch { /* default */ }
    const s = assignSettings({ team });
    const how = s.mode === 'off' ? null : s.mode === 'rules' ? (s.fallback === 'none' ? null : s.fallback) : s.mode;
    if (!how) continue;
    const k = await shareUnassigned(env, { _id: r.id }, how, { limit: Math.min(perBusiness, perRun - n), quietFor: s.mode === 'rules' ? 30 * 60000 : 0 });
    // Open dashboards (owners' and agents') reload their lists.
    if (k && env.HUB) await env.HUB.get(env.HUB.idFromName(r.id)).publish('leads:assigned', { count: k }, null).catch(() => {});
    n += k;
  }
  if (n) console.log(`[Assign] ${n} waiting lead(s) given out`);
  return n;
}

/** When someone is removed: their open leads go back to the owners, then (if sharing is on) to the other agents. */
export async function releaseMember(env, tenant, memberId) {
  const { results } = await env.DB.prepare('UPDATE leads SET assigned_to = NULL, assigned_at = NULL WHERE tenant_id = ? AND assigned_to = ? RETURNING phone, status')
    .bind(tenant._id, memberId).all();
  const s = assignSettings(tenant);
  const how = s.mode === 'least' ? 'least' : s.mode === 'turn' ? 'turn' : s.mode === 'rules' && s.fallback !== 'none' ? s.fallback : null;
  const open = results.filter((r) => !['CONVERTED', 'COLD'].includes(r.status)).map((r) => r.phone);
  const shared = how && open.length ? await shareUnassigned(env, tenant, how, { phones: open.slice(0, 500) }) : 0;
  return { released: results.length, shared };
}

/** Per agent: open leads, waiting chats, bookings today (the owner's "who has how much work" view). */
export async function workload(env, tenantId) {
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  const { results } = await env.DB.prepare(`SELECT who AS id,
      SUM(CASE WHEN kind = 'status' AND value IN (${OPEN}) THEN n ELSE 0 END) AS open,
      SUM(CASE WHEN kind = 'reply' THEN n ELSE 0 END) AS waiting,
      SUM(CASE WHEN kind = 'status' AND value = 'CONVERTED' THEN n ELSE 0 END) AS won,
      SUM(CASE WHEN kind = 'status' THEN n ELSE 0 END) AS total
    FROM lead_counts WHERE tenant_id = ? AND kind IN ('status', 'reply') AND who != '' GROUP BY who`).bind(tenantId).all();
  return Object.fromEntries(results.map((r) => [r.id, { open: r.open || 0, waiting: r.waiting || 0, won: r.won || 0, total: r.total || 0 }]));
}

/** May this signed-in person see this lead? Owners and admins: every lead; agents: only their own. */
export const canSee = (auth, lead) => !lead || auth?.memberRole !== 'agent' || lead.assignedTo === auth.memberId;
/** The lead filter for list queries: an agent's own id, else null (everyone's). */
export const onlyFor = (auth) => (auth?.memberRole === 'agent' && auth.role === 'tenant' ? auth.memberId : null);
