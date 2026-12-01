-- The delivery report: when each message was delivered, read or refused, and which campaign it belongs to.
ALTER TABLE messages ADD COLUMN delivered_at TEXT;
ALTER TABLE messages ADD COLUMN read_at TEXT;
ALTER TABLE messages ADD COLUMN failed_at TEXT;
ALTER TABLE messages ADD COLUMN campaign_id TEXT;
-- Broadcasts sent before this: the campaign by message id, else (held back and tried again) the newest one with this person before it.
UPDATE messages SET campaign_id = (SELECT r.campaign_id FROM campaign_recipients r WHERE r.tenant_id = messages.tenant_id AND r.wa_message_id = messages.wa_message_id)
  WHERE sent_by = 'broadcast' AND wa_message_id IS NOT NULL;
UPDATE messages SET campaign_id = (SELECT c.id FROM campaign_recipients r JOIN campaigns c ON c.id = r.campaign_id
    WHERE r.tenant_id = messages.tenant_id AND r.phone = messages.phone AND c.created_at <= messages.created_at ORDER BY c.created_at DESC LIMIT 1)
  WHERE sent_by = 'broadcast' AND campaign_id IS NULL;
