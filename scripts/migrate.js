const fs = require('fs'); const path = require('path'); const { Client } = require('pg');
(async () => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  await c.query(fs.readFileSync(path.join(__dirname, '..', 'db.sql'), 'utf8')); await c.end(); console.log('migrated'); })()
  .catch((e) => { console.error(e); process.exit(1); });
