// Turns one daily backup (private storage) into a SQL file that fills an EMPTY database.
//   node scripts/restore-backup.mjs 2026-12-01                        from live storage (whatsapp-agent-private)
//   node scripts/restore-backup.mjs 2026-12-01 --bucket <name>        from another bucket
//   node scripts/restore-backup.mjs 2026-12-01 --dir <folder>         from files already on this computer
// It only writes backups/restore-<day>.sql; it changes nothing online. Then:
//   npx wrangler d1 create whatsapp-agent-restored
//   npx wrangler d1 migrations apply … --remote      (its empty tables)
//   npx wrangler d1 execute whatsapp-agent-restored --remote --file backups/restore-<day>.sql
// For "undo the last hours", Cloudflare's own point-in-time restore is quicker: npx wrangler d1 time-travel --help
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FIRST = ['tenants', 'team_members', 'leads', 'campaigns']; // others point at these
const q = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? '1' : '0') : `'${String(v).replace(/'/g, "''")}'`);

/** read(name) → the bytes of backups/<day>/<name>. Returns { sql, rows }. */
export function restoreSql(manifest, read) {
  const tables = Object.keys(manifest.rows).sort((a, b) => (FIRST.indexOf(a) + 1 || 99) - (FIRST.indexOf(b) + 1 || 99) || a.localeCompare(b));
  const out = ['PRAGMA defer_foreign_keys = true;']; let rows = 0;
  for (const t of tables) {
    let n = 0;
    for (let p = 1; p <= (manifest.parts[t] || 0); p++) {
      const text = zlib.gunzipSync(read(`${t}-${String(p).padStart(5, '0')}.ndjson.gz`)).toString('utf8');
      for (const line of text.split('\n').filter(Boolean)) {
        const r = JSON.parse(line); const cols = Object.keys(r);
        out.push(`INSERT OR IGNORE INTO "${t}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map((c) => q(r[c])).join(',')});`); n++;
      }
    }
    if (n !== manifest.rows[t]) throw new Error(`${t}: the backup says ${manifest.rows[t]} rows, found ${n}`);
    rows += n;
  }
  return { sql: out.join('\n') + '\n', rows };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const day = process.argv[2];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) { console.error('Usage: node scripts/restore-backup.mjs YYYY-MM-DD [--bucket name | --dir folder]'); process.exit(1); }
  const opt = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
  const root = fileURLToPath(new URL('..', import.meta.url));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'));
  const read = opt('--dir') ? (n) => fs.readFileSync(path.join(opt('--dir'), n)) : (n) => {
    const file = path.join(tmp, n);
    execFileSync('npx', ['wrangler', 'r2', 'object', 'get', `${opt('--bucket') || 'whatsapp-agent-private'}/backups/${day}/${n}`, '--remote', '--file', `"${file}"`], { cwd: root, shell: true, stdio: ['ignore', 'ignore', 'inherit'] });
    return fs.readFileSync(file);
  };
  const { sql, rows } = restoreSql(JSON.parse(read('manifest.json').toString('utf8')), read);
  fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(root, 'backups', `restore-${day}.sql`), sql);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`backups/restore-${day}.sql: ${rows} rows, every table complete`);
}
