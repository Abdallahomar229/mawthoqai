require('../lib/audit').run({ brand: process.argv[2] || 'عيادات النخبة', site: process.argv[3] || '', env: process.env })
  .then((r) => console.log('SCORE', r.score, 'Q', r.questions.length, 'ENG', r.engines.map((e) => e.key).join(','), 'COMP', r.competitors.slice(0, 3).map((c) => c.name).join('|')))
  .catch((e) => console.log('ERR', e.message));
