-- Indexes to optimize lead listing, team scoping, digest/stats date ranges, and note counts.
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_team_created_at ON leads(team, created_at DESC);
