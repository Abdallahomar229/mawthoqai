const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  for (const r of (await c.query('select key,value from settings')).rows) process.env[r.key] = r.value;
  await c.end();
  const r = await require('../lib/audit').run({ brand: process.argv[2] || 'عيادات النخبة', site: process.argv[3] || '', env: process.env });
  console.log('SCORE', r.score, 'HITS', r.hits + '/' + r.total, 'NICHE', r.niche, '|', r.market, 'COMP', r.competitors.slice(0, 4).map((x) => x.name + ':' + x.count).join(' | '));
})().catch((e) => console.log('ERR', e.message));
