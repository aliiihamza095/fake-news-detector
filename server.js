// Fake News Detector — local / deployable version
// Made by Aliii & Rocky Bhai
//
// Quota-saving design:
//  - Multi-provider fallback: Gemini -> Groq -> OpenRouter -> Cerebras,
//    HAR provider ki multiple keys (auto-rotation). Ek key ki quota khatam
//    ho to backend khud usi provider ki agli key select kar leta hai.
//    Har provider ki apni free quota hai; ek khatam ho to app khud agle par
//    chali jati hai. Jitni zyada free keys .env mein dalo ge, utni zyada
//    total quota milegi.
//  - Cache: same sawal 6 ghante ke andar dobara poochha jaye to jawab cache
//    se ata hai, API call nahi hoti.
//  - Per-IP rate limit: ek visitor ghante mein limited checks kar sakta hai,
//    taake koi quota zaya na kar sake.
require('dotenv').config();
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', 1); // hosting (Render/Railway waghera) par asal visitor IP mile
const PORT = process.env.PORT || 3000;
const MAX_FILE = 2 * 1024 * 1024; // 2 MB

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Providers (sab optional, jo key hogi wohi chalega) ----------
// HAR provider ki MULTIPLE keys chalti hain (auto-rotation):
//   GROQ_API_KEYS=key1,key2,key3   (comma-separated, jitni chaho)
//   GROQ_API_KEY=key               (purani single key, ab bhi chalti hai)
//   GROQ_API_KEY=key1,key2         (single wali line mein comma hon to wo
//                                   bhi khud alag alag keys ban jati hain)
// Yehi tareeqa GEMINI / OPENROUTER / CEREBRAS ke liye bhi hai. Plural aur
// singular dono set hon to keys mil jati hain, duplicate hat jati hain.
// Quotes ya spaces NA lagao — sirf comma se separate karo.
function parseKeys(pluralName, singularName) {
  const keys = [];
  const add = (k) => {
    k = String(k || '').trim().replace(/^["']|["']$/g, '');
    if (k && k !== 'paste_your_key_here' && !keys.includes(k)) keys.push(k);
  };
  String(process.env[pluralName] || '').split(',').forEach(add);
  String(process.env[singularName] || '').split(',').forEach(add);
  return keys;
}

function makeKeys(pluralName, singularName) {
  return () => parseKeys(pluralName, singularName);
}

// Jo key quota (429) ya key-error (400/401/403) de, wo kuch dair ke liye
// skip ho jati hai (cooldown), taake backend har request par dead key ko
// na thoke. Cooldown ke baad key khud dobara try hoti hai.
const KEY_COOLDOWN_MS = Math.max(0, Number(
  process.env.KEY_COOLDOWN_MINUTES ?? process.env.GEMINI_KEY_COOLDOWN_MINUTES ?? 10
)) * 60 * 1000;
const cooldownUntil = new Map(); // "providerId:key" -> timestamp (key kabhi log nahi hoti)
const keyCursors = {}; // providerId -> round-robin cursor, load bant jata hai

function keysAvailable(providerId, keys) {
  const now = Date.now();
  return keys.filter(k => (cooldownUntil.get(providerId + ':' + k) || 0) <= now);
}

function markKeyFailed(providerId, key) {
  if (KEY_COOLDOWN_MS > 0) cooldownUntil.set(providerId + ':' + key, Date.now() + KEY_COOLDOWN_MS);
}

function clearKeyCooldown(providerId, key) {
  cooldownUntil.delete(providerId + ':' + key);
}

const PROVIDERS = [
  {
    id: 'gemini',
    label: 'Gemini',
    keys: makeKeys('GEMINI_API_KEYS', 'GEMINI_API_KEY'),
    model: () => process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  },
  {
    id: 'groq',
    label: 'Groq',
    keys: makeKeys('GROQ_API_KEYS', 'GROQ_API_KEY'),
    model: () => process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    url: () => process.env.GROQ_API_URL || 'https://api.groq.com/openai/v1/chat/completions',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    keys: makeKeys('OPENROUTER_API_KEYS', 'OPENROUTER_API_KEY'),
    model: () => process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free',
    url: () => process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1/chat/completions',
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    keys: makeKeys('CEREBRAS_API_KEYS', 'CEREBRAS_API_KEY'),
    model: () => process.env.CEREBRAS_MODEL || 'llama-3.3-70b',
    url: () => process.env.CEREBRAS_API_URL || 'https://api.cerebras.ai/v1/chat/completions',
  },
];

function configuredProviders() {
  return PROVIDERS.filter(p => p.keys().length);
}

function safeDomain(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; }
}

function dedupeSources(chunks) {
  const seen = new Set(); const sources = [];
  for (const s of chunks) {
    if (!s || !s.url) continue;
    const k = s.domain + '|' + s.title;
    if (!seen.has(k)) { seen.add(k); sources.push(s); }
    if (sources.length >= 3) break;
  }
  return sources;
}

// ---------- Gemini (Google Search grounding ke saath) ----------
async function callGemini(provider, prompt, { grounding = false, apiKey } = {}) {
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }] };
  if (grounding) body.tools = [{ google_search: {} }];
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${provider.model()}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey || provider.keys()[0] },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = (data.error && data.error.message) || `Gemini API error (${res.status})`;
    if (apiKey) msg = String(msg).split(apiKey).join('[key]'); // key kabhi log/response mein nahi
    const err = new Error(msg); err.status = res.status; throw err;
  }
  const cand = (data.candidates || [])[0] || {};
  const text = ((cand.content && cand.content.parts) || []).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini returned an empty answer.');
  const chunks = ((cand.groundingMetadata || {}).groundingChunks || [])
    .map(c => c.web)
    .filter(w => w && w.uri)
    .map(w => ({ title: w.title || w.uri, url: w.uri, domain: safeDomain(w.uri) }));
  const queries = (cand.groundingMetadata || {}).webSearchQueries || [];
  return { text, sources: dedupeSources(chunks), searchQuery: queries[0] || '' };
}

// ---------- OpenAI-compatible providers (Groq / OpenRouter / Cerebras) ----------
async function callOpenAiCompatible(provider, prompt, apiKey) {
  const model = provider.model();
  const baseBody = {
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.2,
    max_tokens: 2048,
  };
  // Groq ke gpt-oss models reasoning models hain: low effort par jawab tez
  // ata hai aur JSON saaf milta hai (warna reasoning tokens jawab kha jate hain).
  if (provider.id === 'groq' && /gpt-oss/i.test(model)) baseBody.reasoning_effort = 'low';
  // Saare prompts JSON mangte hain: JSON mode se verdict parsing reliable hoti hai.
  // Jo provider/model JSON mode support na kare (400), us ke liye baghair
  // response_format ke dobara try karo — provider ko fail mat samjho.
  for (const body of [{ ...baseBody, response_format: { type: 'json_object' } }, baseBody]) {
    const res = await fetch(provider.url(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey || provider.keys()[0]}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      let msg = (data.error && (data.error.message || data.error)) || `${provider.label} API error (${res.status})`;
      if (apiKey) msg = String(msg).split(apiKey).join('[key]'); // key kabhi log/response mein nahi
      if (body.response_format && (res.status === 400 || res.status === 422)) continue;
      const err = new Error(String(msg)); err.status = res.status; throw err;
    }
    const text = (((data.choices || [])[0] || {}).message || {}).content || '';
    if (!String(text).trim()) throw new Error(`${provider.label} returned an empty answer.`);
    return { text: String(text).trim(), sources: [], searchQuery: '' };
  }
  throw new Error(`${provider.label} API error.`);
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

// ---------- Web search (multi-engine + relevance filter) ----------
// Masla ye tha: sirf Bing par bharosa tha, aur Bing kuch IPs/locations se
// bilkul irrelevant results deta hai (masalan "Jensen Huang" par furniture,
// "petrol price Pakistan" par AMD driver pages). Wo junk sources model ko
// milte thay, is liye verdict bhi ghalat aur sources bhi ghalat.
// Ab: saare engines PARALLEL try hote hain, results query se match karke
// score hote hain, aur irrelevant results DISCARD ho jate hain. Ghalat
// sources dikhane se behtar hai koi source na dikhaya jaye.
// Sab se reliable tareeqa: free Tavily key (https://tavily.com) .env mein
// TAVILY_API_KEY=... dal do; ya BRAVE_SEARCH_API_KEY. Ye hon to pehle ye
// chalte hain, warna HTML engines.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const STOPWORDS = new Set(('the a an and or of to in on for is are was were be been it its this that with as at by from has have had not but who whom what when where why how which is that true really today latest news'.split(' ')));
function queryTerms(q) {
  const words = String(q || '').toLowerCase().replace(/["']/g, ' ')
    .match(/[\p{L}\p{N}]+/gu) || [];
  return [...new Set(words.filter(w => (w.length >= 3 || /^\d+$/.test(w)) && !STOPWORDS.has(w)))];
}

// Result query se kitna milta hai. Title match zyada wazan rakhta hai.
function scoreResult(terms, r) {
  if (!terms.length) return 0;
  const title = ' ' + String(r.title || '').toLowerCase() + ' ';
  const snip = ' ' + String(r.snippet || '').toLowerCase() + ' ';
  const url = String(r.url || '').toLowerCase();
  let matched = 0, score = 0;
  for (const t of terms) {
    const inTitle = title.includes(t), inSnip = snip.includes(t), inUrl = url.includes(t);
    if (inTitle || inSnip || inUrl) matched++;
    if (inTitle) score += 3;
    if (inSnip) score += 1;
    if (inUrl) score += 1;
  }
  // Mashhoor news / sarkari domains ko thora bonus
  if (typeof isKnownOutlet === 'function' && isKnownOutlet(r.domain)) score += 2;
  if (/\.gov(\.|$)/.test(r.domain || '')) score += 2;
  return { matched, score };
}

// Junk filter: query ke kaafi terms match hon tab hi result rakho.
// "petrol price pakistan" par AMD/Zhihu Netflix pages zero match = bahar.
function filterRelevant(query, results, max = 5) {
  const terms = queryTerms(query);
  const need = terms.length <= 2 ? terms.length : Math.max(2, Math.ceil(terms.length * 0.4));
  const scored = [];
  for (const r of results) {
    if (!r || !r.url || !r.title) continue;
    const { matched, score } = scoreResult(terms, r);
    if (matched >= need && score > 0) scored.push({ ...r, _score: score, _matched: matched });
  }
  scored.sort((a, b) => b._score - a._score);
  const seen = new Set(), out = [];
  for (const r of scored) {
    const k = (r.domain + '|' + r.title.toLowerCase().replace(/\W+/g, ' ').trim());
    const urlKey = String(r.url).split(/[?#]/)[0];
    if (seen.has(k) || seen.has(urlKey)) continue;
    seen.add(k); seen.add(urlKey);
    const { _score, _matched, ...clean } = r;
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

// Sawal ko saaf search query mein badlo. Time-sensitive sawalon (price,
// rate, weather, score...) par maujooda mahina/saal jor do taake purane
// results na ayen.
function cleanSearchQuery(q) {
  let s = String(q || '').replace(/\s+/g, ' ').trim()
    .replace(/^(is that true|is it true|please tell me|tell me|kya ye sach hai)\b[:\s]*/i, '')
    .replace(/\b(now a days|nowadays|these days)\b/gi, '')
    .replace(/[?]+$/, '').replace(/\s+/g, ' ').trim();
  const timeSensitive = /\b(price|prices|rate|rates|cost|weather|score|today|latest|current|now|news|exchange|dollar|gold|petrol|diesel)\b/i.test(s);
  if (timeSensitive && !/\b(19|20)\d\d\b/.test(s)) {
    const now = new Date();
    const month = now.toLocaleString('en-US', { month: 'long' });
    s = `${s} ${month} ${now.getFullYear()}`;
  }
  return s.slice(0, 180);
}

async function searchTavily(q) {
  const key = (process.env.TAVILY_API_KEY || '').trim();
  if (!key) return [];
  const res = await fetch(process.env.TAVILY_API_URL || 'https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query: q, max_results: 8, search_depth: 'basic', include_answer: false }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return (data.results || []).map(r => ({
    title: r.title || r.url, url: r.url, domain: safeDomain(r.url),
    snippet: String(r.content || '').slice(0, 350),
    date: r.published_date || '',
  })).filter(r => r.url);
}

async function searchBraveApi(q) {
  const key = (process.env.BRAVE_SEARCH_API_KEY || '').trim();
  if (!key) return [];
  const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=8&freshness=pm`, {
    headers: { Accept: 'application/json', 'X-Subscription-Token': key },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return (((data.web || {}).results) || []).map(r => ({
    title: decodeEntities(r.title || r.url), url: r.url, domain: safeDomain(r.url),
    snippet: decodeEntities(String(r.description || '').replace(/<[^>]+>/g, '')).slice(0, 350),
    date: r.age || r.page_age || '',
  })).filter(r => r.url);
}

async function fetchSearchHtml(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(7000),
    redirect: 'follow',
  });
  if (!res.ok) return '';
  const html = await res.text();
  if (/captcha|verify you are human|unusual traffic|smart-captcha/i.test(html.slice(0, 6000))) return '';
  return html;
}

function stripTags(x) {
  return decodeEntities(String(x || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

async function searchDdg(q) {
  const html = await fetchSearchHtml(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`);
  if (!html) return [];
  const results = [];
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="[^"]*result__a|$)/gi;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 10) {
    let href = decodeEntities(m[1] || '');
    const title = stripTags(m[2]);
    const snipM = (m[3] || '').match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    const snippet = snipM ? stripTags(snipM[1]).slice(0, 350) : '';
    try {
      const u = new URL(href, 'https://duckduckgo.com');
      if (u.searchParams.get('uddg')) href = u.searchParams.get('uddg');
    } catch { /* jaisa hai waisa */ }
    if (/^https?:\/\//i.test(href) && title) {
      results.push({ title, url: href, domain: safeDomain(href), snippet });
    }
  }
  return results;
}

async function searchDdgLite(q) {
  const html = await fetchSearchHtml(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`);
  if (!html) return [];
  const results = [];
  const re = /<a[^>]+class="[^"]*result-link[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="[^"]*result-link|$)/gi;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 10) {
    let href = decodeEntities(m[1] || '');
    const title = stripTags(m[2]);
    const snipM = (m[3] || '').match(/class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
    const snippet = snipM ? stripTags(snipM[1]).slice(0, 350) : '';
    try {
      const u = new URL(href, 'https://duckduckgo.com');
      if (u.searchParams.get('uddg')) href = u.searchParams.get('uddg');
    } catch { /* jaisa hai waisa */ }
    if (/^https?:\/\//i.test(href) && title) {
      results.push({ title, url: href, domain: safeDomain(href), snippet });
    }
  }
  return results;
}

async function searchBing(q) {
  const html = await fetchSearchHtml(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en`);
  if (!html) return [];
  const results = [];
  const re = /<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<li class="b_algo"|<\/ol>)/gi;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 10) {
    let href = decodeEntities(m[1] || '');
    const title = stripTags(m[2]);
    const snipM = (m[3] || '').match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snipM ? stripTags(snipM[1]).slice(0, 350) : '';
    try {
      const u = new URL(href);
      const enc = u.searchParams.get('u');
      if (enc) href = Buffer.from(enc.replace(/^a1/, ''), 'base64').toString('utf8');
    } catch { /* jaisa hai waisa */ }
    if (/^https?:\/\//i.test(href) && title) {
      results.push({ title, url: href, domain: safeDomain(href), snippet });
    }
  }
  return results;
}

async function searchMojeek(q) {
  const html = await fetchSearchHtml(`https://www.mojeek.com/search?q=${encodeURIComponent(q)}`);
  if (!html) return [];
  const results = [];
  const re = /<a[^>]+class="[^"]*title[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="[^"]*title|$)/gi;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 10) {
    const href = decodeEntities(m[1] || '');
    const title = stripTags(m[2]);
    const snipM = (m[3] || '').match(/<p[^>]*class="[^"]*s[^"]*"[^>]*>([\s\S]*?)<\/p>/i) || (m[3] || '').match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snipM ? stripTags(snipM[1]).slice(0, 350) : '';
    if (/^https?:\/\//i.test(href) && title) {
      results.push({ title, url: href, domain: safeDomain(href), snippet });
    }
  }
  return results;
}

async function searchBraveHtml(q) {
  const html = await fetchSearchHtml(`https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`);
  if (!html) return [];
  const results = [];
  const re = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>[\s\S]*?<span[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/span>/gi;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 10) {
    const href = decodeEntities(m[1] || '');
    const title = stripTags(m[2]);
    if (title && !/brave\.com/.test(href)) {
      results.push({ title, url: href, domain: safeDomain(href), snippet: '' });
    }
  }
  return results;
}

// Saare engines parallel; phir relevance filter. Sirf relevant sources
// wapas jate hain (max 5 prompt ke liye, UI mein pehle 3 dikhte hain).
async function webSearch(query) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!q) return [];
  const engines = [
    ['tavily', searchTavily], ['brave-api', searchBraveApi],
    ['duckduckgo', searchDdg], ['duckduckgo-lite', searchDdgLite], ['bing', searchBing],
    ['mojeek', searchMojeek], ['brave', searchBraveHtml],
  ];
  const settled = await Promise.allSettled(engines.map(([, fn]) => fn(q)));
  let all = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value.length) {
      all = all.concat(r.value);
      console.log(`[search] ${engines[i][0]}: ${r.value.length} results`);
    }
  });
  let relevant = filterRelevant(q, all, 5);
  console.log(`[search] "${q.slice(0, 80)}" -> ${all.length} raw, ${relevant.length} relevant`);
  if (!relevant.length) {
    // Quotes wali ya lambi query par engines kabhi khali/junk dete hain:
    // saada query (sirf key terms) se ek dafa phir try karo.
    const simple = queryTerms(q).slice(0, 8).join(' ');
    if (simple && simple !== q.toLowerCase()) {
      const retry = await Promise.allSettled([searchTavily(simple), searchDdg(simple), searchBing(simple), searchMojeek(simple)]);
      let all2 = [];
      retry.forEach(r => { if (r.status === 'fulfilled') all2 = all2.concat(r.value); });
      relevant = filterRelevant(simple, all2, 5);
      console.log(`[search] retry "${simple}" -> ${all2.length} raw, ${relevant.length} relevant`);
    }
  }
  return relevant;
}

// ---------- Fallback chain ----------
async function generate(prompt, { grounding = false, searchQuery = '' } = {}) {
  const providers = configuredProviders();
  if (!providers.length) {
    const err = new Error('No AI API key is configured. Add at least one free key (GEMINI_API_KEYS, GROQ_API_KEYS, OPENROUTER_API_KEYS or CEREBRAS_API_KEYS) in the .env file or your hosting settings, then restart the app.');
    err.code = 'NO_KEY';
    throw err;
  }
  const failures = [];
  let searchResults = null; // fallback ke liye ek hi dafa search
  for (const provider of providers) {
    // HAR provider ki saari keys ek ek karke try karo (round-robin order
    // mein, cooldown wali skip). Ek ki quota khatam (429) ya key error
    // (400/401/403) aye to khud usi provider ki agli key select ho jati
    // hai. Jab us provider ki SAARI keys fail/cooldown hon, tab agla
    // provider (Gemini -> Groq -> OpenRouter -> Cerebras).
    const allKeys = provider.keys();
    const available = keysAvailable(provider.id, allKeys);
    if (!available.length) {
      failures.push(`${provider.label}: saari ${allKeys.length} keys cooldown par hain`);
      console.warn(`[${provider.id}] saari ${allKeys.length} keys cooldown par hain — agla provider try kar raha hun`);
      continue;
    }
    // Fallback provider ke liye pehle halki web search se sources/context
    // le lo (ek hi dafa, keys ke loop se pehle).
    let finalPrompt = prompt;
    let sources = [];
    if (provider.id !== 'gemini' && grounding) {
      if (searchResults === null) searchResults = await webSearch(searchQuery);
      sources = searchResults;
      const today = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      if (sources.length) {
        const list = sources.map((s, i) => `${i + 1}. ${s.title} (${s.domain})${s.date ? ` [${s.date}]` : ''}${s.snippet ? `\n   ${s.snippet}` : ''}`).join('\n');
        finalPrompt = `${prompt}\n\nToday's date: ${today}.\nLive web search results (already relevance-filtered — these are about the topic):\n${list}\n\nIMPORTANT: For current facts (prices, rates, dates, latest news) use ONLY these search results, and mention how recent the information is. Do NOT answer current facts from your own memory, which may be old. If these results do not contain the needed current figure, say clearly that you could not confirm the latest value instead of guessing an old one.`;
      } else {
        finalPrompt = `${prompt}\n\nToday's date: ${today}.\nNo relevant live web search results were found for this. For current facts (prices, rates, latest news) do NOT guess from memory — say clearly that you could not confirm the latest information. Irrelevant or missing search results are NOT evidence that news is fake.`;
      }
    }
    const start = (keyCursors[provider.id] || 0) % allKeys.length;
    const ordered = available
      .map(k => ({ k, idx: allKeys.indexOf(k) }))
      .sort((a, b) => ((a.idx - start + allKeys.length) % allKeys.length) - ((b.idx - start + allKeys.length) % allKeys.length));
    for (const { k, idx } of ordered) {
      try {
        const out = provider.id === 'gemini'
          ? await callGemini(provider, prompt, { grounding, apiKey: k })
          : await callOpenAiCompatible(provider, finalPrompt, k);
        keyCursors[provider.id] = idx + 1; // agli request agli key se shuru
        clearKeyCooldown(provider.id, k);
        if (provider.id === 'gemini') return { ...out, provider: provider.id };
        return { text: out.text, sources: sources.slice(0, 3), searchQuery: searchQuery || '', provider: provider.id };
      } catch (e) {
        failures.push(`${provider.label} key ${idx + 1}/${allKeys.length}: ${e.message}`);
        console.warn(`[${provider.id}] key ${idx + 1}/${allKeys.length} fail (${e.status || ''} ${e.message}) — agli ${provider.label} key try kar raha hun`);
        if ([429, 400, 401, 403].includes(e.status)) markKeyFailed(provider.id, k);
      }
    }
    console.warn(`[${provider.id}] saari available keys fail — agla provider try kar raha hun`);
  }
  const err = new Error('All configured AI providers are busy or out of free quota right now. Please wait a little and try again. (Adding more free API keys in settings increases the total quota.)');
  err.code = 'ALL_PROVIDERS_DOWN';
  err.failures = failures;
  throw err;
}

// ---------- Cache (same sawal = koi API call nahi) ----------
const CACHE_TTL_MS = Math.max(0, Number(process.env.CACHE_TTL_HOURS || 6)) * 60 * 60 * 1000;
const CACHE_MAX = 500;
const cache = new Map(); // hash -> { at, payload }

function cacheKey(feature, input) {
  return crypto.createHash('sha256').update(feature + '\n' + String(input).trim().toLowerCase()).digest('hex');
}
function cacheGet(key) {
  if (!CACHE_TTL_MS) return null;
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { cache.delete(key); return null; }
  return hit.payload;
}
function cacheSet(key, payload) {
  if (!CACHE_TTL_MS) return;
  if (cache.size >= CACHE_MAX) {
    // sab se purani entries nikalo
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 50);
    for (const [k] of oldest) cache.delete(k);
  }
  cache.set(key, { at: Date.now(), payload });
}

// ---------- Per-IP rate limit (quota ki hifazat) ----------
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_HOUR || 20); // 0 = band
const rateBuckets = new Map(); // ip -> [timestamps]

function rateLimitOk(req) {
  if (!RATE_LIMIT || RATE_LIMIT <= 0) return true;
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;
  const stamps = (rateBuckets.get(ip) || []).filter(t => t > hourAgo);
  if (stamps.length >= RATE_LIMIT) { rateBuckets.set(ip, stamps); return false; }
  stamps.push(now);
  rateBuckets.set(ip, stamps);
  if (rateBuckets.size > 5000) { // memory saaf rakho
    for (const [k, v] of rateBuckets) if (!v.length || v[v.length - 1] <= hourAgo) rateBuckets.delete(k);
  }
  return true;
}

const RATE_MSG = 'You have reached the hourly check limit for this app. Please wait a while and try again.';

function parseJson(text) {
  // Model kabhi code-fence, kabhi reasoning text ke saath JSON deta hai.
  // Har balanced {...} candidate ko bari bari try karo.
  const s = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/```(?:json)?/gi, ' ');
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = !inStr;
      if (inStr) continue;
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try { return JSON.parse(s.slice(i, j + 1)); } catch { break; }
      }
    }
  }
  return null;
}

// Verdict har format mein aa sakta hai: "likely_real", "Likely Real", "real",
// "genuine", "fake", "scam"... Sab ko normalize karo. Samajh na aye to null —
// caller evidence-based fallback use karega (hamesha fake NAHI).
function normalizeVerdict(v) {
  const s = String(v == null ? '' : v).toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!s) return null;
  if (/\b(fake|false|scam|hoax|fabricated|misleading|untrue|bogus|fraudulent)\b/.test(s)) return 'likely_fake';
  if (/\b(real|true|genuine|authentic|credible|legitimate|verified)\b/.test(s)) return 'likely_real';
  return null;
}

// Paragraph ke lehje se verdict ka andaza (sirf jab JSON verdict na mile).
function verdictFromParagraph(p) {
  const s = String(p || '').toLowerCase();
  const fakeCues = (s.match(/\b(fake|false|scam|hoax|fabricated|misleading|no evidence|not true|unverified claim|clickbait|sensational)\b/g) || []).length;
  const realCues = (s.match(/\b(genuine|authentic|credible|legitimate|verified|reported by|confirmed by|matches|consistent with|established (news )?(outlet|source))\b/g) || []).length;
  if (realCues > fakeCues) return 'likely_real';
  if (fakeCues > realCues) return 'likely_fake';
  return null;
}

function cleanParagraph(p) {
  // Never repeat the verdict at the start of the paragraph.
  return String(p || '')
    .replace(/^\s*(this is\s+)?(likely\s+)?(real|fake)\b[:.\-–—]?\s*/i, '')
    .trim();
}

function sendError(res, e) {
  const status = e.code === 'NO_KEY' ? 400 : 502;
  res.status(status).json({ error: e.message || 'Something went wrong. Please try again.' });
}

// ---------- Feature 1: Style Predictor ----------
// Mashhoor/established news outlets — in ke domain se aayi coherent reporting
// aam tor par real hoti hai. (Impersonation domains alag hote hain, e.g.
// bbc-news24.example — wo is list mein match nahi honge.)
const KNOWN_OUTLETS = [
  'bbc.com', 'bbc.co.uk', 'reuters.com', 'apnews.com', 'aljazeera.com',
  'cnn.com', 'nytimes.com', 'theguardian.com', 'washingtonpost.com',
  'bloomberg.com', 'ft.com', 'economist.com', 'dw.com', 'france24.com',
  'dawn.com', 'tribune.com.pk', 'geo.tv', 'arynews.tv', 'thenews.com.pk',
  'brecorder.com', 'pakistantoday.com.pk', 'samaa.tv', 'express.pk',
  'jang.com.pk', 'dunyanews.tv', 'aaj.tv', 'humnews.pk', 'bolnews.com',
  'ndtv.com', 'timesofindia.indiatimes.com', 'hindustantimes.com',
  'thehindu.com', 'indianexpress.com', 'khaleejtimes.com', 'gulfnews.com',
  'arabnews.com', 'trtworld.com', 'euronews.com', 'sky.com', 'independent.co.uk',
];
function isKnownOutlet(domain) {
  const d = String(domain || '').toLowerCase();
  return KNOWN_OUTLETS.some(o => d === o || d.endsWith('.' + o));
}

function htmlToText(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function metaContent(html, names) {
  for (const name of names) {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*>`, 'i');
    const tag = (html.match(re) || [])[0];
    if (tag) {
      const c = tag.match(/content=["']([^"']*)["']/i);
      if (c && c[1].trim()) return decodeEntities(c[1]).trim();
    }
  }
  return '';
}

// Link se asal article nikalo: title, description, tareekh, paragraph text.
// Purana tareeqa poori page ke pehle 8000 characters bhejta tha — wo menus/
// navigation hote thay, article nahi — is liye model har link ko fake kehta tha.
async function fetchArticle(url) {
  const domain = safeDomain(url);
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
    });
    const finalUrl = r.url || url;
    const html = (await r.text()).slice(0, 1500000);
    if (!r.ok) return { ok: false, status: r.status, domain: safeDomain(finalUrl), url: finalUrl, title: '', description: '', body: '' };
    const title = metaContent(html, ['og:title', 'twitter:title'])
      || htmlToText((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    const description = metaContent(html, ['og:description', 'twitter:description', 'description']);
    const published = metaContent(html, ['article:published_time', 'datePublished', 'publish-date']);
    // JSON-LD se headline/date/author (aksar news sites par hota hai)
    let ld = {};
    for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const parsed = JSON.parse(m[1]);
        const items = Array.isArray(parsed) ? parsed : (parsed['@graph'] || [parsed]);
        const art = items.find(x => x && /article/i.test(String(x['@type'] || ''))) || items[0];
        if (art && (art.headline || art.datePublished)) { ld = art; break; }
      } catch { /* agla block try karo */ }
    }
    // Article ke paragraphs: nav/header/footer/aside hata kar <p> text jama karo
    const cleaned = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, ' ');
    const paras = [];
    for (const m of cleaned.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
      const t = htmlToText(m[1]);
      // Asal article paragraphs mein jumlay hote hain; navigation/menu wali
      // list mein jumlay nahi hote — wo chhor do.
      const sentences = (t.match(/[.!?]["']?\s+[A-Z]/g) || []).length;
      const navLike = t.length > 600 && sentences < t.length / 350;
      if (!navLike && t.length >= 60 && (sentences >= 1 || (t.length < 220 && /[.!?]$/.test(t)))) paras.push(t);
      if (paras.join(' ').length > 6000) break;
    }
    let body = paras.join('\n');
    if (body.length < 200) body = htmlToText(cleaned).slice(0, 6000);
    return {
      ok: body.length >= 100 || !!title,
      status: r.status,
      domain: safeDomain(finalUrl),
      url: finalUrl,
      title: String(ld.headline || title || '').trim(),
      description: String(ld.description || description || '').trim(),
      published: String(ld.datePublished || published || '').trim(),
      body: body.slice(0, 6000),
    };
  } catch (e) {
    return { ok: false, status: 0, domain, url, title: '', description: '', body: '', error: e.message };
  }
}

// URL ke slug se headline jaisi search query banao (fetch fail ho to kaam aye)
function slugQuery(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const slug = parts.sort((a, b) => b.length - a.length)[0] || '';
    return decodeURIComponent(slug).replace(/[-_]+/g, ' ').replace(/\b\d{5,}\b/g, ' ').replace(/\s+/g, ' ').trim();
  } catch { return ''; }
}



// ---------- Feature 1: writing style / pattern analysis ----------
// Deterministic style signals jo model ko evidence ke tor par diye jate hain,
// taake verdict sirf live sources par nahi, likhne ke andaaz par bhi ho.
function analyzeStyle(rawText, { title = '', hasAuthorOrDate = false } = {}) {
  const text = String(rawText || '');
  const headline = String(title || text.split(/[.!?\n]/)[0] || '');
  const signals = [];       // fake-leaning style signals
  const goodSignals = [];   // real-leaning style signals
  let score = 0;            // zyada = zyada fake-style
  const words = text.match(/[A-Za-z][A-Za-z'-]*/g) || [];
  const capsWords = words.filter(w => w.length >= 3 && w === w.toUpperCase());
  const capsRatio = words.length ? capsWords.length / words.length : 0;
  if (capsRatio > 0.12 && capsWords.length >= 3) { score += 2; signals.push(`heavy ALL-CAPS words (${capsWords.slice(0,5).join(', ')})`); }
  const excl = (text.match(/!/g) || []).length;
  if (/!{2,}/.test(text) || excl >= 4) { score += 2; signals.push('excessive exclamation marks'); }
  else if (excl >= 2) { score += 1; signals.push('repeated exclamation marks'); }
  if (/\?{2,}|\.{4,}/.test(text)) { score += 1; signals.push('excessive punctuation (?? / ....)'); }
  const sensational = text.match(/\b(shocking|breaking!!!|you won'?t believe|miracle|secret(ly)?|exposed|bombshell|jaw[- ]dropping|must watch|viral truth|they don'?t want you to know|wake up|100% (true|confirmed|guaranteed)|free money|guaranteed income)\b/gi) || [];
  if (sensational.length) { score += Math.min(3, sensational.length); signals.push(`sensational/clickbait language (${[...new Set(sensational.map(x=>x.toLowerCase()))].slice(0,4).join(', ')})`); }
  if (/\b(share (this )?(before|now|quickly|immediately)|forward (this )?to (everyone|all)|send to (everyone|all your)|before (it is |it's )?deleted|act now|limited time|last chance)\b/i.test(text)) {
    score += 2; signals.push('urgent share/forward appeal');
  }
  if (/\b(sources say|insiders say|it is being said|reports claim|people are saying|according to sources)\b/i.test(text)
      && !/\b(according to (the )?[A-Z][a-z]+( [A-Z][a-z]+)*|said [A-Z]|spokesperson|official statement|press release)\b/.test(text)) {
    score += 2; signals.push('vague sourcing ("sources say") with no named source');
  }
  if (/\b(outrageous|disgusting|shameful|traitor|stupid|corrupt to the core|destroy(ing)? (our|the) country|wake up people)\b/i.test(text)) {
    score += 1; signals.push('emotional/manipulative language');
  }
  // Headline vs body mismatch: headline ke ahem alfaaz body mein hi na hon
  const body = text.slice(headline.length);
  const headTerms = [...new Set((headline.toLowerCase().match(/[a-z]{4,}/g) || [])
    .filter(w => !['this','that','with','from','have','will','what','when','after','before','about'].includes(w)))];
  if (headTerms.length >= 4 && body.length > 200) {
    const covered = headTerms.filter(w => body.toLowerCase().includes(w)).length;
    if (covered / headTerms.length < 0.35) { score += 2; signals.push('clickbait headline does not match the body'); }
  }
  if (!hasAuthorOrDate && !/\b(19|20)\d{2}\b|\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(text)) {
    score += 1; signals.push('no author or date mentioned');
  }
  if (/\b(goverment|recieve|occured|seperate|announcment|notificaton|immediatly)\b/i.test(text)
      || /\s{3,}/.test(text) && /[a-z][A-Z]/.test(text)) {
    score += 1; signals.push('grammar/spelling or translation artifacts');
  }
  // Real-leaning style
  if (/\b(according to|said|told reporters|spokesperson|official|statement|ministry|department|court|police said)\b/i.test(text)) {
    score -= 2; goodSignals.push('named/official sourcing language');
  }
  if (/\b(19|20)\d{2}\b/.test(text) && /\b(rs\.?|rupees|percent|%|million|billion|km|kilometres|kilometers)\b/i.test(text)) {
    score -= 1; goodSignals.push('specific dates and figures');
  }
  if (capsRatio < 0.03 && excl <= 1 && words.length > 60) {
    score -= 1; goodSignals.push('measured tone, no shouting punctuation');
  }
  return { score, signals, goodSignals, sensational: score >= 4 };
}

// Balanced verdict decision (v1.5 guard zyada sakht tha — sab Real ho raha
// tha; us se pehle sab Fake hota tha). Evidence dono taraf kaam karta hai:
// established outlet + fetched coherent article strong real signal hai lekin
// automatic nahi — sources contradict karen ya content sensational ho to
// fake verdict khara rehta hai.
function decideNewsVerdict({ modelVerdict, paragraph, knownOutlet, fetchedOk, isUrl, sensational, contradicted, reputableSources, domain, sourcesCount, styleGoodSignals = [] }) {
  const verdict = normalizeVerdict(modelVerdict)
    || verdictFromParagraph(paragraph)
    || (knownOutlet && fetchedOk && !sensational && !contradicted ? 'likely_real'
      : reputableSources >= 2 && !contradicted ? 'likely_real'
      : 'likely_fake');
  if (isUrl && knownOutlet && fetchedOk && verdict === 'likely_fake' && !contradicted && !sensational) {
    return {
      verdict: 'likely_real',
      paragraph: `This article was fetched directly from ${domain}, an established news outlet, and its writing style is measured reporting${styleGoodSignals.length ? ` (${styleGoodSignals.join('; ')})` : ''} with no sensational pattern${sourcesCount ? ', while live search shows matching coverage of the same story' : ''}. No relevant source contradicts it, so it is treated as genuine reporting from that outlet.`,
    };
  }
  return { verdict, paragraph };
}

app.post('/api/check-news', async (req, res) => {
  try {
    const input = String(req.body.input || '').trim();
    if (!input) return res.status(400).json({ error: 'Please paste a news link or text first.' });
    const key = cacheKey('news-v5', input);
    const cached = cacheGet(key);
    if (cached) return res.json({ ...cached, cached: true });
    if (!rateLimitOk(req)) return res.status(429).json({ error: RATE_MSG });

    const isUrl = /^https?:\/\/\S+$/i.test(input);
    let evidence = '', searchHint = '', knownOutlet = false, fetchedOk = false, style = null;
    if (isUrl) {
      const art = await fetchArticle(input);
      knownOutlet = isKnownOutlet(art.domain);
      fetchedOk = art.ok;
      searchHint = (art.title ? `"${art.title}" ${art.domain}` : (slugQuery(input) || `${art.domain} news`)).slice(0, 180);
      evidence = [
        `URL: ${art.url}`,
        `Domain: ${art.domain}${knownOutlet ? ' (established, well-known news outlet)' : ''}`,
        art.ok
          ? `Page fetched successfully (HTTP ${art.status}).`
          : `Page could NOT be fetched directly (HTTP ${art.status || 'network error'} — many news sites block automated fetching). This alone does NOT make the news fake; judge from the domain, the URL/headline, and the live search results below.`,
        art.title ? `Headline: ${art.title}` : '',
        art.description ? `Summary: ${art.description}` : '',
        art.published ? `Published: ${art.published}` : '',
        art.body ? `Article text (excerpt):\n${art.body}` : '',
      ].filter(Boolean).join('\n');
      style = analyzeStyle(`${art.title}\n${art.description}\n${art.body}`, { title: art.title, hasAuthorOrDate: !!art.published });
    } else {
      evidence = `Pasted news text:\n${input.slice(0, 6000)}`;
      searchHint = cleanSearchQuery(input.split(/[.!?\n]/)[0]).slice(0, 180);
      style = analyzeStyle(input);
    }

    const styleEvidence = style ? [
      `STYLE/PATTERN ANALYSIS (automatic scan of the writing itself): style score ${style.score} (higher = more fake-style; 4+ is strongly sensational).`,
      style.signals.length ? `Fake-leaning style signals: ${style.signals.join('; ')}.` : 'Fake-leaning style signals: none detected.',
      style.goodSignals.length ? `Real-leaning style signals: ${style.goodSignals.join('; ')}.` : '',
    ].filter(Boolean).join('\n') : '';

    const prompt = `You are a careful fake-news checker. Decide whether this news is likely real or likely fake. The verdict must follow the EVIDENCE in both directions — do not lean real or fake by default.

Judge using BOTH halves together — (A) writing style/pattern AND (B) live source evidence. Neither half alone decides: professional style cannot save a story that sources debunk, and sensational style alone does not fake a story that reputable outlets confirm.

(A) STYLE / PATTERN checklist:
- Sensational or clickbait language, ALL-CAPS shouting, excessive !!!/?? punctuation = fake-style.
- Emotional manipulation (outrage, fear, "wake up", insults) instead of facts = fake-style.
- Vague sourcing ("sources say", "insiders claim") with no named person/organisation = fake-style; named officials, spokespersons, documents, places, dates, exact figures = real-style.
- No author and no date = weak/fake-style; clear byline/date = real-style.
- Clickbait headline that the body does not support = fake-style.
- Grammar/spelling errors and translation artifacts in supposedly official news = fake-style.
- Urgent share appeals ("share before deleted", "forward to everyone", "act now") = strong fake-style.
Use the automatic STYLE/PATTERN ANALYSIS in the evidence, but also read the text yourself.

(B) LIVE SOURCES checklist:
1. SOURCE: Is it an established outlet's own domain (bbc.com, dawn.com, reuters.com...), an unknown/new domain, or a look-alike impersonating a known outlet (e.g. bbc-news24.example)? Established outlet = strong real signal, but NOT automatic proof. Unknown or look-alike domain = fake signal.
2. MATCHING COVERAGE: Do the relevant search results show other reputable outlets reporting the same story? Yes = real. A supposedly huge story that NO other outlet reports = fake signal. Irrelevant or missing search results alone prove nothing either way.
3. CONTRADICTIONS: Do relevant search results contradict, deny or debunk the claim? Yes = fake, even if the page looks professional or sits on a known domain (pages can be hacked, satirical, or misread).
4. SCORING: Add it up — fake-style signals + no/contradicting coverage = likely_fake. Real-style signals + matching reputable coverage = likely_real. Mixed evidence: live source evidence outweighs style, EXCEPT strong fake-style (score 4+) with no matching coverage is likely_fake even if it sounds plausible. Impossible dates/numbers or invented-looking quotes = fake.
5. FETCH STATUS: If the page could not be fetched, say so honestly and judge from domain, headline and search results. Blocked fetching alone is NOT evidence of fake.

Examples:
- REAL: A BBC article fetched from bbc.com with a coherent headline, named officials quoted, and search results from CNN/Reuters reporting the same event -> likely_real, citing the outlet and matching coverage.
- FAKE: Pasted text "SHOCKING!!! Government secretly gives FREE money to everyone, share before deleted!!" with no named source and no matching coverage in search results -> likely_fake, citing sensational style and no corroboration.

Reply with ONLY a JSON object, no markdown:
{"verdict":"likely_fake" or "likely_real","contradictedBySources":true or false,"paragraph":"one short paragraph in English briefly mentioning BOTH the deciding style signals AND the live-source evidence. Do NOT start with 'This is likely real/fake' or repeat the verdict.","searchQuery":"the main search query for this story"}

Evidence:
${evidence.replace(/"""/g, '"')}

${styleEvidence}`;
    const { text, sources, searchQuery } = await generate(prompt, { grounding: true, searchQuery: searchHint });
    const j = parseJson(text) || {};
    const paragraph = cleanParagraph(j.paragraph || text);
    const reputableSources = sources.filter(x => isKnownOutlet(x.domain)).length;
    const sensational = !!(style && style.sensational)
      || /(!{2,}|\bSHOCKING\b|share before (it is )?deleted|miracle cure|secret(ly)? (gives|giving) free|you won'?t believe)/i.test(evidence);
    const contradicted = j.contradictedBySources === true
      || String(j.contradictedBySources).toLowerCase() === 'true'
      || sources.some(x => /\b(debunk|fact[- ]?check|denies|denied|false claim|hoax|misleading|not true|no evidence)\b/i.test(`${x.title} ${x.snippet || ''}`));
    const { verdict: finalVerdict, paragraph: finalParagraph } = decideNewsVerdict({
      modelVerdict: j.verdict, paragraph, knownOutlet, fetchedOk, isUrl,
      sensational, contradicted, reputableSources,
      domain: safeDomain(input), sourcesCount: sources.length, styleGoodSignals: style ? style.goodSignals : [],
    });
    const payload = {
      verdict: finalVerdict,
      paragraph: finalParagraph,
      searchQuery: searchQuery || j.searchQuery || searchHint,
      sources: sources.map(({ title, url, domain }) => ({ title, url, domain })),
    };
    cacheSet(key, payload);
    res.json(payload);
  } catch (e) { sendError(res, e); }
});

// ---------- Feature 2: Live Web Checking ----------
app.post('/api/ask', async (req, res) => {
  try {
    const q = String(req.body.question || '').trim();
    if (!q) return res.status(400).json({ error: 'Please type your question first.' });
    const key = cacheKey('ask-v2', q);
    const cached = cacheGet(key);
    if (cached) return res.json({ ...cached, cached: true });
    if (!rateLimitOk(req)) return res.status(429).json({ error: RATE_MSG });

    const prompt = `Answer this question checked against the live web. Use the live search results provided below for anything current (prices, rates, latest events) and state how recent the information is; never present old figures from memory as current. If the results do not confirm the latest value, say so honestly. Reply with ONLY a JSON object, no markdown:
{"paragraph":"one short to-the-point paragraph answer in English","searchQuery":"the main search query you used"}
Question: ${q}`;
    const { text, sources, searchQuery } = await generate(prompt, { grounding: true, searchQuery: cleanSearchQuery(q) });
    const j = parseJson(text) || {};
    const payload = {
      paragraph: String(j.paragraph || text).trim(),
      searchQuery: searchQuery || j.searchQuery || cleanSearchQuery(q),
      sources: sources.map(({ title, url, domain }) => ({ title, url, domain })),
    };
    cacheSet(key, payload);
    res.json(payload);
  } catch (e) { sendError(res, e); }
});

// ---------- Feature 3: Notification Check (sirf PDF, max 2 MB) ----------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE, files: 1, fields: 5, fieldSize: 1024 * 1024 },
});

function isPdf(file) {
  if (file.mimetype === 'application/pdf') return true;
  return path.extname(file.originalname || '').toLowerCase() === '.pdf';
}

async function extractPdfText(file) {
  // pdf-parse v2 (naya pdf.js): purana v1 modern PDFs par "bad XRef entry"
  // error deta tha, is liye upload kaam nahi karta tha. v1 API ka fallback
  // bhi rakha hai agar kahin purana version install ho.
  const mod = require('pdf-parse');
  let text = '', pages = 1;
  if (mod && typeof mod.PDFParse === 'function') {
    const parser = new mod.PDFParse({ data: new Uint8Array(file.buffer) });
    try {
      const data = await parser.getText();
      text = data.text || '';
      pages = data.total || (data.pages && data.pages.length) || 1;
    } finally {
      if (typeof parser.destroy === 'function') await parser.destroy().catch(() => {});
    }
  } else {
    const pdfParse = typeof mod === 'function' ? mod : mod.default;
    const data = await pdfParse(file.buffer);
    text = data.text || '';
    pages = data.numpages || 1;
  }
  // pdf-parse v2 har page ke akhir mein "-- 1 of 1 --" jod deta hai; hata do.
  text = text.replace(/--\s*\d+\s+of\s+\d+\s*--/g, ' ').trim();
  return { text, pages };
}


// ---------- Scanned PDF: page image -> vision model / OCR ----------
// Ali ki notification PDF scanned hai (text layer nahi). Pehle page ko
// image mein render karo (pdf-parse getScreenshot), phir vision model se
// parho: Groq vision (default qwen/qwen3.8-27b — Groq ka current
// multimodal model; GROQ_VISION_MODEL se badal sakta hai), phir Gemini
// vision, phir OpenRouter vision. Vision fail ho to OCR (tesseract.js)
// fallback hai. Kuch bhi na chale to saaf error, server crash nahi hota.
async function renderPdfPages(file, maxPages = 3) {
  const mod = require('pdf-parse');
  if (!mod || typeof mod.PDFParse !== 'function') return { images: [], pages: 1 };
  const parser = new mod.PDFParse({ data: new Uint8Array(file.buffer) });
  try {
    const shot = await parser.getScreenshot({ first: maxPages, imageBuffer: true, scale: 2 });
    const pagesArr = shot.pages || shot.screenshots || [];
    const images = [];
    for (const pg of pagesArr.slice(0, maxPages)) {
      const buf = pg.data || pg.buffer || pg.image;
      if (buf && buf.length) images.push({ mime: 'image/png', base64: Buffer.from(buf).toString('base64') });
      else if (pg.dataUrl) {
        const m = String(pg.dataUrl).match(/^data:([^;]+);base64,(.+)$/);
        if (m) images.push({ mime: m[1], base64: m[2] });
      }
    }
    return { images, pages: shot.total || pagesArr.length || 1 };
  } finally {
    if (typeof parser.destroy === 'function') await parser.destroy().catch(() => {});
  }
}

async function callVisionOpenAi(provider, model, prompt, images, apiKey) {
  const content = [{ type: 'text', text: prompt },
    ...images.map(im => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.base64}` } }))];
  const res = await fetch(provider.url(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content }], temperature: 0.2, max_tokens: 2048 }),
    signal: AbortSignal.timeout(process.env.VERCEL ? 25000 : 90000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = (data.error && (data.error.message || data.error)) || `${provider.label} vision error (${res.status})`;
    msg = String(msg).split(apiKey).join('[key]');
    const err = new Error(msg); err.status = res.status; throw err;
  }
  const text = (((data.choices || [])[0] || {}).message || {}).content || '';
  if (!String(text).trim()) throw new Error(`${provider.label} vision returned an empty answer.`);
  return String(text).trim();
}

async function callVisionGemini(provider, prompt, images, apiKey) {
  const parts = [{ text: prompt },
    ...images.map(im => ({ inlineData: { mimeType: im.mime, data: im.base64 } }))];
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${provider.model()}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents: [{ role: 'user', parts }] }),
    signal: AbortSignal.timeout(process.env.VERCEL ? 25000 : 90000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = (data.error && data.error.message) || `Gemini vision error (${res.status})`;
    msg = String(msg).split(apiKey).join('[key]');
    const err = new Error(msg); err.status = res.status; throw err;
  }
  const cand = (data.candidates || [])[0] || {};
  const text = ((cand.content && cand.content.parts) || []).map(x => x.text || '').join('').trim();
  if (!text) throw new Error('Gemini vision returned an empty answer.');
  return text;
}

// Vision chain: Groq -> Gemini -> OpenRouter, har ek ki saari keys rotation mein.
async function generateVision(prompt, images) {
  const visionProviders = [
    { id: 'groq', model: () => process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b' },
    { id: 'gemini', model: null },
    { id: 'openrouter', model: () => process.env.OPENROUTER_VISION_MODEL || 'meta-llama/llama-3.2-11b-vision-instruct:free' },
  ];
  for (const vp of visionProviders) {
    const provider = PROVIDERS.find(x => x.id === vp.id);
    const allKeys = provider.keys();
    // Vision cooldown alag rakho: vision model ki quota khatam honay se
    // text model wali key band nahi honi chahiye (OCR fallback ke baad
    // text check usi key se chalta hai).
    const available = keysAvailable(provider.id + ':vision', allKeys);
    for (const k of available) {
      try {
        const text = vp.id === 'gemini'
          ? await callVisionGemini(provider, prompt, images, k)
          : await callVisionOpenAi(provider, vp.model(), prompt, images, k);
        clearKeyCooldown(provider.id + ':vision', k);
        console.log(`[vision] ${provider.label} vision se scanned PDF parhi gayi`);
        return { text, provider: provider.id };
      } catch (e) {
        console.warn(`[vision] ${provider.label} vision fail (${e.status || ''} ${e.message}) — agli key/provider try kar raha hun`);
        if ([429, 400, 401, 403].includes(e.status)) markKeyFailed(provider.id + ':vision', k);
      }
    }
  }
  return null;
}

// OCR fallback (tesseract.js) — local aur Vercel (serverless) dono par.
// Vercel par sirf /tmp writable hai, is liye cachePath hamesha /tmp ke
// andar rakho (default '.' read-only hota hai aur OCR fail ho jata hai).
// Worker/core/lang paths require.resolve se nikalo taake deployed bundle
// mein jahan bhi node_modules ho, sahi jagah mile. Lazy require hai,
// is liye aam requests ki cold start par asar nahi parta.
// Fail ho to khali string, error nahi — caller saaf message dega.
function ocrAssetPaths() {
  const tessDir = path.dirname(require.resolve('tesseract.js/package.json'));
  const coreDir = path.dirname(require.resolve('tesseract.js-core/package.json'));
  const langDir = path.dirname(require.resolve('@tesseract.js-data/eng/package.json'));
  return {
    workerPath: path.join(tessDir, 'src', 'worker-script', 'node', 'index.js'),
    corePath: coreDir,
    // Language data package ke saath bundled hai — runtime par
    // internet se download nahi karna parta.
    langPath: path.join(langDir, '4.0.0_best_int'),
  };
}

async function ocrImages(images) {
  let Tesseract;
  try { Tesseract = require('tesseract.js'); } catch { return ''; }
  const onVercel = !!process.env.VERCEL;
  // Vercel function ki had 60s hai aur vision pehle hi waqt le chuka
  // hota hai — wahan pehle 2 pages, har page 25s ke andar. Local par
  // 3 pages, har page 60s tak.
  const maxPages = onVercel ? 2 : 3;
  const perPageMs = onVercel ? 25000 : 60000;
  const cachePath = path.join(os.tmpdir(), 'fnd-ocr-cache');
  let worker = null;
  let out = '';
  try {
    fs.mkdirSync(cachePath, { recursive: true });
    const assets = ocrAssetPaths();
    worker = await Promise.race([
      Tesseract.createWorker('eng', undefined, {
        workerPath: assets.workerPath,
        corePath: assets.corePath,
        langPath: assets.langPath,
        cachePath,
        gzip: true,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('OCR worker timeout')), perPageMs)),
    ]);
    for (const im of images.slice(0, maxPages)) {
      try {
        const { data } = await Promise.race([
          worker.recognize(Buffer.from(im.base64, 'base64')),
          new Promise((_, reject) => setTimeout(() => reject(new Error('OCR timeout')), perPageMs)),
        ]);
        out += '\n' + (data.text || '');
      } catch (e) {
        console.warn(`[ocr] fail: ${e.message}`);
        break;
      }
    }
  } catch (e) {
    console.warn(`[ocr] fail: ${e.message}`);
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }
  return out.trim();
}

app.post('/api/check-notification', (req, res) => {
  upload.single('file')(req, res, async (upErr) => {
    try {
      if (upErr) {
        if (upErr.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File is larger than 2 MB. Please send a smaller file.' });
        return res.status(400).json({ error: 'File could not be uploaded. Please try again.' });
      }
      const pasted = String((req.body && req.body.text) || '').trim();
      const file = req.file;
      if (!file && !pasted) return res.status(400).json({ error: 'Please attach a PDF file, or paste the notification text.' });

      let meta = [], contentForCheck = pasted;
      if (file) {
        if (!isPdf(file)) return res.status(400).json({ error: 'This file format is not allowed here. Please send a PDF file only.' });
        let extracted;
        try {
          extracted = await Promise.race([
          extractPdfText(file),
          new Promise((_, reject) => setTimeout(() => reject(new Error('PDF reading timed out')), 25000)),
        ]);
        } catch (e) {
          console.warn(`[pdf] extract fail (${file.originalname}): ${e.message}`);
          return res.status(400).json({ error: 'This PDF could not be read. It may be damaged or password-protected. Please send another PDF file, or paste the notification text.' });
        }
        const { text, pages } = extracted;
        meta.push(`PDF document: ${file.originalname} (${pages} page${pages > 1 ? 's' : ''})`);
        if (!text || text.length < 30) {
          // Scanned/image PDF: page image render karke vision/OCR se parho.
          let images = [];
          try {
            const rendered = await Promise.race([
              renderPdfPages(file, 3),
              new Promise((_, reject) => setTimeout(() => reject(new Error('PDF render timed out')), 40000)),
            ]);
            images = rendered.images;
          } catch (e) {
            console.warn(`[pdf] page render fail (${file.originalname}): ${e.message}`);
          }
          if (!images.length) {
            return res.status(400).json({ error: 'This scanned PDF could not be read. Please send a clearer PDF file, or paste the notification text.' });
          }
          if (!rateLimitOk(req)) return res.status(429).json({ error: RATE_MSG });
          meta.push('Scanned PDF: page image read with AI vision/OCR');
          const visionPrompt = `The attached image(s) are page(s) of a scanned PDF. Read all the text in the image carefully.
First decide: is this a notification, notice, alert, official circular or a message claiming to be one?
If it is NOT a notification (irrelevant content, essay, notes, photo, anything else), reply with ONLY: {"isNotification":false}
If it IS a notification, reply with ONLY a JSON object, no markdown:
{"isNotification":true,"verdict":"likely_fake" or "likely_real","paragraph":"one short paragraph explaining why, in English, based on what the image shows. Do NOT start with 'This is likely real/fake' or repeat the verdict.","sender":"sender/issuer shown in the image, or empty string","extractedText":"the notification text you read from the image"}
Judge fairly: a properly formatted official notice with a real issuer, reference number and dates is normally real. Scam signs: asking for OTP/PIN/password/money, urgent threats, personal mobile numbers or unofficial links. Do not call it fake just because you cannot verify it online.${pasted ? `\nUser also wrote: ${pasted}` : ''}`;
          const visionOut = await generateVision(visionPrompt, images);
          if (visionOut) {
            const vj = parseJson(visionOut.text) || {};
            const vIsNotif = vj.isNotification === true || String(vj.isNotification).toLowerCase() === 'true'
              ? true
              : (vj.isNotification === false || String(vj.isNotification).toLowerCase() === 'false' ? false : null);
            if (vIsNotif === false) {
              return res.status(400).json({ error: 'It is not notification you are sending wrong file' });
            }
            if (vj.sender) meta.unshift(`Sender shown: ${vj.sender}`);
            const vParagraph = cleanParagraph(vj.paragraph || '');
            if (vParagraph) {
              return res.json({
                verdict: normalizeVerdict(vj.verdict) || verdictFromParagraph(vParagraph) || 'likely_fake',
                paragraph: vParagraph,
                sender: vj.sender || '',
                meta,
              });
            }
            if (vj.extractedText && String(vj.extractedText).length >= 30) {
              contentForCheck = String(vj.extractedText).slice(0, 8000);
            }
          }
          if (!contentForCheck || contentForCheck === pasted) {
            // Vision na chale to OCR se text nikalo, phir aam text check chalega.
            const ocrText = await ocrImages(images);
            if (ocrText && ocrText.length >= 30) {
              contentForCheck = ocrText.slice(0, 8000);
              meta[meta.length - 1] = 'Scanned PDF: text read with OCR';
            } else {
              return res.status(400).json({ error: 'This scanned PDF could not be read right now (vision/OCR unavailable — check your API keys or wait for quota). Please try again, or paste the notification text.' });
            }
          }
        } else {
          contentForCheck = text.slice(0, 8000);
        }
      }

      const key = cacheKey('notification-v4', contentForCheck + '\n' + (file ? file.originalname : ''));
      const cached = cacheGet(key);
      if (cached) {
        if (cached.sender) meta.unshift(`Sender shown: ${cached.sender}`);
        return res.json({ ...cached, meta, cached: true });
      }
      if (!rateLimitOk(req)) return res.status(429).json({ error: RATE_MSG });

      const prompt = `You check whether a notification/notice/alert is real or fake/scam.
First decide: is the content actually a notification, notice, alert, official circular or message claiming to be one?
If it is NOT a notification (irrelevant content, essay, notes, anything else), reply with ONLY: {"isNotification":false}
If it IS a notification, check it against the live web if useful and reply with ONLY a JSON object, no markdown:
{"isNotification":true,"verdict":"likely_fake" or "likely_real","paragraph":"one short paragraph explaining why, in English. Do NOT start with 'This is likely real/fake' or repeat the verdict.","sender":"sender/issuer shown in the content, or empty string"}
Judge fairly: a properly formatted official notice with a real issuer, reference number and dates is normally real. Scam signs are things like asking for OTP/PIN/password/money, urgent threats, personal mobile numbers or unofficial links. Do not call it fake just because you cannot verify it online.
Notification content:
${contentForCheck.replace(/"""/g, '"')}
${pasted && file ? `\nUser also wrote: ${pasted}` : ''}`;
      const firstLine = contentForCheck.split('\n').map(s => s.trim()).filter(s => s.length > 15)[0] || '';
      const { text } = await generate(prompt, { grounding: true, searchQuery: firstLine.slice(0, 140) });
      const j = parseJson(text) || {};
      const isNotif = j.isNotification === true || String(j.isNotification).toLowerCase() === 'true'
        ? true
        : (j.isNotification === false || String(j.isNotification).toLowerCase() === 'false' ? false : null);
      if (isNotif === false) {
        return res.status(400).json({ error: 'It is not notification you are sending wrong file' });
      }
      if (isNotif === null && !normalizeVerdict(j.verdict) && !j.paragraph) {
        // Model ka jawab parse hi nahi hua: agar content mein notification wali
        // nishaniyan hain to usay block mat karo, warna irrelevant samjho.
        const looksLikeNotification = /\b(notification|notice|circular|hereby|alert|official|department|government|dated|ref\.? no)\b/i.test(contentForCheck);
        if (!looksLikeNotification) {
          return res.status(400).json({ error: 'It is not notification you are sending wrong file' });
        }
      }
      if (j.sender) meta.unshift(`Sender shown: ${j.sender}`);
      const paragraph = cleanParagraph(j.paragraph || text);
      const payload = {
        verdict: normalizeVerdict(j.verdict) || verdictFromParagraph(paragraph) || 'likely_fake',
        paragraph,
        sender: j.sender || '',
      };
      cacheSet(key, payload);
      res.json({ ...payload, meta });
    } catch (e) { sendError(res, e); }
  });
});

app.get('/api/health', (req, res) => {
  const providers = {};
  const counts = {};
  for (const p of PROVIDERS) {
    const ks = p.keys();
    providers[p.id] = ks.length > 0; // sirf true/false, key kabhi nahi
    counts[p.id + 'Keys'] = ks.length;
    counts[p.id + 'KeysAvailable'] = keysAvailable(p.id, ks).length;
  }
  res.json({
    ok: true,
    providers,
    ...counts,
    cacheEntries: cache.size,
    cacheTtlHours: CACHE_TTL_MS / 3600000,
    rateLimitPerHour: RATE_LIMIT,
  });
});

// Server kabhi crash na ho: koi bhi unexpected error aye to log karo,
// process zinda rakho (PDF upload par server band hona sab se bura tha).
process.on('uncaughtException', (e) => {
  console.error('[crash-guard] uncaughtException:', e && e.message);
});
process.on('unhandledRejection', (e) => {
  console.error('[crash-guard] unhandledRejection:', e && e.message);
});
app.use((err, req, res, next) => {
  console.error('[express-error]', err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
});

module.exports = { app, filterRelevant, queryTerms, cleanSearchQuery, webSearch, decodeEntities, decideNewsVerdict, normalizeVerdict, renderPdfPages, ocrImages, analyzeStyle };

let server = null;
if (require.main === module) {
server = app.listen(PORT, () => {
  const names = configuredProviders()
    .map(p => `${p.label} (${p.keys().length} keys)`)
    .join(', ') || 'koi nahi';
  console.log(`Fake News Detector chal raha hai: http://localhost:${PORT}`);
  console.log(`AI providers configured: ${names}`);
  if (!configuredProviders().length) {
    console.log('Note: koi API key nahi mili. .env file mein kam az kam ek free key paste karo (README dekho).');
  }
  if ((process.env.TAVILY_API_KEY || '').trim()) console.log('Web search: Tavily API key mili hai (sab se reliable sources).');
  else if ((process.env.BRAVE_SEARCH_API_KEY || '').trim()) console.log('Web search: Brave Search API key mili hai.');
  else console.log('Web search: HTML engines (DuckDuckGo/Bing/Mojeek/Brave) + relevance filter. Behtar sources ke liye free Tavily key lagao: https://tavily.com');
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} pehle se istemal mein hai — purana server abhi chal raha hai. Us terminal mein Ctrl+C dabao, ya .env mein PORT=3001 likh kar dobara chalao.`);
  } else {
    console.error('Server start nahi ho saka:', e.message);
  }
  process.exit(1);
});
}
