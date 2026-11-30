// Old chats leave the fast database for cheap private storage (R2) and stay readable in the Inbox.
// One object per chat per run: archive/<business>/<phone>/<first message>.json.gz; the `archives` table lists them.
import { gzip, gunzip } from './backup.js';

const mediaOf = (meta) => { try { return JSON.parse(meta || 'null')?.media || null; } catch { return null; } };

/** Moves messages older than `days` out of the database, at most `chats` chats a run. Returns how many messages. */
export async function archiveOld(env, days = 90, { chats = 100, now = Date.now() } = {}) {
  if (!env.PRIVATE_MEDIA || !(days > 0)) return 0;
  const cutoff = new Date(now - days * 864e5).toISOString();
  const { results: due } = await env.DB.prepare(`SELECT DISTINCT tenant_id, phone FROM
    (SELECT tenant_id, phone FROM messages WHERE created_at < ? ORDER BY created_at LIMIT 1000) LIMIT ?`).bind(cutoff, chats).all();
  let moved = 0;
  for (const { tenant_id: tid, phone } of due) {
    const { results: rows } = await env.DB.prepare('SELECT * FROM messages WHERE tenant_id = ? AND phone = ? AND created_at < ? ORDER BY created_at, id LIMIT 300').bind(tid, phone, cutoff).all();
    if (!rows.length) continue;
    // Named after its first message: if this run stops half-way, the next one writes the same object again.
    const key = `archive/${tid}/${phone}/${rows[0].created_at.replace(/[:.]/g, '-')}_${rows[0].id}.json.gz`;
    await env.PRIVATE_MEDIA.put(key, await gzip(JSON.stringify(rows)));
    const media = rows.map((r) => mediaOf(r.meta)).filter(Boolean);
    // Saved first, then removed from the database: both or neither. Only for a customer who still exists
    // (they may ask to be deleted while this runs).
    const still = 'EXISTS (SELECT 1 FROM leads WHERE tenant_id = ?1 AND phone = ?2)';
    const ids = JSON.stringify(rows.map((r) => r.id));
    const res = await env.DB.batch([
      env.DB.prepare(`INSERT INTO archives (tenant_id, phone, key, first_at, last_at, n, media) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${still}
        ON CONFLICT (key) DO UPDATE SET last_at = excluded.last_at, n = excluded.n, media = excluded.media`)
        .bind(tid, phone, key, rows[0].created_at, rows.at(-1).created_at, rows.length, media.length ? JSON.stringify(media) : null),
      env.DB.prepare(`DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?3)) AND tenant_id = ?1 AND phone = ?2 AND ${still}`).bind(tid, phone, ids),
      env.DB.prepare('SELECT 1 AS ok FROM archives WHERE key = ?').bind(key),
    ]);
    if (!res[2].results.length) {
      // Messages without a lead (left from a deleted customer): not kept anywhere.
      await env.PRIVATE_MEDIA.delete(key);
      await env.DB.prepare(`DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM leads WHERE tenant_id = ? AND phone = ?)`).bind(ids, tid, phone).run();
      for (const f of media) await env.PRIVATE_MEDIA.delete(`inbound/${tid}/${f}`);
      continue;
    }
    moved += rows.length;
  }
  if (moved) console.log(`[Archive] ${moved} message(s) moved to storage`);
  return moved;
}

/** A chat's archived messages before `before`, newest first (raw rows). */
export async function archivedMessages(env, tenantId, phone, before, limit) {
  if (!env.PRIVATE_MEDIA) return [];
  const { results } = await env.DB.prepare('SELECT key FROM archives WHERE tenant_id = ? AND phone = ? AND first_at < ? ORDER BY last_at DESC LIMIT 20').bind(tenantId, phone, before).all();
  const out = [];
  for (const { key } of results) {
    const obj = await env.PRIVATE_MEDIA.get(key);
    if (!obj) continue;
    const rows = JSON.parse(await gunzip(await obj.arrayBuffer())).filter((r) => r.created_at < before);
    out.push(...rows.reverse());
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit);
}

/** Deletes archived chats: one customer's (phone), or everything whose newest message is older than `cutoff`. */
export async function dropArchives(env, { tenantId = null, phone = null, cutoff = null, limit = 100 }) {
  const { results } = cutoff
    ? await env.DB.prepare('SELECT * FROM archives WHERE last_at < ? ORDER BY last_at LIMIT ?').bind(cutoff, limit).all()
    : await env.DB.prepare('SELECT * FROM archives WHERE tenant_id = ? AND phone = ?').bind(tenantId, phone).all();
  let messages = 0; let files = 0;
  for (const a of results) {
    for (const f of JSON.parse(a.media || '[]')) { await env.PRIVATE_MEDIA?.delete(`inbound/${a.tenant_id}/${f}`); await env.MEDIA?.delete(`inbound/${a.tenant_id}/${f}`).catch(() => {}); files++; }
    await env.PRIVATE_MEDIA?.delete(a.key);
    await env.DB.prepare('DELETE FROM archives WHERE key = ?').bind(a.key).run();
    messages += a.n;
  }
  return { messages, files };
}
