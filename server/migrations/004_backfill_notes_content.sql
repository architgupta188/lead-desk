-- Backfill notes.content from notes.body for rows missed by 003_notes_content.sql
-- (which used WHERE content IS NOT NULL instead of IS NULL).
-- Existing non-null content values are preserved.
UPDATE notes
SET content = body
WHERE content IS NULL AND body IS NOT NULL;
