-- The Broadcast page's day-by-day report: only broadcast messages, so it stays small and quick to read.
CREATE INDEX IF NOT EXISTS messages_broadcast ON messages (tenant_id, created_at, status) WHERE sent_by = 'broadcast';
