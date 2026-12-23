import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope, findAccessibleLead } from './lib/access.js';
import { istDateYmd, istDayWindow, runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];

function parsePositiveInt(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) return null;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function isUniqueConstraintError(err) {
  return (
    err?.code === 'ERR_SQLITE_ERROR' &&
    (err?.errcode === 2067 || err?.message?.includes('UNIQUE constraint failed'))
  );
}

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = parsePositiveInt(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form.
  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const trimmedEmail = typeof email === 'string' ? email.trim() : '';
    const trimmedMessage = typeof message === 'string' ? message.trim() : '';
    if (!trimmedName || !trimmedEmail.includes('@') || !trimmedMessage) {
      return res.status(400).json({ error: 'Name, a valid email and a message are required' });
    }
    const leadTeam = TEAMS.includes(team) ? team : 'sales';
    const normalizedSubmissionId =
      typeof submission_id === 'string' && submission_id.trim() ? submission_id.trim() : null;

    let leadId;
    try {
      const result = db
        .prepare(
          'INSERT INTO leads (name, email, phone, message, team, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          trimmedName,
          trimmedEmail,
          phone ?? null,
          trimmedMessage,
          leadTeam,
          normalizedSubmissionId,
          clock().toISOString(),
        );
      leadId = Number(result.lastInsertRowid);
    } catch (err) {
      if (normalizedSubmissionId && isUniqueConstraintError(err)) {
        const existing = db
          .prepare('SELECT id FROM leads WHERE submission_id = ?')
          .get(normalizedSubmissionId);
        if (existing) return res.status(200).json({ id: existing.id, duplicate: true });
      }
      throw err;
    }

    try {
      await mailer.send({
        to: trimmedEmail,
        subject: 'Thanks for your enquiry',
        body: `Hi ${trimmedName}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
      });
    } catch (err) {
      console.error(`Failed to send thank-you email for lead ${leadId}:`, err);
    }

    res.status(201).json({ id: leadId });
  });

  app.get('/api/stats', (req, res) => {
    const { start, nextDayStart } = istDayWindow(istDateYmd(clock()));
    const { count } = db
      .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?')
      .get(start.toISOString(), nextDayStart.toISOString());
    res.json({ leadsToday: count });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const rows = db
      .prepare(
        `SELECT
           leads.*,
           users.name AS owner_name,
           COALESCE(n.count, 0) AS notes_count
         FROM leads
         LEFT JOIN users ON users.id = leads.owner_id
         LEFT JOIN (
           SELECT lead_id, COUNT(*) AS count
           FROM notes
           GROUP BY lead_id
         ) n ON n.lead_id = leads.id
         WHERE ${scope.where}
         ORDER BY leads.created_at DESC`,
      )
      .all(...scope.params);

    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const leadId = parsePositiveInt(req.params.id);
    if (!leadId) return res.status(404).json({ error: 'Lead not found' });

    const lead = findAccessibleLead(db, req.user, leadId);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const leadId = parsePositiveInt(req.params.id);
    if (!leadId) return res.status(404).json({ error: 'Lead not found' });

    const lead = findAccessibleLead(db, req.user, leadId);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const text = req.body?.text?.trim();
    if (!text) return res.status(400).json({ error: 'Note text is required' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}
