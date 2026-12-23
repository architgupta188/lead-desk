import { openDb, migrate, DEFAULT_DB_PATH } from './db.js';
import { createApp } from './app.js';

const db = openDb(process.env.DB_PATH || DEFAULT_DB_PATH);
migrate(db);

const port = Number(process.env.PORT || 4000);
createApp({ db }).listen(port, () => console.log(`Lead Desk API on http://localhost:${port}`));
