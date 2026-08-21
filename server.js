/* ============================================================
   MARKET STRESS TESTER — server

   Zero dependencies. Run:  node server.js
   On boot it pulls real history from public sources, calibrates the
   factor model, and backtests itself against historical crises so
   the accuracy figures it displays are measured rather than claimed.

   Copyright (c) 2026 Tarush Bhusri. All rights reserved.
   Unauthorised use, reproduction or distribution is prohibited
   and will be prosecuted.
   ============================================================ */

'use strict';
const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

const D = require('./data.js');
const E = require('./engine.js');
const P = require('./episodes.js');
const Q = require('./quant.js');

const PORT = process.env.PORT || 8090;
const FROM = process.env.HISTORY_FROM || '2005-01-01';

let STATE = { ready:false, booting:true, error:null };

/* ------------------------------------------------------------
   BOOT: load, align, calibrate, self-validate
   ------------------------------------------------------------ */
async function boot() {
  const t0 = Date.now();
  console.log('  loading market history…');

  const keys = Object.keys(D.SERIES);
  const raw = await D.loadAll(keys);

  const live = Object.values(raw).filter(s => !s.synthetic).length;
  const demo = live === 0;

  const aligned = D.align(raw, keys, { from: FROM });
  const changes = D.toChanges(aligned);
  const market  = E.snapshot(aligned);
  const calib   = E.calibrate(changes);
  const curves  = E.calibrateCurves(changes);
  const bt      = P.backtest(aligned, calib, E);
  const episodes = P.availableEpisodes(aligned);

  STATE = {
    ready: true, booting: false, error: null,
    demo, liveSeries: live, totalSeries: keys.length,
    sources: Object.fromEntries(Object.entries(raw).map(([k, s]) => [k, {
      label: D.SERIES[k].label, region: D.SERIES[k].region,
      source: s.source, synthetic: !!s.synthetic, stale: !!s.stale,
      rows: s.rows ? s.rows.length : 0,
      first: s.rows && s.rows.length ? s.rows[0][0] : null,
      last:  s.rows && s.rows.length ? s.rows[s.rows.length - 1][0] : null,
      error: s.error || null
    }])),
    aligned, changes, market, calib, curves,
    coverage: aligned.coverage,
    backtest: bt, episodes,
    span: aligned.rows.length
      ? { from: aligned.rows[0].date, to: aligned.rows[aligned.rows.length - 1].date,
          observations: aligned.rows.length }
      : null,
    bootMs: Date.now() - t0
  };

  console.log(`  ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`  ${live}/${keys.length} series live${demo ? '  [DEMO MODE: synthetic data]' : ''}`);
  if (STATE.span) console.log(`  history ${STATE.span.from} to ${STATE.span.to} (${STATE.span.observations} obs)`);
  if (bt.summary.n) {
    console.log(`  self-validation: ${bt.summary.n} observations across ${bt.summary.episodes} historical episodes`);
    console.log(`    median absolute error ${bt.summary.medianAbsError.toFixed(2)}%  ·  direction ${(bt.summary.directionAccuracy * 100).toFixed(0)}%`);
  }
}

/* Public view of calibration quality, so the UI can be honest. */
function modelQuality() {
  const out = [];
  for (const inst of E.PRESETS) {
    const c = STATE.calib[inst.id];
    out.push({
      id: inst.id, name: inst.name, region: inst.region, type: inst.type,
      method: c ? c.method : (inst.type === 'equity' ? 'uncalibrated' : 'analytic'),
      r2: c ? c.r2 : null,
      n: c ? c.n : null,
      residualStd: c ? c.residualStd : null,
      drivers: c && c.drivers ? c.drivers : null,
      betas: c && c.betas ? c.betas.map(b => Math.round(b * 1000) / 1000) : null,
      deterministic: inst.type !== 'equity'
    });
  }
  return out;
}

/* ------------------------------------------------------------
   HTTP
   ------------------------------------------------------------ */
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function sendFile(res, name, type) {
  fs.readFile(path.join(__dirname, name), (e, d) =>
    e ? send(res, 404, 'not found', 'text/plain') : send(res, 200, d.toString(), type));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', () => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch {}
      handle(u.pathname, d, res, u);
    });
    return;
  }
  handle(u.pathname, Object.fromEntries(u.searchParams), res, u);
});

function handle(pathname, q, res, u) {
  if (pathname === '/healthz')
    return send(res, 200, { ok: true, ready: STATE.ready, demo: STATE.demo });

  if (pathname === '/') return sendFile(res, 'app.html', 'text/html');

  if (!STATE.ready)
    return send(res, 200, { ok:false, booting:true,
      msg:'Loading market history and calibrating. This takes up to a minute on first start.' });

  switch (pathname) {

    case '/api/state':
      return send(res, 200, {
        ok:true, demo:STATE.demo, liveSeries:STATE.liveSeries, totalSeries:STATE.totalSeries,
        span:STATE.span, bootMs:STATE.bootMs,
        shocks:E.SHOCKS, presets:E.PRESETS,
        market:STATE.market,
        quality:modelQuality(),
        backtest:STATE.backtest.summary,
        episodes:STATE.episodes.filter(e => e.available),
        sources:STATE.sources,
        coverage:STATE.coverage
      });

    case '/api/stress': {
      const userShocks = q.shocks || {};
      const positions = Array.isArray(q.positions) ? q.positions : [];
      const horizon = Math.max(1, Number(q.horizonDays) || 1);
      if (!positions.length)
        return send(res, 200, { ok:false, msg:'Add at least one position.' });
      // fill in curve points the user did not name, from historical co-movement
      const prop = E.propagate(userShocks, STATE.curves, q.propagate !== false);
      const r = E.stressPortfolio(positions, STATE.market, prop.shocks, STATE.calib, horizon);
      return send(res, 200, { ok:true, ...r, shocks:prop.shocks, userShocks,
                              inferred:prop.inferred, skipped:prop.skipped,
                              horizonDays:horizon, demo:STATE.demo });
    }

    case '/api/replay': {
      const ep = STATE.episodes.find(e => e.id === q.id);
      if (!ep || !ep.available) return send(res, 200, { ok:false, msg:'Episode not available in the loaded data.' });
      const es = P.episodeShocks(STATE.aligned, ep);
      const positions = Array.isArray(q.positions) ? q.positions : [];
      if (!positions.length) return send(res, 200, { ok:false, msg:'Add at least one position.' });
      const r = E.stressPortfolio(positions, STATE.market, es.shocks, STATE.calib, es.tradingDays);
      return send(res, 200, { ok:true, episode:ep, ...es, ...r, demo:STATE.demo });
    }

    case '/api/backtest':
      return send(res, 200, { ok:true, ...STATE.backtest, demo:STATE.demo });

    case '/api/refresh': {
      // force a reload from source, bypassing the cache
      try { fs.rmSync(D.CACHE_DIR, { recursive:true, force:true }); } catch {}
      STATE = { ready:false, booting:true, error:null };
      boot().catch(e => { STATE = { ready:false, booting:false, error:e.message }; });
      return send(res, 200, { ok:true, msg:'Refreshing from source. Reload in a minute.' });
    }

    case '/api/report':
      return send(res, 200, buildReport(q), 'text/html');
  }
  send(res, 404, { ok:false, msg:'not found' });
}

/* ------------------------------------------------------------
   REPORT
   A self-contained HTML file. Opens in any browser and prints to
   PDF cleanly, so results can be circulated without the tool.
   ------------------------------------------------------------ */
function buildReport(q) {
  let payload = {};
  try { payload = typeof q.data === 'string' ? JSON.parse(q.data) : (q.data || {}); } catch {}
  const r = payload.result || {};
  const shocks = payload.shocks || {};
  const rows = r.rows || [];
  const money = n => (n < 0 ? '-' : '') + '$' + Math.abs(n || 0).toLocaleString('en-US', { maximumFractionDigits:0 });
  const pct = n => (n >= 0 ? '+' : '') + (n || 0).toFixed(2) + '%';
  const esc = s => String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const shockLabel = k => (E.SHOCKS.find(s => s.key === k) || {}).label || k;
  const shockUnit  = k => (E.SHOCKS.find(s => s.key === k) || {}).unit || '';
  const bt = STATE.backtest.summary;

  const shockRows = Object.entries(shocks).filter(([, v]) => v)
    .map(([k, v]) => `<tr><td>${esc(shockLabel(k))}</td><td class="n">${v > 0 ? '+' : ''}${v}${shockUnit(k)}</td></tr>`).join('');

  const posRows = rows.map(x => `<tr>
      <td>${esc(x.name)}</td>
      <td class="c">${esc(x.region)}</td>
      <td class="c">${x.method === 'regression' ? 'estimated' : 'exact'}</td>
      <td class="n">${money(x.notional)}</td>
      <td class="n ${x.pnl >= 0 ? 'up' : 'dn'}">${money(x.pnl)}</td>
      <td class="n ${x.pctChange >= 0 ? 'up' : 'dn'}">${pct(x.pctChange)}</td>
      <td class="c">${x.r2 != null ? x.r2.toFixed(2) : '—'}</td>
      <td class="n">${x.band ? '±' + money(x.band) : '—'}</td></tr>`).join('');

  const attrRows = Object.entries(r.attribution || {})
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .map(([k, v]) => `<tr><td>${esc(shockLabel(k))}</td>
      <td class="n ${v >= 0 ? 'up' : 'dn'}">${money(v)}</td></tr>`).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Stress Test Report</title>
<style>
 body{font:13px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;
   color:#111;max-width:900px;margin:32px auto;padding:0 24px}
 h1{font-size:22px;margin:0 0 4px} h2{font-size:14px;margin:26px 0 8px;
   text-transform:uppercase;letter-spacing:.09em;color:#555;border-bottom:1px solid #ddd;padding-bottom:5px}
 .sub{color:#666;font-size:12px;margin-bottom:18px}
 table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:6px}
 th{text-align:left;padding:6px 8px;border-bottom:2px solid #333;font-size:10.5px;
   text-transform:uppercase;letter-spacing:.06em;color:#444}
 td{padding:5px 8px;border-bottom:1px solid #eee}
 .n{text-align:right;font-variant-numeric:tabular-nums} .c{text-align:center}
 .up{color:#0a7d4b} .dn{color:#c0392b}
 .head{background:#f6f8fa;border:1px solid #e1e6eb;border-radius:6px;padding:14px 16px;margin-bottom:18px}
 .big{font-size:26px;font-weight:700}
 .warn{background:#fff8e6;border:1px solid #f0d68a;border-radius:6px;padding:10px 14px;font-size:12px;margin-bottom:16px}
 .note{color:#666;font-size:11.5px;margin-top:8px}
 footer{margin-top:34px;padding-top:12px;border-top:1px solid #ddd;color:#888;font-size:10.5px}
 @media print{body{margin:0}}
</style></head><body>

<h1>Market Stress Test</h1>
<div class="sub">Generated ${new Date().toISOString().slice(0,16).replace('T',' ')} ·
 Market data as at ${esc(STATE.market._date || 'n/a')} ·
 History ${esc(STATE.span ? STATE.span.from + ' to ' + STATE.span.to : 'n/a')}</div>

${STATE.demo ? `<div class="warn"><b>Demo mode.</b> This run used synthetic data because no
 market feed was reachable. The numbers are structurally correct but not based on real markets,
 and no accuracy figure should be quoted from them.</div>` : ''}

<div class="head">
  <div>Portfolio profit and loss under the applied shock</div>
  <div class="big ${(r.totalPnL || 0) >= 0 ? 'up' : 'dn'}">${money(r.totalPnL)}</div>
  <div class="sub" style="margin:4px 0 0">${pct(r.pctOfGross)} of ${money(r.gross)} gross exposure
   ${r.band ? ` · 95% interval ${money(r.low)} to ${money(r.high)}` : ''}</div>
</div>

<h2>Shocks applied</h2>
<table><thead><tr><th>Factor</th><th class="n">Shock</th></tr></thead>
<tbody>${shockRows || '<tr><td colspan="2">None</td></tr>'}</tbody></table>

<h2>Position results</h2>
<table><thead><tr><th>Instrument</th><th class="c">Region</th><th class="c">Method</th>
 <th class="n">Notional</th><th class="n">P&amp;L</th><th class="n">Change</th>
 <th class="c">R²</th><th class="n">95% band</th></tr></thead>
<tbody>${posRows || '<tr><td colspan="8">No positions</td></tr>'}</tbody></table>
<div class="note"><b>Exact</b> positions are repriced from their cashflows or an option pricing
 model, so the only uncertainty is in the inputs. <b>Estimated</b> positions use sensitivities
 fitted to historical data; R² shows how much of that instrument's past behaviour the model
 explains, and the band is a 95% interval from the regression residuals.</div>

<h2>Attribution by factor</h2>
<table><thead><tr><th>Factor</th><th class="n">Contribution</th></tr></thead>
<tbody>${attrRows || '<tr><td colspan="2">None</td></tr>'}</tbody></table>

<h2>Model self-validation</h2>
${bt && bt.n ? `<table>
  <tr><td>Historical episodes tested</td><td class="n">${bt.episodes}</td></tr>
  <tr><td>Instrument-episode observations</td><td class="n">${bt.n}</td></tr>
  <tr><td>Median absolute error</td><td class="n">${bt.medianAbsError.toFixed(2)}%</td></tr>
  <tr><td>Mean absolute error</td><td class="n">${bt.meanAbsError.toFixed(2)}%</td></tr>
  <tr><td>90th percentile error</td><td class="n">${bt.p90AbsError.toFixed(2)}%</td></tr>
  <tr><td>Direction called correctly</td><td class="n">${(bt.directionAccuracy*100).toFixed(0)}%</td></tr>
  <tr><td>Outcomes inside the 95% band</td><td class="n">${(bt.coverage*100).toFixed(0)}%</td></tr>
  <tr><td>Out-of-sample R²</td><td class="n">${bt.outOfSampleR2.toFixed(3)}</td></tr>
 </table>
 <div class="note">Measured by applying the model to real historical crises and comparing its
  predictions with what actually happened. Only statistically estimated instruments are included;
  including the exactly-priced ones would inflate these figures without meaning anything.</div>`
 : `<div class="note">${esc(bt && bt.note ? bt.note : 'No self-validation available.')}</div>`}

<footer>
 Financial stress testing tool. Educational and analytical use. Not investment advice.<br>
 Copyright &copy; 2026 Tarush Bhusri. All rights reserved. Unauthorised use, reproduction or
 distribution is prohibited and will be prosecuted.
</footer>
</body></html>`;
}

/* ------------------------------------------------------------
   START
   ------------------------------------------------------------ */
server.listen(PORT, '0.0.0.0', () => {
  const hosted = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
  let base = hosted;
  if (!base) {
    const nets = os.networkInterfaces(); let ip = 'localhost';
    for (const k of Object.keys(nets)) for (const n of nets[k])
      if (n.family === 'IPv4' && !n.internal) ip = n.address;
    base = `http://${ip}:${PORT}`;
  }
  console.log('\n  ╔══════════════════════════════════════════════════════╗');
  console.log('  ║          MARKET STRESS TESTER  ·  starting           ║');
  console.log('  ╚══════════════════════════════════════════════════════╝');
  console.log('  © 2026 Tarush Bhusri. All rights reserved.\n');
  console.log(`  ${base}\n`);
  boot().catch(e => {
    console.error('  boot failed:', e.message);
    STATE = { ready:false, booting:false, error:e.message };
  });
});
