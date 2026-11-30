-- Old chats kept in private storage (R2): where each piece is.
CREATE TABLE archives (
  key TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, phone TEXT NOT NULL,
  first_at TEXT NOT NULL, last_at TEXT NOT NULL, n INTEGER NOT NULL, media TEXT
);
CREATE INDEX archives_chat ON archives (tenant_id, phone, last_at DESC);
CREATE INDEX archives_old ON archives (last_at);
CREATE INDEX archives_media ON archives (tenant_id) WHERE media IS NOT NULL;

-- Where a long job (the daily backup) has got to.
CREATE TABLE job_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Campaign results as running totals (same idea as lead_counts): a campaign of 60,000 people is a few rows to read.
CREATE TABLE campaign_counts (
  campaign_id TEXT NOT NULL, status TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, replied INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (campaign_id, status)
) WITHOUT ROWID;
CREATE TRIGGER campaign_counts_insert AFTER INSERT ON campaign_recipients BEGIN
  INSERT INTO campaign_counts (campaign_id, status, n, replied) VALUES (NEW.campaign_id, NEW.status, 1, NEW.replied_at IS NOT NULL)
    ON CONFLICT (campaign_id, status) DO UPDATE SET n = n + 1, replied = replied + excluded.replied;
END;

CREATE TRIGGER campaign_counts_delete AFTER DELETE ON campaign_recipients BEGIN
  UPDATE campaign_counts SET n = n - 1, replied = replied - (OLD.replied_at IS NOT NULL) WHERE campaign_id = OLD.campaign_id AND status = OLD.status;
END;

CREATE TRIGGER campaign_counts_update AFTER UPDATE OF status, replied_at ON campaign_recipients
WHEN OLD.status IS NOT NEW.status OR (OLD.replied_at IS NULL) IS NOT (NEW.replied_at IS NULL)
BEGIN
  UPDATE campaign_counts SET n = n - 1, replied = replied - (OLD.replied_at IS NOT NULL) WHERE campaign_id = OLD.campaign_id AND status = OLD.status;
  INSERT INTO campaign_counts (campaign_id, status, n, replied) VALUES (NEW.campaign_id, NEW.status, 1, NEW.replied_at IS NOT NULL)
    ON CONFLICT (campaign_id, status) DO UPDATE SET n = n + 1, replied = replied + excluded.replied;
END;

DELETE FROM campaign_counts;
INSERT INTO campaign_counts (campaign_id, status, n, replied)
  SELECT campaign_id, status, COUNT(*), SUM(replied_at IS NOT NULL) FROM campaign_recipients GROUP BY campaign_id, status;

CREATE INDEX leads_campaign_booked ON leads (campaign_id) WHERE booked_at IS NOT NULL;
