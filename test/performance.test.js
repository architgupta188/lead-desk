import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function spyPrepare(db) {
  const queries = [];
  const orig = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = orig(sql);
    for (const method of ['get', 'all', 'run']) {
      const origMethod = stmt[method].bind(stmt);
      stmt[method] = (...args) => {
        queries.push(sql);
        return origMethod(...args);
      };
    }
    return stmt;
  };
  return {
    reset: () => {
      queries.length = 0;
    },
    get count() {
      return queries.length;
    },
    list: () => [...queries],
  };
}

test('GET /api/leads runs in constant number of SQL queries regardless of lead count', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare(
      'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    const base = Date.UTC(2026, 5, 1, 0, 0, 0);
    for (let i = 0; i < 400; i++) {
      const team = i % 3 === 0 ? 'accounts' : 'sales';
      const ownerId = team === 'sales' ? (i % 2 === 0 ? 2 : null) : 3;
      const createdAt = new Date(base + i * 60_000).toISOString();
      const leadId = Number(
        insertLead.run(`Lead ${i}`, `lead${i}@test.example`, 'Msg', team, ownerId, createdAt).lastInsertRowid,
      );
      const noteCount = i % 3;
      for (let n = 0; n < noteCount; n++) {
        insertNote.run(leadId, ownerId ?? 1, `Note ${n}`, `Note ${n}`, createdAt);
      }
    }

    const spy = spyPrepare(t.db);

    // Admin sees all 400 leads
    spy.reset();
    const adminRes = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.body.length, 400);
    assert.equal(spy.count, 2, `Expected 2 SQL queries (auth + leads list), got ${spy.count}`);

    // Verify ordering (DESC) and computed fields (including 0 notes & unassigned)
    assert.equal(adminRes.body[0].name, 'Lead 399');
    assert.equal(adminRes.body[0].notes_count, 0);
    assert.equal(adminRes.body[0].owner_name, 'User 3');
    assert.equal(adminRes.body[1].name, 'Lead 398');
    assert.equal(adminRes.body[1].notes_count, 2);
    assert.equal(adminRes.body[1].owner_name, 'User 2');
    assert.equal(adminRes.body[2].name, 'Lead 397');
    assert.equal(adminRes.body[2].notes_count, 1);
    assert.equal(adminRes.body[2].owner_name, null);

    // Member also runs in 2 queries
    spy.reset();
    const memberRes = await t.request('/api/leads', { userId: 2 });
    assert.equal(memberRes.status, 200);
    assert.equal(spy.count, 2, `Expected 2 SQL queries for member, got ${spy.count}`);
    assert.ok(memberRes.body.every((l) => l.team === 'sales' && (l.owner_id === 2 || l.owner_id === null)));
  } finally {
    await t.close();
  }
});
