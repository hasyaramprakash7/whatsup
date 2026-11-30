-- Running totals per business, kept exact by the database itself (triggers, in the same transaction as the change).
-- Counting leads reads every lead each time; a total is a few rows, however many leads there are.
--   who: the member who has the lead ('' = nobody)   kind: status | delivery | lang | unread | reply | waiting | new
--   value: the status / language...; for 'new' the hour the lead was created (2026-11-30T13)
CREATE TABLE lead_counts (
  tenant_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, who TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, kind, value, who)
) WITHOUT ROWID;
CREATE INDEX lead_counts_waiting ON lead_counts (tenant_id) WHERE kind = 'waiting' AND n > 0;
CREATE INDEX lead_counts_lang ON lead_counts (tenant_id, value) WHERE kind = 'lang' AND n > 0;
CREATE INDEX lead_counts_hours ON lead_counts (value) WHERE kind = 'new';

CREATE TRIGGER lead_counts_insert AFTER INSERT ON leads BEGIN
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'status', NEW.status, COALESCE(NEW.assigned_to, ''), 1 WHERE 1
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'delivery', NEW.broadcast_status, COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.broadcast_status IS NOT NULL
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'lang', NEW.language, COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.language IS NOT NULL AND NEW.language != 'en'
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'unread', '', COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.unread_count > 0
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'reply', '', COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.bot_paused = 1 AND NEW.last_message_direction IS 'in'
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'waiting', '', COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.assigned_to IS NULL AND NEW.status != 'COLD' AND NEW.last_inbound_at IS NOT NULL
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'new', substr(NEW.created_at, 1, 13), COALESCE(NEW.assigned_to, ''), 1 WHERE 1
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER lead_counts_delete AFTER DELETE ON leads BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'status' AND value = OLD.status AND who = COALESCE(OLD.assigned_to, '') AND 1;
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'delivery' AND value = OLD.broadcast_status AND who = COALESCE(OLD.assigned_to, '') AND OLD.broadcast_status IS NOT NULL;
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'lang' AND value = OLD.language AND who = COALESCE(OLD.assigned_to, '') AND OLD.language IS NOT NULL AND OLD.language != 'en';
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'unread' AND value = '' AND who = COALESCE(OLD.assigned_to, '') AND OLD.unread_count > 0;
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'reply' AND value = '' AND who = COALESCE(OLD.assigned_to, '') AND OLD.bot_paused = 1 AND OLD.last_message_direction IS 'in';
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'waiting' AND value = '' AND who = COALESCE(OLD.assigned_to, '') AND OLD.assigned_to IS NULL AND OLD.status != 'COLD' AND OLD.last_inbound_at IS NOT NULL;
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'new' AND value = substr(OLD.created_at, 1, 13) AND who = COALESCE(OLD.assigned_to, '') AND 1;
END;

CREATE TRIGGER lead_counts_status AFTER UPDATE OF status, assigned_to ON leads
WHEN (OLD.status IS NOT NEW.status OR OLD.assigned_to IS NOT NEW.assigned_to)
BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'status' AND value = OLD.status AND who = COALESCE(OLD.assigned_to, '') AND 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'status', NEW.status, COALESCE(NEW.assigned_to, ''), 1 WHERE 1
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER lead_counts_delivery AFTER UPDATE OF broadcast_status, assigned_to ON leads
WHEN ((OLD.broadcast_status IS NOT NULL) OR (NEW.broadcast_status IS NOT NULL)) AND (OLD.broadcast_status IS NOT NEW.broadcast_status OR (OLD.broadcast_status IS NOT NULL) IS NOT (NEW.broadcast_status IS NOT NULL) OR OLD.assigned_to IS NOT NEW.assigned_to)
BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'delivery' AND value = OLD.broadcast_status AND who = COALESCE(OLD.assigned_to, '') AND OLD.broadcast_status IS NOT NULL;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'delivery', NEW.broadcast_status, COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.broadcast_status IS NOT NULL
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER lead_counts_lang AFTER UPDATE OF language, assigned_to ON leads
WHEN ((OLD.language IS NOT NULL AND OLD.language != 'en') OR (NEW.language IS NOT NULL AND NEW.language != 'en')) AND (OLD.language IS NOT NEW.language OR (OLD.language IS NOT NULL AND OLD.language != 'en') IS NOT (NEW.language IS NOT NULL AND NEW.language != 'en') OR OLD.assigned_to IS NOT NEW.assigned_to)
BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'lang' AND value = OLD.language AND who = COALESCE(OLD.assigned_to, '') AND OLD.language IS NOT NULL AND OLD.language != 'en';
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'lang', NEW.language, COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.language IS NOT NULL AND NEW.language != 'en'
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER lead_counts_unread AFTER UPDATE OF unread_count, assigned_to ON leads
WHEN ((OLD.unread_count > 0) OR (NEW.unread_count > 0)) AND ((OLD.unread_count > 0) IS NOT (NEW.unread_count > 0) OR OLD.assigned_to IS NOT NEW.assigned_to)
BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'unread' AND value = '' AND who = COALESCE(OLD.assigned_to, '') AND OLD.unread_count > 0;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'unread', '', COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.unread_count > 0
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER lead_counts_reply AFTER UPDATE OF bot_paused, last_message_direction, assigned_to ON leads
WHEN ((OLD.bot_paused = 1 AND OLD.last_message_direction IS 'in') OR (NEW.bot_paused = 1 AND NEW.last_message_direction IS 'in')) AND ((OLD.bot_paused = 1 AND OLD.last_message_direction IS 'in') IS NOT (NEW.bot_paused = 1 AND NEW.last_message_direction IS 'in') OR OLD.assigned_to IS NOT NEW.assigned_to)
BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'reply' AND value = '' AND who = COALESCE(OLD.assigned_to, '') AND OLD.bot_paused = 1 AND OLD.last_message_direction IS 'in';
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'reply', '', COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.bot_paused = 1 AND NEW.last_message_direction IS 'in'
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER lead_counts_waiting AFTER UPDATE OF status, last_inbound_at, assigned_to ON leads
WHEN ((OLD.assigned_to IS NULL AND OLD.status != 'COLD' AND OLD.last_inbound_at IS NOT NULL) OR (NEW.assigned_to IS NULL AND NEW.status != 'COLD' AND NEW.last_inbound_at IS NOT NULL)) AND ((OLD.assigned_to IS NULL AND OLD.status != 'COLD' AND OLD.last_inbound_at IS NOT NULL) IS NOT (NEW.assigned_to IS NULL AND NEW.status != 'COLD' AND NEW.last_inbound_at IS NOT NULL) OR OLD.assigned_to IS NOT NEW.assigned_to)
BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'waiting' AND value = '' AND who = COALESCE(OLD.assigned_to, '') AND OLD.assigned_to IS NULL AND OLD.status != 'COLD' AND OLD.last_inbound_at IS NOT NULL;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'waiting', '', COALESCE(NEW.assigned_to, ''), 1 WHERE NEW.assigned_to IS NULL AND NEW.status != 'COLD' AND NEW.last_inbound_at IS NOT NULL
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER lead_counts_new AFTER UPDATE OF assigned_to ON leads
WHEN (OLD.assigned_to IS NOT NEW.assigned_to)
BEGIN
  UPDATE lead_counts SET n = n - 1 WHERE tenant_id = OLD.tenant_id AND kind = 'new' AND value = substr(OLD.created_at, 1, 13) AND who = COALESCE(OLD.assigned_to, '') AND 1;
  INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT NEW.tenant_id, 'new', substr(NEW.created_at, 1, 13), COALESCE(NEW.assigned_to, ''), 1 WHERE 1
    ON CONFLICT (tenant_id, kind, value, who) DO UPDATE SET n = n + 1;
END;

DELETE FROM lead_counts;
INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT tenant_id, 'status', leads.status, COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE 1 GROUP BY 1, 3, 4;
INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT tenant_id, 'delivery', leads.broadcast_status, COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE leads.broadcast_status IS NOT NULL GROUP BY 1, 3, 4;
INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT tenant_id, 'lang', leads.language, COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE leads.language IS NOT NULL AND leads.language != 'en' GROUP BY 1, 3, 4;
INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT tenant_id, 'unread', '', COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE leads.unread_count > 0 GROUP BY 1, 3, 4;
INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT tenant_id, 'reply', '', COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE leads.bot_paused = 1 AND leads.last_message_direction IS 'in' GROUP BY 1, 3, 4;
INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT tenant_id, 'waiting', '', COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE leads.assigned_to IS NULL AND leads.status != 'COLD' AND leads.last_inbound_at IS NOT NULL GROUP BY 1, 3, 4;
INSERT INTO lead_counts (tenant_id, kind, value, who, n) SELECT tenant_id, 'new', substr(leads.created_at, 1, 13), COALESCE(assigned_to, ''), COUNT(*) FROM leads WHERE 1 GROUP BY 1, 3, 4;

-- The 10-minute jobs: only the rows they are about, for every business at once.
CREATE INDEX leads_alert_failed ON leads (admin_alert_at) WHERE admin_alert_status = 'FAILED';
CREATE INDEX leads_follow_due ON leads (follow_up_at) WHERE follow_up_at IS NOT NULL AND follow_up_alerted_at IS NULL;
CREATE INDEX IF NOT EXISTS events_at ON events (at);
-- An agent's own list and inbox, newest first.
CREATE INDEX leads_agent_updated ON leads (tenant_id, assigned_to, updated_at DESC);
CREATE INDEX leads_agent_message ON leads (tenant_id, assigned_to, last_message_at DESC);
-- Same columns as another index, or only used by counts that are totals now (every index makes each save cost more).
DROP INDEX IF EXISTS leads_tenant_status;
DROP INDEX IF EXISTS leads_tenant_broadcast;
DROP INDEX IF EXISTS leads_tenant_assigned;
DROP INDEX IF EXISTS leads_needs_reply;
DROP INDEX IF EXISTS leads_other_language;
