-- Normalize blank/whitespace submission_id values to NULL so they never collide.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL AND trim(submission_id) = '';

-- Preserve pre-existing duplicate lead rows (avoiding FK violations with notes)
-- by keeping submission_id only on the earliest row per key.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND id NOT IN (
    SELECT MIN(id)
    FROM leads
    WHERE submission_id IS NOT NULL
    GROUP BY submission_id
  );

-- Enforce uniqueness for non-null submission_id values across concurrent requests and instances.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
