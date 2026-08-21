/* ============================================================
   MARKET STRESS TESTER — instruments, calibration, stress engine

   Two classes of instrument, treated very differently and labelled
   as such everywhere:

   ANALYTIC   bonds, swaps, options, FX forwards, futures.
              Repriced from first principles. The answer is as exact
              as the inputs, so we report it as deterministic.

   STATISTICAL equities and anything whose response to a macro shock
              is an empirical relationship rather than a formula.
              Betas are estimated by regression on real history and
              every result carries its R² and a confidence band.

   The distinction is the whole point. Presenting a regression output
   with the same confidence as a bond reprice is how stress tests
   mislead people.

   Copyright (c) 2026 Tarush Bhusri. All rights reserved.
   Unauthorised use, reproduction or distribution is prohibited
   and will be prosecuted.
   ============================================================ */

'use strict';
const Q = require('./quant.js');
const { SERIES } = require('./data.js');

/* ------------------------------------------------------------
   FACTORS OFFERED AS SHOCKS
   ------------------------------------------------------------ */
const SHOCKS = [
  { key:'US_2Y',     label:'US 2-year yield',        unit:'bp', region:'US', group:'Rates',   min:-300, max:500, step:5 },
  { key:'US_10Y',    label:'US 10-year yield',       unit:'bp', region:'US', group:'Rates',   min:-300, max:500, step:5 },
  { key:'US_30Y',    label:'US 30-year yield',       unit:'bp', region:'US', group:'Rates',   min:-300, max:500, step:5 },
  { key:'US_IG',     label:'US investment grade spread', unit:'bp', region:'US', group:'Credit', min:-150, max:600, step:5 },
  { key:'US_HY',     label:'US high yield spread',   unit:'bp', region:'US', group:'Credit',  min:-400, max:1500, step:10 },
  { key:'US_EQUITY', label:'S&P 500',                unit:'%',  region:'US', group:'Equity',  min:-50,  max:30,  step:1 },
  { key:'US_VIX',    label:'VIX',                    unit:'%',  region:'US', group:'Equity',  min:-60,  max:300, step:5 },
  { key:'USD_INDEX', label:'US dollar index',        unit:'%',  region:'US', group:'FX',      min:-20,  max:20,  step:1 },
  { key:'OIL',       label:'Crude oil',              unit:'%',  region:'GL', group:'Commodity',min:-60, max:100, step:2 },
  { key:'GOLD',      label:'Gold',                   unit:'%',  region:'GL', group:'Commodity',min:-30, max:50,  step:2 },
  { key:'IN_10Y',    label:'India 10-year G-Sec',    unit:'bp', region:'IN', group:'Rates',   min:-300, max:500, step:5 },
  { key:'IN_POLICY', label:'RBI policy rate',        unit:'bp', region:'IN', group:'Rates',   min:-300, max:500, step:25 },
  { key:'USDINR',    label:'USD/INR',                unit:'%',  region:'IN', group:'FX',      min:-20,  max:30,  step:1 },
  { key:'IN_EQUITY', label:'NIFTY 50',               unit:'%',  region:'IN', group:'Equity',  min:-50,  max:30,  step:1 }
];
const SHOCK_KEYS = SHOCKS.map(s => s.key);

/* ------------------------------------------------------------
   PRESET INSTRUMENT LIBRARY
   ------------------------------------------------------------ */
const PRESETS = [
  // ---- US rates, analytic ----
  { id:'UST2',  name:'US Treasury 2-year',   type:'govbond', region:'US', curve:'US_2Y',
    coupon:0.045, years:2,  notional:1000000 },
  { id:'UST10', name:'US Treasury 10-year',  type:'govbond', region:'US', curve:'US_10Y',
    coupon:0.04,  years:10, notional:1000000 },
  { id:'UST30', name:'US Treasury 30-year',  type:'govbond', region:'US', curve:'US_30Y',
    coupon:0.04,  years:30, notional:1000000 },
  { id:'USIG10',name:'US investment grade corporate 10-year', type:'corpbond', region:'US',
    curve:'US_10Y', spread:'US_IG', coupon:0.05, years:10, notional:1000000 },
  { id:'USHY5', name:'US high yield corporate 5-year', type:'corpbond', region:'US',
    curve:'US_5Y', spread:'US_HY', coupon:0.075, years:5, notional:1000000 },
  { id:'USSWAP5',name:'US 5-year receive-fixed swap', type:'swap', region:'US',
    curve:'US_5Y', years:5, notional:10000000, receiveFixed:true },

  // ---- US equity and options ----
  { id:'SPX',    name:'S&P 500 index',       type:'equity',  region:'US', series:'US_EQUITY', notional:1000000 },
  { id:'SPXCALL',name:'S&P 500 3-month at-the-money call', type:'option', region:'US',
    underlying:'US_EQUITY', vol:'US_VIX', rate:'US_3M', isCall:true, moneyness:1.0, years:0.25,
    contracts:100, multiplier:100 },
  { id:'SPXPUT', name:'S&P 500 3-month 10% out-of-money put', type:'option', region:'US',
    underlying:'US_EQUITY', vol:'US_VIX', rate:'US_3M', isCall:false, moneyness:0.9, years:0.25,
    contracts:100, multiplier:100 },

  // ---- commodities ----
  { id:'WTI',   name:'WTI crude oil future', type:'linear', region:'GL', series:'OIL', notional:1000000 },
  { id:'XAU',   name:'Gold',                 type:'linear', region:'GL', series:'GOLD', notional:1000000 },

  // ---- India ----
  { id:'GSEC10',name:'India G-Sec 10-year',  type:'govbond', region:'IN', curve:'IN_10Y',
    coupon:0.07, years:10, notional:10000000 },
  { id:'GSEC5', name:'India G-Sec 5-year',   type:'govbond', region:'IN', curve:'IN_10Y',
    coupon:0.07, years:5,  notional:10000000 },
  { id:'NIFTY', name:'NIFTY 50',             type:'equity',  region:'IN', series:'IN_EQUITY', notional:10000000 },
  { id:'BANKNIFTY',name:'NIFTY Bank',        type:'equity',  region:'IN', series:'IN_BANKS',  notional:10000000 },
  { id:'INRFWD',name:'USD/INR 1-year forward', type:'fxforward', region:'IN',
    spotKey:'USDINR', domRate:'IN_10Y', forRate:'US_10Y', years:1, notional:1000000 }
];

/* ------------------------------------------------------------
   CALIBRATION
   Regress each statistical instrument's returns on factor changes.
   A factor that is itself an instrument (the S&P, NIFTY) is not
   regressed: shocking it IS the answer, exactly.
   ------------------------------------------------------------ */

/** Which factors to use as explanatory variables for a given region. */
function driversFor(region) {
  return region === 'IN'
    ? ['IN_EQUITY','IN_10Y','USDINR','OIL','US_EQUITY']
    : ['US_EQUITY','US_10Y','US_HY','OIL','USD_INDEX'];
}

/* ------------------------------------------------------------
   CURVE AND SPREAD PROPAGATION

   A user who shocks "the 10-year" means rates, not literally one
   point on one curve. Without this, a 30-year bond would show zero
   P&L in a rate shock simply because that tenor was not named,
   which is both wrong and quietly misleading.

   So unshocked factors are inferred from the ones that were set,
   using betas estimated from real history. Everything inferred is
   labelled, so the user can always see what they set and what the
   model filled in.
   ------------------------------------------------------------ */
const PROPAGATE = {
  // target        : drivers, in order of preference
  US_3M:  ['US_2Y','US_10Y'],
  US_2Y:  ['US_10Y','US_5Y'],
  US_5Y:  ['US_10Y','US_2Y'],
  US_10Y: ['US_5Y','US_2Y','US_30Y'],
  US_30Y: ['US_10Y','US_5Y'],
  US_IG:  ['US_HY'],
  US_HY:  ['US_IG'],
  IN_10Y: ['IN_POLICY'],
  IN_POLICY: ['IN_10Y']
};

function calibrateCurves(changes) {
  const betas = {};
  const has = changes.length ? Object.keys(changes[0]) : [];
  for (const [target, drivers] of Object.entries(PROPAGATE)) {
    if (!has.includes(target)) continue;
    for (const d of drivers) {
      if (!has.includes(d)) continue;
      const y = [], X = [];
      for (const row of changes) {
        if (!Number.isFinite(row[target]) || !Number.isFinite(row[d])) continue;
        y.push(row[target]); X.push([row[d]]);
      }
      if (y.length < 250) continue;
      const fit = Q.ols(y, X);
      if (!fit) continue;
      betas[target] = betas[target] || {};
      betas[target][d] = { beta: fit.coef[0], r2: fit.r2, n: fit.n };
    }
  }
  return betas;
}

/* A relationship must be statistically real before it is used to fill
   anything in. Without this floor an R² of 0.00 still propagates, and
   pure noise gets presented as a curve move, sometimes with the wrong
   sign. Better to leave a tenor unshocked and say why. */
const PROP_MIN_R2 = 0.30;
const PROP_MIN_BETA = 0.10;

/** Fill in factors the user did not set, from the ones they did. */
function propagate(shocks, curveBetas, enabled = true) {
  const out = { ...shocks };
  const inferred = {}, skipped = {};
  if (!enabled || !curveBetas) return { shocks: out, inferred, skipped };

  const isSet = k => Number.isFinite(shocks[k]) && shocks[k] !== 0;
  for (const [target, drivers] of Object.entries(PROPAGATE)) {
    if (isSet(target)) continue;                       // never override the user
    const b = curveBetas[target];
    if (!b) continue;

    let best = null;
    for (const d of drivers) {
      if (!isSet(d) || !b[d]) continue;
      const cand = { driver: d, ...b[d] };
      if (!best || cand.r2 > best.r2) best = cand;
    }
    if (!best) continue;

    if (best.r2 < PROP_MIN_R2 || Math.abs(best.beta) < PROP_MIN_BETA) {
      skipped[target] = { from: best.driver, beta: Math.round(best.beta * 1000) / 1000,
        r2: best.r2,
        reason: best.r2 < PROP_MIN_R2
          ? `historical relationship too weak (R² ${best.r2.toFixed(2)}, needs ${PROP_MIN_R2})`
          : `historical sensitivity negligible (β ${best.beta.toFixed(3)})` };
      continue;
    }

    const v = best.beta * shocks[best.driver];
    if (Math.abs(v) < 0.01) continue;
    out[target] = Math.round(v * 10) / 10;
    inferred[target] = { from: best.driver, beta: Math.round(best.beta * 1000) / 1000,
                         r2: best.r2, value: out[target] };
  }
  return { shocks: out, inferred, skipped };
}

function calibrate(changes, opts = {}) {
  const minObs = opts.minObs || 250;
  const out = {};
  const available = changes.length ? Object.keys(changes[0]).filter(k => k !== 'date') : [];

  for (const inst of PRESETS) {
    if (inst.type !== 'equity') continue;
    const target = inst.series;
    if (!available.includes(target)) continue;

    // a factor that is directly shockable needs no model
    if (SHOCK_KEYS.includes(target)) {
      out[inst.id] = { direct: target, r2: 1, residualStd: 0, n: changes.length,
                       method: 'direct', drivers: [target], betas: [1] };
      continue;
    }

    const drivers = driversFor(inst.region).filter(d => available.includes(d) && d !== target);
    if (!drivers.length) continue;

    const y = [], X = [];
    for (const row of changes) {
      const yv = row[target];
      if (!Number.isFinite(yv)) continue;
      const xs = drivers.map(d => row[d]);
      if (xs.some(v => !Number.isFinite(v))) continue;
      y.push(yv); X.push(xs);
    }
    if (y.length < minObs) continue;

    const fit = Q.ols(y, X);
    if (!fit) continue;
    out[inst.id] = {
      method: 'regression', drivers, betas: fit.coef, se: fit.se, tstat: fit.tstat,
      r2: fit.r2, adjR2: fit.adjR2, residualStd: fit.residualStd, n: fit.n,
      intercept: fit.intercept
    };
  }
  return out;
}

/* ------------------------------------------------------------
   CURRENT MARKET SNAPSHOT
   ------------------------------------------------------------ */
function snapshot(aligned) {
  const last = aligned.rows[aligned.rows.length - 1] || {};
  const m = {};
  for (const k of aligned.keys) m[k] = last[k];
  m._date = last.date;
  return m;
}

/* Small helpers so a missing factor degrades to a sensible default
   rather than producing NaN silently. */
const lvl = (m, k, d) => (Number.isFinite(m[k]) ? m[k] : d);
const sh  = (s, k) => (Number.isFinite(s[k]) ? s[k] : 0);

/* ------------------------------------------------------------
   STRESS A SINGLE INSTRUMENT
   Returns P&L in the instrument's own currency units, plus a
   per-factor attribution and an explicit statement of method and
   confidence.
   ------------------------------------------------------------ */
function stressInstrument(inst, market, shocks, calib, horizonDays = 1) {
  const attribution = {};
  const add = (k, v) => { if (v) attribution[k] = (attribution[k] || 0) + v; };

  switch (inst.type) {

    /* ---------- government bond: exact reprice ---------- */
    case 'govbond': {
      const y = lvl(market, inst.curve, 4) / 100;
      const bp = sh(shocks, inst.curve);
      const r = Q.bondShock(100, inst.coupon, inst.years, y, bp);
      const pnl = (r.pnl / 100) * inst.notional;
      add(inst.curve, pnl);
      return { pnl, pctChange: r.pctChange, method:'analytic', confidence:'deterministic',
               r2:null, band:0, detail:{ yieldBefore:y*100, yieldAfter:y*100 + bp/100,
               modifiedDuration:r.modifiedDuration, convexity:r.convexity }, attribution };
    }

    /* ---------- corporate bond: curve plus credit spread ---------- */
    case 'corpbond': {
      const base = lvl(market, inst.curve, 4);
      const spr = lvl(market, inst.spread, 150) / 100;      // bp -> percent
      const y0 = (base + spr) / 100;
      const dBp = sh(shocks, inst.curve) + sh(shocks, inst.spread);
      const r = Q.bondShock(100, inst.coupon, inst.years, y0, dBp);
      const pnl = (r.pnl / 100) * inst.notional;
      // split the move between the two drivers in proportion to their shocks
      const rateOnly = Q.bondShock(100, inst.coupon, inst.years, y0, sh(shocks, inst.curve));
      add(inst.curve, (rateOnly.pnl / 100) * inst.notional);
      add(inst.spread, pnl - (rateOnly.pnl / 100) * inst.notional);
      return { pnl, pctChange:r.pctChange, method:'analytic', confidence:'deterministic',
               r2:null, band:0, detail:{ yieldBefore:y0*100, yieldAfter:y0*100 + dBp/100,
               modifiedDuration:r.modifiedDuration, convexity:r.convexity }, attribution };
    }

    /* ---------- interest rate swap ---------- */
    case 'swap': {
      const y = lvl(market, inst.curve, 4) / 100;
      const bp = sh(shocks, inst.curve);
      const r = Q.swapShock(inst.notional, y, inst.years, y, bp, 2, inst.receiveFixed !== false);
      add(inst.curve, r.pnl);
      return { pnl:r.pnl, pctChange: inst.notional ? (r.pnl / inst.notional) * 100 : 0,
               method:'analytic', confidence:'deterministic', r2:null, band:0,
               detail:{ rateBefore:y*100, rateAfter:y*100 + bp/100 }, attribution };
    }

    /* ---------- option: full reprice, not a Greek approximation ---------- */
    case 'option': {
      const S0 = lvl(market, inst.underlying, 100);
      const K = S0 * inst.moneyness;
      /* Bound implied vol to a plausible range. A bad or stale vol
         reading would otherwise dominate the whole result, and a
         500% vol quietly turns every option into deep in-the-money. */
      const clampVol = v => Math.min(2.0, Math.max(0.03, v));
      const v0 = clampVol(lvl(market, inst.vol, 18) / 100);
      const r0 = lvl(market, inst.rate, 4) / 100;

      const S1 = S0 * (1 + sh(shocks, inst.underlying) / 100);
      const v1 = clampVol(v0 * (1 + sh(shocks, inst.vol) / 100));
      const r1 = r0 + sh(shocks, inst.rate) / 10000;

      const b0 = Q.blackScholes(S0, K, inst.years, r0, v0, inst.isCall);
      const b1 = Q.blackScholes(S1, K, inst.years, r1, v1, inst.isCall);
      const mult = inst.contracts * inst.multiplier;
      const pnl = (b1.price - b0.price) * mult;

      // attribute by repricing one factor at a time from the base case
      const spotOnly = Q.blackScholes(S1, K, inst.years, r0, v0, inst.isCall).price - b0.price;
      const volOnly  = Q.blackScholes(S0, K, inst.years, r0, v1, inst.isCall).price - b0.price;
      add(inst.underlying, spotOnly * mult);
      add(inst.vol, volOnly * mult);
      add(inst.rate, pnl - (spotOnly + volOnly) * mult);   // rate plus cross terms

      return { pnl, pctChange: b0.price ? (b1.price / b0.price - 1) * 100 : 0,
               method:'analytic', confidence:'deterministic', r2:null, band:0,
               detail:{ priceBefore:b0.price, priceAfter:b1.price, strike:K,
                        delta:b0.delta, gamma:b0.gamma, vega:b0.vega,
                        volBefore:v0*100, volAfter:v1*100 }, attribution };
    }

    /* ---------- FX forward ---------- */
    case 'fxforward': {
      const spot = lvl(market, inst.spotKey, 83);
      const rd = lvl(market, inst.domRate, 7) / 100;
      const rf = lvl(market, inst.forRate, 4) / 100;
      const r = Q.fxForwardShock(inst.notional, spot, rd, rf, inst.years,
                 sh(shocks, inst.spotKey), sh(shocks, inst.domRate), sh(shocks, inst.forRate));
      add(inst.spotKey, r.pnl);
      return { pnl:r.pnl, pctChange: inst.notional ? (r.pnl / inst.notional) * 100 : 0,
               method:'analytic', confidence:'deterministic', r2:null, band:0,
               detail:{ forwardBefore:r.before, forwardAfter:r.after }, attribution };
    }

    /* ---------- linear exposure: futures, commodities ---------- */
    case 'linear': {
      const pct = sh(shocks, inst.series);
      const pnl = inst.notional * pct / 100;
      add(inst.series, pnl);
      return { pnl, pctChange:pct, method:'analytic', confidence:'deterministic',
               r2:null, band:0, detail:{}, attribution };
    }

    /* ---------- equity: direct if it is a shocked factor, else modelled ---------- */
    case 'equity': {
      const c = calib[inst.id];

      if (!c) {
        // no history to calibrate on: say so rather than invent a beta
        return { pnl:0, pctChange:0, method:'uncalibrated', confidence:'none',
                 r2:null, band:0, note:'No history available to estimate sensitivities.',
                 detail:{}, attribution };
      }

      if (c.method === 'direct') {
        const pct = sh(shocks, c.direct);
        const pnl = inst.notional * pct / 100;
        add(c.direct, pnl);
        return { pnl, pctChange:pct, method:'direct', confidence:'deterministic',
                 r2:1, band:0,
                 detail:{ note:'This instrument is the shocked factor itself.' }, attribution };
      }

      let pct = 0;
      c.drivers.forEach((d, i) => {
        const contrib = c.betas[i] * sh(shocks, d);
        pct += contrib;
        add(d, inst.notional * contrib / 100);
      });
      const pnl = inst.notional * pct / 100;
      // 95% band from the regression's residual scatter, widened by horizon
      const bandPct = 1.96 * c.residualStd * Math.sqrt(Math.max(1, horizonDays));
      return { pnl, pctChange:pct, method:'regression',
               confidence: c.r2 > 0.7 ? 'high' : c.r2 > 0.4 ? 'moderate' : 'low',
               r2:c.r2, n:c.n,
               band: inst.notional * bandPct / 100, bandPct,
               detail:{ drivers:c.drivers, betas:c.betas, tstat:c.tstat,
                        residualStd:c.residualStd }, attribution };
    }

    default:
      return { pnl:0, pctChange:0, method:'unsupported', confidence:'none',
               r2:null, band:0, attribution };
  }
}

/* ------------------------------------------------------------
   STRESS A PORTFOLIO
   ------------------------------------------------------------ */
function stressPortfolio(positions, market, shocks, calib, horizonDays = 1) {
  const rows = [];
  let total = 0, bandSq = 0, gross = 0;
  const attribution = {};

  for (const p of positions) {
    const base = PRESETS.find(x => x.id === p.id);
    if (!base) continue;
    const inst = { ...base, ...p.overrides };
    // scale notional / contracts by the requested position size
    const w = Number.isFinite(p.weight) ? p.weight : 1;
    const scaled = { ...inst,
      notional: (inst.notional || 0) * w,
      contracts: (inst.contracts || 0) * w };

    const r = stressInstrument(scaled, market, shocks, calib, horizonDays);
    total += r.pnl;
    gross += Math.abs(scaled.notional || (r.detail?.priceBefore || 0) * (scaled.contracts || 0) * (scaled.multiplier || 1));
    // statistical errors are treated as independent: a rough but standard assumption
    bandSq += (r.band || 0) ** 2;
    for (const [k, v] of Object.entries(r.attribution || {})) attribution[k] = (attribution[k] || 0) + v;

    rows.push({ id: inst.id, name: inst.name, region: inst.region, type: inst.type,
                weight: w, notional: scaled.notional, ...r });
  }

  const band = Math.sqrt(bandSq);
  const anyStatistical = rows.some(r => r.method === 'regression');
  return {
    rows, totalPnL: total, gross,
    pctOfGross: gross ? (total / gross) * 100 : 0,
    band, low: total - band, high: total + band,
    attribution,
    method: anyStatistical ? 'mixed' : 'fully analytic',
    note: anyStatistical
      ? 'Contains statistically estimated positions. The band is a 95% interval from regression residuals.'
      : 'Every position was repriced from first principles. No statistical estimation involved.'
  };
}

module.exports = {
  SHOCKS, SHOCK_KEYS, PRESETS, PROPAGATE,
  calibrate, calibrateCurves, propagate,
  snapshot, stressInstrument, stressPortfolio, driversFor
};
