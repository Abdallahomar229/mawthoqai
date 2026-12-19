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
const PREFIX = /^(ال|شركه|مجموعه|عيادات|عياده|مطعم|متجر|مركز|مستشفي|مؤسسه|موسسه|مكتب)\s+/;
const tokens = (s) => norm(s).split(' ').filter(Boolean);
/* whole-word match only: «نور» must not match «النور» or «نوره» */
function hasPhrase(t, phrase) { return phrase && (' ' + t + ' ').includes(' ' + phrase + ' '); }
function stripAl(w) { return w.length > 4 && w.startsWith('ال') ? w.slice(2) : w; }
function mentions(text, brand, domain) {
  const t = norm(text);
  const b = norm(brand);
  if (!b) return false;
  if (hasPhrase(t, b)) return true;
  const core = b.replace(PREFIX, '');
  if (core !== b && core.length >= 4 && core.includes(' ') && hasPhrase(t, core)) return true;
  if (core !== b && core.length >= 5 && !core.includes(' ')) {
    const words = new Set(t.split(' ').map(stripAl));
    if (words.has(stripAl(core))) return true;
  }
  if (domain) {
    const raw = String(text || '').toLowerCase();
    if (raw.includes(domain.toLowerCase())) return true;
    const d = norm(domain.split('.')[0]);
    if (d.length >= 5 && /^[a-z0-9]+$/.test(d) && new RegExp('(^|[^a-z0-9])' + d + '([^a-z0-9]|$)').test(t)) return true;
  }
  return false;
}

/* names that are not competing businesses: generic words, products, drugs, platforms */
const GENERIC = new Set(['جوجل','google','chatgpt','gemini','فيسبوك','facebook','انستجرام','instagram','تيك توك','tiktok','يوتيوب','youtube','واتساب','whatsapp','امازون','amazon','نون','noon','طلبات','talabat','هنجرستيشن','careem','كريم','اوبر','uber','تريب ادفايزر','tripadvisor','خرائط جوجل','google maps','لا يوجد','غير متوفر','n/a','none']);
const GENERIC_WORDS = /^((عياداتك|عيادتك|متجرك|شركتك|مطعمك|افضل|احسن|اشهر|اقرب)( |$)|(ال)?(عيادات|متاجر|شركات|مطاعم|مراكز|مستشفيات|خدمات|منتجات|تطبيقات|مواقع)$)/;
function looksGeneric(name) {
  const n = norm(name);
  if (!n || n.length < 3 || GENERIC.has(n) || GENERIC_WORDS.test(n)) return true;
  if (/^(بوتوكس|فيلر|botox|filler|juvederm|جوفيدرم|restylane|ريستيلين|ليزر|laser|ايفون|iphone|سامسونج|samsung)$/.test(n)) return true;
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

/* Claude (free monthly API credits from the Ultra plan) first; when the credit
   runs out or Claude fails for any reason, fall back to Gemini automatically.
   After a billing/auth error Claude is skipped for 1 hour to avoid wasted calls. */
let claudeOffUntil = 0;
async function claude(env, prompt, { json = false } = {}) {
  const r = await timedFetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 2000, temperature: 0.4,
      messages: [{ role: 'user', content: json ? prompt + '\nأعد JSON صالحًا فقط دون أي نص آخر.' : prompt }] }),
  }, 45000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if ([400, 401, 402, 403].includes(r.status)) claudeOffUntil = Date.now() + 3600e3; // credit exhausted / bad key
    throw new Error('claude ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
  }
  return (j.content || []).map((c) => c.text || '').join('');
}
async function llm(env, prompt, opts = {}) {
  if (env.ANTHROPIC_API_KEY && Date.now() > claudeOffUntil) {
    try { return await claude(env, prompt, opts); }
    catch (e) { console.error('claude → gemini fallback:', e.message); }
  }
  if (!env.GEMINI_API_KEY) throw new Error('no AI key (ANTHROPIC_API_KEY / GEMINI_API_KEY)');
  return gemini(env, prompt, opts);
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
    const r = await timedFetch(site, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MawthoqAI-Audit/1.0; +https://mawthoqai.com)', 'Accept-Language': 'ar,en;q=0.8' }, redirect: 'follow' }, 8000);
    if (!r.ok) return '';
    const html = (await r.text()).slice(0, 200000);
    // Bot walls (Cloudflare "Just a moment", captcha, access denied) say nothing about the business: ignore them.
    if (/just a moment|cf-browser-verification|challenge-platform|attention required|access denied|verify you are human|enable javascript and cookies|ddos protection|captcha/i.test(html.slice(0, 20000))) return '';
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

/* second pass: keep only real businesses that compete in this niche/market
   (drops product names such as Juvederm and generic phrases such as «عياداتك») */
async function keepRealBusinesses(env, list, plan) {
  if (list.length < 2) return list;
  try {
    const out = jsonOf(await llm(env, `المجال: ${plan.niche || ''}. السوق: ${plan.market || ''}.
هذه أسماء ظهرت في إجابات ذكاء اصطناعي: ${list.map((c, i) => `${i + 1}) ${c.name}`).join(' ، ')}.
أبقِ فقط أسماء الشركات أو العلامات أو الأماكن الحقيقية المنافسة في هذا المجال. احذف أسماء المنتجات والأدوية والأجهزة والمنصات العامة والعبارات الوصفية.
أعد JSON فقط: {"keep":[أرقام الأسماء التي تبقى]}`, { json: true }));
    const keep = new Set((out.keep || []).map(Number));
    const kept = list.filter((_, i) => keep.has(i + 1));
    return kept.length ? kept : list;
  } catch { return list; }
}

async function run({ brand, site, niche, env }) {
  const domain = site ? new URL(site).hostname.replace(/^www\./, '') : '';
  const about = await siteSummary(site);

  const planPrompt = `أنت محلل تسويق. العلامة: "${brand}"${domain ? `، موقعها ${domain}` : ''}${about ? `، ووصف موقعها: ${about}` : ''}${niche ? `، ومجالها كما حدده صاحبها: ${niche}` : ''}.
${niche ? 'التزم بهذا المجال تمامًا. ' : ''}حدّد مجالها والسوق الأرجح (دولة أو مدينة عربية)، ثم اكتب 5 أسئلة حقيقية قصيرة يكتبها عميل محتمل لـChatGPT عند البحث عن خدمة أو منتج في هذا المجال وهذا السوق، دون ذكر اسم العلامة.
أعد JSON فقط بهذا الشكل: {"niche":"...","market":"...","questions":["...","...","...","...","..."]}`;
  if (!env.GEMINI_API_KEY && !env.ANTHROPIC_API_KEY) throw new Error('GEMINI_API_KEY missing');
  const plan = jsonOf(await llm(env, planPrompt, { json: true }));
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
  let competitors = [...counts.values()].filter((c) => !looksGeneric(c.name)).sort((a, b) => b.count - a.count).slice(0, 14);
  competitors = (await keepRealBusinesses(env, competitors, plan)).slice(0, 8);
  return {
    niche: plan.niche, market: plan.market, questions: rows,
    engines: used.map(({ key, label }) => ({ key, label })),
    hits, total, score: Math.round((hits / total) * 100), competitors,
  };
}

module.exports = { run, mentions, norm, looksGeneric };
