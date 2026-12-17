'use strict';
/* Free visibility audit: asks real AI engines the questions customers ask,
   then checks whether the brand is named. Only free APIs are used. */

const GEMINI = (model, key) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;

function norm(s) {
  return String(s || '').toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
function mentions(text, brand, domain) {
  const t = ' ' + norm(text) + ' ';
  const b = norm(brand);
  if (b && t.includes(' ' + b + ' ')) return true;
  const core = b.replace(/^(ال|شركه|مجموعه|عيادات|عياده|مطعم|متجر)\s*/, '');
  if (core.length >= 4 && t.includes(core)) return true;
  if (domain) { const d = norm(domain.split('.')[0]); if (d.length >= 4 && t.replace(/ /g, '').includes(d)) return true; }
  return false;
}

async function timedFetch(url, opts = {}, ms = 25000) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { ...opts, signal: c.signal }); } finally { clearTimeout(t); }
}

async function gemini(env, prompt, { search = false, json = false } = {}) {
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4 } };
  if (search) body.tools = [{ google_search: {} }];
  if (json) body.generationConfig.responseMimeType = 'application/json';
  for (let i = 0; i < 3; i++) {
    const r = await timedFetch(GEMINI(model, env.GEMINI_API_KEY), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 45000);
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 4000 * (i + 1))); continue; }
    const j = await r.json();
    if (!r.ok) throw new Error('gemini ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
    return ((j.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('');
  }
  throw new Error('gemini busy');
}

async function pollinations(prompt) {
  for (let i = 0; i < 3; i++) {
    const r = await timedFetch('https://text.pollinations.ai/openai', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai', messages: [{ role: 'user', content: prompt }] }) }, 60000);
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 5000 * (i + 1))); continue; }
    if (!r.ok) throw new Error('pollinations ' + r.status);
    const j = await r.json();
    return j.choices?.[0]?.message?.content || '';
  }
  throw new Error('pollinations busy');
}
const jsonOf = (t) => JSON.parse((String(t).match(/\{[\s\S]*\}/) || ['{}'])[0]);

async function openModel(env, prompt) {
  const r = await timedFetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.OPENROUTER_API_KEY, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://mawthoqai.com', 'X-Title': 'Mawthoq AI' },
    body: JSON.stringify({ model: env.OPENROUTER_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.4 }),
  }, 45000);
  const j = await r.json();
  if (!r.ok) throw new Error('openrouter ' + r.status);
  return j.choices?.[0]?.message?.content || '';
}

async function siteSummary(site) {
  if (!site) return '';
  try {
    const r = await timedFetch(site, { headers: { 'User-Agent': 'MawthoqAI-Audit/1.0 (+https://mawthoqai.com)' }, redirect: 'follow' }, 8000);
    const html = (await r.text()).slice(0, 200000);
    const pick = (re) => (html.match(re) || [])[1] || '';
    return [pick(/<title[^>]*>([^<]{0,200})/i), pick(/name=["']description["'][^>]*content=["']([^"']{0,300})/i), pick(/<h1[^>]*>([^<]{0,200})/i)]
      .filter(Boolean).join(' | ');
  } catch { return ''; }
}

function parseBrands(text) {
  const m = text.match(/BRANDS\s*:\s*(.+)$/im);
  if (!m) return [];
  return m[1].split(/[|،,]/).map((s) => s.replace(/[*_`"«»]/g, '').trim()).filter((s) => s.length > 1 && s.length < 60).slice(0, 8);
}

async function run({ brand, site, env }) {
  const domain = site ? new URL(site).hostname.replace(/^www\./, '') : '';
  const about = await siteSummary(site);

  const planPrompt = `أنت محلل تسويق. العلامة: "${brand}"${domain ? `، موقعها ${domain}` : ''}${about ? `، ووصف موقعها: ${about}` : ''}.
حدّد مجالها والسوق الأرجح (دولة أو مدينة عربية)، ثم اكتب 5 أسئلة حقيقية قصيرة يكتبها عميل محتمل لـChatGPT عند البحث عن خدمة أو منتج في هذا المجال وهذا السوق، دون ذكر اسم العلامة.
أعد JSON فقط بهذا الشكل: {"niche":"...","market":"...","questions":["...","...","...","...","..."]}`;
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY missing');
  const plan = jsonOf(await gemini(env, planPrompt, { json: true }));
  const questions = (plan.questions || []).filter(Boolean).slice(0, 5);
  if (questions.length < 3) throw new Error('no questions');

  const ask = (qq) => `${qq}
أجب كمساعد مفيد بإيجاز ورشّح أسماء محددة لعلامات أو أماكن أو شركات حقيقية إن وجدت.
في السطر الأخير اكتب: BRANDS: ثم أسماء العلامات التي رشحتها مفصولة بعلامة |`;

  const engines = [{ key: 'gm', label: 'Gemini', call: (p) => gemini(env, p) }];
  if (env.GEMINI_SEARCH === '1') engines.unshift({ key: 'gs', label: 'Gemini + بحث جوجل', call: (p) => gemini(env, p, { search: true }) });
  if (env.OPENROUTER_API_KEY && env.OPENROUTER_MODEL) engines.push({ key: 'om', label: env.OPENROUTER_LABEL || 'Llama', call: (p) => openModel(env, p) });

  const counts = new Map(); let hits = 0, total = 0;
  const rows = [];
  for (const qq of questions) {
    const row = { q: qq, hits: {} };
    for (const e of engines) {
      try {
        const ans = await e.call(ask(qq));
        const hit = mentions(ans, brand, domain);
        row.hits[e.key] = hit; total++; if (hit) hits++;
        for (const name of parseBrands(ans)) {
          if (mentions(name, brand, domain) || mentions(brand, name)) continue;
          const k = norm(name); const cur = counts.get(k) || { name, count: 0 };
          cur.count++; counts.set(k, cur);
        }
      } catch (err) { row.hits[e.key] = null; console.error('engine', e.key, err.message); }
    }
    rows.push(row);
  }
  if (!total) throw new Error('all engines failed');
  const used = engines.filter((e) => rows.some((r) => r.hits[e.key] !== null && r.hits[e.key] !== undefined));
  const competitors = [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 8);
  return {
    niche: plan.niche, market: plan.market, questions: rows,
    engines: used.map(({ key, label }) => ({ key, label })),
    hits, total, score: Math.round((hits / total) * 100), competitors,
  };
}

module.exports = { run, mentions, norm };
