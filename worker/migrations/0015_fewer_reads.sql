-- Fewer rows read (D1 counts every row a query looks at). Small partial indexes: only the rows a count is about.
CREATE INDEX IF NOT EXISTS leads_unread ON leads (tenant_id, unread_count, assigned_to) WHERE unread_count > 0;
CREATE INDEX IF NOT EXISTS leads_needs_reply ON leads (tenant_id, assigned_to) WHERE bot_paused = 1 AND last_message_direction = 'in';
CREATE INDEX IF NOT EXISTS leads_waiting ON leads (tenant_id, assigned_to, last_inbound_at, status) WHERE assigned_to IS NULL AND status != 'COLD' AND last_inbound_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS leads_created ON leads (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS leads_other_language ON leads (tenant_id, language) WHERE language IS NOT NULL AND language != 'en';
-- The 10-minute jobs look at messages by date, for every business.
CREATE INDEX IF NOT EXISTS messages_created ON messages (created_at);
