/* ============================================================
   MARKET STRESS TESTER — request hardening

   Small, dependency-free helpers used by server.js:
     - per-IP rate limiting (in memory, bounded)
     - client IP resolution behind Render's proxy
     - security headers
     - validation and size caps for everything a request can send

   Everything a visitor sends is treated as data: it is checked
   against allow-lists and numeric bounds before it reaches the
   pricing engine or the HTML report.

   Copyright (c) 2026 Tarush Bhusri. All rights reserved.
   ============================================================ */

'use strict';

/* ------------------------------------------------------------
   RATE LIMITING
   Fixed window per key. The map is capped so a flood of distinct
   IPs cannot grow memory without bound.
   ------------------------------------------------------------ */
function createRateLimiter({ windowMs, max, maxKeys = 10000, now = Date.now }) {
  const hits = new Map();
  function sweep(t) {
    for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
    // still too many: drop the oldest entries (Map keeps insertion order)
    while (hits.size >= maxKeys) hits.delete(hits.keys().next().value);
  }
  return {
    /** Returns { ok, retryAfter } where retryAfter is in seconds. */
    hit(key) {
      const t = now();
      let e = hits.get(key);
      if (!e || e.reset <= t) {
        if (!e && hits.size >= maxKeys) sweep(t);
        e = { count: 0, reset: t + windowMs };
        hits.set(key, e);
      }
      e.count++;
      if (e.count > max) return { ok: false, retryAfter: Math.max(1, Math.ceil((e.reset - t) / 1000)) };
      return { ok: true, retryAfter: 0 };
    },
    size() { return hits.size; }
  };
}

/* ------------------------------------------------------------
   CLIENT IP
   On Render (or with TRUST_PROXY=1) the platform's proxy sets
   X-Forwarded-For; the first entry is the original client.
   Elsewhere the header is ignored, because anyone can send it.
   ------------------------------------------------------------ */
function trustProxy(env = process.env) {
  if (env.TRUST_PROXY === '0') return false;
  return env.TRUST_PROXY === '1' || !!env.RENDER;
}
function clientIp(req, trusted = trustProxy()) {
  if (trusted) {
    const xff = req.headers['x-forwarded-for'];
    const first = typeof xff === 'string' ? xff.split(',')[0].trim() : '';
    if (first && first.length <= 64) return first;
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* ------------------------------------------------------------
   HEADERS
   FRAME_ANCESTORS lets the owner allow embedding on their own
   sites (e.g. "'self' https://example.com"); default is same
   origin only, which stops clickjacking.
   ------------------------------------------------------------ */
function securityHeaders(env = process.env) {
  const fa = (env.FRAME_ANCESTORS || "'self'").replace(/[;\r\n]/g, ' ').trim();
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': `frame-ancestors ${fa}`
  };
  if (fa === "'self'") h['X-Frame-Options'] = 'SAMEORIGIN';
  else if (fa === "'none'") h['X-Frame-Options'] = 'DENY';
  return h;
}

/* ------------------------------------------------------------
   INPUT VALIDATION
   ------------------------------------------------------------ */
const LIMITS = {
  maxPositions: 50,
  maxWeight: 1e6,
  maxShockAbs: 10000,     // bp or %, far wider than any slider
  maxHorizonDays: 3650,
  maxIdLength: 64
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** A finite number from a number or numeric string, else null. */
function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && v.length <= 32) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
const isPlainObject = o => o !== null && typeof o === 'object' && !Array.isArray(o);

/** Only known factor keys, only finite numbers, clamped. */
function sanitizeShocks(raw, allowedKeys) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  const allowed = new Set(allowedKeys);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) continue;
    const n = num(raw[k]);
    if (n === null) continue;
    out[k] = clamp(n, -LIMITS.maxShockAbs, LIMITS.maxShockAbs);
  }
  return out;
}

/* Numeric fields a caller may override on a preset, with sane bounds.
   Unbounded values here would let one request spin the CPU (a bond
   with years=1e10 loops 2e10 times), so they are clamped. Text fields
   (name, region, type, curve keys) can never be overridden. */
const OVERRIDE_BOUNDS = {
  coupon:     [-1, 1],
  years:      [0.01, 100],
  notional:   [-1e12, 1e12],
  moneyness:  [0.01, 100],
  contracts:  [-1e9, 1e9],
  multiplier: [0, 1e6]
};
const OVERRIDE_BOOLS = ['isCall', 'receiveFixed'];

function sanitizeOverrides(raw, base) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  for (const [k, [lo, hi]] of Object.entries(OVERRIDE_BOUNDS)) {
    if (!(k in raw) || !(k in base)) continue;
    const n = num(raw[k]);
    if (n !== null) out[k] = clamp(n, lo, hi);
  }
  for (const k of OVERRIDE_BOOLS)
    if (k in base && typeof raw[k] === 'boolean') out[k] = raw[k];
  return Object.keys(out).length ? out : undefined;
}

/** Positions must name a preset; weight is a bounded number. */
function sanitizePositions(raw, presets) {
  if (!Array.isArray(raw)) return [];
  const byId = new Map(presets.map(p => [p.id, p]));
  const out = [];
  for (const p of raw.slice(0, LIMITS.maxPositions)) {
    if (!isPlainObject(p) || typeof p.id !== 'string' || p.id.length > LIMITS.maxIdLength) continue;
    const base = byId.get(p.id);
    if (!base) continue;
    const w = num(p.weight);
    const pos = { id: p.id, weight: w === null ? 1 : clamp(w, -LIMITS.maxWeight, LIMITS.maxWeight) };
    const ov = sanitizeOverrides(p.overrides, base);
    if (ov) pos.overrides = ov;
    out.push(pos);
  }
  return out;
}

function sanitizeHorizon(v) {
  const n = num(v);
  if (n === null) return 1;
  return clamp(Math.round(n), 1, LIMITS.maxHorizonDays);
}

function sanitizeId(v) {
  return typeof v === 'string' && v.length <= LIMITS.maxIdLength ? v : '';
}

module.exports = {
  createRateLimiter, clientIp, trustProxy, securityHeaders,
  sanitizeShocks, sanitizePositions, sanitizeHorizon, sanitizeId, num,
  LIMITS
};
