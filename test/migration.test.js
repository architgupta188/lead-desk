import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { startTestServer, addUser } from './helpers.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

function applyMigrationsUpTo(db, maxPrefix) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && f.slice(0, 3) <= maxPrefix)
    .sort();
  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }
}

test('migrating past 003 backfills missing notes.content without overwriting populated content', async () => {
  const db = openDb(':memory:');
  applyMigrationsUpTo(db, '003');

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db
      .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run('Lead A', 'a@test.example', 'Need quote', 'sales').lastInsertRowid,
  );
  // Simulate pre-003 note left with content = NULL by the buggy 003 migration
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    leadId,
    1,
    'Called client, requested proposal',
    null,
  );
  // Simulate a note that already has updated content
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    leadId,
    1,
    'Original body',
    'Updated content',
  );

  // Now run pending migrations (004+)
  migrate(db);
  // Re-running migrate must be safe / idempotent
  assert.deepEqual(migrate(db), []);

  const rows = db.prepare('SELECT body, content FROM notes ORDER BY id').all();
  assert.equal(rows[0].content, 'Called client, requested proposal');
  assert.equal(rows[1].content, 'Updated content');
});

test('GET /api/leads/:id returns migrated and newly created note text', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const created = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Lead B', email: 'b@test.example', message: 'Hello' },
    });
    const noteRes = await t.request(`/api/leads/${created.body.id}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Fresh note text' },
    });
    assert.equal(noteRes.status, 201);

    const detail = await t.request(`/api/leads/${created.body.id}`, { userId: 1 });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.notes.length, 1);
    assert.equal(detail.body.notes[0].text, 'Fresh note text');
  } finally {
    await t.close();
  }
});

test('seed.js populates notes.content for seeded notes', () => {
  const seedSource = readFileSync(join(MIGRATIONS_DIR, '..', 'seed.js'), 'utf8');
  assert.match(seedSource, /INSERT INTO notes\s*\([^)]*\bcontent\b[^)]*\)/);
});
