'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const audit = require('./lib/audit');
const { render, esc } = require('./lib/view');
const paypalSetup = require('./lib/paypal-setup');

const env = process.env;
const BASE = (env.BASE_URL || 'https://mawthoqai.com').replace(/\/$/, '');
const PORT = env.PORT || 3000;
let SECRET = env.SESSION_SECRET || '';

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10, idleTimeoutMillis: 300000, keepAlive: true, connectionTimeoutMillis: 8000,
});
pool.on('error', (e) => console.error('pg idle error', e.message));
const q = (text, params) => pool.query(text, params);

const PLANS = {
  report:  { name: 'تقرير الظهور', price: 99,  kind: 'once' },
  starter: { name: 'انطلاقة',      price: 299, kind: 'sub', articles: 4,  planEnv: 'PAYPAL_PLAN_STARTER' },
  growth:  { name: 'نمو',          price: 599, kind: 'sub', articles: 10, planEnv: 'PAYPAL_PLAN_GROWTH' },
  lead:    { name: 'ريادة',        price: 999, kind: 'sub', articles: 20, planEnv: 'PAYPAL_PLAN_LEAD' },
};

const app = express();
// Any async route error goes to the error handler instead of hanging the request.
for (const m of ['get', 'post']) {
  const orig = app[m].bind(app);
  app[m] = (...args) => args.length < 2 ? orig(...args)
    : orig(...args.map((h) => typeof h === 'function' ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next) : h));
}
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Cache-Control', 'no-store');
  next();
});

/* ---------- sessions ---------- */
function sign(v) { return v + '.' + crypto.createHmac('sha256', SECRET).update(v).digest('base64url'); }
function unsign(s) {
  if (!s || s.indexOf('.') < 0) return null;
  const v = s.slice(0, s.lastIndexOf('.'));
  const a = Buffer.from(sign(v)), b = Buffer.from(s);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? v : null;
}
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
async function startSession(res, userId) {
  const id = crypto.randomBytes(24).toString('base64url');
  await q('insert into sessions(id,user_id,expires_at) values($1,$2,now()+interval \'60 days\')', [id, userId]);
  res.cookie('mai', sign(id), { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 60 * 864e5, path: '/' });
}
app.use(async (req, res, next) => {
  req.user = null;
  const sid = unsign(cookies(req).mai);
  if (sid) {
    try {
      const r = await q('select u.* from sessions s join users u on u.id=s.user_id where s.id=$1 and s.expires_at>now()', [sid]);
      req.user = r.rows[0] || null; req.sid = sid;
    } catch (e) { console.error(e.message); }
  }
  if (req.user) {
    // Signed-in visitors: public pages show «لوحتي / Dashboard» instead of «دخول / Log in», and are never cached.
    res.set('Cache-Control', 'private, no-store'); res.vary('Cookie');
    const send = res.send.bind(res);
    res.send = (body) => {
      if (typeof body === 'string' && body.startsWith('<!doctype')) {
        body = body
          .replace(/<a ([^>]*)href="\/login\?lang=ar"([^>]*)>دخول<\/a>/g, '<a $1href="/app"$2>لوحتي</a>')
          .replace(/<a ([^>]*)href="\/login\?lang=en"([^>]*)>Log in<\/a>/g, '<a $1href="/app?lang=en"$2>Dashboard</a>')
          .replace(/<a href="\/app" class="topnav-cta">دخول<\/a>/g, '<a href="/app" class="topnav-cta">لوحتي</a>')
          .replace(/<a href="\/app" class="topnav-cta">Log in<\/a>/g, '<a href="/app?lang=en" class="topnav-cta">Dashboard</a>');
      }
      return send(body);
    };
  }
  next();
});
const needUser = (req, res, next) => req.user ? next() : res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));

/* ---------- rate limit ---------- */
const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < ms);
  arr.push(now); hits.set(key, arr);
  return arr.length > max;
}
setInterval(() => hits.clear(), 6 * 3600e3).unref();

/* ---------- email ---------- */
let smtp = null;
async function sendMail(to, subject, html) {
  if (env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'موثوق AI <ai@mawthoqpost.com>', to: [to], subject, html, reply_to: env.REPLY_TO || 'ai@mawthoqpost.com' }),
    });
    if (r.ok) return;
    console.error('resend', r.status, await r.text());
  }
  /* fallback: the server's own mail (Exim) with DKIM for mawthoqai.com */
  if (!smtp) smtp = require('nodemailer').createTransport({ sendmail: true, newline: 'unix', path: '/usr/sbin/sendmail' });
  await smtp.sendMail({ from: '"موثوق AI" <hello@mawthoqai.com>', replyTo: env.REPLY_TO || 'ai@mawthoqpost.com', to, subject, html });
}
const mailShell = (body) => `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.9;color:#020817;max-width:560px;margin:auto">
<p style="font-weight:bold;font-size:18px;color:#2563eb">موثوق AI</p>${body}
<p style="color:#5c6b80;font-size:13px;margin-top:28px">فريق موثوق AI — من عائلة موثوق بوست</p></div>`;

const mailShellEn = (body) => `<div dir="ltr" style="font-family:Arial,sans-serif;line-height:1.7;color:#020817;max-width:560px;margin:auto">
<p style="font-weight:bold;font-size:18px;color:#2563eb">Mawthoq AI</p>${body}
<p style="color:#5c6b80;font-size:13px;margin-top:28px">The Mawthoq AI team — part of the Mawthoq Post family</p></div>`;
/* ---------- pages ---------- */
const page = (name, vars) => render(name, vars);
/* ---------- SEO head: canonical, hreflang, Open Graph, JSON-LD ---------- */
const attr = (v) => esc(v);
function seoHead({ path: p, title, description, lang, alt, type = 'website', ld = [] }) {
  const url = BASE + p;
  return [
    `<link rel="canonical" href="${attr(url)}">`,
    ...(alt ? [`<link rel="alternate" hreflang="ar" href="${BASE}/">`, `<link rel="alternate" hreflang="en" href="${BASE}/en">`, `<link rel="alternate" hreflang="x-default" href="${BASE}/">`] : []),
    `<meta property="og:type" content="${type}">`, `<meta property="og:site_name" content="موثوق AI">`,
    `<meta property="og:url" content="${attr(url)}">`, `<meta property="og:title" content="${attr(title)}">`,
    `<meta property="og:description" content="${attr(description)}">`, `<meta property="og:image" content="${BASE}/og.png">`,
    `<meta property="og:locale" content="${lang === 'en' ? 'en_US' : 'ar_AR'}">`, `<meta name="twitter:card" content="summary_large_image">`,
    ...ld.map((o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`),
  ].join('\n');
}
const ORG = { '@context': 'https://schema.org', '@type': 'Organization', name: 'Mawthoq AI', alternateName: 'موثوق AI', url: BASE,
  logo: BASE + '/icon-512.png', parentOrganization: { '@type': 'Organization', name: 'Mawthoq Post', url: 'https://mawthoqpost.com' },
  contactPoint: { '@type': 'ContactPoint', email: 'ai@mawthoqpost.com', contactType: 'sales', availableLanguage: ['ar', 'en'] } };
function faqLd(view) {
  const full = fs.readFileSync(path.join(__dirname, 'views', view + '.html'), 'utf8');
  const html = (full.split('id="faq"')[1] || '').split('</section>')[0];
  const re = /<h3[^>]*>([\s\S]*?)<\/h3>(?:<\/summary>)?<p[^>]*>([\s\S]*?)<\/p>/g; const items = []; let m;
  const txt = (x) => x.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  while ((m = re.exec(html))) items.push({ '@type': 'Question', name: txt(m[1]), acceptedAnswer: { '@type': 'Answer', text: txt(m[2]) } });
  return items.length ? { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: items } : null;
}
const offers = (cur) => Object.values(PLANS).map((p) => ({ '@type': 'Offer', name: p.name, price: p.price, priceCurrency: cur }));
const homeSeo = {};
for (const [view, p, lang, title, description] of [
  ['home-ar', '/', 'ar', 'موثوق AI — اظهر في إجابات ChatGPT وGemini بالعربية', 'نقيس ظهور علامتك في إجابات الذكاء الاصطناعي ونرفعه بمقالات على مواقع عربية قوية. ابدأ بفحص مجاني.'],
  ['home-en', '/en', 'en', 'Mawthoq AI — Get named in Arabic AI answers', 'We measure your brand visibility in ChatGPT, Gemini and Google AI answers across the Arab world, and raise it with articles on strong Arabic sites.']]) {
  const service = { '@context': 'https://schema.org', '@type': 'Service', name: lang === 'en' ? 'AI answer visibility (GEO/AEO) for Arabic brands' : 'رفع ظهور العلامات في إجابات الذكاء الاصطناعي بالعربية',
    provider: { '@type': 'Organization', name: 'Mawthoq AI', url: BASE }, areaServed: ['SA', 'AE', 'KW', 'QA', 'BH', 'OM', 'EG'], offers: offers('USD') };
  homeSeo[view] = { title, description, seo: seoHead({ path: p, title, description, lang, alt: true, ld: [ORG, service, faqLd(view)].filter(Boolean) }) };
}
app.get('/', (req, res) => res.send(page('home-ar', homeSeo['home-ar'])));
app.get('/en', (req, res) => res.send(page('home-en', homeSeo['home-en'])));

/* ---------- audit ---------- */
app.post('/api/audit', async (req, res) => {
  const en = req.body.lang === 'en';
  const brand = String(req.body.brand || '').trim().slice(0, 80);
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
  let site = String(req.body.site || '').trim().slice(0, 200);
  const niche = String(req.body.niche || '').trim().slice(0, 80);
  if (brand.length < 2) return res.status(400).json({ error: en ? 'Enter your brand name.' : 'اكتب اسم علامتك.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: en ? 'Enter a valid email.' : 'اكتب بريدًا صحيحًا.' });
  if (site && !/^https?:\/\//i.test(site)) site = 'https://' + site;
  if (limited('a:' + req.ip, 4, 3600e3) || limited('e:' + email, 3, 86400e3))
    return res.status(429).json({ error: en ? 'Too many checks. Try again later.' : 'وصلت للحد المسموح من الفحوص، حاول لاحقًا.' });
  try {
    const id = crypto.randomBytes(9).toString('base64url');
    await q('insert into audits(id,brand,email,site,lang,status,ip,niche) values($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, brand, email, site || null, en ? 'en' : 'ar', 'running', req.ip, niche || null]);
    const src = String(req.body.src || '').replace(/[^\w.-]/g, '').slice(0, 60);
    await q(`insert into leads(email,source) values($1,$2) on conflict (email) do nothing`, [email, 'audit' + (src ? ':' + src : '')]);
    res.json({ url: '/r/' + id });
    runAudit(id).catch((e) => console.error('audit', id, e));
  } catch (e) {
    console.error(e); res.status(500).json({ error: en ? 'Something went wrong.' : 'حدث خطأ، حاول مرة أخرى.' });
  }
});

async function runAudit(id) {
  const a = (await q('select * from audits where id=$1', [id])).rows[0];
  try {
    const result = await audit.run({ brand: a.brand, site: a.site, niche: a.niche, env });
    await q('update audits set status=$2,result=$3,score=$4,finished_at=now() where id=$1',
      [id, 'done', result, result.score]);
    const tops = (result.competitors || []).slice(0, 3).map((c) => esc(c.name)).join('، ');
    const btn = (t) => `<p><a href="${BASE}/r/${id}" style="background:#2563eb;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">${t}</a></p>`;
    if (a.lang === 'en') await sendMail(a.email, `${a.brand}: your AI visibility result`, mailShellEn(
      `<p>Hi,</p><p>Your check for <b>${esc(a.brand)}</b> is done: you appear in <b>${result.score}%</b> of the AI answers we checked.</p>
       ${tops ? `<p>Brands named instead of you: <b>${tops.replace(/، /g, ', ')}</b>.</p>` : ''}${btn('View the full report')}
       <p>Want to be the name they recommend? Start with Starter at <b>$209</b>/month for the first 3 months (launch offer, first 10 clients): <a href="${BASE}/subscribe?plan=starter&lang=en">subscribe</a>.</p>`));
    else await sendMail(a.email, `نتيجة فحص ظهور ${a.brand} في إجابات الذكاء الاصطناعي`, mailShell(
      `<p>أهلًا،</p><p>انتهى فحص ظهور <b>${esc(a.brand)}</b>: تظهر علامتك في <b>${result.score}%</b> من الإجابات التي فحصناها.</p>
       ${tops ? `<p>العلامات التي رشّحتها الإجابات بدلًا منك: <b>${tops}</b>.</p>` : ''}${btn('اعرض التقرير كاملًا')}
       <p>تريد أن تكون أنت الاسم المرشّح؟ ابدأ بباقة «انطلاقة» بـ <b>209$</b> شهريًا لأول 3 أشهر (عرض الإطلاق لأول 10 عملاء): <a href="${BASE}/subscribe?plan=starter">اشترك الآن</a>.</p>`));
  } catch (e) {
    await q('update audits set status=$2,error=$3,finished_at=now() where id=$1', [id, 'failed', String(e.message || e).slice(0, 500)]);
    throw e;
  }
}

app.get('/r/:id', async (req, res, next) => {
  const a = (await q('select * from audits where id=$1', [req.params.id])).rows[0];
  if (!a) return next();
  const en = a.lang === 'en';
  const T = (ar, eng) => en ? eng : ar;
  const date = new Intl.DateTimeFormat(en ? 'en-GB' : 'ar-EG-u-nu-latn', { dateStyle: 'long', timeZone: 'Africa/Cairo' }).format(a.created_at);
  if (a.status !== 'done') {
    const failed = a.status === 'failed';
    const wrap = (h) => en ? h.replace('<div class=', '<div dir="ltr" lang="en" class=') : h;
    return res.send(page('simple', {
      title: T('فحص ظهور ', 'Visibility check: ') + a.brand,
      body: wrap(failed
        ? `<div class="notice" ${a.retries < 3 ? 'data-poll="45"' : ''}>${T('الفحص تأخر بسبب ضغط على أدوات الذكاء الاصطناعي. نعيد المحاولة تلقائيًا ونرسل النتيجة إلى بريدك فور جاهزيتها.', 'The check was delayed by load on the AI tools. We retry automatically and email you the result as soon as it is ready.')}</div>`
        : `<div class="card center-col" style="padding:48px" data-poll><span class="spinner"></span><h1 class="h1-sm">${T('نفحص ظهور', 'Checking')} ${esc(a.brand)} ${T('الآن', 'now')}</h1><p class="muted">${T('يستغرق الفحص دقيقة إلى دقيقتين. ستُحدَّث الصفحة تلقائيًا، وسنرسل النتيجة إلى بريدك أيضًا.', 'This takes one to two minutes. The page refreshes by itself, and we also email you the result.')}</p></div>`),
    }));
  }
  const r = a.result;
  if (en) r.engines = r.engines.map((e) => ({ ...e, label: String(e.label).replace('بحث جوجل', 'Google Search') }));
  const pill = (v) => v === true ? `<span class="pill yes">${T('ذُكرت', 'Mentioned')}</span>` : v === false ? `<span class="pill no">${T('لم تُذكر', 'Not mentioned')}</span>` : `<span class="pill off">${T('لم يُفحص', 'Not checked')}</span>`;
  const top = r.competitors[0];
  res.send(page(en ? 'result-en' : 'result', {
    brand: a.brand, date, score: r.score, qCount: r.questions.length,
    headerNote: T('أُرسلت نسخة من التقرير إلى بريدك', 'A copy was sent to your email'),
    headline: r.score === 0 ? T('لا تظهر في الإجابات التي فحصناها بعد', 'is not in the answers we checked yet') : T(`تظهر في <span class="lat">${r.hits}</span> من <span class="lat">${r.total}</span> إجابات`, `appears in ${r.hits} of ${r.total} answers`),
    enginesText: r.engines.map((e) => `<bdi>${esc(e.label)}</bdi>`).join(T(' وكذلك ', ' and ')),
    topCompetitorLine: top ? `${T('أكثر علامة ذُكرت', 'Most mentioned')}: ${esc(top.name)} (<span class="lat">${top.count}/${r.total}</span>)` : T('لم تُذكر علامات محددة كثيرًا', 'No brand was mentioned often'),
    engineHeads: r.engines.map((e) => `<th class="lat">${esc(e.label)}</th>`).join(''),
    rows: r.questions.map((x) => `<tr><td>${esc(x.q)}</td>${r.engines.map((e) => `<td data-label="${esc(e.label)}">${pill(x.hits[e.key])}</td>`).join('')}</tr>`).join(''),
    competitors: r.competitors.slice(0, 6).map((c) => `<div class="row-between"><span>${esc(c.name)}</span><span class="lat" style="font-weight:700">${c.count}/${r.total}</span></div>`).join('')
      || `<p class="muted" style="margin:0">${T('لم تتكرر علامات بعينها في الإجابات، وهذه فرصة لأن تكون أول اسم يُذكر.', 'No brand repeats across the answers: a chance to become the first name mentioned.')}</p>`,
    pendingBlock: '',
    meaning: (() => {
      const v = r.score === 0 ? T('حين يسأل عملاؤك أدوات الذكاء الاصطناعي، لا يظهر اسمك في أي إجابة، وتذهب الترشيحات كلها لغيرك.', 'When customers ask AI tools, your name does not appear in any answer: every recommendation goes to someone else.')
        : r.score < 50 ? T('تظهر في أقل من نصف الإجابات؛ أغلب من يسأل لا يسمع باسمك، وهذه فجوة يمكن سدّها بمقالات ذكر على مواقع موثوقة.', 'You appear in less than half the answers: most people who ask never hear your name. Mention articles on trusted sites close this gap.')
        : T('ظهورك جيد، والخطوة التالية تثبيته ورفعه قبل أن يسبقك المنافسون إلى الأسئلة نفسها.', 'Your visibility is solid. The next step is to lock it in before competitors take the same questions.');
      const stat = (n, l) => `<div style="flex:1 1 0;min-width:0;background:#f5f7fa;border-radius:12px;padding:12px 14px"><div class="lat" style="font-size:24px;font-weight:800;color:#0d1030">${n}</div><div class="muted small">${l}</div></div>`;
      return `<div class="notice" style="margin:18px 0 0">${v}</div><div style="display:flex;gap:8px;margin-top:16px">${stat(r.total, T('إجابة فحصناها', 'answers checked'))}${stat(r.hits, T('إجابة ذكرتك', 'answers naming you'))}${stat(r.competitors.length, T('منافس ظهر بدلًا منك', 'competitors named instead'))}</div>`;
    })(),
    actions: (() => {
      const url = `${BASE}/r/${a.id}`;
      const msg = T(`فحصت ظهور ${a.brand} في إجابات ChatGPT وGemini: ${r.score}%. افحص علامتك مجانًا: ${BASE}`, `I checked ${a.brand} in ChatGPT and Gemini answers: ${r.score}%. Check yours free: ${BASE}/en`);
      const btn = 'display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:9px 14px;border-radius:10px;font-size:14px;font-weight:700;border:1px solid #c7d7fe;background:#fff;color:#1d4ed8';
      const comp = top ? `<a style="${btn}" href="${en ? '/en' : '/'}?brand=${encodeURIComponent(top.name)}#audit-form">${T('افحص', 'Check')} ${esc(top.name)}</a>` : '';
      const refine = `<details style="margin-top:14px;font-size:14px;text-align:start"><summary style="cursor:pointer;color:#5c6b80">${T('الأسئلة لا تخص مجالك؟ صحّحه وأعد الفحص', 'Questions off-topic? Set your industry and re-check')}</summary>
        <form class="refine" data-brand="${esc(a.brand)}" data-email="${esc(a.email)}" data-site="${esc(a.site || '')}" data-lang="${en ? 'en' : 'ar'}" style="display:flex;gap:8px;margin-top:10px">
        <input name="niche" required maxlength="80" aria-label="${T('مجال نشاطك', 'Your industry')}" class="field" style="flex:1;height:42px" placeholder="${T('مثال: عيادات أسنان في الرياض', 'e.g. dental clinics in Riyadh')}">
        <button class="btn" type="submit" style="padding:9px 14px;font-size:14px">${T('أعد الفحص', 'Re-check')}</button></form><p class="refine-msg muted small" style="margin:6px 0 0"></p></details>`;
      return refine + `<div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:14px">${comp}<a style="${btn}" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(msg)}">${T('شارك عبر واتساب', 'Share on WhatsApp')}</a></div>`;
    })(),
  }));
});

/* ---------- background jobs ---------- */
// 1) the failed-audit page promises a retry, so actually retry (max 3, within 24h); also rescue audits stuck by a restart.
async function retryAudits() {
  const r = await q(`update audits set status='running', retries=retries+1
    where id in (select id from audits where retries<3 and created_at>now()-interval '24 hours'
      and (status='failed' or (status='running' and created_at<now()-interval '15 minutes')) limit 3) returning id`);
  for (const a of r.rows) await runAudit(a.id).catch((e) => console.error('retry', a.id, e.message));
}
// 2) two short follow-ups to audit leads who have not paid (day 2 and day 5); one click stops them.
const unsubLink = (email) => `${BASE}/unsub?e=${encodeURIComponent(sign(email))}`;
async function followUps() {
  const due = await q(`select distinct on (a.email) a.* from audits a
    left join leads l on l.email=a.email
    where a.status='done' and coalesce(l.unsub,false)=false and a.followup<2
      and ((a.followup=0 and a.finished_at<now()-interval '2 days') or (a.followup=1 and a.finished_at<now()-interval '5 days'))
      and a.finished_at>now()-interval '14 days'
      and a.created_at>'2026-12-18 13:00+00' and a.email<>coalesce($1,'')
      and not exists (select 1 from users u join subscriptions s on s.user_id=u.id where u.email=a.email and s.status in ('active','paid'))
    order by a.email, a.finished_at desc limit 20`, [(env.ADMIN_EMAIL || '').toLowerCase()]);
  for (const a of due.rows) {
    const first = a.followup === 0, link = `${BASE}/r/${a.id}`;
    const body = first
      ? `<p>أهلًا،</p><p>فحصنا قبل يومين ظهور <b>${esc(a.brand)}</b> في إجابات الذكاء الاصطناعي، وكانت النتيجة <b>${a.score}%</b>. كل أسبوع يمر يذكر فيه ChatGPT منافسيك بدلًا منك هو عميل يذهب إليهم.</p>
         <p>أسهل بداية: باقة «انطلاقة» بـ <b>${Math.round(299 * 0.7)}$</b> شهريًا لأول 3 أشهر (عرض الإطلاق)، وننشر أول مقال ذكر خلال أسبوع.</p>
         <p><a href="${BASE}/subscribe?plan=starter" style="background:#2563eb;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">ابدأ الآن</a> &nbsp; <a href="${link}">راجع تقريرك</a></p>`
      : `<p>أهلًا،</p><p>تذكير أخير بخصوص تقرير <b>${esc(a.brand)}</b>: عرض الإطلاق (خصم 30% لأول 3 أشهر) متاح لأول 10 عملاء فقط.</p>
         <p>لديك سؤال قبل البدء؟ ردّ على هذه الرسالة مباشرة ونجيبك.</p>
         <p><a href="${BASE}/#pricing" style="background:#2563eb;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">قارن الباقات</a></p>`;
    if (a.lang === 'en') {
      const en = first
        ? `<p>Hi,</p><p>Two days ago we checked how <b>${esc(a.brand)}</b> shows up in AI answers: <b>${a.score}%</b>. Every week ChatGPT names your competitors instead of you is a customer going to them.</p>
           <p>Easiest start: the Starter plan at <b>$${Math.round(299 * 0.7)}</b>/month for the first 3 months (launch offer). Your first mention article goes live within a week.</p>
           <p><a href="${BASE}/subscribe?plan=starter&lang=en" style="background:#2563eb;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">Start now</a> &nbsp; <a href="${link}">Review your report</a></p>`
        : `<p>Hi,</p><p>Last reminder about the <b>${esc(a.brand)}</b> report: the launch offer (30% off the first 3 months) is for the first 10 clients only.</p><p>Questions before you start? Just reply to this email.</p>
           <p><a href="${BASE}/en#pricing" style="background:#2563eb;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">Compare plans</a></p>`;
      try {
        await sendMail(a.email, first ? `${a.brand} in AI answers: the next step` : `Last reminder: launch offer for ${a.brand}`,
          mailShellEn(en + `<p style="font-size:12px;color:#94a3b8">No more emails? <a href="${unsubLink(a.email)}" style="color:#94a3b8">Stop them in one click</a></p>`));
        await q('update audits set followup=followup+1 where email=$1 and status=$2', [a.email, 'done']);
      } catch (e) { console.error('followup', a.email, e.message); }
      continue;
    }
    try {
      await sendMail(a.email, first ? `نتيجة ${a.brand} في إجابات الذكاء الاصطناعي — الخطوة التالية` : `آخر تذكير: عرض الإطلاق لـ ${a.brand}`,
        mailShell(body + `<p style="font-size:12px;color:#94a3b8">لا تريد رسائل أخرى؟ <a href="${unsubLink(a.email)}" style="color:#94a3b8">أوقفها بضغطة</a></p>`));
      await q('update audits set followup=followup+1 where email=$1 and status=$2', [a.email, 'done']);
    } catch (e) { console.error('followup', a.email, e.message); }
  }
}
app.get('/unsub', async (req, res) => {
  const email = unsign(String(req.query.e || ''));
  if (email) await q(`insert into leads(email,source,unsub) values($1,'unsub',true) on conflict (email) do update set unsub=true`, [email]);
  res.send(page('simple', { title: 'تم الإيقاف', body: '<div class="card center-col" style="padding:48px"><h1 class="h1-sm">أوقفنا رسائل المتابعة</h1><p class="muted">لن نرسل لك رسائل أخرى. تقريرك يبقى متاحًا متى شئت.</p></div>' }));
});
// 3) daily digest to the owner (~8:00 Cairo): yesterday's free checks, new leads and payments, so sales follow-up starts each morning.
async function dailyDigest() {
  if (!env.ADMIN_EMAIL) return;
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Africa/Cairo' }).format(new Date()));
  if (h !== 8) return;
  const day = new Date().toISOString().slice(0, 10);
  const done = await q(`insert into settings(key,value) values('DIGEST_LAST',$1) on conflict (key) do update set value=$1 where settings.value<>$1 returning key`, [day]);
  if (!done.rows.length) return; // already sent today
  const [aud, pays] = await Promise.all([
    q(`select a.brand,a.email,a.score,a.status,a.lang,coalesce(l.source,'') src from audits a left join leads l on l.email=a.email where a.created_at>now()-interval '24 hours' order by a.created_at desc limit 50`),
    q(`select s.plan,s.status,u.email from subscriptions s join users u on u.id=s.user_id where s.created_at>now()-interval '24 hours'`),
  ]);
  if (!aud.rows.length && !pays.rows.length) return;
  const rows = aud.rows.map((a) => `<tr><td>${esc(a.brand)}</td><td style="direction:ltr">${esc(a.email)}</td><td>${a.score == null ? esc(a.status) : a.score + '%'}</td><td>${esc(a.src.replace(/^audit:?/, '') || 'مباشر')}</td></tr>`).join('');
  const p = pays.rows.map((x) => `<li>${esc((PLANS[x.plan] || {}).name || x.plan)} — ${esc(x.email)}</li>`).join('');
  await sendMail(env.ADMIN_EMAIL, `موثوق AI — ملخص أمس: ${aud.rows.length} فحص، ${pays.rows.length} دفع`, mailShell(
    `${p ? `<p><b>مدفوعات جديدة:</b></p><ul>${p}</ul>` : ''}
     <p><b>فحوص آخر 24 ساعة (${aud.rows.length}):</b></p>
     <table style="border-collapse:collapse;font-size:13px" cellpadding="6" border="1"><tr><th>العلامة</th><th>البريد</th><th>النتيجة</th><th>المصدر</th></tr>${rows}</table>
     <p><a href="${BASE}/admin/clients">لوحة العملاء</a></p>`));
}
function startJobs() {
  const run = (fn) => fn().catch((e) => console.error('job', e.message));
  setInterval(() => run(retryAudits), 10 * 60e3).unref();
  setInterval(() => run(followUps), 60 * 60e3).unref();
  setInterval(() => run(dailyDigest), 15 * 60e3).unref();
  setTimeout(() => { run(retryAudits); run(followUps); }, 30e3).unref();
}
async function migrate() {
  try { await q(fs.readFileSync(path.join(__dirname, 'db.sql'), 'utf8')); } catch (e) { console.error('migrate', e.message); }
}

/* public pages language: ?lang= (remembered), else cookie, else Arabic */
function pubLang(req, res) {
  const v = req.query.lang;
  if (v === 'en' || v === 'ar') { res.cookie('mai_lang', v, { maxAge: 365 * 864e5, sameSite: 'lax', secure: true }); return v; }
  const c = cookies(req).mai_lang; return c === 'en' ? 'en' : 'ar';
}

/* ---------- auth ---------- */
app.get('/login', (req, res) => req.user ? res.redirect(safeNext(req.query.next)) : res.send(page(pubLang(req, res) === 'en' ? 'login-en' : 'login', {
  title: pubLang(req, res) === 'en' ? 'Log in — Mawthoq AI' : 'الدخول إلى لوحتك — موثوق AI', next: esc(String(req.query.next || '/app')), google: env.GOOGLE_CLIENT_ID ? '' : 'style="display:none"', msg: '',
})));
app.post('/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const next = safeNext(req.body.next);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || limited('l:' + req.ip, 6, 3600e3))
    return res.send(page(pubLang(req, res) === 'en' ? 'login-en' : 'login', { title: pubLang(req, res) === 'en' ? 'Log in — Mawthoq AI' : 'الدخول إلى لوحتك — موثوق AI', next: esc(next), google: env.GOOGLE_CLIENT_ID ? '' : 'style="display:none"', msg: `<div class="notice">${pubLang(req, res) === 'en' ? 'Enter a valid email and try again.' : 'اكتب بريدًا صحيحًا وحاول مرة أخرى.'}</div>` }));
  await sendLoginLink(email, next);
  const enL = pubLang(req, res) === 'en';
  const mailIcon = '<div style="width:56px;height:56px;border-radius:16px;background:#eff4ff;display:flex;align-items:center;justify-content:center;margin:0 auto 8px"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg></div>';
  res.send(page('simple', { title: enL ? 'Check your email — Mawthoq AI' : 'تحقق من بريدك — موثوق AI', body: enL
    ? `<div class="card center-col" style="padding:48px" dir="ltr" lang="en">${mailIcon}<h1 class="h1-sm">Check your email</h1><p class="muted">We sent a login link to <b class="lat" style="color:#020817">${esc(email)}</b>. It works once, for 24 hours. Not there in a minute? Check spam or promotions.</p><a class="small" href="/login?lang=en">Use a different email</a></div>`
    : `<div class="card center-col" style="padding:48px">${mailIcon}<h1 class="h1-sm">تحقق من بريدك</h1><p class="muted">أرسلنا رابط الدخول إلى <b class="lat" style="color:#020817;direction:ltr;unicode-bidi:isolate">${esc(email)}</b>. يعمل مرة واحدة ولمدة 24 ساعة. لم يصل خلال دقيقة؟ راجع الرسائل غير المرغوبة أو العروض.</p><a class="small" href="/login">استخدم بريدًا آخر</a></div>` }));
});
async function sendLoginLink(email, next) {
  const token = crypto.randomBytes(24).toString('base64url');
  await q('insert into login_tokens(token,email,next,expires_at) values($1,$2,$3,now()+interval \'24 hours\')', [token, email, next]);
  await sendMail(email, 'رابط الدخول إلى موثوق AI', mailShell(
    `<p>اضغط الزر للدخول إلى لوحتك. الرابط صالح لمدة 24 ساعة ولمرة واحدة.</p>
     <p><a href="${BASE}/auth/magic?t=${token}" style="background:#2563eb;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">ادخل إلى لوحتك</a></p>`));
}
function safeNext(n) { n = String(n || '/app'); return n.startsWith('/') && !n.startsWith('//') ? n : '/app'; }
async function userFor(email, name) {
  const r = await q(`insert into users(email,name) values($1,$2) on conflict (email) do update set name=coalesce(users.name,excluded.name) returning *`, [email, name || null]);
  return r.rows[0];
}
app.get('/auth/magic', async (req, res) => {
  const r = await q('update login_tokens set used_at=now() where token=$1 and used_at is null and expires_at>now() returning *', [String(req.query.t || '')]);
  if (!r.rows[0]) return res.send(page('simple', { title: 'انتهى رابط الدخول — موثوق AI', body: `<div class="card center-col" style="padding:48px"><h1 class="h1-sm">انتهت صلاحية رابط الدخول</h1><p class="muted">الرابط يعمل مرة واحدة ولمدة 24 ساعة. اطلب رابطًا جديدًا وسيصلك خلال دقيقة.</p><a class="btn" href="/login">اطلب رابطًا جديدًا</a><p class="muted small" dir="ltr" lang="en" style="margin-top:20px">This login link has expired. <a href="/login?lang=en">Request a new one</a>.</p></div>` }));
  const u = await userFor(r.rows[0].email);
  await startSession(res, u.id);
  res.redirect(r.rows[0].next || '/app');
});
app.get('/auth/google', (req, res) => {
  if (!env.GOOGLE_CLIENT_ID) return res.redirect('/login');
  const state = sign(safeNext(req.query.next));
  res.cookie('mai_st', state, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 600e3 });
  const p = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: BASE + '/auth/google/callback', response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + p);
});
app.get('/auth/google/callback', async (req, res) => {
  try {
    if (!req.query.state || req.query.state !== cookies(req).mai_st) throw new Error('state');
    const next = unsign(String(req.query.state)) || '/app';
    const t = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: String(req.query.code), client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: BASE + '/auth/google/callback', grant_type: 'authorization_code' }) })).json();
    const info = await (await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: 'Bearer ' + t.access_token } })).json();
    if (!info.email || !info.email_verified) throw new Error('email');
    const u = await userFor(info.email.toLowerCase(), info.name);
    await startSession(res, u.id);
    res.redirect(safeNext(next));
  } catch (e) { console.error('google', e.message); res.redirect('/login'); }
});
app.post('/logout', async (req, res) => {
  if (req.sid) await q('delete from sessions where id=$1', [req.sid]);
  res.clearCookie('mai'); res.redirect('/');
});

/* ---------- onboarding & dashboard ---------- */
// Language: ?lang= (remembered in a cookie), else the cookie, else the language of the user's latest free check.
async function userLang(req, res) {
  const qv = req.query.lang;
  if (qv === 'en' || qv === 'ar') { res.cookie('mai_lang', qv, { maxAge: 365 * 864e5, sameSite: 'lax', secure: true }); return qv; }
  const c = cookies(req).mai_lang;
  if (c === 'en' || c === 'ar') return c;
  const a = (await q('select lang from audits where email=$1 order by created_at desc limit 1', [req.user.email])).rows[0];
  return a && a.lang === 'en' ? 'en' : 'ar';
}
const PLAN_EN = { report: 'Visibility Report', starter: 'Starter', growth: 'Growth', lead: 'Lead' };
app.get('/onboarding', needUser, async (req, res) => {
  const p = (await q('select * from profiles where user_id=$1', [req.user.id])).rows[0] || {};
  const last = (await q('select brand,site,result from audits where email=$1 and status=$2 order by created_at desc limit 1', [req.user.email, 'done'])).rows[0];
  const qs = p.questions || (last ? last.result.questions.map((x) => x.q) : []);
  const comps = p.competitors || (last ? (last.result.competitors || []).slice(0, 5).map((c) => c.name) : []);
  const en = (await userLang(req, res)) === 'en';
  res.send(page(en ? 'onboarding-en' : 'onboarding', {
    title: en ? 'Your visibility plan — Mawthoq AI' : 'خطة ظهورك — موثوق AI',
    brand: p.brand || (last && last.brand) || '', site: p.site || (last && last.site) || '', niche: p.niche || '', market: p.market || '',
    competitors: comps.join('\n'), questions: qs.join('\n'),
    hint: qs.length || comps.length ? `<p class="muted small" style="margin:0 0 10px">${en ? 'We suggested questions and competitors from your check. Edit them, or leave them and we will complete them.' : 'اقترحنا الأسئلة والمنافسين من نتيجة فحصك. عدّل ما تريد، أو اتركها لنكملها نحن.'}</p>`
      : `<p class="muted small" style="margin:0 0 10px">${en ? 'Not sure yet? Leave it empty and our team will suggest them after reviewing your market.' : 'لست متأكدًا؟ اتركها فارغة وسيقترحها فريقنا بعد دراسة سوقك.'}</p>`,
  }));
});
app.post('/onboarding', needUser, async (req, res) => {
  const lines = (v, n) => String(v || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, n);
  await q(`insert into profiles(user_id,brand,site,niche,market,competitors,questions,updated_at) values($1,$2,$3,$4,$5,$6,$7,now())
    on conflict (user_id) do update set brand=$2,site=$3,niche=$4,market=$5,competitors=$6,questions=$7,updated_at=now()`,
    [req.user.id, String(req.body.brand || '').slice(0, 80), String(req.body.site || '').slice(0, 200), String(req.body.niche || '').slice(0, 80),
     String(req.body.market || '').slice(0, 80), lines(req.body.competitors, 5), lines(req.body.questions, 10)]);
  notifyAdmin(`عميل حدّث خطة ظهوره: ${req.user.email} — ${String(req.body.brand || '').slice(0, 80)}`);
  const brand = String(req.body.brand || '').trim().slice(0, 80);
  const has = (await q(`select 1 from audits where email=$1 and (status='done' or (status='running' and created_at>now()-interval '15 minutes')) limit 1`, [req.user.email])).rows[0];
  if (brand.length >= 2 && !has) { // first visibility check runs by itself so the dashboard is never empty
    let site = String(req.body.site || '').trim().slice(0, 200); if (site && !/^https?:\/\//i.test(site)) site = 'https://' + site;
    const id = crypto.randomBytes(9).toString('base64url');
    await q('insert into audits(id,brand,email,site,lang,status,ip,niche) values($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, brand, req.user.email, site || null, (await userLang(req, res)) === 'en' ? 'en' : 'ar', 'running', req.ip, String(req.body.niche || '').slice(0, 80) || null]);
    runAudit(id).catch((e) => console.error('audit', id, e));
  }
  res.redirect('/app');
});
app.get('/app', needUser, async (req, res) => {
  const uid = req.user.id;
  const [p, sub, arts, last, run] = await Promise.all([
    q('select * from profiles where user_id=$1', [uid]),
    q(`select * from subscriptions where user_id=$1 order by created_at desc limit 1`, [uid]),
    q('select * from articles where user_id=$1 order by coalesce(published_at,created_at) desc limit 12', [uid]),
    q('select * from audits where email=$1 and status=$2 order by created_at desc limit 1', [req.user.email, 'done']),
    q(`select id from audits where email=$1 and status='running' and created_at>now()-interval '15 minutes' limit 1`, [req.user.email]),
  ]);
  let prof = p.rows[0];
  if (!prof && req.query.skip === '1') { // «Later» on onboarding: open the dashboard instead of looping back to the form
    const lb = last.rows[0];
    prof = (await q(`insert into profiles(user_id,brand,site,updated_at) values($1,$2,$3,now()) on conflict (user_id) do update set updated_at=now() returning *`,
      [uid, lb ? lb.brand : null, lb ? lb.site : null])).rows[0];
  }
  if (!prof) return res.redirect('/onboarding');
  const s = sub.rows[0];
  const plan = s && PLANS[s.plan];
  const mStart = new Date(); mStart.setUTCDate(1); mStart.setUTCHours(0, 0, 0, 0);
  const published = arts.rows.filter((a) => a.status === 'published' && a.published_at && a.published_at >= mStart).length;
  const en = (await userLang(req, res)) === 'en';
  const T = (ar, e) => en ? e : ar;
  const st = { published: [T('منشور', 'Published'), 'yes'], writing: [T('قيد الكتابة', 'Writing'), 'wait'], scheduled: [T('مجدول', 'Scheduled'), 'off'], review: [T('قيد النشر', 'Going live'), 'wait'] };
  const r = last.rows[0] && last.rows[0].result;
  const active = s && ['active', 'paid'].includes(s.status);
  res.send(page(en ? 'dashboard-en' : 'dashboard', {
    name: req.user.name || req.user.email, brand: prof.brand || T('علامتك', 'your brand'),
    planName: plan ? T(plan.name, PLAN_EN[s.plan]) : T('بدون باقة', 'No plan'),
    renew: active ? T('اشتراك نشط', 'Active') : `<a href="${T('/#pricing', '/en#pricing')}">${T('اختر باقة', 'Choose a plan')}</a>`,
    score: r ? r.score + '%' : run.rows[0] ? T('جارٍ…', 'Running…') : '—', published, target: plan && plan.articles ? plan.articles : '—',
    qHits: r ? r.questions.filter((x) => Object.values(x.hits).some((v) => v === true)).length : '—', qTotal: r ? r.questions.length : '—',
    articles: arts.rows.map((a) => `<div style="display:flex;gap:12px;align-items:flex-start;justify-content:space-between;font-size:15px;line-height:1.6"><span style="flex:1;min-width:0">${a.url ? `<a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.title)}</a>` : esc(a.title)}</span><span class="pill ${(st[a.status] || st.scheduled)[1]}" style="flex:none">${(st[a.status] || st.scheduled)[0]}</span></div>`).join('')
      || `<p class="muted" style="margin:0">${T('ستظهر هنا مقالات الذكر فور جدولتها.', 'Your mention articles appear here once scheduled.')}</p>`,
    questions: (prof.questions || []).map((x, i) => `<div class="row-between" style="font-size:15px;padding:10px 0;border-top:1px solid #f1f5f9"><span><span class="lat muted">${i + 1}.</span> ${esc(x)}</span></div>`).join('')
      || `<p class="muted">${T('لم تحدد أسئلتك بعد.', 'You have not set your questions yet.')} <a href="/onboarding">${T('حددها الآن', 'Set them now')}</a></p>`,
    upsell: (!r && !run.rows[0] ? `<div class="notice">${T('لم نفحص ظهورك بعد.', 'We have not checked your visibility yet.')} <a href="${T('/#audit', '/en#audit')}">${T('ابدأ فحصك المجاني الآن', 'Run your free check now')}</a></div>` : '') + (active ? '' : `<div class="notice">${T('ابدأ باقة شهرية لننشر مقالات الذكر ونقيس ظهورك كل شهر.', 'Start a monthly plan so we publish mention articles and measure your visibility every month.')} <a href="/subscribe?plan=growth">${T('ابدأ باقة نمو', 'Start Growth')}</a></div>`),
  }));
});

/* ---------- payments ---------- */
app.get('/subscribe', async (req, res) => {
  const key = PLANS[req.query.plan] ? req.query.plan : 'growth';
  const plan = PLANS[key];
  const yearly = plan.kind === 'sub' && req.query.cycle === 'year';
  const launch = plan.kind === 'sub' && !yearly && launchOpen;
  const planId = plan.kind !== 'sub' ? '' : env[paypalSetup.keyFor(key, yearly ? 'yearly' : launch ? 'launch' : 'monthly')] || '';
  const ready = env.PAYPAL_CLIENT_ID && (plan.kind === 'once' || planId);
  const price = yearly ? plan.price * 10 : plan.price;
  const en = pubLang(req, res) === 'en';
  const offer = en ? (plan.kind !== 'sub' ? '' : yearly
    ? `<p class="notice" style="margin:0">Yearly billing at the price of 10 months: you save $${plan.price * 2}.</p>`
    : launch ? `<p class="notice" style="margin:0">Launch offer for the first 10 clients: $${Math.round(plan.price * 0.7)}/month for the first 3 months (30% off), then $${plan.price}. Applied automatically at checkout.</p>` : '')
    : plan.kind !== 'sub' ? '' : yearly
    ? `<p class="notice" style="margin:0">الدفع السنوي بسعر 10 أشهر: توفّر <span class="lat">${plan.price * 2}$</span>.</p>`
    : launch ? `<p class="notice" style="margin:0">عرض الإطلاق لأول 10 عملاء: <span class="lat">${Math.round(plan.price * 0.7)}$</span> شهريًا لأول 3 أشهر (خصم 30%)، ثم <span class="lat">${plan.price}$</span>. يُطبَّق تلقائيًا عند الدفع.</p>` : '';
  const seg = (on, href, label) => `<a href="${href}" style="flex:1;text-align:center;padding:10px 8px;border-radius:9px;font-weight:700;font-size:15px;white-space:nowrap;${on ? 'background:#fff;color:#0d1030;box-shadow:0 1px 3px rgba(2,8,23,.12)' : 'color:#5c6b80'}">${label}</a>`;
  const cycles = plan.kind !== 'sub' ? '' : `<div role="tablist" style="display:flex;gap:4px;background:#eef2f7;padding:4px;border-radius:12px">${seg(!yearly, `/subscribe?plan=${key}`, en ? 'Monthly' : 'شهري')}${seg(yearly, `/subscribe?plan=${key}&cycle=year`, (en ? 'Yearly' : 'سنوي') + ` <span style="color:#047857;font-size:13px;white-space:nowrap">${en ? 'save 17%' : 'وفّر 17%'}</span>`)}</div>`;
  const PLAN_EN_S = { report: 'Visibility Report', starter: 'Starter', growth: 'Growth', lead: 'Lead' };
  let activeNote = '';
  if (req.user) {
    const act = (await q(`select plan from subscriptions where user_id=$1 and status in ('active','paid') order by id desc limit 1`, [req.user.id])).rows[0];
    if (act && PLANS[act.plan] && PLANS[act.plan].kind === 'sub' && plan.kind === 'sub')
      activeNote = `<p class="notice" style="margin:0">${en ? `You already have an active ${PLAN_EN_S[act.plan]} plan. <a href="/app">Go to your dashboard</a> — subscribe again only to change plans.` : `لديك اشتراك فعّال في باقة ${PLANS[act.plan].name}. <a href="/app">افتح لوحتك</a>، ولا تشترك مرة أخرى إلا لتغيير الباقة.`}</p>`;
  }
  res.send(page(en ? 'subscribe-en' : 'subscribe', {
    planKey: key, planName: en ? PLAN_EN_S[key] : plan.name, price,
    per: en ? (plan.kind === 'sub' ? (yearly ? '/year' : '/month') : 'one-time') : plan.kind === 'sub' ? (yearly ? 'سنويًا' : 'شهريًا') : 'مرة واحدة',
    clientId: esc(env.PAYPAL_CLIENT_ID || ''), planId: esc(planId), offer, cycles,
    emailField: req.user ? '' : `<div><label class="lbl" for="pp-email">${en ? 'Your email (we send your dashboard link here)' : 'بريدك (نرسل عليه رابط لوحتك)'}</label>`+'<input id="pp-email" class="field lat" type="email" autocomplete="email" placeholder="name@company.com" style="direction:ltr"></div>',
    kind: plan.kind, show: ready ? '' : 'style="display:none"', notReady: ready ? 'style="display:none"' : '',
    payTitle: ready ? (en ? 'Prefer another payment method?' : 'تفضّل طريقة دفع أخرى؟') : (en ? 'Subscribe now' : 'اشترك الآن'),
    cycle: yearly ? 'year' : 'month', reqEmail: esc(req.user ? req.user.email : ''),
    sent: req.query.sent ? `<p class="notice" style="margin:0;background:#ecfdf5;border-color:#a7f3d0;color:#065f46">${en ? 'Request received. We will email you the payment details within a few hours.' : 'وصلنا طلبك. نرسل لك تفاصيل الدفع على بريدك خلال ساعات.'}</p>` : '',
    active: activeNote,
    included: (() => {
      const F = en ? { report: ['Detailed visibility report vs your competitors', 'Questions your customers actually ask', 'A practical action plan'],
        starter: ['4 mention articles a month on strong sites', 'Monthly visibility report', 'Client dashboard'],
        growth: ['10 mention articles a month', 'Your site pages optimized for AI answers', 'Monthly report and dashboard'],
        lead: ['20 mention articles a month', 'Major Gulf newspapers', 'Weekly report'] }
        : { report: ['تقرير مفصل لظهورك مقابل منافسيك', 'الأسئلة التي يطرحها عملاؤك فعلًا', 'خطة عملية للبدء'],
        starter: ['4 مقالات ذكر شهريًا على مواقع قوية', 'تقرير ظهور شهري', 'لوحة متابعة'],
        growth: ['10 مقالات ذكر شهريًا', 'تحسين صفحات موقعك للإجابات', 'تقرير شهري ولوحة متابعة'],
        lead: ['20 مقال ذكر شهريًا', 'نشر في صحف خليجية كبرى', 'تقرير أسبوعي'] };
      const trust = en ? (plan.kind === 'sub' ? ['Cancel anytime from your dashboard', 'First article within a week'] : ['Delivered by email within 3 business days'])
        : (plan.kind === 'sub' ? ['إلغاء في أي وقت من لوحتك', 'أول مقال خلال أسبوع'] : ['يصلك على بريدك خلال 3 أيام عمل']);
      return `<ul class="feat" style="color:#334155">${F[key].map((x) => `<li>${x}</li>`).join('')}</ul>`
        + `<p class="muted small trust" style="margin:0;display:flex;flex-wrap:wrap;gap:6px 18px">${trust.map((x) => `<span>${x}</span>`).join('')}</p>`;
    })(),
  }));
});
// Launch offer (30% off 3 months) stays open until 10 paid subscriptions exist.
let launchOpen = true;
async function refreshLaunch() {
  try { launchOpen = (await q(`select count(*)::int n from subscriptions where plan<>'report' and status in ('active','paid')`)).rows[0].n < 10; } catch {}
}
async function saveSetting(k, v) {
  await q('insert into settings(key,value) values($1,$2) on conflict (key) do update set value=$2,updated_at=now()', [k, v]);
  process.env[k] = v;
}
let paypalStatus = '';
async function setupPaypal() {
  try {
    const r = await paypalSetup.ensure(env, saveSetting, BASE);
    paypalStatus = r.skipped ? '' : r.made.length ? 'أُنشئت خطط PayPal تلقائيًا: ' + r.made.length : 'خطط PayPal جاهزة';
  } catch (e) { paypalStatus = 'تعذر إنشاء خطط PayPal: ' + e.message; console.error('paypal setup', e.message); }
}
// The buyer is the signed-in user, or (guest checkout) the email typed on the subscribe page.
const validBuyer = (req) => !!req.user || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(req.body.email || '').trim());
async function buyer(req, res) {
  if (req.user) return { user: req.user, isNew: false };
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  const existed = (await q('select id from users where email=$1', [email])).rows[0];
  const user = await userFor(email);
  if (!existed) await startSession(res, user.id); // brand-new account: sign in right away
  else await sendLoginLink(email, '/app');          // existing account: never open it without the inbox
  return { user, isNew: !existed };
}
async function paypalToken() {
  const host = env.PAYPAL_ENV === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
  const r = await fetch(host + '/v1/oauth2/token', { method: 'POST', body: 'grant_type=client_credentials',
    headers: { Authorization: 'Basic ' + Buffer.from(env.PAYPAL_CLIENT_ID + ':' + env.PAYPAL_CLIENT_SECRET).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' } });
  return { host, token: (await r.json()).access_token };
}
app.post('/order-request', async (req, res) => {
  const key = PLANS[req.body.plan] ? req.body.plan : 'growth';
  const en = req.body.lang === 'en';
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
  const methods = { paypal: 'PayPal invoice', usdt: 'USDT', vodafone: 'Vodafone Cash', instapay: 'InstaPay' };
  const method = methods[req.body.method] ? req.body.method : 'paypal';
  const back = `/subscribe?plan=${key}${req.body.cycle === 'year' ? '&cycle=year' : ''}${en ? '&lang=en' : ''}`;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || limited('o:' + req.ip, 5, 3600e3)) return res.redirect(back);
  await q(`insert into leads(email,source) values($1,$2) on conflict (email) do update set source=left(coalesce(leads.source,'') || ' > ' || excluded.source, 200)`, [email, `order:${key}:${method}`]);
  const label = `${PLANS[key].name} (${req.body.cycle === 'year' ? 'سنوي' : PLANS[key].kind === 'sub' ? 'شهري' : 'مرة واحدة'}) — ${methods[method]}`;
  if (env.ADMIN_EMAIL) sendMail(env.ADMIN_EMAIL, `طلب اشتراك جديد: ${label}`, mailShell(`<p>طلب اشتراك يدوي:</p><p><b>${esc(email)}</b><br>${esc(label)}</p><p>بعد استلام الدفع فعّله من <a href="${BASE}/admin/clients">لوحة العملاء</a>.</p>`)).catch((e) => console.error('order mail', e.message));
  sendMail(email, en ? 'Mawthoq AI — we received your request' : 'موثوق AI — وصلنا طلب اشتراكك', (en ? mailShellEn : mailShell)(en
    ? `<p>Thanks! We received your request for the ${esc(PLANS[key].name)} plan (${methods[method]}). We will email you the payment details within a few hours. Once paid, your dashboard is activated the same day.</p>`
    : `<p>شكرًا لك! وصلنا طلبك لباقة ${esc(PLANS[key].name)} عبر ${methods[method]}. نرسل لك تفاصيل الدفع خلال ساعات، وبعد الدفع تُفعَّل لوحتك في اليوم نفسه.</p>`)).catch((e) => console.error('order ack', e.message));
  res.redirect(back + '&sent=1');
});
app.post('/api/paypal/order', async (req, res) => {
  const { host, token } = await paypalToken();
  const r = await fetch(host + '/v2/checkout/orders', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ intent: 'CAPTURE', purchase_units: [{ description: 'Mawthoq AI — Visibility Report', amount: { currency_code: 'USD', value: '99.00' } }] }) });
  res.json(await r.json());
});
app.post('/api/paypal/capture', async (req, res) => {
  if (!validBuyer(req)) return res.status(400).json({ error: 'email' });
  const { host, token } = await paypalToken();
  const id = encodeURIComponent(String(req.body.orderID || ''));
  const o = await (await fetch(host + '/v2/checkout/orders/' + id, { headers: { Authorization: 'Bearer ' + token } })).json();
  const amt = o.purchase_units && o.purchase_units[0] && o.purchase_units[0].amount;
  if (!amt || amt.currency_code !== 'USD' || Number(amt.value) < PLANS.report.price) return res.status(400).json({ error: 'amount' });
  const r = await (await fetch(host + '/v2/checkout/orders/' + id + '/capture', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } })).json();
  if (r.status !== 'COMPLETED') return res.status(400).json({ error: 'not completed' });
  const b = await buyer(req, res); req.user = b.user;
  await q(`insert into subscriptions(user_id,plan,provider,provider_id,status) values($1,'report','paypal',$2,'paid') on conflict (provider_id) do nothing`, [req.user.id, r.id]);
  notifyAdmin(`طلب جديد: تقرير الظهور ${PLANS.report.price}$ من ${req.user.email}`);
  res.json({ ok: true });
});
app.post('/api/paypal/subscribed', async (req, res) => {
  const key = req.body.plan, plan = PLANS[key];
  if (!plan || plan.kind !== 'sub') return res.status(400).json({ error: 'plan' });
  if (!validBuyer(req)) return res.status(400).json({ error: 'email' });
  const { host, token } = await paypalToken();
  const s = await (await fetch(host + '/v1/billing/subscriptions/' + encodeURIComponent(req.body.subscriptionID), { headers: { Authorization: 'Bearer ' + token } })).json();
  const ids = ['monthly', 'launch', 'yearly'].map((v) => env[paypalSetup.keyFor(key, v)]).filter(Boolean);
  if (!['ACTIVE', 'APPROVED'].includes(s.status) || !ids.includes(s.plan_id)) return res.status(400).json({ error: 'not active' });
  req.user = (await buyer(req, res)).user;
  await q(`insert into subscriptions(user_id,plan,provider,provider_id,status) values($1,$2,'paypal',$3,'active')
    on conflict (provider_id) do update set status='active'`, [req.user.id, key, s.id]);
  refreshLaunch();
  notifyAdmin(`اشتراك جديد في موثوق AI: باقة ${plan.name} من ${req.user.email} (خطة PayPal ${s.plan_id})`);
  res.json({ ok: true });
});
app.post('/webhooks/paypal', async (req, res) => {
  res.sendStatus(200);
  try {
    const ev = req.body, id = ev.resource && ev.resource.id;
    const map = { 'BILLING.SUBSCRIPTION.CANCELLED': 'cancelled', 'BILLING.SUBSCRIPTION.SUSPENDED': 'suspended', 'BILLING.SUBSCRIPTION.EXPIRED': 'expired', 'BILLING.SUBSCRIPTION.ACTIVATED': 'active' };
    if (!id || !map[ev.event_type] || !env.PAYPAL_WEBHOOK_ID) return;
    const { host, token } = await paypalToken();
    const v = await (await fetch(host + '/v1/notifications/verify-webhook-signature', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_algo: req.get('paypal-auth-algo'), cert_url: req.get('paypal-cert-url'), transmission_id: req.get('paypal-transmission-id'),
        transmission_sig: req.get('paypal-transmission-sig'), transmission_time: req.get('paypal-transmission-time'), webhook_id: env.PAYPAL_WEBHOOK_ID, webhook_event: ev }) })).json();
    if (v.verification_status !== 'SUCCESS') return;
    const up = await q(`update subscriptions s set status=$2 from users u where s.provider_id=$1 and u.id=s.user_id and s.status<>$2 returning u.email, s.plan`, [id, map[ev.event_type]]);
    if (up.rows[0] && map[ev.event_type] !== 'active') notifyAdmin(`اشتراك ${(PLANS[up.rows[0].plan] || {}).name || up.rows[0].plan} لـ ${up.rows[0].email} صار: ${map[ev.event_type]} — تواصل معه لمعرفة السبب.`);
  } catch (e) { console.error('webhook', e.message); }
});
function notifyAdmin(text) { if (env.ADMIN_EMAIL) sendMail(env.ADMIN_EMAIL, text, mailShell(`<p>${esc(text)}</p>`)).catch(() => {}); }


/* ---------- admin settings (keys are pasted here by the owner, never in code) ---------- */
const SETTING_KEYS = [
  ['ANTHROPIC_API_KEY', 'مفتاح Claude API (رصيد Ultra المجاني — يُستخدم أولًا، وعند نفاده يتحول تلقائيًا إلى Gemini)'],
  ['GEMINI_API_KEY', 'مفتاح Gemini (من Google AI Studio)'],
  ['RESEND_API_KEY', 'مفتاح Resend (لإرسال البريد من ai@mawthoqpost.com)'],
  ['PAYPAL_CLIENT_ID', 'PayPal Client ID'], ['PAYPAL_CLIENT_SECRET', 'PayPal Secret'],
  ['GOOGLE_CLIENT_ID', 'Google OAuth Client ID'], ['GOOGLE_CLIENT_SECRET', 'Google OAuth Secret'],
  ['OPENROUTER_API_KEY', 'OpenRouter (اختياري)'], ['OPENROUTER_MODEL', 'نموذج OpenRouter (اختياري)'],
];
async function loadSettings() {
  try { (await q('select key,value from settings')).rows.forEach((r) => { process.env[r.key] = r.value; }); }
  catch (e) { console.error('settings', e.message); }
  if (!SECRET) { // keep logins and unsubscribe links valid across restarts
    SECRET = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
    if (!env.SESSION_SECRET) {
      try { await q(`insert into settings(key,value) values('SESSION_SECRET',$1) on conflict (key) do nothing`, [SECRET]);
        SECRET = (await q(`select value from settings where key='SESSION_SECRET'`)).rows[0].value; env.SESSION_SECRET = SECRET; }
      catch (e) { console.error('secret', e.message); }
    }
  }
}
const isAdmin = (req) => req.user && env.ADMIN_EMAIL && req.user.email === env.ADMIN_EMAIL.toLowerCase();
/* admin: clients + logging mention articles so they appear in the client's dashboard */
app.get('/admin/clients', needUser, async (req, res, next) => {
  if (!isAdmin(req)) return next();
  const rows = (await q(`select u.email, s.plan, s.status, s.created_at, p.brand,
      (select count(*)::int from articles a where a.user_id=u.id and a.status='published' and a.published_at>=date_trunc('month',now())) pub
    from subscriptions s join users u on u.id=s.user_id left join profiles p on p.user_id=u.id
    where s.status in ('active','paid') order by s.created_at desc limit 200`)).rows;
  const pend = (await q(`select l.email, l.source, l.created_at from leads l
    where l.source like '%order:%' and not exists (select 1 from users u join subscriptions s on s.user_id=u.id where u.email=l.email and s.status in ('active','paid'))
    order by l.created_at desc limit 50`)).rows;
  const pendHtml = pend.length ? `<div class="card" style="overflow-x:auto"><h2 class="h2-sm" style="padding:20px 20px 0">طلبات دفع تنتظر تفاصيل الدفع (${pend.length})</h2><table class="qtable"><thead><tr><th>البريد</th><th>الطلب</th></tr></thead><tbody>${pend.map((r) => {
      const m = /order:(\w+):(\w+)/.exec(r.source) || [];
      return `<tr><td class="lat"><a href="mailto:${esc(r.email)}">${esc(r.email)}</a></td><td>${esc((PLANS[m[1]] || {}).name || '')} — ${esc(m[2] || '')}</td></tr>`;
    }).join('')}</tbody></table></div>` : '';
  const list = rows.map((r) => `<tr><td class="lat">${esc(r.email)}</td><td>${esc(r.brand || '—')}</td><td>${esc((PLANS[r.plan] || {}).name || r.plan)}</td>
    <td class="lat">${r.pub}/${(PLANS[r.plan] || {}).articles || 0}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">لا عملاء مدفوعون بعد.</td></tr>';
  res.send(page('simple', { title: 'العملاء — موثوق AI', body: `<h1 class="h1-sm">العملاء والمقالات</h1>${pendHtml}
    <div class="card" style="overflow-x:auto"><table class="qtable"><thead><tr><th>البريد</th><th>العلامة</th><th>الباقة</th><th>منشور هذا الشهر</th></tr></thead><tbody>${list}</tbody></table></div>
    <form method="post" action="/admin/articles" class="card stack" style="padding:24px"><h2 class="h2-sm">أضف مقال ذكر لعميل</h2>
    <input class="field lat" name="email" placeholder="بريد العميل" required style="direction:ltr">
    <input class="field" name="title" placeholder="عنوان المقال" required>
    <input class="field lat" name="url" placeholder="رابط المقال بعد النشر (اختياري)" style="direction:ltr">
    <select class="field" name="status"><option value="published">منشور</option><option value="review">قيد النشر</option><option value="writing">قيد الكتابة</option><option value="scheduled">مجدول</option></select>
    <button class="btn" type="submit">إضافة</button></form>
    <form method="post" action="/admin/manual-sub" class="card stack" style="padding:24px"><h2 class="h2-sm">تفعيل دفع يدوي (USDT / فودافون كاش / إنستاباي)</h2>
    <p class="muted small" style="margin:0">بعد استلام المبلغ: يُفعَّل الاشتراك ويصل العميلَ رابط لوحته تلقائيًا.</p>
    <input class="field lat" name="email" placeholder="بريد العميل" required style="direction:ltr">
    <select class="field" name="plan">${Object.entries(PLANS).map(([k, p]) => `<option value="${k}">${esc(p.name)} — ${p.price}$</option>`).join('')}</select>
    <select class="field" name="method"><option value="usdt">USDT</option><option value="vodafone">فودافون كاش</option><option value="instapay">إنستاباي</option><option value="paypal-invoice">فاتورة PayPal</option></select>
    <button class="btn" type="submit">تفعيل الاشتراك</button></form>
    <p><a href="/admin">الإعدادات</a></p>` }));
});
app.post('/admin/manual-sub', needUser, async (req, res, next) => {
  if (!isAdmin(req)) return next();
  const email = String(req.body.email || '').trim().toLowerCase();
  const key = PLANS[req.body.plan] ? req.body.plan : null;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && key) {
    const u = await userFor(email);
    const pid = 'manual-' + crypto.randomBytes(6).toString('hex');
    await q(`insert into subscriptions(user_id,plan,provider,provider_id,status) values($1,$2,$3,$4,$5)`,
      [u.id, key, String(req.body.method || 'manual').slice(0, 30), pid, PLANS[key].kind === 'sub' ? 'active' : 'paid']);
    refreshLaunch();
    try { await sendLoginLink(email, '/onboarding'); } catch (e) { console.error('manual-sub mail', e.message); }
  }
  res.redirect('/admin/clients');
});
app.post('/admin/articles', needUser, async (req, res, next) => {
  if (!isAdmin(req)) return next();
  const u = (await q('select id from users where email=$1', [String(req.body.email || '').trim().toLowerCase()])).rows[0];
  if (u) {
    const st = ['published', 'review', 'writing', 'scheduled'].includes(req.body.status) ? req.body.status : 'scheduled';
    const url = /^https?:\/\//.test(String(req.body.url || '')) ? String(req.body.url).slice(0, 500) : null;
    await q('insert into articles(user_id,title,url,site,status,published_at) values($1,$2,$3,$4,$5,$6)',
      [u.id, String(req.body.title || '').slice(0, 200), url, url ? new URL(url).hostname : null, st, st === 'published' ? new Date() : null]);
  }
  res.redirect('/admin/clients');
});
app.get('/admin', needUser, async (req, res, next) => {
  if (!isAdmin(req)) return next();
  const src = (await q(`select coalesce(nullif(split_part(source,':',2),''),'مباشر') s, count(*)::int n from leads group by 1 order by 2 desc limit 6`)).rows;
  const [a, l, s] = await Promise.all([q('select count(*)::int n from audits'), q('select count(*)::int n from leads'), q(`select count(*)::int n from subscriptions where status in ('active','paid')`)]);
  const rows = SETTING_KEYS.map(([k, label]) => `<div><label class="lbl">${esc(label)} ${env[k] ? '<span class="pill yes">محفوظ</span>' : '<span class="pill no">غير مضاف</span>'}</label>
    <input class="field lat" name="${k}" autocomplete="off" placeholder="${env[k] ? 'اتركه فارغًا للإبقاء على القيمة الحالية' : 'الصق القيمة هنا'}" style="direction:ltr"></div>`).join('');
  res.send(page('simple', { title: 'إعدادات موثوق AI', body: `<h1 class="h1-sm">إعدادات الموقع</h1>
    ${paypalStatus ? `<p class="notice">${esc(paypalStatus)}</p>` : ''}<p class="muted small">خطط الاشتراك (شهري، عرض الإطلاق، سنوي) والـ Webhook تُنشأ تلقائيًا بعد حفظ مفتاحَي PayPal.</p>
    <p><a href="/admin/clients">العملاء ومقالات الذكر ←</a></p>
    <p class="muted small">مصادر العملاء المحتملين: ${src.map((r) => `${esc(r.s)} <span class="lat">${r.n}</span>`).join(' · ') || '—'}</p>
    <p class="muted">فحوص: <span class="lat">${a.rows[0].n}</span> · عملاء محتملون: <span class="lat">${l.rows[0].n}</span> · مدفوعات: <span class="lat">${s.rows[0].n}</span></p>
    <form method="post" action="/admin" class="card stack" style="padding:28px">${rows}<button class="btn" type="submit">حفظ</button></form>` }));
});
app.post('/admin', needUser, async (req, res, next) => {
  if (!isAdmin(req)) return next();
  for (const [k] of SETTING_KEYS) {
    const v = String(req.body[k] || '').trim();
    if (v) await q('insert into settings(key,value) values($1,$2) on conflict (key) do update set value=$2,updated_at=now()', [k, v.slice(0, 500)]);
  }
  await loadSettings();
  await setupPaypal();
  res.redirect('/admin');
});

/* ---------- content & SEO ---------- */
app.get('/thanks', (req, res) => {
  const enT = pubLang(req, res) === 'en';
  if (req.user) return res.redirect('/onboarding');
  res.send(page('simple', { title: enT ? 'Payment received — Mawthoq AI' : 'تم الدفع — موثوق AI', body: enT
    ? '<div class="card" style="padding:40px" dir="ltr" lang="en"><ol class="steps"><li class="done">Subscribe</li><li class="cur">Visibility plan</li><li>First report</li></ol><h1 class="h1-sm">Thank you, payment received</h1><p class="muted">Here is what happens next:</p><ul class="feat" style="color:#334155"><li>Open the email we just sent and click the dashboard link.</li><li>Set your 10 questions and competitors (2 minutes).</li><li>Your first mention article goes live within a week.</li></ul><p class="muted small" style="margin-top:16px">No email? Check spam, or <a href="/login?lang=en">request a new link</a>.</p></div>'
    : '<div class="card" style="padding:40px"><ol class="steps"><li class="done">الاشتراك</li><li class="cur">خطة الظهور</li><li>أول تقرير</li></ol><h1 class="h1-sm">شكرًا، تم الدفع بنجاح</h1><p class="muted">الخطوات التالية:</p><ul class="feat" style="color:#334155"><li>افتح الرسالة التي أرسلناها الآن واضغط رابط لوحتك.</li><li>حدّد أسئلتك العشرة ومنافسيك (دقيقتان).</li><li>يُنشر أول مقال ذكر خلال أسبوع.</li></ul><p class="muted small" style="margin-top:16px">لم تصلك الرسالة؟ راجع الرسائل غير المرغوبة أو <a href="/login">اطلب رابطًا جديدًا</a>.</p></div>' }));
});
async function blogIndex(req, res, en) {
  const posts = (await q(`select slug,title,excerpt,lang,published_at from posts where published_at<=now() and lang=$1 order by published_at desc limit 50`, [en ? 'en' : 'ar'])).rows;
  const title = en ? 'AI visibility blog — Mawthoq AI' : 'المدونة — موثوق AI';
  const list = posts.map((p) => `<a class="card" style="padding:22px;display:block;color:inherit" href="/blog/${esc(p.slug)}"><h2 class="h2-sm">${esc(p.title)}</h2><p class="muted" style="margin:8px 0 0">${esc(p.excerpt || '')}</p></a>`).join('')
    || `<p class="muted">${en ? 'First articles coming soon.' : 'أول المقالات قريبًا.'}</p>`;
  const body = `<h1 class="h1-sm">${en ? 'Getting named in AI answers: the blog' : 'مدونة الظهور في إجابات الذكاء الاصطناعي'}</h1><div class="stack-sm">${list}</div>${blogCta(en)}`;
  const html = page('simple', { title, body: en ? `<div dir="ltr" lang="en" class="stack">${body}</div>` : body });
  res.send(en ? html.replace('<html lang="ar" dir="rtl">', '<html lang="en" dir="ltr">').replace('<a href="/" class="logo">', '<a href="/en" class="logo">')
    .replace(/<nav class="topnav">[\s\S]*?<\/nav>/, '<nav class="topnav"><a href="/en#pricing">Pricing</a><a href="/app" class="topnav-cta">Log in</a></nav>') : html);
}
const blogCta = (en) => en
  ? `<div class="card" dir="ltr" style="padding:28px;margin-top:32px;background:#0d1030;color:#fff;border:0"><h2 class="h2-sm" style="color:#fff;margin:0 0 8px">Does ChatGPT name your brand?</h2><p style="margin:0 0 16px;color:#cbd5e1">Free check in minutes: your visibility against your competitors, no card needed.</p><a class="btn" href="/en#audit">Check my visibility free</a></div>`
  : `<div class="card" style="padding:28px;margin-top:32px;background:#0d1030;color:#fff;border:0"><h2 class="h2-sm" style="color:#fff;margin:0 0 8px">هل يذكر ChatGPT اسم علامتك؟</h2><p style="margin:0 0 16px;color:#cbd5e1">فحص مجاني خلال دقائق: ظهورك مقابل منافسيك، بلا بطاقة دفع.</p><a class="btn" href="/#audit">افحص ظهورك مجانًا</a></div>`;
app.get('/blog', (req, res) => blogIndex(req, res, false));
app.get('/en/blog', (req, res) => blogIndex(req, res, true));
app.get('/blog/:slug', async (req, res, next) => {
  const p = (await q(`select * from posts where slug=$1 and published_at<=now()`, [req.params.slug])).rows[0];
  if (!p) return next();
  const art = { '@context': 'https://schema.org', '@type': 'Article', headline: p.title, description: p.excerpt || '', inLanguage: p.lang,
    datePublished: p.published_at.toISOString(), mainEntityOfPage: BASE + '/blog/' + p.slug, image: BASE + '/og.png',
    author: { '@type': 'Organization', name: 'فريق موثوق AI' }, publisher: { '@type': 'Organization', name: 'Mawthoq AI', logo: { '@type': 'ImageObject', url: BASE + '/icon-512.png' } } };
  const en = p.lang === 'en';
  res.send(page('post', { brandName: en ? 'Mawthoq AI' : 'موثوق AI', home: en ? '/en' : '/', cta: blogCta(en),
    nav: en ? '<nav class="topnav"><a href="/en/blog">Blog</a><a href="/en#pricing">Pricing</a><a href="/app" class="topnav-cta">Log in</a></nav>'
      : '<nav class="topnav"><a href="/blog">المدونة</a><a href="/#pricing">الأسعار</a><a href="/app" class="topnav-cta">دخول</a></nav>',
    title: p.title, description: p.excerpt || '', lang: p.lang, dir: p.lang === 'en' ? 'ltr' : 'rtl', body: p.html, date: p.published_at.toISOString().slice(0, 10),
    seo: seoHead({ path: '/blog/' + p.slug, title: p.title, description: p.excerpt || '', lang: p.lang, type: 'article', ld: [art] }) }));
});
for (const [route, file] of [['/terms', 'terms'], ['/privacy', 'privacy'], ['/refund', 'refund']]) {
  app.get(route, (req, res) => res.send(page('legal', { title: { terms: 'الشروط والأحكام', privacy: 'سياسة الخصوصية', refund: 'سياسة الاسترداد' }[file], body: fs.readFileSync(path.join(__dirname, 'content', file + '.html'), 'utf8') })));
}
for (const file of ['terms', 'privacy', 'refund']) {
  app.get('/en/' + file, (req, res) => {
    const html = page('legal', { title: { terms: 'Terms of Service', privacy: 'Privacy Policy', refund: 'Refund Policy' }[file], body: fs.readFileSync(path.join(__dirname, 'content', file + '-en.html'), 'utf8') });
    res.send(html.replace('<html lang="ar" dir="rtl">', '<html lang="en" dir="ltr">').replace(' — موثوق AI</title>', ' — Mawthoq AI</title>').replace('<a href="/" class="logo">', '<a href="/en" class="logo">')
      .replace(/<nav class="topnav">[\s\S]*?<\/nav>/, '<nav class="topnav"><a href="/en#pricing">Pricing</a><a href="/en/blog">Blog</a><a href="/app" class="topnav-cta">Log in</a></nav>'));
  });
}
app.get('/robots.txt', (req, res) => res.type('text').send(`User-agent: *\nAllow: /\nDisallow: /r/\nDisallow: /app\nSitemap: ${BASE}/sitemap.xml\n`));
app.get('/sitemap.xml', async (req, res) => {
  const posts = (await q(`select slug,published_at from posts where published_at<=now()`)).rows;
  const urls = ['/', '/en', '/blog', '/en/blog', '/terms', '/privacy', '/refund', '/en/terms', '/en/privacy', '/en/refund'].map((u) => `<url><loc>${BASE}${u}</loc></url>`)
    .concat(posts.map((p) => `<url><loc>${BASE}/blog/${p.slug}</loc><lastmod>${p.published_at.toISOString().slice(0, 10)}</lastmod></url>`));
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`);
});
app.get('/llms.txt', (req, res) => res.type('text').send(fs.readFileSync(path.join(__dirname, 'content', 'llms.txt'), 'utf8')));
app.get('/healthz', async (req, res) => { try { await q('select 1'); res.send('ok'); } catch { res.status(500).send('db'); } });

app.use((req, res) => {
  const en = req.path.startsWith('/en/') || cookies(req).mai_lang === 'en';
  res.status(404).send(page('simple', en
    ? { title: 'Page not found — Mawthoq AI', body: '<div class="card center-col" dir="ltr" lang="en" style="padding:48px"><h1 class="h1-sm">Page not found</h1><p class="muted">The link may be old or mistyped.</p><a class="btn" href="/en">Back to home</a> <a href="/en/blog" style="margin-top:12px;display:inline-block">Read the blog</a></div>' }
    : { title: 'الصفحة غير موجودة — موثوق AI', body: '<div class="card center-col" style="padding:48px"><h1 class="h1-sm">الصفحة غير موجودة</h1><p class="muted">ربما تغيّر الرابط أو كُتب بشكل خاطئ.</p><a class="btn" href="/">العودة للرئيسية</a> <a href="/blog" style="margin-top:12px;display:inline-block">اقرأ المدونة</a></div>' }));
});

/* retry failed/stuck audits every 10 minutes */
setInterval(async () => {
  try {
    const r = await q(`select id from audits where (status='failed' and retries<3) or (status='running' and created_at<now()-interval '15 minutes' and retries<3) limit 3`);
    for (const { id } of r.rows) { await q('update audits set status=$2,retries=retries+1 where id=$1', [id, 'running']); runAudit(id).catch(() => {}); }
  } catch (e) { console.error('retry', e.message); }
}, 600e3).unref();

app.use((err, req, res, next) => {
  console.error('route', req.path, err && err.message);
  if (res.headersSent) return;
  if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'حدث خطأ مؤقت، حاول مرة أخرى.' });
  res.status(500).send(page('simple', { title: 'خطأ مؤقت', body: '<div class="notice">حدث خطأ مؤقت. حدّث الصفحة بعد لحظات، وإن تكرر راسلنا على ai@mawthoqpost.com.</div>' }));
});
if (require.main === module) migrate().then(loadSettings).then(() => { setupPaypal(); refreshLaunch(); startJobs(); }).then(() => app.listen(PORT, () => console.log('mawthoqai on', PORT)));
module.exports = app;
