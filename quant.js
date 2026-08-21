/* ============================================================
   MARKET STRESS TESTER — quantitative core
   Pricing mathematics and statistics. No I/O, no state, no market
   data: everything here is a pure function so it can be tested
   against known analytic answers.

   Copyright (c) 2026 Tarush Bhusri. All rights reserved.
   Unauthorised use, reproduction or distribution is prohibited
   and will be prosecuted.
   ============================================================ */

'use strict';

/* ------------------------------------------------------------
   1. FIXED INCOME
   Bonds are repriced exactly by discounting their cashflows at the
   shocked yield. Duration and convexity are reported for intuition
   and attribution, but never used to approximate the new price, so
   the result stays correct for large shocks where a duration
   approximation would drift badly.
   ------------------------------------------------------------ */

/** Full price of a fixed-coupon bond.
 *  face      redemption amount
 *  coupon    annual coupon RATE as a decimal, e.g. 0.07 for 7%
 *  years     years to maturity
 *  ytm       annual yield as a decimal
 *  freq      coupons per year
 */
function bondPrice(face, coupon, years, ytm, freq = 2) {
  if (years <= 0) return face;
  const n = Math.max(1, Math.round(years * freq));
  const c = (face * coupon) / freq;
  const y = ytm / freq;
  let pv = 0;
  for (let i = 1; i <= n; i++) pv += c / Math.pow(1 + y, i);
  pv += face / Math.pow(1 + y, n);
  return pv;
}

/** Macaulay and modified duration, plus convexity, in years. */
function bondRisk(face, coupon, years, ytm, freq = 2) {
  const n = Math.max(1, Math.round(years * freq));
  const c = (face * coupon) / freq;
  const y = ytm / freq;
  const px = bondPrice(face, coupon, years, ytm, freq);
  let wTime = 0, conv = 0;
  for (let i = 1; i <= n; i++) {
    const cf = (i === n ? c + face : c);
    const disc = cf / Math.pow(1 + y, i);
    wTime += (i / freq) * disc;
    conv += (i * (i + 1) * cf) / Math.pow(1 + y, i + 2);
  }
  const macaulay = wTime / px;
  return {
    price: px,
    macaulay,
    modified: macaulay / (1 + y),
    convexity: conv / (px * freq * freq),
    dv01: (bondPrice(face, coupon, years, ytm - 0.00005, freq)
         - bondPrice(face, coupon, years, ytm + 0.00005, freq)) / 1
  };
}

/** Exact repricing under a yield shock, expressed in basis points. */
function bondShock(face, coupon, years, ytm, bpShock, freq = 2) {
  const p0 = bondPrice(face, coupon, years, ytm, freq);
  const p1 = bondPrice(face, coupon, years, ytm + bpShock / 10000, freq);
  const r = bondRisk(face, coupon, years, ytm, freq);
  const dy = bpShock / 10000;
  // what a first and second order approximation would have said, for comparison
  const approx1 = p0 * (-r.modified * dy);
  const approx2 = approx1 + p0 * 0.5 * r.convexity * dy * dy;
  return {
    priceBefore: p0,
    priceAfter: p1,
    pnl: p1 - p0,
    pctChange: (p1 / p0 - 1) * 100,
    modifiedDuration: r.modified,
    convexity: r.convexity,
    durationOnlyError: (approx1 - (p1 - p0)),
    durationConvexityError: (approx2 - (p1 - p0))
  };
}

/* Zero-coupon / discount instruments and a simple par-swap valuation.
   A receive-fixed swap behaves like a long position in a fixed-coupon
   bond funded at floating, so its PV moves with the fixed leg. */
function swapPV(notional, fixedRate, years, curveRate, freq = 2, receiveFixed = true) {
  const fixedLeg = bondPrice(notional, fixedRate, years, curveRate, freq);
  const floatLeg = notional;                 // par at reset, standard approximation
  const pv = fixedLeg - floatLeg;
  return receiveFixed ? pv : -pv;
}

function swapShock(notional, fixedRate, years, curveRate, bpShock, freq = 2, receiveFixed = true) {
  const before = swapPV(notional, fixedRate, years, curveRate, freq, receiveFixed);
  const after = swapPV(notional, fixedRate, years, curveRate + bpShock / 10000, freq, receiveFixed);
  return { before, after, pnl: after - before };
}

/* ------------------------------------------------------------
   2. OPTIONS
   Black-Scholes-Merton with continuous dividend yield, plus Greeks.
   Deterministic given inputs: the uncertainty in an option stress is
   the volatility assumption, not the formula.
   ------------------------------------------------------------ */

function erf(x) {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741,
        a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1 / (1 + p * x);
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return s * y;
}
const N = x => 0.5 * (1 + erf(x / Math.SQRT2));
const npdf = x => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

/** S spot, K strike, T years, r risk-free, v vol, q dividend yield */
function blackScholes(S, K, T, r, v, isCall, q = 0) {
  T = Math.max(T, 1 / 365);
  v = Math.max(v, 0.0001);
  const sq = v * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r - q + 0.5 * v * v) * T) / sq;
  const d2 = d1 - sq;
  const dfq = Math.exp(-q * T), dfr = Math.exp(-r * T);
  const price = isCall
    ? S * dfq * N(d1) - K * dfr * N(d2)
    : K * dfr * N(-d2) - S * dfq * N(-d1);
  return {
    price,
    delta: isCall ? dfq * N(d1) : dfq * (N(d1) - 1),
    gamma: (dfq * npdf(d1)) / (S * sq),
    vega: (S * dfq * npdf(d1) * Math.sqrt(T)) / 100,          // per 1 vol point
    theta: ((-S * dfq * npdf(d1) * v) / (2 * Math.sqrt(T))
            - (isCall ? 1 : -1) * r * K * dfr * (isCall ? N(d2) : N(-d2))
            + (isCall ? 1 : -1) * q * S * dfq * (isCall ? N(d1) : N(-d1))) / 365,
    rho: ((isCall ? 1 : -1) * K * T * dfr * (isCall ? N(d2) : N(-d2))) / 100
  };
}

/** Implied volatility by bisection. Robust, and fast enough here. */
function impliedVol(price, S, K, T, r, isCall, q = 0) {
  let lo = 0.0001, hi = 5.0;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    const p = blackScholes(S, K, T, r, mid, isCall, q).price;
    if (p > price) hi = mid; else lo = mid;
    if (hi - lo < 1e-7) break;
  }
  return (lo + hi) / 2;
}

/* ------------------------------------------------------------
   3. FX
   Covered interest parity. Forward points are arithmetic, so a
   forward's response to a rate differential shock is exact.
   ------------------------------------------------------------ */
function fxForward(spot, rDom, rFor, years) {
  return spot * Math.exp((rDom - rFor) * years);
}
function fxForwardShock(notional, spot, rDom, rFor, years, spotPct, dDomBp, dForBp) {
  const f0 = fxForward(spot, rDom, rFor, years);
  const f1 = fxForward(spot * (1 + spotPct / 100),
                       rDom + dDomBp / 10000, rFor + dForBp / 10000, years);
  return { before: f0, after: f1, pnl: notional * (f1 - f0) / spot };
}

/* ------------------------------------------------------------
   4. STATISTICS
   Multivariate OLS with the diagnostics needed to be honest about
   how much of an instrument's behaviour the model actually explains.
   ------------------------------------------------------------ */

/** Solve a linear system by Gauss-Jordan with partial pivoting. */
function solve(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++)
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;        // singular
    [M[col], M[piv]] = [M[piv], M[col]];
    const d = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (!f) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map(row => row[n]);
}

/** OLS of y on X (X excludes the intercept, which is added here).
 *  Returns coefficients, R², adjusted R², residual std error and
 *  t-statistics, so callers can judge whether a beta is real. */
function ols(y, X) {
  const n = y.length;
  if (!n || !X.length || X.length !== n) return null;
  const k = X[0].length;
  const Xd = X.map(r => [1, ...r]);                        // design matrix
  const p = k + 1;

  const XtX = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xty = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < p; a++) {
      Xty[a] += Xd[i][a] * y[i];
      for (let b = 0; b < p; b++) XtX[a][b] += Xd[i][a] * Xd[i][b];
    }
  }
  const beta = solve(XtX, Xty);
  if (!beta) return null;

  const yhat = Xd.map(row => row.reduce((s, v, j) => s + v * beta[j], 0));
  const ybar = y.reduce((a, b) => a + b, 0) / n;
  let ssr = 0, sst = 0;
  for (let i = 0; i < n; i++) { ssr += (y[i] - yhat[i]) ** 2; sst += (y[i] - ybar) ** 2; }
  const dof = Math.max(1, n - p);
  const sigma2 = ssr / dof;

  // standard errors from the diagonal of sigma² (X'X)⁻¹
  const inv = [];
  for (let c = 0; c < p; c++) {
    const e = new Array(p).fill(0); e[c] = 1;
    const col = solve(XtX.map(r => [...r]), e);
    inv.push(col);
  }
  const se = beta.map((_, j) => Math.sqrt(Math.max(0, sigma2 * (inv[j] ? inv[j][j] : 0))));

  const r2 = sst > 0 ? 1 - ssr / sst : 0;
  return {
    intercept: beta[0],
    coef: beta.slice(1),
    se: se.slice(1),
    tstat: beta.slice(1).map((b, j) => (se[j + 1] ? b / se[j + 1] : 0)),
    r2,
    adjR2: 1 - (1 - r2) * (n - 1) / dof,
    residualStd: Math.sqrt(sigma2),
    n
  };
}

const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
function std(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}
function correlation(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  const ma = mean(a.slice(0, n)), mb = mean(b.slice(0, n));
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return (da && db) ? num / Math.sqrt(da * db) : 0;
}
function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((x, y) => x - y);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (i - lo);
}

module.exports = {
  bondPrice, bondRisk, bondShock,
  swapPV, swapShock,
  blackScholes, impliedVol, N, npdf,
  fxForward, fxForwardShock,
  ols, solve, mean, std, correlation, percentile
};
