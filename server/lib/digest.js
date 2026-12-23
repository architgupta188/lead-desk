const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const SALES_HEAD = 'sales-head@leaddesk.example';

// Format a Date as YYYY-MM-DD in India Standard Time (UTC+05:30).
export function istDateYmd(date = new Date()) {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// Return the exact UTC bounds for an IST calendar day (YYYY-MM-DD).
export function istDayWindow(ymd) {
  const start = new Date(`${ymd}T00:00:00.000+05:30`);
  const nextDayStart = new Date(start.getTime() + DAY_MS);
  const end = new Date(nextDayStart.getTime() - 1);
  return { ymd, start, end, nextDayStart };
}

// The daily summary covers "yesterday" in India (IST, UTC+05:30).
export function digestWindow(now = new Date()) {
  return istDayWindow(istDateYmd(new Date(now.getTime() - DAY_MS)));
}

export async function runDigest(db, mailer, now = new Date()) {
  const { ymd, start, nextDayStart } = digestWindow(now);
  const leads = db
    .prepare('SELECT id, name, email, team, created_at FROM leads WHERE created_at >= ? AND created_at < ? ORDER BY created_at')
    .all(start.toISOString(), nextDayStart.toISOString());

  const lines = leads.map((l) => `- ${l.name} (${l.email}), ${l.team}`);
  const body = leads.length ? `${leads.length} new leads on ${ymd}:\n${lines.join('\n')}` : `No new leads on ${ymd}.`;
  await mailer.send({ to: SALES_HEAD, subject: `Lead summary for ${ymd}`, body });

  return { date: ymd, count: leads.length, leads };
}
