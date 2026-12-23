import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(base + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

test('leadsToday persists across separate app instances sharing the same database', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const fixedNow = () => new Date('2026-06-15T10:00:00.000+05:30');

  const instanceA = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: fixedNow }));
  const instanceB = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: fixedNow }));

  try {
    const created = await instanceA.request('/api/leads', {
      method: 'POST',
      body: { name: 'Asha', email: 'asha@test.example', message: 'Hi' },
    });
    assert.equal(created.status, 201);

    const statsB = await instanceB.request('/api/stats');
    assert.equal(statsB.status, 200);
    assert.equal(statsB.body.leadsToday, 1);
  } finally {
    await instanceA.close();
    await instanceB.close();
  }
});

test('leadsToday counts pre-existing leads and rolls over at IST midnight without new POSTs', async () => {
  const db = openDb(':memory:');
  migrate(db);
  let now = new Date('2026-06-15T23:59:59.500+05:30');

  // Pre-existing lead at 2026-06-15 00:30:00 IST (2026-06-14T19:00:00.000Z)
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'Early IST',
    'early@test.example',
    'Hi',
    'sales',
    '2026-06-14T19:00:00.000Z',
  );
  // Previous IST day lead at 2026-06-14 23:59:59.999 IST (2026-06-14T18:29:59.999Z)
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'Yesterday IST',
    'yest@test.example',
    'Hi',
    'sales',
    '2026-06-14T18:29:59.999Z',
  );

  const server = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now }));
  try {
    const beforeMidnight = await server.request('/api/stats');
    assert.equal(beforeMidnight.body.leadsToday, 1);

    // Advance past IST midnight with no new POST requests
    now = new Date('2026-06-16T00:00:00.000+05:30');
    const afterMidnight = await server.request('/api/stats');
    assert.equal(afterMidnight.body.leadsToday, 0);
  } finally {
    await server.close();
  }
});
