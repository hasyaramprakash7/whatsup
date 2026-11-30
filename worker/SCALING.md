# Growing: what is built in, and what to do when

## Built in
- **Running totals** (`lead_counts`, `campaign_counts`): the database keeps counts exact itself (triggers). Nothing counts every lead on screen refreshes or new leads.
- **10-minute jobs** work in bounded batches; maintenance (backup, archive, retention) has its own run five minutes later.
- **Daily backup** to private storage (`backups/<day>/`, 14 days). Plus Cloudflare point-in-time restore: `npx wrangler d1 time-travel --help`.
- **Chat archive**: messages older than `ARCHIVE_DAYS` (90) move to private storage and still open in the Inbox. Deleted after `RETENTION_DAYS` (365).
- **Alerts** on the admin's phone: no replies, refused messages, errors, database over 7 GB, no backup for 2 days.
- **Limits per business**: daily AI replies and daily broadcast limit.

## Put a backup back
1. `node scripts/restore-backup.mjs 2026-12-01` writes `backups/restore-2026-12-01.sql` (nothing online changes; it checks every table is complete).
2. Create an empty database, apply the migrations to it, then `wrangler d1 execute <name> --remote --file backups/restore-….sql`.
3. Point `database_id` in `wrangler.jsonc` at it and release.

A customer deleted on request disappears from backups within 14 days. After restoring, delete them again.

## Add a second database (a "cell")
Do it when the database passes 5 GB or at about 50–100 businesses. New businesses go to the new cell; the existing ones stay.
1. Create a D1 database and a private R2 bucket; add an `env.cell2` in `wrangler.jsonc` (copy of the live settings: own name, database and private bucket, same crons).
2. Set the same secrets on it (`META_APP_SECRET` must be identical; use a new `ADMIN_API_KEY`).
3. Apply the migrations and deploy it.
4. Add to the live Worker: `"services": [{ "binding": "CELL_2", "service": "whatsapp-agent-cell2" }]` and release.

Meta keeps sending everything to the live address; messages for cell 2's numbers are passed on, signed. Cell 2's businesses sign in at cell 2's address. A phone number must exist in one cell only.

## Check it
- `npm test`: all rules, including totals after random changes and backup → restore.
- `node scripts/load-test.mjs 400 5 500`: 400 pretend businesses with two databases, on this computer.
- `npm run deploy`: the only way to go live (tests → backup → staging → checks → live).
