/* ============================================================
   MARKET STRESS TESTER — historical episodes and self-validation

   Two uses for real history:

   REPLAY     take what actually happened over a real window and
              apply it as the shock. Not a prediction, so the factor
              moves are exact by construction.

   BACKTEST   apply the model to a historical episode and compare
              what it PREDICTED against what actually HAPPENED. This
              is how the tool earns an accuracy claim instead of
              asserting one. Every number the app reports about its
              own reliability comes from here.

   Copyright (c) 2026 Tarush Bhusri. All rights reserved.
   Unauthorised use, reproduction or distribution is prohibited
   and will be prosecuted.
   ============================================================ */

'use strict';
const Q = require('./quant.js');
const { SERIES } = require('./data.js');

/* Real windows, chosen because each stresses a different transmission
   channel. Dates are the market dates the episode is conventionally
   measured between. */
const EPISODES = [
  { id:'GFC_2008', region:'US', name:'Global financial crisis',
    from:'2008-09-02', to:'2008-11-20',
    about:'Lehman fails. Equities collapse, credit gaps wider, Treasuries rally hard on flight to quality.' },
  { id:'TAPER_2013', region:'US', name:'Taper tantrum',
    from:'2013-05-01', to:'2013-09-05',
    about:'The Fed hints at slowing purchases. A pure rates shock: yields jump with only a modest equity fall.' },
  { id:'CHINA_2015', region:'US', name:'China devaluation shock',
    from:'2015-08-10', to:'2015-08-25',
    about:'A sudden yuan move triggers a violent, short equity and volatility episode.' },
  { id:'Q4_2018', region:'US', name:'Q4 2018 selloff',
    from:'2018-10-01', to:'2018-12-24',
    about:'Policy tightening into slowing growth. Equities fall while rates also fall, unusually.' },
  { id:'COVID_CRASH', region:'US', name:'Covid crash',
    from:'2020-02-19', to:'2020-03-23',
    about:'The fastest bear market on record. Everything correlated, credit froze, rates collapsed.' },
  { id:'COVID_REBOUND', region:'US', name:'Covid policy rebound',
    from:'2020-03-23', to:'2020-06-08',
    about:'Unlimited policy support. A violent recovery, useful for testing the model in both directions.' },
  { id:'INFLATION_2022', region:'US', name:'2022 inflation shock',
    from:'2022-01-03', to:'2022-10-14',
    about:'Rates and equities fall together for a year. The classic test of a rate-driven equity drawdown.' },
  { id:'SVB_2023', region:'US', name:'Regional bank failures',
    from:'2023-03-01', to:'2023-03-20',
    about:'A funding shock concentrated in banks. Rates rallied violently while credit widened.' },
  { id:'YEN_CARRY_2024', region:'US', name:'Carry unwind, August 2024',
    from:'2024-07-31', to:'2024-08-05',
    about:'A three-day positioning unwind. Tests the model over a very short, sharp window.' },

  { id:'DEMON_2016', region:'IN', name:'India demonetisation',
    from:'2016-11-08', to:'2016-12-26',
    about:'Currency withdrawal shock. Domestic demand and financials hit, bonds rallied on liquidity.' },
  { id:'ILFS_2018', region:'IN', name:'IL&FS credit crisis',
    from:'2018-09-03', to:'2018-10-26',
    about:'A large non-bank lender defaults. Indian financials and the rupee under pressure together.' },
  { id:'COVID_IN', region:'IN', name:'Covid crash, India',
    from:'2020-02-19', to:'2020-03-23',
    about:'The Indian leg of the global crash, with a sharper currency move than the US saw.' },
  { id:'IN_2022', region:'IN', name:'2022 global tightening, India',
    from:'2022-01-03', to:'2022-06-17',
    about:'Imported rate shock plus a weakening rupee. Tests the India model against a global driver.' }
];

/** Nearest available row on or after a date. */
function rowAt(rows, date) {
  for (const r of rows) if (r.date >= date) return r;
  return null;
}

/** The actual factor moves over an episode, in shock units
 *  (basis points for rates and spreads, percent for levels). */
function episodeShocks(aligned, ep) {
  const a = rowAt(aligned.rows, ep.from);
  const b = rowAt(aligned.rows, ep.to);
  if (!a || !b || a.date >= b.date) return null;

  const shocks = {}, levels = {};
  for (const k of aligned.keys) {
    const def = SERIES[k];
    if (!def || !Number.isFinite(a[k]) || !Number.isFinite(b[k])) continue;
    levels[k] = { before: a[k], after: b[k] };
    shocks[k] = def.kind === 'level'
      ? (a[k] !== 0 ? (b[k] / a[k] - 1) * 100 : 0)
      : (b[k] - a[k]) * (def.kind === 'rate' ? 100 : 1);
  }
  const days = Math.max(1, Math.round((new Date(b.date) - new Date(a.date)) / 86400000));
  return { shocks, levels, actualFrom: a.date, actualTo: b.date, calendarDays: days,
           tradingDays: aligned.rows.filter(r => r.date >= a.date && r.date <= b.date).length };
}

/** Which episodes the loaded data can actually cover. */
function availableEpisodes(aligned) {
  return EPISODES.map(ep => {
    const s = episodeShocks(aligned, ep);
    return { ...ep, available: !!s,
             actualFrom: s?.actualFrom, actualTo: s?.actualTo,
             tradingDays: s?.tradingDays };
  });
}

/* ------------------------------------------------------------
   BACKTEST
   For every statistical instrument, over every covered episode:
   apply the episode's real factor moves to the model, then compare
   the prediction with what the instrument really did.

   Analytic instruments are excluded on purpose. Backtesting a bond
   reprice against itself would just confirm arithmetic and inflate
   the headline number, which is exactly the dishonesty this tool
   is meant to avoid.
   ------------------------------------------------------------ */
function backtest(aligned, calib, engine) {
  const results = [];

  for (const ep of EPISODES) {
    const es = episodeShocks(aligned, ep);
    if (!es) continue;

    const a = rowAt(aligned.rows, ep.from);
    const b = rowAt(aligned.rows, ep.to);

    for (const inst of engine.PRESETS) {
      if (inst.type !== 'equity') continue;
      const c = calib[inst.id];
      if (!c || c.method !== 'regression') continue;      // skip direct factors
      const key = inst.series;
      if (!Number.isFinite(a[key]) || !Number.isFinite(b[key]) || a[key] === 0) continue;

      const actual = (b[key] / a[key] - 1) * 100;
      const r = engine.stressInstrument(inst, engine.snapshot({ rows:[a], keys:aligned.keys }),
                                        es.shocks, calib, es.tradingDays);
      const predicted = r.pctChange;
      const err = predicted - actual;

      results.push({
        episode: ep.id, episodeName: ep.name, region: ep.region,
        instrument: inst.id, instrumentName: inst.name,
        actual, predicted, error: err, absError: Math.abs(err),
        withinBand: Math.abs(err) <= (r.bandPct || 0),
        bandPct: r.bandPct || 0,
        directionCorrect: Math.sign(predicted) === Math.sign(actual) || Math.abs(actual) < 0.5,
        r2: c.r2
      });
    }
  }

  return { results, summary: summarise(results) };
}

function summarise(rows) {
  if (!rows.length) {
    return { n:0, note:'No backtest observations. This usually means the '
      + 'data did not load, or no statistical instruments could be calibrated.' };
  }
  const errs = rows.map(r => r.error);
  const abs = rows.map(r => r.absError);
  const actual = rows.map(r => r.actual);
  const pred = rows.map(r => r.predicted);

  // fraction of the variation in real outcomes the model explains
  const mA = Q.mean(actual);
  let ssr = 0, sst = 0;
  rows.forEach(r => { ssr += (r.actual - r.predicted) ** 2; sst += (r.actual - mA) ** 2; });

  return {
    n: rows.length,
    episodes: new Set(rows.map(r => r.episode)).size,
    meanError: Q.mean(errs),
    meanAbsError: Q.mean(abs),
    medianAbsError: Q.percentile(abs, 0.5),
    p90AbsError: Q.percentile(abs, 0.9),
    worstAbsError: Math.max(...abs),
    directionAccuracy: rows.filter(r => r.directionCorrect).length / rows.length,
    coverage: rows.filter(r => r.withinBand).length / rows.length,
    correlation: Q.correlation(pred, actual),
    outOfSampleR2: sst > 0 ? 1 - ssr / sst : 0
  };
}

module.exports = { EPISODES, episodeShocks, availableEpisodes, backtest, rowAt };
