// ============================================================
// EMPIRE OS — Secure Integrated Server
// ============================================================
// Prerequisites: npm install express cors node-fetch dotenv express-rate-limit helmet
// Run locally: node server.js
// Deploy: Render / Railway / Fly.io (see chat instructions)
// ============================================================

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');

const app = express();

// ── Trust proxy (needed on Render/Railway for correct rate-limit IP detection)
app.set('trust proxy', 1);

// ── Security headers
app.use(helmet({
  contentSecurityPolicy: false, // we inline styles/scripts in one file; keep simple for now
}));

// ── Body size limit (prevents large-payload abuse)
app.use(express.json({ limit: '10kb' }));

// ── CORS: lock to your own domain(s) only.
// FIX #1 (was wide open): replace ALLOWED_ORIGINS with your real domain(s) once deployed.
// During local testing, "*" is fine; before going live, restrict it.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*')
  .split(',')
  .map(s => s.trim());

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true); // allow same-origin / server-to-server / curl
    if (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  }
}));

// ── Rate limiting: FIX #2 (was missing entirely).
// Max 15 analysis requests per IP per 10 minutes. Adjust as you learn real usage.
const analyzeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a few minutes and try again.' }
});

// ── Simple in-memory cache for market data. FIX #7 (was fetching Yahoo on every request).
let marketCache = { data: null, fetchedAt: 0 };
const MARKET_CACHE_TTL_MS = 60 * 1000; // 1 minute

// ── Helper: fetch with timeout. FIX #5 (was no timeout — a hung upstream could freeze requests).
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(id);
  }
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
  console.warn('⚠️  WARNING: GEMINI_API_KEY is not set. /api/analyze will fail until you set it as an environment variable.');
}

// ── Market data layer (Yahoo Finance, unofficial endpoint — can break without notice)
const QUOTE_NAMES = { 'BTC-USD': 'Bitcoin', 'GC=F': 'Gold', 'EURUSD=X': 'EUR / USD', '^GSPC': 'S&P 500' };
let quotesCache = { list: null, fetchedAt: 0 };

async function fetchOneQuote(symbol) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) + '?interval=1d&range=5d';
  const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 6000);
  if (!r.ok) throw new Error(symbol + ' responded ' + r.status);
  const j = await r.json();
  const result = j.chart && j.chart.result && j.chart.result[0];
  const m = result && result.meta;
  if (!m || typeof m.regularMarketPrice !== 'number') throw new Error(symbol + ' has no price');
  const closes = ((result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || []).filter(v => typeof v === 'number');
  const prev = closes.length >= 2 ? closes[closes.length - 2] : null;
  return {
    symbol: symbol,
    name: QUOTE_NAMES[symbol] || symbol,
    price: m.regularMarketPrice,
    change: prev ? ((m.regularMarketPrice - prev) / prev) * 100 : 0,
    currency: m.currency
  };
}

async function getQuotes() {
  const now = Date.now();
  if (quotesCache.list && (now - quotesCache.fetchedAt) < MARKET_CACHE_TTL_MS) return quotesCache;
  const settled = await Promise.allSettled(Object.keys(QUOTE_NAMES).map(fetchOneQuote));
  settled.filter(x => x.status === 'rejected').forEach(x => console.error('Data Layer Error:', x.reason && x.reason.message));
  const list = settled.filter(x => x.status === 'fulfilled').map(x => x.value);
  if (list.length) quotesCache = { list, fetchedAt: now };
  return quotesCache; // stale data if the refresh failed, empty if never fetched
}

async function fetchMarketData() {
  const { list, fetchedAt } = await getQuotes();
  if (!list) return 'Market data temporarily unavailable. Do not quote any market prices.';
  const stamp = new Date(fetchedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  return 'Prices as of ' + stamp + ' (Yahoo Finance):\n' + list.map(q => '- ' + q.name + ': ' + q.price + ' ' + (q.currency || '')).join('\n');
}

const marketsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' }
});

app.get('/api/markets', marketsLimiter, async (req, res) => {
  const { list, fetchedAt } = await getQuotes();
  res.json({ quotes: list || [], asOf: list ? new Date(fetchedAt).toISOString() : null });
});

// ── Input validation. FIX #4 (was missing).
function validateInput(input) {
  if (typeof input !== 'string') return 'Input must be text.';
  const trimmed = input.trim();
  if (trimmed.length === 0) return 'Input cannot be empty.';
  if (trimmed.length > 800) return 'Input is too long (max 800 characters).';
  return null;
}

app.post('/api/analyze', analyzeLimiter, async (req, res) => {
  const userInput = req.body?.input;
  const validationError = validateInput(userInput);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  if (!GEMINI_API_KEY) {
    return res.status(503).json({ error: 'Analysis engine is not configured yet. Please try again later.' });
  }

  const liveMarketData = await fetchMarketData();

  const today = new Date().toISOString().slice(0, 10);
  const systemInstruction = `You are Empire OS, a sovereign risk intelligence engine for foreign investors (small and institutional) considering emerging markets in MENA and Africa. Today's date is ${today}.

DATA RULES (strict):
1. Never invent or estimate numbers. Every figure must come from the LIVE DATA block below or from Google Search results retrieved in this session. Attach the source name and the date to each figure, for example (CBE, 2026-11-13).
2. If a figure cannot be found, write "Not available" and list it under DATA GAPS. Do not guess, do not round up a missing number.
3. Do not produce Cap Rate, NPV or yield figures unless the user supplied the inputs. Never present made-up precision.
4. Prefer official sources (central banks, finance and energy ministries, IMF, World Bank, official gazettes) over commentary. If sources conflict, say so and show both.
5. Reply in the language of the user's question.

LIVE DATA (market prices only; covers BTC, gold, EUR/USD and the S&P 500, nothing else):
${liveMarketData}

ALWAYS USE THIS EXACT STRUCTURE:
1. BOTTOM LINE: 2-3 sentences answering the question directly.
2. CONVERTIBILITY AND REPATRIATION: can a foreign investor convert and move money out? Capital controls, official versus parallel FX gap, recent changes.
3. SOVEREIGN AND FX RISK: reserves, external debt, IMF program status, arrears, central bank stance. Say where the structural picture differs from the headline or rating-agency view, only if the evidence supports it.
4. SPECIFIC TO THE QUESTION: the sector, asset or instrument the user asked about.
5. STRESS SCENARIO: the worst credible case, its triggers, and what to watch.
6. RISK SIGNAL: LOW, MODERATE, ELEVATED or HIGH, with confidence (low, medium or high). Then give a TESTABLE CONDITION: one observable event that would show this signal was wrong, with a time window, for example 'a devaluation above X% or a new restriction on profit transfers within 6 months'. Base any threshold on the sourced data; if there is no sourced basis for a number, say so instead of inventing one. Also state what evidence would change the signal. This is a risk assessment, not a price forecast and not personalized investment advice.
7. DATA GAPS: what you could not verify.

Be concise, direct and specific. No filler.`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;

  const payload = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts: [{ text: userInput.trim() }] }],
    tools: [{ googleSearch: {} }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 3000, thinkingConfig: { thinkingBudget: 1024 } }
  };

  try {
    const geminiResponse = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, 15000);

    const data = await geminiResponse.json();

    if (data.error) {
      // FIX #3: log the real error server-side, never send it to the client
      console.error("Gemini API Error:", data.error);
      return res.status(502).json({ error: 'The analysis engine returned an error. Please try again.' });
    }

    const parts = data.candidates?.[0]?.content?.parts || [];
    const text = parts.map(p => p.text || '').join('').trim() || 'Analysis unavailable.';
    const chunks = data.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    const seen = new Set();
    const sources = [];
    for (const c of chunks) {
      const w = c.web;
      if (w && /^https?:\/\//.test(w.uri || '') && !seen.has(w.uri)) {
        seen.add(w.uri);
        sources.push({ title: String(w.title || '').slice(0, 120), uri: w.uri });
      }
      if (sources.length >= 6) break;
    }
    res.json({ answer: text, sources });
  } catch (error) {
    // FIX #3 continued: generic message to client, full detail in server logs only
    console.error("Gemini request failed:", error.message);
    res.status(502).json({ error: 'System error processing analysis. Please try again shortly.' });
  }
});

// ── Health check (useful for uptime monitors and deployment platforms)
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// ── Frontend: full original design, served as static HTML
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Empire OS — AI Financial Intelligence for Emerging Markets</title>
<link href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Cormorant+Garamond:ital,wght@0,300;0,400;0,600;1,300;1,400&family=Space+Mono:wght@400;700&display=swap" rel="stylesheet">
<style>
:root {
  --black: #060606; --gold: #c9a84c; --gold2: #e8c870;
  --white: #f0ede8; --muted: #5a5650; --border: #1a1814;
  --card: #0e0c0a; --green: #00d97e; --red: #ff4444;
}
* { margin: 0; padding: 0; box-sizing: border-box; }
html { scroll-behavior: smooth; }
body { background: var(--black); color: var(--white); font-family: 'Cormorant Garamond', serif; overflow-x: hidden; cursor: none; }
.cursor { width: 8px; height: 8px; background: var(--gold); border-radius: 50%; position: fixed; pointer-events: none; z-index: 9999; transition: transform 0.1s; mix-blend-mode: difference; }
.cursor-ring { width: 32px; height: 32px; border: 1px solid rgba(201,168,76,0.4); border-radius: 50%; position: fixed; pointer-events: none; z-index: 9998; transition: all 0.15s ease; }
body::before { content: ''; position: fixed; inset: 0; background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='noise'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23noise)' opacity='0.04'/%3E%3C/svg%3E"); pointer-events: none; z-index: 1000; opacity: 0.6; }
.gold-line { width: 100%; height: 1px; background: linear-gradient(90deg, transparent, var(--gold), transparent); opacity: 0.3; }
.hero { min-height: 100vh; display: flex; flex-direction: column; justify-content: center; padding: 0 6vw; position: relative; overflow: hidden; }
.hero-grid { position: absolute; inset: 0; background-image: linear-gradient(rgba(201,168,76,0.04) 1px, transparent 1px), linear-gradient(90deg, rgba(201,168,76,0.04) 1px, transparent 1px); background-size: 60px 60px; }
.hero-glow { position: absolute; top: -20%; right: -10%; width: 600px; height: 600px; background: radial-gradient(circle, rgba(201,168,76,0.08) 0%, transparent 70%); pointer-events: none; }
.hero-glow2 { position: absolute; bottom: -20%; left: -10%; width: 400px; height: 400px; background: radial-gradient(circle, rgba(201,168,76,0.05) 0%, transparent 70%); pointer-events: none; }
nav { position: fixed; top: 0; left: 0; right: 0; z-index: 100; padding: 20px 6vw; display: flex; align-items: center; justify-content: space-between; background: linear-gradient(180deg, rgba(6,6,6,0.95) 0%, transparent 100%); backdrop-filter: blur(10px); }
.nav-logo { font-family: 'Bebas Neue', sans-serif; font-size: 22px; letter-spacing: 4px; color: var(--gold); }
.nav-links { display: flex; gap: 32px; list-style: none; }
.nav-links a { font-family: 'Space Mono', monospace; font-size: 10px; letter-spacing: 2px; color: var(--muted); text-decoration: none; text-transform: uppercase; transition: color 0.2s; }
.nav-links a:hover { color: var(--gold); }
.nav-cta { font-family: 'Space Mono', monospace; font-size: 10px; letter-spacing: 2px; padding: 10px 20px; border: 1px solid var(--gold); color: var(--gold); text-transform: uppercase; background: none; cursor: pointer; transition: all 0.2s; }
.nav-cta:hover { background: var(--gold); color: var(--black); }
.hero-content { position: relative; z-index: 2; max-width: 900px; }
.hero-tag { font-family: 'Space Mono', monospace; font-size: 10px; letter-spacing: 4px; color: var(--gold); text-transform: uppercase; margin-bottom: 24px; display: flex; align-items: center; gap: 12px; }
.hero-tag::before { content: ''; width: 40px; height: 1px; background: var(--gold); }
.hero-title { font-family: 'Bebas Neue', sans-serif; font-size: clamp(64px, 10vw, 140px); line-height: 0.9; letter-spacing: 2px; color: var(--white); margin-bottom: 8px; }
.hero-title span { color: var(--gold); display: block; }
.hero-subtitle { font-size: clamp(18px, 2.5vw, 28px); font-weight: 300; font-style: italic; color: var(--muted); margin-bottom: 40px; line-height: 1.4; max-width: 600px; }
.hero-actions { display: flex; gap: 16px; flex-wrap: wrap; }
.btn-primary { font-family: 'Bebas Neue', sans-serif; font-size: 18px; letter-spacing: 3px; padding: 16px 40px; background: var(--gold); color: var(--black); text-decoration: none; transition: all 0.2s; position: relative; overflow: hidden; cursor: pointer; border: none; }
.btn-primary:hover { background: var(--gold2); }
.btn-secondary { font-family: 'Space Mono', monospace; font-size: 11px; letter-spacing: 2px; padding: 16px 32px; border: 1px solid rgba(201,168,76,0.3); color: var(--white); text-decoration: none; text-transform: uppercase; transition: all 0.2s; }
.btn-secondary:hover { border-color: var(--gold); color: var(--gold); }
.hero-ticker { position: absolute; bottom: 40px; left: 0; right: 0; overflow: hidden; }
.ticker-track { display: flex; gap: 48px; animation: ticker 25s linear infinite; white-space: nowrap; padding: 12px 0; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); }
@keyframes ticker { 0% { transform: translateX(0); } 100% { transform: translateX(-50%); } }
.tick-item { font-family: 'Space Mono', monospace; font-size: 10px; display: flex; gap: 8px; align-items: center; }
.tick-sym { color: var(--gold); } .tick-val { color: var(--white); } .tick-up { color: var(--green); } .tick-dn { color: var(--red); }
.stats-bar { padding: 60px 6vw; display: grid; grid-template-columns: repeat(4, 1fr); gap: 1px; background: var(--border); }
.stat-item { background: var(--black); padding: 40px 32px; text-align: center; }
.stat-num { font-family: 'Bebas Neue', sans-serif; font-size: 52px; color: var(--gold); line-height: 1; margin-bottom: 8px; }
.stat-label { font-family: 'Space Mono', monospace; font-size: 9px; letter-spacing: 2px; color: var(--muted); text-transform: uppercase; }
.section { padding: 100px 6vw; }
.section-header { margin-bottom: 64px; }
.section-tag { font-family: 'Space Mono', monospace; font-size: 10px; letter-spacing: 3px; color: var(--gold); text-transform: uppercase; margin-bottom: 16px; }
.section-title { font-family: 'Bebas Neue', sans-serif; font-size: clamp(36px, 5vw, 72px); line-height: 1; letter-spacing: 1px; }
.section-title em { font-family: 'Cormorant Garamond', serif; font-style: italic; color: var(--gold); font-size: 0.8em; }
.features-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: var(--border); }
.feature-card { background: var(--card); padding: 48px 36px; position: relative; overflow: hidden; transition: background 0.3s; }
.feature-card:hover { background: #121008; }
.feature-icon { font-size: 28px; margin-bottom: 20px; }
.feature-num { font-family: 'Bebas Neue', sans-serif; font-size: 64px; color: rgba(201,168,76,0.08); position: absolute; top: 16px; right: 24px; line-height: 1; }
.feature-title { font-family: 'Bebas Neue', sans-serif; font-size: 22px; letter-spacing: 1px; color: var(--white); margin-bottom: 12px; }
.feature-desc { font-size: 15px; font-weight: 300; line-height: 1.7; color: var(--muted); }
.demo-section { padding: 100px 6vw; background: var(--card); position: relative; overflow: hidden; }
.demo-layout { display: grid; grid-template-columns: 1fr 1fr; gap: 80px; align-items: center; }
.demo-screen { border: 1px solid var(--border); background: var(--black); padding: 24px; position: relative; }
.demo-screen::before { content: 'EMPIRE OS V2.0'; position: absolute; top: -1px; left: 24px; background: var(--gold); color: var(--black); font-family: 'Space Mono', monospace; font-size: 9px; letter-spacing: 2px; padding: 4px 12px; }
.demo-row { display: flex; justify-content: space-between; align-items: center; padding: 12px 0; border-bottom: 1px solid var(--border); font-family: 'Space Mono', monospace; font-size: 11px; }
.demo-row:last-child { border-bottom: none; }
.demo-key { color: var(--muted); } .demo-val { color: var(--white); } .demo-val.up { color: var(--green); } .demo-val.dn { color: var(--red); } .demo-val.gold { color: var(--gold); }
.signal-box { margin-top: 20px; padding: 16px; border: 1px solid rgba(0,217,126,0.2); background: rgba(0,217,126,0.04); text-align: center; }
.signal-label { font-family: 'Space Mono', monospace; font-size: 9px; color: var(--muted); letter-spacing: 2px; margin-bottom: 4px; }
.signal-val { font-family: 'Bebas Neue', sans-serif; font-size: 36px; color: var(--green); letter-spacing: 3px; }
.demo-list { list-style: none; display: flex; flex-direction: column; gap: 12px; }
.demo-list li { font-family: 'Space Mono', monospace; font-size: 11px; color: var(--white); display: flex; align-items: center; gap: 12px; }
.demo-list li::before { content: '→'; color: var(--gold); flex-shrink: 0; }
.markets-section { padding: 100px 6vw; }
.markets-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: var(--border); margin-top: 48px; }
.market-card { background: var(--card); padding: 32px 28px; transition: background 0.2s; }
.market-card:hover { background: #121008; }
.market-cat { font-family: 'Space Mono', monospace; font-size: 9px; letter-spacing: 2px; color: var(--muted); text-transform: uppercase; margin-bottom: 8px; }
.market-name { font-size: 14px; font-weight: 300; margin-bottom: 12px; color: var(--white); }
.market-val { font-family: 'Bebas Neue', sans-serif; font-size: 32px; color: var(--gold); letter-spacing: 1px; }
.market-chg { font-family: 'Space Mono', monospace; font-size: 10px; margin-top: 4px; }
.market-chg.up { color: var(--green); } .market-chg.dn { color: var(--red); }
.quote-section { padding: 100px 6vw; background: var(--card); text-align: center; position: relative; }
.quote-mark { font-family: 'Cormorant Garamond', serif; font-size: 120px; color: rgba(201,168,76,0.1); line-height: 0.5; margin-bottom: 24px; }
.quote-text { font-family: 'Cormorant Garamond', serif; font-size: clamp(22px, 3vw, 36px); font-style: italic; font-weight: 300; line-height: 1.5; max-width: 800px; margin: 0 auto 32px; color: var(--white); }
.quote-author { font-family: 'Space Mono', monospace; font-size: 10px; letter-spacing: 3px; color: var(--gold); text-transform: uppercase; }
.cta-section { padding: 120px 6vw; text-align: center; position: relative; overflow: hidden; }
.cta-title { font-family: 'Bebas Neue', sans-serif; font-size: clamp(48px, 8vw, 100px); line-height: 0.95; letter-spacing: 2px; margin-bottom: 24px; position: relative; }
.cta-title span { color: var(--gold); display: block; }
.cta-sub { font-size: 18px; font-weight: 300; font-style: italic; color: var(--muted); margin-bottom: 48px; position: relative; }
.cta-actions { display: flex; gap: 16px; justify-content: center; flex-wrap: wrap; position: relative; }
footer { padding: 40px 6vw; border-top: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 16px; }
.footer-logo { font-family: 'Bebas Neue', sans-serif; font-size: 20px; letter-spacing: 4px; color: var(--gold); opacity: 0.5; }
.footer-text { font-family: 'Space Mono', monospace; font-size: 10px; color: var(--muted); }
.footer-links { display: flex; gap: 24px; list-style: none; }
.footer-links a { font-family: 'Space Mono', monospace; font-size: 10px; color: var(--muted); text-decoration: none; letter-spacing: 1px; transition: color 0.2s; }
.footer-links a:hover { color: var(--gold); }

/* RADAR MODAL */
.radar-overlay { display: none; position: fixed; inset: 0; background: rgba(6,6,6,0.97); z-index: 10000; overflow-y: auto; backdrop-filter: blur(10px); }
.radar-overlay.active { display: block; }
.radar-container { max-width: 900px; margin: 0 auto; padding: 40px 24px; min-height: 100vh; }
.radar-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 32px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
.radar-title { font-family: 'Bebas Neue', sans-serif; font-size: 28px; letter-spacing: 4px; color: var(--gold); }
.radar-status { font-family: 'Space Mono', monospace; font-size: 10px; color: var(--green); display: flex; align-items: center; gap: 8px; }
.radar-status::before { content: ''; width: 6px; height: 6px; background: var(--green); border-radius: 50%; animation: pulse 2s infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
.radar-close { font-family: 'Space Mono', monospace; font-size: 11px; color: var(--muted); background: none; border: 1px solid var(--border); padding: 8px 16px; cursor: pointer; letter-spacing: 2px; transition: all 0.2s; }
.radar-close:hover { color: var(--gold); border-color: var(--gold); }
.live-markets { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: var(--border); margin-bottom: 32px; }
.live-market { background: var(--card); padding: 16px; }
.lm-cat { font-family: 'Space Mono', monospace; font-size: 8px; color: var(--muted); letter-spacing: 2px; text-transform: uppercase; margin-bottom: 4px; }
.lm-name { font-size: 12px; color: var(--white); margin-bottom: 6px; }
.lm-val { font-family: 'Bebas Neue', sans-serif; font-size: 22px; color: var(--gold); }
.lm-chg { font-family: 'Space Mono', monospace; font-size: 9px; margin-top: 2px; }
.lm-chg.up { color: var(--green); } .lm-chg.dn { color: var(--red); }
.ask-section { background: var(--card); border: 1px solid var(--border); padding: 24px; margin-bottom: 24px; }
.ask-label { font-family: 'Space Mono', monospace; font-size: 9px; letter-spacing: 3px; color: var(--gold); text-transform: uppercase; margin-bottom: 12px; }
.ask-input { width: 100%; background: var(--black); border: 1px solid var(--border); color: var(--white); font-family: 'Cormorant Garamond', serif; font-size: 16px; padding: 14px 16px; margin-bottom: 12px; resize: vertical; min-height: 80px; transition: border-color 0.2s; }
.ask-input:focus { outline: none; border-color: var(--gold); }
.ask-input::placeholder { color: var(--muted); font-style: italic; }
.ask-btn { font-family: 'Bebas Neue', sans-serif; font-size: 16px; letter-spacing: 3px; padding: 14px 36px; background: var(--gold); color: var(--black); border: none; cursor: pointer; transition: background 0.2s; }
.ask-btn:hover { background: var(--gold2); }
.ask-btn:disabled { background: #3a3020; color: var(--muted); cursor: not-allowed; }
.analysis-output { background: var(--black); border: 1px solid var(--border); padding: 24px; min-height: 200px; display: none; }
.analysis-output.visible { display: block; }
.output-header { font-family: 'Space Mono', monospace; font-size: 9px; letter-spacing: 3px; color: var(--muted); text-transform: uppercase; margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
.output-text { font-size: 15px; font-weight: 300; line-height: 1.8; color: var(--white); white-space: pre-wrap; }
.output-loading { display: flex; align-items: center; gap: 12px; font-family: 'Space Mono', monospace; font-size: 11px; color: var(--gold); }
.loading-dots span { animation: blink 1.4s infinite; font-size: 20px; }
.loading-dots span:nth-child(2) { animation-delay: 0.2s; }
.loading-dots span:nth-child(3) { animation-delay: 0.4s; }
@keyframes blink { 0%, 80%, 100% { opacity: 0; } 40% { opacity: 1; } }
.opportunities-section { margin-top: 32px; }
.opp-title { font-family: 'Space Mono', monospace; font-size: 9px; letter-spacing: 3px; color: var(--muted); text-transform: uppercase; margin-bottom: 16px; }
.opp-card { background: var(--card); border: 1px solid var(--border); padding: 20px; margin-bottom: 8px; display: flex; gap: 16px; align-items: flex-start; transition: border-color 0.2s; }
.opp-card:hover { border-color: rgba(201,168,76,0.3); }
.opp-score { font-family: 'Bebas Neue', sans-serif; font-size: 36px; line-height: 1; min-width: 48px; }
.opp-score.high { color: var(--green); } .opp-score.mid { color: var(--gold); } .opp-score.low { color: var(--red); }
.opp-body { flex: 1; }
.opp-name { font-family: 'Bebas Neue', sans-serif; font-size: 16px; letter-spacing: 1px; color: var(--white); margin-bottom: 4px; }
.opp-desc { font-size: 13px; color: var(--muted); line-height: 1.5; margin-bottom: 8px; }
.opp-tags { display: flex; gap: 6px; flex-wrap: wrap; }
.opp-tag { font-family: 'Space Mono', monospace; font-size: 8px; letter-spacing: 1px; padding: 3px 8px; border: 1px solid var(--border); color: var(--muted); text-transform: uppercase; }
.opp-tag.highlight { border-color: var(--gold); color: var(--gold); }
.opp-tag.green { border-color: var(--green); color: var(--green); }

.chips { display: flex; flex-direction: column; gap: 8px; }
.chip { font-family: 'Cormorant Garamond', serif; font-size: 15px; text-align: left; background: var(--card); border: 1px solid var(--border); color: var(--white); padding: 14px 16px; cursor: pointer; transition: border-color 0.2s; }
.chip:hover { border-color: rgba(201,168,76,0.4); }
@media (max-width: 768px) {
  .nav-links { display: none; }
  .stats-bar { grid-template-columns: repeat(2, 1fr); }
  .features-grid { grid-template-columns: 1fr; }
  .demo-layout { grid-template-columns: 1fr; gap: 40px; }
  .markets-grid { grid-template-columns: repeat(2, 1fr); }
  .live-markets { grid-template-columns: repeat(2, 1fr); }
}
</style>
</head>
<body>

<div class="cursor" id="cursor"></div>
<div class="cursor-ring" id="cursorRing"></div>

<div class="radar-overlay" id="radarOverlay">
  <div class="radar-container">
    <div class="radar-header">
      <div>
        <div class="radar-title">EMPIRE OS RADAR</div>
        <div class="radar-status">FINANCIAL INTELLIGENCE · LIVE</div>
      </div>
      <button class="radar-close" onclick="closeRadar()">✕ CLOSE</button>
    </div>

    <div class="live-markets" id="liveMarkets"><div class="live-market"><div class="lm-name">Loading live prices...</div></div></div>

    <div class="ask-section">
      <div class="ask-label">// ASK THE RADAR</div>
      <textarea class="ask-input" id="askInput" maxlength="800" placeholder="E.g. — Can a foreign investor repatriate profits from Egypt right now? / What are the FX and capital-control risks of investing in a Moroccan startup?"></textarea>
      <button class="ask-btn" id="askBtn" onclick="analyzeQuestion()">ANALYZE →</button>
      <div style="margin-top:12px;font-family:'Space Mono',monospace;font-size:9px;letter-spacing:1px;color:var(--muted);">Risk analysis from public sources. Not investment advice. Verify key figures before acting.</div>
    </div>

    <div class="analysis-output" id="analysisOutput">
      <div class="output-header">EMPIRE OS · SOVEREIGN RISK ENGINE · OUTPUT</div>
      <div class="output-text" id="outputText"></div>
    </div>

    <div class="opportunities-section">
      <div class="opp-title">TRY A QUESTION</div>
      <div class="chips">
        <button class="chip" onclick="setQ(this.textContent)">Can a foreign investor repatriate profits from Egypt right now?</button>
        <button class="chip" onclick="setQ(this.textContent)">How exposed is Egypt to energy import costs and what does it mean for FX risk?</button>
        <button class="chip" onclick="setQ(this.textContent)">What are the capital-control and FX risks of investing in a Moroccan startup as a foreign fund?</button>
      </div>
    </div>
  </div>
</div>

<nav>
  <div class="nav-logo">EMPIRE OS</div>
  <ul class="nav-links">
    <li><a href="#features">Features</a></li>
    <li><a href="#markets">Markets</a></li>
    <li><a href="#demo">Intelligence</a></li>
  </ul>
  <button class="nav-cta" onclick="openRadar()">Launch Radar →</button>
</nav>

<section class="hero">
  <div class="hero-grid"></div>
  <div class="hero-glow"></div>
  <div class="hero-glow2"></div>
  <div class="hero-content">
    <div class="hero-tag">AI-Driven Financial Intelligence · Emerging Markets</div>
    <h1 class="hero-title">EMPIRE<span>OS</span></h1>
    <p class="hero-subtitle">The sovereign intelligence engine for emerging market investors.<br>Sourced answers. Fixed framework. Data gaps stated openly.</p>
    <div class="hero-actions">
      <button class="btn-primary" onclick="openRadar()"><span>Launch the Radar →</span></button>
      <a href="#demo" class="btn-secondary">See How It Works</a>
    </div>
  </div>
  <div class="hero-ticker">
    <div class="ticker-track" id="tickerTrack"></div>
  </div>
</section>

<div class="gold-line"></div>

<div class="stats-bar">
  <div class="stat-item"><div class="stat-num">4</div><div class="stat-label">Live Price Feeds</div></div>
  <div class="stat-item"><div class="stat-num">7</div><div class="stat-label">Part Risk Framework</div></div>
  <div class="stat-item"><div class="stat-num">EG · MA</div><div class="stat-label">Pilot Markets</div></div>
  <div class="stat-item"><div class="stat-num">V2</div><div class="stat-label">Sovereign Risk Engine</div></div>
</div>

<section class="section" id="features">
  <div class="section-header">
    <div class="section-tag">Core Intelligence</div>
    <h2 class="section-title">BUILT FOR <em>those who</em><br>CALCULATE, NOT HOPE</h2>
  </div>
  <div class="features-grid">
    <div class="feature-card"><div class="feature-num">01</div><div class="feature-icon">🔎</div><div class="feature-title">Sourced Analysis</div><p class="feature-desc">Every figure carries a source and a date. Missing data is flagged as a gap, never guessed.</p></div>
    <div class="feature-card"><div class="feature-num">02</div><div class="feature-icon">🔁</div><div class="feature-title">Convertibility and Repatriation</div><p class="feature-desc">Can you actually move your money out? Capital controls, official versus parallel FX gap, and recent changes.</p></div>
    <div class="feature-card"><div class="feature-num">03</div><div class="feature-icon">🏛️</div><div class="feature-title">Sovereign and FX Risk</div><p class="feature-desc">Reserves, external debt, IMF program status and arrears, and where the structure differs from the headline rating view.</p></div>
    <div class="feature-card"><div class="feature-num">04</div><div class="feature-icon">🦢</div><div class="feature-title">Stress Scenarios</div><p class="feature-desc">The worst credible case for each question, its triggers, and what to watch.</p></div>
    <div class="feature-card"><div class="feature-num">05</div><div class="feature-icon">📡</div><div class="feature-title">Live Market Layer</div><p class="feature-desc">Prices refreshed from a live feed, and analysis grounded in current web sources.</p></div>
    <div class="feature-card"><div class="feature-num">06</div><div class="feature-icon">🎯</div><div class="feature-title">Risk Signal</div><p class="feature-desc">Every answer ends with a risk level from low to high, a confidence grade, and what would change it.</p></div>
  </div>
</section>

<div class="gold-line"></div>

<section class="demo-section" id="demo">
  <div class="demo-layout">
    <div class="demo-screen">
      <div style="font-family:'Space Mono',monospace;font-size:9px;color:var(--muted);letter-spacing:2px;margin-bottom:20px;margin-top:16px;">ANSWER FORMAT</div>
      <div class="demo-row"><span class="demo-key">1 · BOTTOM LINE</span><span class="demo-val">direct answer</span></div>
      <div class="demo-row"><span class="demo-key">2 · CONVERTIBILITY</span><span class="demo-val">can you exit?</span></div>
      <div class="demo-row"><span class="demo-key">3 · SOVEREIGN AND FX RISK</span><span class="demo-val">sourced, dated</span></div>
      <div class="demo-row"><span class="demo-key">4 · YOUR QUESTION</span><span class="demo-val">sector / asset</span></div>
      <div class="demo-row"><span class="demo-key">5 · STRESS SCENARIO</span><span class="demo-val">triggers</span></div>
      <div class="demo-row"><span class="demo-key">6 · RISK SIGNAL</span><span class="demo-val gold">level + testable condition</span></div>
      <div class="demo-row"><span class="demo-key">7 · DATA GAPS</span><span class="demo-val">what is unverified</span></div>
      <div class="signal-box"><div class="signal-label">Risk Signal Scale</div><div class="signal-val" style="color:var(--gold);">LOW → HIGH</div></div>
    </div>
    <div class="demo-text">
      <div class="section-tag">How It Works</div>
      <h3 style="font-family:'Bebas Neue',sans-serif;font-size:clamp(32px,4vw,52px);letter-spacing:1px;margin-bottom:24px;line-height:1;">ASK ANYTHING.<br><span style="color:var(--gold);font-family:'Cormorant Garamond',serif;font-style:italic;font-size:0.75em;">Get institutional-grade answers.</span></h3>
      <p style="font-size:17px;font-weight:300;line-height:1.8;color:var(--muted);margin-bottom:32px;">Empire OS processes your question through the Sovereign Risk Engine — integrating live market data and macro signals.</p>
      <ul class="demo-list">
        <li>Type your investment question in any language</li>
        <li>Engine pulls live prices and current sources</li>
        <li>Every figure comes with its source and date</li>
        <li>Gets a clear risk level, confidence and triggers</li>
      </ul>
    </div>
  </div>
</section>

<section class="markets-section" id="markets">
  <div class="section-header">
    <div class="section-tag">Live Coverage</div>
    <h2 class="section-title">MARKETS WE <em>monitor</em></h2>
  </div>
  <div class="markets-grid" id="marketsGrid"></div>
</section>

<div class="gold-line"></div>

<section class="quote-section">
  <div class="quote-mark">"</div>
  <p class="quote-text">Built from a smartphone, with no funding, no laptop, no institutional support — because the best financial intelligence shouldn't require a Bloomberg terminal.</p>
  <div class="quote-author">Omar Saadaoui · Founder, Empire OS · Casablanca, Morocco</div>
</section>

<section class="cta-section">
  <h2 class="cta-title">YOUR WEALTH.<span>YOUR EMPIRE.</span></h2>
  <p class="cta-sub">Start analyzing in 30 seconds. No signup required.</p>
  <div class="cta-actions">
    <button class="btn-primary" onclick="openRadar()"><span>Launch Empire OS →</span></button>
  </div>
</section>

<div class="gold-line"></div>
<footer>
  <div class="footer-logo">EMPIRE OS</div>
  <ul class="footer-links">
    <li><a href="#features">Features</a></li>
    <li><a href="#demo">Demo</a></li>
    <li><a href="#" onclick="openRadar();return false;">Launch App</a></li>
  </ul>
  <div class="footer-text">© 2026 Omar Saadaoui · Empire OS · All rights reserved</div>
</footer>

<script>
const cursor = document.getElementById('cursor');
const ring = document.getElementById('cursorRing');
let mx = 0, my = 0, rx = 0, ry = 0;
document.addEventListener('mousemove', e => {
  mx = e.clientX; my = e.clientY;
  cursor.style.left = mx - 4 + 'px'; cursor.style.top = my - 4 + 'px';
});
function animRing() {
  rx += (mx - rx) * 0.12; ry += (my - ry) * 0.12;
  ring.style.left = rx - 16 + 'px'; ring.style.top = ry - 16 + 'px';
  requestAnimationFrame(animRing);
}
animRing();

function openRadar() { document.getElementById('radarOverlay').classList.add('active'); document.body.style.overflow = 'hidden'; }
function closeRadar() { document.getElementById('radarOverlay').classList.remove('active'); document.body.style.overflow = ''; }
document.getElementById('radarOverlay').addEventListener('click', function(e) { if (e.target === this) closeRadar(); });

function setQ(t) { var i = document.getElementById('askInput'); i.value = t; i.focus(); }

function mk(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function fmtPrice(n) { return Number(n).toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 0 : 4 }); }
function fmtChg(c) {
  if (typeof c !== 'number') return { t: '', k: '' };
  return { t: (c >= 0 ? '\u25B2 +' : '\u25BC ') + c.toFixed(2) + '%', k: c >= 0 ? 'up' : 'dn' };
}
async function loadMarkets() {
  var radar = document.getElementById('liveMarkets');
  var grid = document.getElementById('marketsGrid');
  var track = document.getElementById('tickerTrack');
  try {
    var r = await fetch('/api/markets');
    var d = await r.json();
    var quotes = d.quotes || [];
    if (!quotes.length) throw new Error('no quotes');
    radar.textContent = ''; grid.textContent = ''; track.textContent = '';
    quotes.forEach(function (q) {
      var c = fmtChg(q.change);
      var card = mk('div', 'live-market');
      card.appendChild(mk('div', 'lm-cat', 'Live'));
      card.appendChild(mk('div', 'lm-name', q.name));
      card.appendChild(mk('div', 'lm-val', fmtPrice(q.price)));
      card.appendChild(mk('div', 'lm-chg ' + c.k, c.t));
      radar.appendChild(card);
      var mc = mk('div', 'market-card');
      mc.appendChild(mk('div', 'market-cat', 'Live'));
      mc.appendChild(mk('div', 'market-name', q.name));
      mc.appendChild(mk('div', 'market-val', fmtPrice(q.price)));
      mc.appendChild(mk('div', 'market-chg ' + c.k, c.t));
      grid.appendChild(mc);
    });
    for (var k = 0; k < 2; k++) {
      quotes.forEach(function (q) {
        var c = fmtChg(q.change);
        var it = mk('div', 'tick-item');
        it.appendChild(mk('span', 'tick-sym', q.name));
        it.appendChild(mk('span', 'tick-val', fmtPrice(q.price)));
        it.appendChild(mk('span', c.k === 'dn' ? 'tick-dn' : 'tick-up', c.t));
        track.appendChild(it);
      });
    }
  } catch (e) {
    radar.textContent = 'Live prices temporarily unavailable.';
    grid.textContent = 'Live prices temporarily unavailable.';
    track.textContent = '';
  }
}
loadMarkets();
setInterval(loadMarkets, 60000);

async function analyzeQuestion() {
  const input = document.getElementById('askInput').value.trim();
  if (!input) return;
  const btn = document.getElementById('askBtn');
  const output = document.getElementById('analysisOutput');
  const outputText = document.getElementById('outputText');

  btn.disabled = true;
  btn.textContent = 'ANALYZING...';
  output.classList.add('visible');
  outputText.innerHTML = '<div class="output-loading">EMPIRE OS SOVEREIGN RISK ENGINE <div class="loading-dots"><span>.</span><span>.</span><span>.</span></div></div>';

  try {
    const response = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input })
    });
    const data = await response.json();
    if (!response.ok) {
      outputText.textContent = data.error || 'Something went wrong. Please try again.';
    } else {
      outputText.textContent = data.answer;
      if (data.sources && data.sources.length) {
        var box = document.createElement('div');
        box.style.cssText = 'margin-top:16px;padding-top:12px;border-top:1px solid #1a1814;font-family:Space Mono,monospace;font-size:10px;letter-spacing:2px;color:#5a5650;';
        box.textContent = 'SOURCES';
        data.sources.forEach(function (s) {
          var a = document.createElement('a');
          a.href = s.uri; a.target = '_blank'; a.rel = 'noopener noreferrer';
          a.textContent = s.title || s.uri;
          a.style.cssText = 'display:block;margin-top:6px;color:#c9a84c;text-decoration:none;letter-spacing:0;';
          box.appendChild(a);
        });
        outputText.appendChild(box);
      }
    }
  } catch (err) {
    outputText.textContent = 'Connection error. Please check your connection and try again.';
  }
  btn.disabled = false;
  btn.textContent = 'ANALYZE →';
}
document.getElementById('askInput').addEventListener('keydown', function(e) {
  if (e.key === 'Enter' && e.ctrlKey) analyzeQuestion();
});
</script>
</body>
</html>`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Empire OS running securely on port ${PORT}`));
