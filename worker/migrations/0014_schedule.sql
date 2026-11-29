-- Schedule: a follow-up / reminder date for a lead (in addition to the booking time the customer picks in the flow).
ALTER TABLE leads ADD COLUMN follow_up_at TEXT;         -- when to follow up (UTC ISO)
ALTER TABLE leads ADD COLUMN follow_up_note TEXT;       -- what to do ("call about the price")
ALTER TABLE leads ADD COLUMN follow_up_alerted_at TEXT; -- when the reminder went to the person's dashboard
CREATE INDEX IF NOT EXISTS idx_leads_follow_up ON leads (tenant_id, follow_up_at);
CREATE INDEX IF NOT EXISTS idx_leads_booked ON leads (tenant_id, booked_at);
