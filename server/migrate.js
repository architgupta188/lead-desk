import { openDb, migrate, DEFAULT_DB_PATH } from './db.js';

const db = openDb(process.env.DB_PATH || DEFAULT_DB_PATH);
const ran = migrate(db);
console.log(ran.length ? `Applied: ${ran.join(', ')}` : 'Nothing to apply');
