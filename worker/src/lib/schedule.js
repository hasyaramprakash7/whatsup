// Schedule: bookings (the time a customer picked) and follow-up reminders (set by the team) on one calendar.
// Agents see only their own leads; owners see everyone's (or one person's with the filter).
import { rowToLead } from './db.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
export const validAt = (s) => typeof s === 'string' && ISO.test(s) && !Number.isNaN(Date.parse(s));

/** Everything on the calendar between from and to (ISO): [{ kind: 'booking'|'reminder', at, lead }]. */
export async function scheduleBetween(env, tenantId, from, to, { only = null, person = '' } = {}) {
  const who = only || (person && person !== 'none' ? person : null);
  const mine = who ? ' AND assigned_to = ?' : person === 'none' ? ' AND assigned_to IS NULL' : '';
  const m = who ? [who] : [];
  const [b, r] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM leads WHERE tenant_id = ?${mine} AND booked_at >= ? AND booked_at < ? ORDER BY booked_at LIMIT 2000`).bind(tenantId, ...m, from, to),
    env.DB.prepare(`SELECT * FROM leads WHERE tenant_id = ?${mine} AND follow_up_at >= ? AND follow_up_at < ? ORDER BY follow_up_at LIMIT 2000`).bind(tenantId, ...m, from, to),
  ]);
  const items = [
    ...b.results.map((row) => ({ kind: 'booking', at: row.booked_at, lead: rowToLead(row) })),
    ...r.results.map((row) => ({ kind: 'reminder', at: row.follow_up_at, note: row.follow_up_note || '', lead: rowToLead(row) })),
  ];
  return items.sort((x, y) => x.at.localeCompare(y.at));
}

/** Sets (at) or clears (at = null) a lead's follow-up. Returns the updated lead or null. */
export async function setFollowUp(env, tenantId, phone, at, note = '') {
  const row = await env.DB.prepare('UPDATE leads SET follow_up_at = ?, follow_up_note = ?, follow_up_alerted_at = NULL, updated_at = ? WHERE tenant_id = ? AND phone = ? RETURNING *')
    .bind(at || null, at ? String(note || '').trim().slice(0, 300) || null : null, new Date().toISOString(), tenantId, phone).first();
  return rowToLead(row);
}

/** Reminders that are due now (cron): marked as sent and returned, so each reminder goes out once. At most 100 a run. */
export async function dueReminders(env, now = new Date()) {
  const { results } = await env.DB.prepare(`UPDATE leads SET follow_up_alerted_at = ? WHERE id IN (SELECT id FROM leads WHERE follow_up_at IS NOT NULL AND follow_up_at <= ?
      AND follow_up_alerted_at IS NULL AND follow_up_at >= ? ORDER BY follow_up_at LIMIT 100) RETURNING *`)
    .bind(now.toISOString(), now.toISOString(), new Date(now.getTime() - 864e5).toISOString()).all();
  return results.map(rowToLead);
}
