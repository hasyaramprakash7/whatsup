-- Sharing the work: each lead can belong to one team member (an agent sees only their own leads).
ALTER TABLE leads ADD COLUMN assigned_to TEXT;          -- team_members.id, NULL = not assigned yet (owners see it)
ALTER TABLE leads ADD COLUMN assigned_at TEXT;
CREATE INDEX IF NOT EXISTS leads_tenant_assigned ON leads (tenant_id, assigned_to);
-- Agents can be away (no new leads for them) and the "in turn" rule needs who got a lead last.
ALTER TABLE team_members ADD COLUMN available INTEGER NOT NULL DEFAULT 1;
ALTER TABLE team_members ADD COLUMN last_assigned_at TEXT;
-- How new leads are shared out: {"mode":"off|turn|least|rules","rules":[…],"fallback":"turn|least|none"}
ALTER TABLE tenants ADD COLUMN team TEXT NOT NULL DEFAULT '{}';
-- A phone signed in as an agent only gets notifications about that agent's leads.
ALTER TABLE push_subscriptions ADD COLUMN member_id TEXT;
