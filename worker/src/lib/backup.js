// Daily copy of the whole database into private storage (R2), separate from Cloudflare's own point-in-time restore.
// It runs in small steps (a few pages every 10 minutes), so it works the same for a small or a very large database.
//   backups/<day>/<table>-0001.ndjson.gz …  one JSON row per line
//   backups/<day>/manifest.json             written last: a backup without a manifest is not finished
// Putting it back: node scripts/restore-backup.mjs (see SCALING.md).
const KEEP_DAYS = 14;
const START_HOUR = 2;         // local time: the quiet hours
const PAGE_ROWS = 1000;
const SKIP = new Set(['lead_counts', 'campaign_counts', 'job_state', 'd1_migrations']); // rebuilt by the database, or not data

const getState = async (env, key) => { const r = await env.DB.prepare('SELECT value FROM job_state WHERE key = ?').bind(key).first(); try { return r ? JSON.parse(r.value) : null; } catch { return null; } };
const setState = (env, key, value) => env.DB.prepare('INSERT INTO job_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, JSON.stringify(value)).run();

export const gzip = async (text) => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
export const gunzip = async (bytes) => new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();

/** The last finished backup: { day, at, rows } or null. */
export const lastBackup = (env) => getState(env, 'backup_done');

/** One step of today's backup (at most `pages` pages). Returns { done, day, rows } or null when there is nothing to do yet. */
export async function runBackup(env, { now = Date.now(), pages = 120, force = false } = {}) {
  if (!env.PRIVATE_MEDIA) return null;
  const [, sign, h, m] = /^([+-])(\d{2}):(\d{2})$/.exec(env.SITE_UTC_OFFSET || '+05:30') || [, '+', '05', '30'];
  const local = new Date(now + (sign === '-' ? -1 : 1) * (Number(h) * 60 + Number(m)) * 60000);
  const day = local.toISOString().slice(0, 10);
  let st = await getState(env, 'backup');
  if (st?.day !== day || (force && st.done)) {
    if (!force && local.getUTCHours() < START_HOUR) return null;
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf%' ESCAPE '\\' ORDER BY name").all();
    st = { day, tables: results.map((r) => r.name).filter((n) => /^[a-z0-9_]+$/i.test(n) && !SKIP.has(n)), i: 0, after: 0, part: 0, rows: {}, parts: {}, done: false };
  }
  if (st.done) return null;

  for (let p = 0; p < pages && st.i < st.tables.length; p++) {
    const t = st.tables[st.i];
    const { results } = await env.DB.prepare(`SELECT rowid AS __rowid, * FROM "${t}" WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS}`).bind(st.after).all();
    if (results.length) {
      const name = `${t}-${String(++st.part).padStart(5, '0')}.ndjson.gz`;
      await env.PRIVATE_MEDIA.put(`backups/${day}/${name}`, await gzip(results.map(({ __rowid, ...r }) => JSON.stringify(r)).join('\n')));
      st.rows[t] = (st.rows[t] || 0) + results.length; st.parts[t] = st.part;
      st.after = results.at(-1).__rowid;
    }
    if (results.length < PAGE_ROWS) { st.rows[t] ||= 0; st.i++; st.after = 0; st.part = 0; }
  }
  const rows = Object.values(st.rows).reduce((a, n) => a + n, 0);
  if (st.i < st.tables.length) { await setState(env, 'backup', st); return { done: false, day, rows }; }

  await env.PRIVATE_MEDIA.put(`backups/${day}/manifest.json`, JSON.stringify({ day, at: new Date(now).toISOString(), rows: st.rows, parts: st.parts }));
  await setState(env, 'backup', { ...st, done: true });
  await setState(env, 'backup_done', { day, at: new Date(now).toISOString(), rows });
  await dropOldBackups(env, now);
  console.log(`[Backup] ${day}: ${rows} rows saved`);
  return { done: true, day, rows };
}

async function dropOldBackups(env, now) {
  const oldest = new Date(now - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  for (let n = 0; n < 5; n++) { // the oldest names come first
    const list = await env.PRIVATE_MEDIA.list({ prefix: 'backups/', limit: 500 });
    const old = list.objects.map((o) => o.key).filter((k) => /^backups\/\d{4}-\d{2}-\d{2}\//.test(k) && k.slice(8, 18) < oldest);
    if (!old.length) return;
    await env.PRIVATE_MEDIA.delete(old);
  }
}
