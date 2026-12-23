import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { startTestServer, addUser } from './helpers.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

test('duplicate submission_id sequentially creates only one lead and sends one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Priya',
      email: 'priya@test.example',
      message: 'Please call me',
      submission_id: 'sub-seq-001',
    };
    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    const second = await t.request('/api/leads', { method: 'POST', body: payload });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.duplicate, true);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    assert.equal((await t.request('/api/stats')).body.leadsToday, 1);
  } finally {
    await t.close();
  }
});

test('concurrent duplicate submissions create only one lead and send one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Kiran',
      email: 'kiran@test.example',
      message: 'Double tap test',
      submission_id: 'sub-race-001',
    };
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => t.request('/api/leads', { method: 'POST', body: payload })),
    );

    const created = responses.filter((r) => r.status === 201);
    const dupes = responses.filter((r) => r.status === 200 && r.body?.duplicate === true);
    assert.equal(created.length, 1);
    assert.equal(dupes.length, 4);
    assert.ok(dupes.every((d) => d.body.id === created[0].body.id));
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    assert.equal((await t.request('/api/stats')).body.leadsToday, 1);
  } finally {
    await t.close();
  }
});

test('missing or blank submission_ids allow separate leads', async () => {
  const t = await startTestServer();
  try {
    const variants = [undefined, null, '', '   '];
    const ids = [];
    for (let i = 0; i < variants.length; i++) {
      const res = await t.request('/api/leads', {
        method: 'POST',
        body: {
          name: `Person ${i}`,
          email: `p${i}@test.example`,
          message: 'Hello',
          submission_id: variants[i],
        },
      });
      assert.equal(res.status, 201);
      ids.push(res.body.id);
    }
    assert.equal(new Set(ids).size, 4);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NOT NULL').get().n, 0);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);
  } finally {
    await t.close();
  }
});

test('unique submission_id migration succeeds when pre-existing DB has duplicates and notes', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const preFiles = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && f.slice(0, 3) <= '005')
    .sort();
  for (const file of preFiles) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const insertLead = db.prepare('INSERT INTO leads (name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?)');
  const id1 = Number(insertLead.run('Dup 1', 'd@t.example', 'm', 'sales', 'dup-id').lastInsertRowid);
  const id2 = Number(insertLead.run('Dup 2', 'd@t.example', 'm', 'sales', 'dup-id').lastInsertRowid);
  insertLead.run('Blank 1', 'b1@t.example', 'm', 'sales', '');
  insertLead.run('Blank 2', 'b2@t.example', 'm', 'sales', '   ');
  // Attach note to the second duplicate to prove FK safety
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(id2, 1, 'Keep me', 'Keep me');

  migrate(db);

  // Both leads & note preserved; earliest row keeps submission_id
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 1);
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(id1).submission_id, 'dup-id');
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(id2).submission_id, null);

  // New duplicate insertion is now rejected by SQLite
  assert.throws(() => insertLead.run('Dup 3', 'd@t.example', 'm', 'sales', 'dup-id'));
});
