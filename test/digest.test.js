import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createMailer } from '../server/lib/mailer.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIGEST_MODULE = join(ROOT, 'server', 'lib', 'digest.js');

function insertLead(db, { name, email, team = 'sales', createdAt }) {
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    name,
    email,
    'Hello',
    team,
    createdAt,
  );
}

test('digest includes late-night/post-midnight IST leads regardless of server TZ', () => {
  for (const tz of ['UTC', 'America/New_York', 'Asia/Kolkata']) {
    const script = `
      import { openDb, migrate } from ${JSON.stringify(join(ROOT, 'server', 'db.js'))};
      import { createMailer } from ${JSON.stringify(join(ROOT, 'server', 'lib', 'mailer.js'))};
      import { runDigest, digestWindow } from ${JSON.stringify(DIGEST_MODULE)};

      const db = openDb(':memory:');
      migrate(db);
      const insert = db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)');
      // 2026-06-13 23:59:59.999 IST -> excluded (previous day)
      insert.run('Too early', 'early@test.example', 'Hi', 'sales', '2026-06-13T18:29:59.999Z');
      // 2026-06-14 00:00:00.000 IST -> included
      insert.run('Midnight IST', 'mid@test.example', 'Hi', 'sales', '2026-06-13T18:30:00.000Z');
      // 2026-06-14 00:15:00.000 IST -> included
      insert.run('Late night IST', 'late@test.example', 'Hi', 'sales', '2026-06-13T18:45:00.000Z');
      // 2026-06-14 05:29:59.999 IST -> included (just before UTC midnight)
      insert.run('Before UTC mid', 'preutc@test.example', 'Hi', 'sales', '2026-06-13T23:59:59.999Z');
      // 2026-06-14 23:59:59 IST (no fractional ms) -> included
      insert.run('End no ms', 'noms@test.example', 'Hi', 'sales', '2026-06-14T18:29:59Z');
      // 2026-06-14 23:59:59.999 IST -> included
      insert.run('End with ms', 'end@test.example', 'Hi', 'sales', '2026-06-14T18:29:59.999Z');
      // 2026-06-15 00:00:00.000 IST -> excluded (today)
      insert.run('Too late', 'toolate@test.example', 'Hi', 'sales', '2026-06-14T18:30:00.000Z');

      const now = new Date('2026-06-15T09:00:00.000+05:30');
      const win = digestWindow(now);
      const res = await runDigest(db, createMailer(db, { delayMs: 0 }), now);
      console.log(JSON.stringify({ ymd: win.ymd, start: win.start.toISOString(), end: win.end.toISOString(), names: res.leads.map((l) => l.name) }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ymd, '2026-06-14', `TZ=${tz}`);
    assert.equal(parsed.start, '2026-06-13T18:30:00.000Z', `TZ=${tz}`);
    assert.equal(parsed.end, '2026-06-14T18:29:59.999Z', `TZ=${tz}`);
    assert.deepEqual(
      [...parsed.names].sort(),
      ['Midnight IST', 'Late night IST', 'Before UTC mid', 'End no ms', 'End with ms'].sort(),
      `TZ=${tz}`,
    );
  }
});

test('digestWindow handles IST day boundaries and leap years consistently', async () => {
  for (const iso of [
    '2026-06-15T00:01:00+05:30',
    '2026-06-15T09:00:00+05:30',
    '2026-06-15T23:59:59+05:30',
  ]) {
    const win = digestWindow(new Date(iso));
    assert.equal(win.ymd, '2026-06-14');
    assert.equal(win.start.toISOString(), '2026-06-13T18:30:00.000Z');
    assert.equal(win.end.toISOString(), '2026-06-14T18:29:59.999Z');
  }
  assert.equal(digestWindow(new Date('2024-03-01T09:00:00+05:30')).ymd, '2024-02-29');

  const db = openDb(':memory:');
  migrate(db);
  insertLead(db, { name: 'Yesterday', email: 'y@test.example', createdAt: '2026-06-14T10:00:00.000Z' });
  const res = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date('2026-06-15T09:00:00+05:30'));
  assert.equal(res.count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
});
