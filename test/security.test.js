'use strict';
/* Run: node --test test/ */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const S = require('../security.js');
const D = require('../data.js');
const E = require('../engine.js');

/* ---------- unit: rate limiter ---------- */
test('rate limiter allows max hits per window, then 429 with retryAfter', () => {
  let t = 0;
  const l = S.createRateLimiter({ windowMs: 1000, max: 3, now: () => t });
  for (let i = 0; i < 3; i++) assert.ok(l.hit('a').ok);
  const r = l.hit('a');
  assert.strictEqual(r.ok, false);
  assert.ok(r.retryAfter >= 1);
  assert.ok(l.hit('b').ok, 'other keys are independent');
  t = 1001;
  assert.ok(l.hit('a').ok, 'window resets');
});

test('rate limiter memory is capped', () => {
  let t = 0;
  const l = S.createRateLimiter({ windowMs: 60000, max: 5, maxKeys: 100, now: () => t });
  for (let i = 0; i < 1000; i++) l.hit('ip' + i);
  assert.ok(l.size() <= 100);
});

/* ---------- unit: client ip ---------- */
test('X-Forwarded-For is only trusted behind the platform proxy', () => {
  const req = { headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, socket: { remoteAddress: '10.9.9.9' } };
  assert.strictEqual(S.clientIp(req, true), '1.2.3.4');
  assert.strictEqual(S.clientIp(req, false), '10.9.9.9');
  assert.strictEqual(S.trustProxy({ RENDER: 'true' }), true);
  assert.strictEqual(S.trustProxy({}), false);
  assert.strictEqual(S.trustProxy({ RENDER: 'true', TRUST_PROXY: '0' }), false);
});

/* ---------- unit: validation ---------- */
test('shocks: unknown keys dropped, non-numbers dropped, values clamped', () => {
  const out = S.sanitizeShocks({ US_10Y: 100, US_2Y: '50', OIL: '<script>', EVIL: 5, IN_10Y: 1e9, __proto__: { x: 1 } },
                               Object.keys(D.SERIES));
  assert.deepStrictEqual(out, { US_10Y: 100, US_2Y: 50, IN_10Y: S.LIMITS.maxShockAbs });
  assert.deepStrictEqual(S.sanitizeShocks('nope', ['US_10Y']), {});
});

test('positions: preset ids only, capped count, bounded overrides, no text overrides', () => {
  const many = Array.from({ length: 500 }, () => ({ id: 'UST10', weight: 1 }));
  assert.strictEqual(S.sanitizePositions(many, E.PRESETS).length, S.LIMITS.maxPositions);
  const out = S.sanitizePositions([
    { id: 'UST10', weight: '2', overrides: { years: 1e10, name: '<img src=x onerror=alert(1)>', region: '"><b>', type: 'x' } },
    { id: 'NOPE' }, { id: 42 }, null, 'x',
    { id: 'SPX', weight: 1e99 }
  ], E.PRESETS);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(out[0], { id: 'UST10', weight: 2, overrides: { years: 100 } });
  assert.strictEqual(out[1].weight, S.LIMITS.maxWeight);
  assert.strictEqual(out[1].overrides, undefined);
});

test('horizon is clamped to a sane integer range', () => {
  assert.strictEqual(S.sanitizeHorizon('abc'), 1);
  assert.strictEqual(S.sanitizeHorizon(-5), 1);
  assert.strictEqual(S.sanitizeHorizon(1e12), S.LIMITS.maxHorizonDays);
  assert.strictEqual(S.sanitizeHorizon(20.4), 20);
});

test('security headers: nosniff, referrer policy, frame protection', () => {
  const h = S.securityHeaders({});
  assert.strictEqual(h['X-Content-Type-Options'], 'nosniff');
  assert.ok(h['Referrer-Policy']);
  assert.match(h['Content-Security-Policy'], /frame-ancestors 'self'/);
  assert.strictEqual(h['X-Frame-Options'], 'SAMEORIGIN');
  const h2 = S.securityHeaders({ FRAME_ANCESTORS: "'self' https://example.com; script-src *" });
  assert.ok(!h2['Content-Security-Policy'].includes(';'), 'cannot inject extra directives');
  assert.strictEqual(h2['X-Frame-Options'], undefined);
});

test('no API keys or secrets in the front end or server code', () => {
  const fs = require('fs'), path = require('path');
  for (const f of ['app.html', 'server.js', 'data.js']) {
    const txt = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.doesNotMatch(txt, /api[_-]?key\s*[:=]|sk-[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,}/i, f);
  }
});

/* ---------- integration: real HTTP server on synthetic data ---------- */
const APP = require('../server.js');
let base;

test.before(async () => {
  const raw = {};
  for (const k of Object.keys(D.SERIES))
    raw[k] = { rows: D.synth(k, D.SERIES[k]), source: 'synthetic', synthetic: true };
  APP._setState(APP.buildState(raw));
  await new Promise(r => APP.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${APP.server.address().port}`;
});
test.after(() => new Promise(r => APP.server.close(r)));

function req(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers } }, res => {
      let b = ''; res.on('data', c => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

test('index has security headers', async () => {
  const r = await req('GET', '/');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(r.headers['x-frame-options'], 'SAMEORIGIN');
});

test('stress still works for a normal request', async () => {
  const r = await req('POST', '/api/stress', { shocks: { US_10Y: 100 }, positions: [{ id: 'UST10', weight: 1 }], horizonDays: 1, propagate: true });
  const j = JSON.parse(r.body);
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.rows.length, 1);
  assert.ok(j.totalPnL < 0);
});

test('huge override cannot hang the server (years is clamped)', async () => {
  const t0 = Date.now();
  const r = await req('POST', '/api/stress', { shocks: { US_10Y: 100 }, positions: [{ id: 'UST10', overrides: { years: 1e10 } }] });
  assert.strictEqual(JSON.parse(r.body).ok, true);
  assert.ok(Date.now() - t0 < 2000);
});

test('malformed body does not crash the process', async () => {
  for (const b of ['null', '[1,2]', '{"positions":"x","shocks":null}', '{bad json']) {
    const r = await req('POST', '/api/stress', b);
    assert.strictEqual(r.status, 200);
  }
  const r = await req('POST', '/api/report', { data: { result: { pctOfGross: 'x', rows: [{ r2: 'y', pnl: {} }] } } });
  assert.strictEqual(r.status, 200, 'report with non-numeric fields used to throw and kill the server');
  const h = await req('GET', '/healthz');
  assert.strictEqual(h.status, 200);
});

test('report escapes user-supplied text and numbers (no XSS)', async () => {
  const evil = '<script>alert(1)</script>';
  const r = await req('POST', '/api/report', { data: {
    shocks: { US_10Y: evil, [evil]: 5 },
    result: { totalPnL: evil, rows: [{ name: evil, region: '"><img src=x onerror=alert(1)>', pnl: 1, pctChange: 1, method: evil }],
              attribution: { US_10Y: evil, [evil]: 3 } } } });
  assert.strictEqual(r.status, 200);
  assert.ok(!r.body.includes('<script>alert'), 'script tag must be escaped');
  assert.ok(!r.body.includes('<img'), 'tags must be escaped');
  assert.match(r.headers['content-security-policy'], /default-src 'none'/);
});

test('report and refresh refuse GET (no link-triggered actions)', async () => {
  assert.strictEqual((await req('GET', '/api/report?data=%7B%7D')).status, 405);
  assert.strictEqual((await req('GET', '/api/refresh')).status, 405);
});

test('oversized body gets 413', async () => {
  const big = JSON.stringify({ pad: 'x'.repeat(600 * 1024) });
  const r = await req('POST', '/api/stress', big).catch(e => ({ status: 'reset:' + e.code }));
  assert.ok(r.status === 413 || String(r.status).startsWith('reset'), String(r.status));
});

test('refresh runs at most once per cooldown', async () => {
  APP._resetRefresh();
  // keep the test offline: make the forced reload fail fast so old state is kept
  const orig = D.loadAll;
  D.loadAll = async () => { throw new Error('offline in test'); };
  try {
    const a = await req('POST', '/api/refresh', {}, { 'X-Forwarded-For': '9.9.9.1' });
    assert.strictEqual(JSON.parse(a.body).ok, true);
    await new Promise(r => setTimeout(r, 50));
    const b = await req('POST', '/api/refresh', {}, { 'X-Forwarded-For': '9.9.9.2' });
    assert.strictEqual(b.status, 429);
    assert.ok(Number(b.headers['retry-after']) > 0);
    // the site keeps serving the previous data
    const s = JSON.parse((await req('POST', '/api/state')).body);
    assert.strictEqual(s.ok, true);
  } finally { D.loadAll = orig; }
});

test('compute endpoints are rate limited per IP with 429 + Retry-After', async () => {
  let last;
  for (let i = 0; i < 60; i++) {
    last = await req('POST', '/api/stress', { positions: [{ id: 'SPX' }] });
    if (last.status === 429) break;
  }
  assert.strictEqual(last.status, 429);
  assert.ok(Number(last.headers['retry-after']) >= 1);
});
