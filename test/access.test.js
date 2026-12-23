import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function seedFixtures(db) {
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'sales' });
  addUser(db, { id: 6, role: 'member', team: 'accounts' });

  const insert = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  return {
    salesUnassigned: Number(insert.run('S-Unassigned', 's0@t.example', 'm', 'sales', null).lastInsertRowid),
    salesM4: Number(insert.run('S-M4', 's4@t.example', 'm', 'sales', 4).lastInsertRowid),
    salesM5: Number(insert.run('S-M5', 's5@t.example', 'm', 'sales', 5).lastInsertRowid),
    accountsUnassigned: Number(insert.run('A-Unassigned', 'a0@t.example', 'm', 'accounts', null).lastInsertRowid),
    accountsM6: Number(insert.run('A-M6', 'a6@t.example', 'm', 'accounts', 6).lastInsertRowid),
  };
}

test('managers can only list, read, and comment on leads in their own team', async () => {
  const t = await startTestServer();
  try {
    const ids = seedFixtures(t.db);

    // Sales manager list
    const salesList = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesList.status, 200);
    assert.deepEqual(
      salesList.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.salesUnassigned, ids.salesM4, ids.salesM5].sort((a, b) => a - b),
    );

    // Accounts manager list
    const accountsList = await t.request('/api/leads', { userId: 3 });
    assert.equal(accountsList.status, 200);
    assert.deepEqual(
      accountsList.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.accountsUnassigned, ids.accountsM6].sort((a, b) => a - b),
    );

    // Cross-team detail & note creation denied
    assert.equal((await t.request(`/api/leads/${ids.accountsM6}`, { userId: 2 })).status, 404);
    assert.equal((await t.request(`/api/leads/${ids.accountsUnassigned}`, { userId: 2 })).status, 404);
    assert.equal(
      (await t.request(`/api/leads/${ids.accountsM6}/notes`, { method: 'POST', userId: 2, body: { text: 'Sneaky' } }))
        .status,
      404,
    );
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);

    // Same-team detail & note creation allowed
    assert.equal((await t.request(`/api/leads/${ids.salesM5}`, { userId: 2 })).status, 200);
    assert.equal(
      (await t.request(`/api/leads/${ids.salesM5}/notes`, { method: 'POST', userId: 2, body: { text: 'OK' } })).status,
      201,
    );
    assert.equal((await t.request(`/api/leads/${ids.accountsM6}`, { userId: 3 })).status, 200);
  } finally {
    await t.close();
  }
});

test('members can only access own or unassigned leads in their team; admin accesses all', async () => {
  const t = await startTestServer();
  try {
    const ids = seedFixtures(t.db);

    const m4List = await t.request('/api/leads', { userId: 4 });
    assert.deepEqual(
      m4List.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.salesUnassigned, ids.salesM4].sort((a, b) => a - b),
    );

    // Member 4 denied on member 5's lead and accounts leads
    for (const deniedId of [ids.salesM5, ids.accountsUnassigned, ids.accountsM6]) {
      assert.equal((await t.request(`/api/leads/${deniedId}`, { userId: 4 })).status, 404);
      assert.equal(
        (await t.request(`/api/leads/${deniedId}/notes`, { method: 'POST', userId: 4, body: { text: 'Nope' } })).status,
        404,
      );
    }

    // Member 4 allowed on own and unassigned sales leads
    assert.equal((await t.request(`/api/leads/${ids.salesM4}`, { userId: 4 })).status, 200);
    assert.equal((await t.request(`/api/leads/${ids.salesUnassigned}`, { userId: 4 })).status, 200);

    // Admin sees and accesses all teams
    const adminList = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminList.body.length, 5);
    assert.equal((await t.request(`/api/leads/${ids.accountsM6}`, { userId: 1 })).status, 200);
    assert.equal(
      (await t.request(`/api/leads/${ids.accountsM6}/notes`, { method: 'POST', userId: 1, body: { text: 'Admin' } }))
        .status,
      201,
    );
  } finally {
    await t.close();
  }
});

test('malformed x-user-id and lead id params are rejected cleanly', async () => {
  const t = await startTestServer();
  try {
    const ids = seedFixtures(t.db);
    assert.equal((await t.request('/api/leads')).status, 401);
    assert.equal((await t.request('/api/leads', { userId: -1 })).status, 401);
    assert.equal((await t.request('/api/leads', { userId: '1.5' })).status, 401);
    assert.equal((await t.request('/api/leads', { userId: 'abc' })).status, 401);

    assert.equal((await t.request('/api/leads/abc', { userId: 1 })).status, 404);
    assert.equal((await t.request('/api/leads/-5', { userId: 1 })).status, 404);
    assert.equal((await t.request('/api/leads/1.5', { userId: 1 })).status, 404);
    assert.equal((await t.request(`/api/leads/${ids.salesM4}/notes`, { method: 'POST', userId: 6, body: {} })).status, 404);
  } finally {
    await t.close();
  }
});
