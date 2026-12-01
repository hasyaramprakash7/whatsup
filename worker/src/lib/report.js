// The delivery report: every broadcast message with its times, why one was not delivered, and what happens next.
// Counted from the messages themselves (src/lib/campaigns.js only keeps each person's newest state).
import { offsetMs, siteDay, siteClock } from './campaigns.js';

const DAY = 864e5;

/**
 * WhatsApp's error codes in plain words.
 * group: what the report filters by. again: may this person be put in a new campaign?
 */
const REASONS = {
  held: { codes: [131049], label: 'Held by WhatsApp', why: 'WhatsApp limits how many marketing messages each person gets from all businesses, and held this one back.', todo: 'Tried once more by itself after about 24 hours. If it is held again, wait a week before a new campaign.', again: true },
  unreachable: { codes: [131026], label: 'Cannot be reached', why: 'The number is not on WhatsApp, or cannot get this message (old app, terms not accepted).', todo: 'Call them or check the number. It is left out of new campaigns.', again: false },
  experiment: { codes: [130472], label: 'In a WhatsApp test group', why: 'Meta does not deliver marketing messages to this person while its test runs.', todo: 'Call them, or try a later campaign. If they write to you, you can answer.', again: true },
  stopped: { codes: [131050], label: 'Stopped promotions', why: 'The customer turned off your marketing messages.', todo: 'Do not send promotions. They are left out of new campaigns.', again: false },
  account: { codes: [131048, 368, 131031], label: 'Number restricted', why: 'WhatsApp was limiting your number (too many messages, or reports).', todo: 'The campaign pauses. Wait a day, then tap Resume: these people are tried again.', again: true },
  payment: { codes: [131042], label: 'Payment problem', why: 'WhatsApp refused it because of a billing problem.', todo: 'Add funds in Meta Business, then tap Resume: these people are tried again.', again: true },
  template: { codes: [132000, 132001, 132005, 132007, 132012, 132015, 132016, 132068, 132069], label: 'Template problem', why: 'The template was not approved, paused, or its blanks did not fit.', todo: 'Fix it in WhatsApp Manager, then tap Resume.', again: true },
  speed: { codes: [130429, 131056], label: 'Too fast', why: 'Too many messages in a short time.', todo: 'Tried again by itself a few seconds later.', again: true },
};
const OTHER = { group: 'other', label: 'Other problem', why: 'WhatsApp could not deliver it.', todo: 'See the exact message from WhatsApp in the details.', again: true };
const BY_CODE = new Map(Object.entries(REASONS).flatMap(([group, r]) => r.codes.map((c) => [c, { group, ...r }])));
export const errorCode = (error) => { const m = /^\s*(\d{3,6})\b/.exec(String(error || '')); return m ? Number(m[1]) : null; };
/** { group, label, why, todo, again } for a stored error ("131049: …"). */
export function explain(error) {
  const { codes, ...r } = BY_CODE.get(errorCode(error)) || OTHER;
  return r;
}
export const REASON_GROUPS = [...Object.keys(REASONS), 'other'];

// ---------- filters ----------
export const STATUSES = ['all', 'delivered', 'read', 'replied', 'sent', 'failed'];
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
/** Checks the query. Returns { value } or { error }. Days are site days; at most 92 of them. */
export function cleanFilter(q, { now = Date.now(), offset = '+05:30' } = {}) {
  const today = siteDay(now, offset);
  const to = q.to || today; const from = q.from || to;
  if (!isDay(from) || !isDay(to)) return { error: 'Choose the days.' };
  if (from > to) return { error: 'The first day must be before the last.' };
  if (Date.parse(to) - Date.parse(from) > 92 * DAY) return { error: 'At most three months at a time.' };
  const status = q.status || 'all'; const reason = q.reason || '';
  if (!STATUSES.includes(status)) return { error: 'Unknown status.' };
  if (reason && !REASON_GROUPS.includes(reason)) return { error: 'Unknown reason.' };
  if (q.phone && !/^\d{6,15}$/.test(q.phone)) return { error: 'Invalid phone.' };
  return { value: { from, to, status, reason, campaign: String(q.campaign || '').slice(0, 60), search: String(q.q || '').trim().slice(0, 60), phone: q.phone || '', page: Math.max(1, parseInt(q.page, 10) || 1) } };
}

const codeLike = (codes) => codes.map((c) => `m.error LIKE '${c}:%' OR m.error = '${c}'`).join(' OR ');
const reasonSql = (group) => (group === 'other' ? `NOT COALESCE(${codeLike([...BY_CODE.keys()])}, 0)` : `(${codeLike(REASONS[group].codes)})`);
const bytes = (s) => new TextEncoder().encode(s).length;
/** "%text%" with the text taken literally. The database takes patterns of up to 50 bytes: a longer search is shortened. */
const like = (text) => { let s = text; const p = () => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; while (bytes(p()) > 50) s = [...s].slice(0, -1).join(''); return p(); };
const JOINS = `FROM messages m
  LEFT JOIN campaign_recipients r ON r.tenant_id = m.tenant_id AND r.wa_message_id = m.wa_message_id
  LEFT JOIN leads l ON l.tenant_id = m.tenant_id AND l.phone = m.phone`;
/** base: the days, campaign and search. full: also the chosen status and reason. */
function where(tenantId, f, offset) {
  const off = offsetMs(offset); const iso = (d, plus = 0) => new Date(Date.parse(`${d}T00:00:00Z`) + plus - off).toISOString();
  const w = ["m.tenant_id = ? AND m.sent_by = 'broadcast' AND m.created_at >= ? AND m.created_at < ?"]; const v = [tenantId, iso(f.from), iso(f.to, DAY)];
  if (f.campaign) { w.push('m.campaign_id = ?'); v.push(f.campaign); }
  if (f.phone) { w.push('m.phone = ?'); v.push(f.phone); }
  if (f.search) {
    const digits = f.search.replace(/\D/g, '').slice(0, 15);
    w.push(`(l.name LIKE ? ESCAPE '\\'${digits.length >= 3 ? ' OR m.phone LIKE ?' : ''})`); v.push(like(f.search)); if (digits.length >= 3) v.push(`%${digits}%`);
  }
  const base = { sql: w.join(' AND '), vals: [...v] };
  if (f.status === 'delivered') w.push("m.status IN ('delivered', 'read')");
  if (f.status === 'read') w.push("m.status = 'read'");
  if (f.status === 'sent') w.push("m.status = 'sent'");
  if (f.status === 'failed') w.push("m.status = 'failed'");
  if (f.status === 'replied') w.push('r.replied_at IS NOT NULL');
  if (f.reason) w.push(`m.status = 'failed' AND ${reasonSql(f.reason)}`);
  return { base, full: { sql: w.join(' AND '), vals: v } };
}

/** Totals, reasons and the hours for the chosen days. */
export async function reportSummary(env, tenantId, f, offset) {
  const { base } = where(tenantId, f, offset); const off = offsetMs(offset) / 60000; const shift = `${off >= 0 ? '+' : '-'}${Math.abs(off)} minutes`;
  const [t, errs, hours] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS sent, COUNT(DISTINCT m.phone) AS people, SUM(m.status IN ('delivered', 'read')) AS delivered, SUM(m.status = 'read') AS seen, SUM(m.status = 'failed') AS failed,
      SUM(m.status = 'sent') AS pending, SUM(r.replied_at IS NOT NULL) AS replied, COUNT(DISTINCT CASE WHEN m.status IN ('delivered', 'read') THEN m.phone END) AS reached ${JOINS} WHERE ${base.sql}`).bind(...base.vals).first(),
    env.DB.prepare(`SELECT substr(m.error, 1, instr(m.error || ':', ':') - 1) AS code, COUNT(*) AS n ${JOINS} WHERE ${base.sql} AND m.status = 'failed' GROUP BY 1`).bind(...base.vals).all(),
    env.DB.prepare(`SELECT CAST(strftime('%H', m.created_at, ?) AS INTEGER) AS hour, COUNT(*) AS sent, SUM(m.status IN ('delivered', 'read')) AS delivered, SUM(m.status = 'failed') AS failed ${JOINS} WHERE ${base.sql} GROUP BY 1 ORDER BY 1`).bind(shift, ...base.vals).all(),
  ]);
  const groups = new Map();
  for (const e of errs.results) { const x = explain(e.code); const g = groups.get(x.group) || { ...x, n: 0 }; g.n += e.n; groups.set(x.group, g); }
  return {
    totals: { sent: t.sent || 0, people: t.people || 0, reached: t.reached || 0, delivered: t.delivered || 0, read: t.seen || 0, replied: t.replied || 0, failed: t.failed || 0, pending: t.pending || 0 },
    reasons: [...groups.values()].sort((a, b) => b.n - a.n), hours: hours.results,
  };
}

/** What happens with this message's person now: { kind, text, at }. */
function nextStep(x, why) {
  if (x.status !== 'failed') return null;
  if (x.p_status === 'waiting') {
    if (['done', 'cancelled'].includes(x.c_status)) return { kind: 'stopped', text: 'Not tried again: the campaign ended' };
    if (x.c_status === 'paused') return { kind: 'paused', text: 'Tried again when you resume the campaign' };
    return { kind: 'retry', text: 'Will be tried again', at: x.p_next };
  }
  if (x.p_wa && x.p_wa !== x.wa_message_id && x.p_sent > x.created_at) {
    if (['delivered', 'read'].includes(x.p_status)) return { kind: 'later', text: 'Delivered on a later try', at: x.p_sent };
    if (x.p_status === 'sent') return { kind: 'later', text: 'Sent again, waiting for WhatsApp', at: x.p_sent };
    return { kind: 'stopped', text: 'Tried again, not delivered. Finished', at: x.p_sent };
  }
  return { kind: 'stopped', text: why.again ? 'Finished: not tried again by itself' : 'Finished' };
}

const ROWS = `SELECT m.id, m.phone, m.status, m.error, m.text, m.wa_message_id, m.created_at, m.delivered_at, m.read_at, m.failed_at, m.campaign_id, l.name AS lead_name, l.status AS lead_status, l.reach_status, l.capped_until,
  r.replied_at, p.name AS p_name, p.status AS p_status, p.next_at AS p_next, p.wa_message_id AS p_wa, p.sent_at AS p_sent, c.name AS c_name, c.status AS c_status
  ${JOINS}
  LEFT JOIN campaign_recipients p ON p.campaign_id = m.campaign_id AND p.phone = m.phone
  LEFT JOIN campaigns c ON c.id = m.campaign_id`;

export async function reportRows(env, tenantId, f, offset, { limit = 50, skip = null } = {}) {
  const { full } = where(tenantId, f, offset);
  const { results } = await env.DB.prepare(`${ROWS} WHERE ${full.sql} ORDER BY m.created_at DESC, m.id LIMIT ? OFFSET ?`).bind(...full.vals, limit, skip ?? (f.page - 1) * limit).all();
  return results.map((x) => {
    const why = x.status === 'failed' ? explain(x.error) : null;
    const next = nextStep(x, why || OTHER);
    const gone = x.lead_status === 'COLD' || x.reach_status === 'invalid';
    return {
      id: x.id, phone: x.phone, name: x.lead_name || x.p_name || '', campaignId: x.campaign_id, campaign: x.c_name || null, text: x.text, status: x.status,
      sentAt: x.created_at, deliveredAt: x.delivered_at, readAt: x.read_at, repliedAt: x.replied_at, failedAt: x.failed_at,
      code: x.status === 'failed' ? errorCode(x.error) : null, error: x.status === 'failed' ? x.error : null, why, next,
      // May be put in a new campaign: not delivered, nothing on its way, and not someone WhatsApp or the customer ruled out.
      again: x.status === 'failed' && why.again && !gone && next.kind === 'stopped' && !(x.capped_until && Date.parse(x.capped_until) > Date.now()),
    };
  });
}
export async function reportCount(env, tenantId, f, offset) {
  const { full } = where(tenantId, f, offset);
  return (await env.DB.prepare(`SELECT COUNT(*) AS n ${JOINS} WHERE ${full.sql}`).bind(...full.vals).first())?.n || 0;
}

// ---------- people without a message: still waiting, or left out ----------
/** kind "waiting": will be messaged (running, scheduled and paused campaigns). kind "skipped": never messaged, and why. */
export async function reportPeople(env, tenantId, kind, { campaign = '', search = '', page = 1, limit = 50, skip = null } = {}) {
  const w = ['r.tenant_id = ?']; const v = [tenantId];
  if (kind === 'waiting') w.push("r.status = 'waiting' AND c.status IN ('sending', 'scheduled', 'waiting_limit', 'waiting_hours', 'paused')");
  else w.push("((r.status IN ('skipped', 'invalid', 'failed', 'capped', 'cancelled') AND r.wa_message_id IS NULL) OR (r.status = 'waiting' AND c.status IN ('done', 'cancelled')))");
  if (campaign) { w.push('r.campaign_id = ?'); v.push(campaign); }
  if (search) { const d = search.replace(/\D/g, '').slice(0, 15); w.push(`(r.name LIKE ? ESCAPE '\\'${d.length >= 3 ? ' OR r.phone LIKE ?' : ''})`); v.push(like(search)); if (d.length >= 3) v.push(`%${d}%`); }
  const from = `FROM campaigns c CROSS JOIN campaign_recipients r ON r.campaign_id = c.id WHERE c.tenant_id = ? AND ${w.join(' AND ')}`;
  const [rows, n] = await Promise.all([
    env.DB.prepare(`SELECT r.phone, r.name, r.status, r.error, r.next_at, r.attempts, c.id AS campaign_id, c.name AS campaign, c.status AS c_status, c.start_at,
      (SELECT l.status = 'COLD' OR COALESCE(l.reach_status, '') = 'invalid' OR COALESCE(l.capped_until, '') > ? FROM leads l WHERE l.tenant_id = r.tenant_id AND l.phone = r.phone) AS gone
      ${from} ORDER BY c.created_at DESC, r.next_at, r.rowid LIMIT ? OFFSET ?`).bind(new Date().toISOString(), tenantId, ...v, limit, skip ?? (page - 1) * limit).all(),
    env.DB.prepare(`SELECT COUNT(*) AS n ${from}`).bind(tenantId, ...v).first(),
  ]);
  return { total: n?.n || 0, data: rows.results.map((x) => {
    const why = x.error && errorCode(x.error) ? explain(x.error) : null;
    return { phone: x.phone, name: x.name, status: x.status, campaignId: x.campaign_id, campaign: x.campaign, campaignStatus: x.c_status, startAt: x.start_at, nextAt: x.next_at, attempts: x.attempts, error: x.error, why,
      again: kind === 'skipped' && !x.gone && x.status !== 'skipped' && (why ? why.again : x.status !== 'invalid') };
  }) };
}

// ---------- CSV ----------
/** A spreadsheet never runs a cell as a formula. */
export const csvCell = (x) => { let s = String(x ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
const LABEL = { sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Not delivered' };
export async function reportCsv(env, tenantId, f, offset, max = 20000) {
  const when = (t) => (t ? `${siteDay(Date.parse(t), offset)} ${siteClock(Date.parse(t), offset)}` : '');
  const out = [['Name', 'Phone', 'Campaign', 'Status', 'Sent', 'Delivered', 'Read', 'Replied', 'Not delivered at', 'Reason', 'WhatsApp code', 'What happens next', 'Next try'].map(csvCell).join(',')];
  for (let skip = 0; skip < max; skip += 1000) {
    const rows = await reportRows(env, tenantId, f, offset, { limit: 1000, skip });
    for (const r of rows) out.push([r.name, r.phone, r.campaign, LABEL[r.status] || r.status, when(r.sentAt), when(r.deliveredAt), when(r.readAt), when(r.repliedAt), when(r.failedAt), r.why?.label, r.code, r.next?.text, r.next?.kind === 'retry' ? when(r.next.at) : ''].map(csvCell).join(','));
    if (rows.length < 1000) break;
  }
  return out.join('\r\n');
}
