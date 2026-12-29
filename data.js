/* ============================================================
   MARKET STRESS TESTER — market data layer

   Fetches real history from free public sources at runtime and
   caches it to disk. Nothing is bundled, so the data is current
   rather than frozen at build time.

   If the machine has no internet the app still runs, but in DEMO
   mode on synthetic series. Demo mode is flagged everywhere and
   the app refuses to publish accuracy figures from it, because a
   number calibrated on invented data would be worthless.

   Copyright (c) 2026 Tarush Bhusri. All rights reserved.
   Unauthorised use, reproduction or distribution is prohibited
   and will be prosecuted.
   ============================================================ */

'use strict';
const fs = require('fs');
const path = require('path');

const CACHE_DIR = path.join(__dirname, 'cache');
const CACHE_HOURS = 12;

/* ------------------------------------------------------------
   FACTOR DEFINITIONS
   kind 'rate'  : quoted in percent, shocks are in basis points
   kind 'spread': quoted in basis points, shocks in basis points
   kind 'level' : an index or price, shocks in percent
   ------------------------------------------------------------ */
const SERIES = {
  // ---------- United States ----------
  US_3M:      { src:'fred', id:'DGS3MO',        kind:'rate',   region:'US', label:'US 3-month Treasury' },
  US_2Y:      { src:'fred', id:'DGS2',          kind:'rate',   region:'US', label:'US 2-year Treasury' },
  US_5Y:      { src:'fred', id:'DGS5',          kind:'rate',   region:'US', label:'US 5-year Treasury' },
  US_10Y:     { src:'fred', id:'DGS10',         kind:'rate',   region:'US', label:'US 10-year Treasury' },
  US_30Y:     { src:'fred', id:'DGS30',         kind:'rate',   region:'US', label:'US 30-year Treasury' },
  US_POLICY:  { src:'fred', id:'DFF',           kind:'rate',   region:'US', label:'Fed funds effective rate' },
  US_BREAKEVEN:{src:'fred', id:'T10YIE',        kind:'rate',   region:'US', label:'US 10-year breakeven inflation' },
  US_IG:      { src:'fred', id:'BAMLC0A0CM',    kind:'spread', region:'US', label:'US investment grade OAS', scale:100 },
  US_HY:      { src:'fred', id:'BAMLH0A0HYM2',  kind:'spread', region:'US', label:'US high yield OAS', scale:100 },
  US_EQUITY:  { src:'fred', id:'SP500',         kind:'level',  region:'US', label:'S&P 500' },
  US_VIX:     { src:'fred', id:'VIXCLS',        kind:'level',  region:'US', label:'VIX' },
  USD_INDEX:  { src:'fred', id:'DTWEXBGS',      kind:'level',  region:'US', label:'Trade-weighted US dollar' },
  OIL:        { src:'fred', id:'DCOILWTICO',    kind:'level',  region:'GL', label:'WTI crude oil' },
  GOLD:       { src:'stooq',id:'xauusd',        kind:'level',  region:'GL', label:'Gold' },

  // ---------- India ----------
  // Coverage is genuinely thinner. G-Sec and CPI are monthly, and
  // Indian corporate credit spreads are not available free at all.
  IN_10Y:     { src:'fred', id:'IRLTLT01INM156N', kind:'rate', region:'IN', label:'India 10-year G-Sec', freq:'monthly' },
  IN_POLICY:  { src:'fred', id:'INTDSRINM193N',   kind:'rate', region:'IN', label:'RBI policy rate', freq:'monthly' },
  IN_CPI:     { src:'fred', id:'INDCPIALLMINMEI', kind:'level',region:'IN', label:'India CPI', freq:'monthly' },
  USDINR:     { src:'fred', id:'DEXINUS',         kind:'level',region:'IN', label:'USD/INR' },
  IN_EQUITY:  { src:'stooq',id:'^nsei',           kind:'level',region:'IN', label:'NIFTY 50' },
  IN_BANKS:   { src:'stooq',id:'^cnxbank',        kind:'level',region:'IN', label:'NIFTY Bank' }
};

/* ------------------------------------------------------------
   PROVIDERS
   ------------------------------------------------------------ */
async function fetchText(url, timeoutMs = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; StressTester/1.0)' }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}

/** FRED CSV: DATE,VALUE with '.' for missing observations. */
async function fetchFred(id) {
  const txt = await fetchText(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`);
  const out = [];
  for (const line of txt.trim().split('\n').slice(1)) {
    const [d, v] = line.split(',');
    if (!d) continue;
    const n = parseFloat(v);
    if (Number.isFinite(n)) out.push([d.trim(), n]);
  }
  if (out.length < 50) throw new Error('FRED returned too few rows for ' + id);
  return out;
}

/** Stooq CSV: Date,Open,High,Low,Close,Volume — close only. */
async function fetchStooq(sym) {
  const txt = await fetchText(`https://stooq.com/q/d/l/?s=${encodeURIComponent(sym)}&i=d`);
  const lines = txt.trim().split('\n');
  if (lines.length < 50) throw new Error('Stooq returned too few rows for ' + sym);
  const head = lines[0].toLowerCase().split(',');
  const ci = head.indexOf('close'), di = head.indexOf('date');
  if (ci < 0 || di < 0) throw new Error('Unexpected Stooq format for ' + sym);
  const out = [];
  for (const line of lines.slice(1)) {
    const p = line.split(',');
    const n = parseFloat(p[ci]);
    if (p[di] && Number.isFinite(n)) out.push([p[di], n]);
  }
  return out;
}

/* ------------------------------------------------------------
   SYNTHETIC FALLBACK
   Used only when the network is unavailable. Deliberately obvious:
   the app marks itself DEMO and suppresses accuracy reporting, so
   nobody can mistake a number generated from this for a result
   calibrated on real markets.
   ------------------------------------------------------------ */
function synth(key, def) {
  // seed must stay positive: a negative seed gives a negative uniform,
  // and Math.log of a negative number quietly poisons the series with NaN
  let seed = 1;
  for (let i = 0; i < key.length; i++) seed = Math.abs((seed * 31 + key.charCodeAt(i)) % 2147483647);
  const rnd = () => {
    seed = Math.abs((seed * 1664525 + 1013904223) % 4294967296);
    return seed / 4294967296;
  };
  const gauss = () => {
    let u = 0, v = 0;
    while (u <= 0 || u >= 1) u = rnd();
    while (v <= 0 || v >= 1) v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  /* Anchor each demo series near a plausible real level. A generic
     start of 100 made synthetic VIX drift to 196, which the option
     pricer then read as 196% implied volatility. Demo data should
     still be dimensionally sane. */
  const ANCHOR = {
    US_3M:4.3, US_2Y:4.1, US_5Y:4.0, US_10Y:4.2, US_30Y:4.5,
    US_POLICY:4.3, US_BREAKEVEN:2.3, US_IG:95, US_HY:320,
    US_EQUITY:5500, US_VIX:17, USD_INDEX:120, OIL:75, GOLD:2400,
    IN_10Y:6.9, IN_POLICY:6.5, IN_CPI:190, USDINR:85,
    IN_EQUITY:24000, IN_BANKS:52000
  };
  const VOLS = {
    US_VIX:0.055, US_EQUITY:0.010, IN_EQUITY:0.010, IN_BANKS:0.013,
    OIL:0.020, GOLD:0.009, USDINR:0.003, USD_INDEX:0.004
  };
  const start = ANCHOR[key] != null ? ANCHOR[key]
              : { rate: 3.0, spread: 150, level: 100 }[def.kind];
  const vol = VOLS[key] != null ? VOLS[key]
            : { rate: 0.04, spread: 3, level: 0.011 }[def.kind];
  /* Mean reversion keeps demo series dimensionally sane over 20 years.
     Without it a random walk drifts far enough that VIX reads 3 or
     USD/INR reads 170, and every downstream number looks wrong.
     Strong for genuinely mean-reverting things, weak for equities. */
  const REVERT = {
    US_VIX:0.030, USDINR:0.010, USD_INDEX:0.010, OIL:0.006, GOLD:0.004,
    US_EQUITY:0.0015, IN_EQUITY:0.0015, IN_BANKS:0.0015, IN_CPI:0.0005
  };
  const revert = REVERT[key] != null ? REVERT[key] : (def.kind === 'level' ? 0.003 : 0.004);
  const out = [];
  let v = start;
  const d = new Date('2005-01-03');
  for (let i = 0; i < 5200; i++) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow === 0 || dow === 6) continue;
    if (def.kind === 'level') {
      v *= (1 + gauss() * vol);
      v += revert * (start - v);
      v = Math.max(start * 0.15, v);
    } else {
      v = Math.max(def.kind === 'spread' ? 40 : 0.05,
                   v + gauss() * vol + revert * (start - v));
    }
    out.push([d.toISOString().slice(0, 10), Math.round(v * 1e4) / 1e4]);
  }
  return out;
}

/* ------------------------------------------------------------
   CACHE
   ------------------------------------------------------------ */
function cachePath(key) { return path.join(CACHE_DIR, key + '.json'); }
function readCache(key) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(key), 'utf8'));
    const ageH = (Date.now() - raw.at) / 3600000;
    if (ageH > CACHE_HOURS) return null;
    return raw;
  } catch { return null; }
}
function writeCache(key, payload) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cachePath(key), JSON.stringify(payload));
  } catch { /* cache is a convenience, never fatal */ }
}
/** Stale cache is better than synthetic data when the network drops. */
function readCacheAnyAge(key) {
  try { return JSON.parse(fs.readFileSync(cachePath(key), 'utf8')); } catch { return null; }
}

/* ------------------------------------------------------------
   LOAD
   ------------------------------------------------------------ */
async function loadSeries(key, opts = {}) {
  const def = SERIES[key];
  if (!def) throw new Error('Unknown series ' + key);

  // a forced refresh skips the fresh cache but keeps it as a fallback
  const fresh = opts.force ? null : readCache(key);
  if (fresh) return { ...fresh, key, def };

  try {
    const rows = def.src === 'fred' ? await fetchFred(def.id) : await fetchStooq(def.id);
    const scaled = def.scale ? rows.map(([d, v]) => [d, v * def.scale]) : rows;
    const payload = { at: Date.now(), rows: scaled, source: def.src, synthetic: false };
    writeCache(key, payload);
    return { ...payload, key, def };
  } catch (e) {
    const stale = readCacheAnyAge(key);
    if (stale) return { ...stale, key, def, stale: true };
    return { at: Date.now(), rows: synth(key, def), source: 'synthetic',
             synthetic: true, error: e.message, key, def };
  }
}

async function loadAll(keys = Object.keys(SERIES), opts = {}) {
  const results = {};
  // modest concurrency: polite to the sources, still quick
  const batch = 4;
  for (let i = 0; i < keys.length; i += batch) {
    const slice = keys.slice(i, i + batch);
    const got = await Promise.all(slice.map(async k => {
      try { return await loadSeries(k, opts); }
      catch (e) { return { key: k, def: SERIES[k], rows: [], error: e.message, synthetic: true }; }
    }));
    got.forEach(g => { results[g.key] = g; });
  }
  return results;
}

/* ------------------------------------------------------------
   ALIGNMENT
   Build a single date-indexed matrix. Monthly series (India G-Sec,
   CPI) are forward-filled onto the daily grid; anything forward
   filled is marked so the engine can down-weight it rather than
   pretend it observed a daily move.
   ------------------------------------------------------------ */
function align(seriesMap, keys, opts = {}) {
  const from = opts.from || '2005-01-01';
  const maps = {}, dates = new Set();
  for (const k of keys) {
    const s = seriesMap[k];
    if (!s || !s.rows || !s.rows.length) continue;
    const m = new Map();
    // a non-finite reading is treated as missing, never carried forward
    for (const [d, v] of s.rows)
      if (d >= from && Number.isFinite(v)) { m.set(d, v); dates.add(d); }
    maps[k] = m;
  }
  const present = keys.filter(k => maps[k]);
  const sorted = [...dates].sort();

  const rows = [], filled = {}, last = {};
  present.forEach(k => { filled[k] = 0; });
  for (const d of sorted) {
    const rec = { date: d };
    let complete = true;
    for (const k of present) {
      if (maps[k].has(d)) { last[k] = maps[k].get(d); }
      else if (last[k] != null) { filled[k]++; }
      else { complete = false; }
      rec[k] = last[k];
    }
    if (complete) rows.push(rec);
  }
  return {
    keys: present, rows,
    coverage: Object.fromEntries(present.map(k =>
      [k, { observations: maps[k].size, forwardFilled: filled[k],
            fillRate: rows.length ? filled[k] / rows.length : 0 }]))
  };
}

/** Convert levels into the change units each factor is shocked in.
 *  Rates and spreads move in basis points; levels move in percent. */
function toChanges(aligned, step = 1) {
  const out = [];
  for (let i = step; i < aligned.rows.length; i++) {
    const a = aligned.rows[i - step], b = aligned.rows[i];
    const rec = { date: b.date };
    for (const k of aligned.keys) {
      const def = SERIES[k];
      if (!def || !Number.isFinite(a[k]) || !Number.isFinite(b[k])) { rec[k] = 0; continue; }
      const v = def.kind === 'level'
        ? (a[k] !== 0 ? (b[k] / a[k] - 1) * 100 : 0)      // percent
        : (b[k] - a[k]) * (def.kind === 'rate' ? 100 : 1); // basis points
      rec[k] = Number.isFinite(v) ? v : 0;
    }
    out.push(rec);
  }
  return out;
}

module.exports = { SERIES, loadSeries, loadAll, align, toChanges, synth, CACHE_DIR };
