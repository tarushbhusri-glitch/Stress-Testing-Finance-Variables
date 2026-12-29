# Market Stress Tester

Multi-factor stress testing for US and Indian markets. Move interest rates, credit
spreads, equities, volatility, currencies or commodities and see how a portfolio of
bonds, swaps, options, futures and equities responds.

Copyright © 2026 Tarush Bhusri. All rights reserved.

---

## Read this first: what "accurate" means here

You asked for 96–98% accuracy. Part of this tool comfortably exceeds that. Part of it
cannot get near it, and no tool can. The difference matters more than any single number,
so the app labels every result with which kind it is.

| What is being stressed | Accuracy | Why |
|---|---|---|
| Bonds and G-Secs under a rate shock | **Essentially exact** | Cashflows discounted at the shocked yield. Arithmetic. |
| Interest rate swaps | **Essentially exact** | Same. |
| Options under spot, vol and rate shocks | **Essentially exact** | Full Black-Scholes reprice, not a Greek approximation. |
| FX forwards | **Essentially exact** | Covered interest parity. |
| An index that *is* the factor you shocked | **Exact by definition** | Shock the S&P 20% and the S&P falls 20%. |
| **Equities responding to a macro shock** | **Typically 40–70% explained** | A statistical relationship, not a formula. |
| Anything during a regime break | **Worse than usual** | Correlations fail precisely when you need them. |

Anyone claiming 96% on that second-to-last row is measuring something trivial or is
lying to you. What this tool does instead is:

1. **Reprice exactly wherever maths applies**, rather than approximating.
2. **Estimate the rest from real history**, and show you the R² so you know how much
   the model actually explains.
3. **Backtest itself against real crises** and publish the measured error, so the
   accuracy figure is something it earned rather than something it asserts.

### Why exact repricing matters

Most stress tools approximate bond moves using duration. Measured on a 10-year 5% bond:

| Shock | Exact P&L | Duration-only error | Duration + convexity error |
|---|---|---|---|
| +25bp | −1.926 | 1.18% | 0.010% |
| +100bp | −7.439 | 4.78% | 0.165% |
| +300bp | −20.386 | **14.71%** | 1.545% |

A duration approximation is nearly 15% wrong on the kind of shock you actually want to
stress. This tool reprices the cashflows.

---

## Running it

```
node server.js
```

No dependencies. Node 18 or later. Open the URL it prints.

On first start it downloads about twenty years of history, calibrates the factor model
and backtests itself. That takes up to a minute. Afterwards it caches for 12 hours.

**Deploying on Render:** push these files to GitHub, create a **Web Service** (not a
Static Site), start command `node server.js`. The `render.yaml` fills in the rest.

**Without internet** it runs in DEMO mode on synthetic data. Everything works, but the
banner says so and no accuracy figure from that run means anything.

---

## Data

All free, all public, fetched at runtime so it stays current.

**United States** — Treasury curve (3m to 30y), fed funds, breakeven inflation,
investment grade and high yield OAS, S&P 500, VIX, dollar index. Source: FRED.
Daily, back to the 1960s for rates.

**Global** — WTI crude, gold.

**India** — USD/INR daily, 10-year G-Sec monthly, RBI policy rate monthly, CPI monthly,
NIFTY 50 and NIFTY Bank where reachable.

### Indian coverage is genuinely thinner, and the app says so

G-Sec yields and CPI publish monthly, so daily values are forward-filled. Indian
corporate credit spreads are not available free at all. The tool shows a fill-rate per
series and widens Indian confidence bands accordingly. Treat Indian outputs as
indicative rather than precise. A paid feed would fix this; the data layer is separated
so one can be swapped in without touching the engine.

---

## How it works

**Shock any factor.** Rates in basis points, equities and currencies in percent.

**Curve propagation.** Shock the 10-year and the 2-year and 30-year follow, by however
much they historically moved with it. Anything inferred is listed with its beta and R².
If a historical link is weaker than R² 0.30 the tool **refuses to infer it** and tells
you why, rather than dressing noise up as a curve move. Switch it off to shock one
tenor in isolation.

**Replay a real crisis.** Twelve historical windows, US and Indian: the 2008 crisis,
the taper tantrum, Covid, the 2022 inflation shock, the 2023 bank failures,
demonetisation, IL&FS. Replay applies what actually happened, so the scenario is exact
by construction and any error is in the model's response.

**Attribution.** Every result decomposes into which factor caused it.

**Export.** A standalone HTML report that prints cleanly to PDF.

---

## The self-validation, and how to read it

The **Model Quality** panel reports measured performance, computed by applying the model
to real historical crises and comparing predictions against outcomes:

- **Median absolute error** — the typical miss, in percentage points.
- **Direction accuracy** — how often it got the sign right. This is often the number
  that matters: knowing a position loses badly is more useful than the exact figure.
- **Inside the 95% band** — should sit near 95%. Much lower means the bands are too
  narrow and the tool is overconfident. Much higher means they are too wide to be useful.
- **Out-of-sample R²** — how much of real crisis behaviour the model explains on data
  it was not fitted to. Expect meaningfully less than the in-sample R².

Only statistically estimated instruments are included. Backtesting a bond reprice
against itself would confirm arithmetic and inflate the headline for no reason.

---

## What it does not do

- **It is not a forecast.** It answers "if this happened, what would my book do", not
  "will this happen".
- **No correlation regime switching.** Correlations are estimated over the whole sample.
  Real correlations converge toward one in a crisis, so diversified portfolios will look
  slightly safer here than they would be in a genuine panic.
- **Volatility is a single number per underlying**, not a surface. Options far from the
  money carry more error than the model admits.
- **No liquidity or bid-offer modelling.** Every position is assumed to reprice at mid.
- **Indian corporate credit is absent**, because the free data is not there.

---

## Files

| File | Purpose |
|---|---|
| `server.js` | Web server, API, report generation |
| `data.js` | Fetching, caching, alignment, demo fallback |
| `quant.js` | Pricing and statistics. Pure functions, no I/O |
| `engine.js` | Instruments, calibration, stress application |
| `episodes.js` | Historical crises, replay and self-validation |
| `app.html` | Interface |

`quant.js` is deliberately free of state and I/O so it can be tested against known
analytic answers. It is validated against textbook option values, put-call parity,
zero-coupon duration identities and exact regression recovery.

---

Educational and analytical use. Not investment advice.

Copyright © 2026 Tarush Bhusri. All rights reserved. Unauthorised use, reproduction,
modification or distribution, in whole or in part, is prohibited without prior written
permission and will be prosecuted to the fullest extent of applicable law.

---

## Security

There are no logins, passwords or API keys in this app: it only reads free public data
(FRED, Stooq) on the server, and the browser talks only to this server. So there is
nothing to hash and no roles to check. What the server does enforce:

- **Input is data, never code.** Positions must name a preset instrument, shocks must be
  known factor keys with numeric values, sizes and horizons are capped, and numeric
  overrides are bounded so one request cannot hang the CPU. Every value placed in the
  exported HTML report is escaped or coerced to a number.
- **Rate limits** (per IP, in memory): 120 API requests a minute, 40 pricing/report
  requests a minute, and data refresh 3 an hour per IP and at most once per cooldown
  site-wide. Over the limit returns HTTP 429 with `Retry-After`.
- **Refresh** is POST-only and keeps serving the current data until the new download
  finishes; if the download fails the previous data and cache stay in place.
- **Headers:** `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and framing limited
  to this site (`frame-ancestors 'self'`). The report has a strict CSP.

Optional environment variables (all have safe defaults; nothing needs to change on Render):

| Variable | Default | Purpose |
|---|---|---|
| `RATE_LIMIT_PER_MIN` | 120 | General API requests per IP per minute |
| `COMPUTE_LIMIT_PER_MIN` | 40 | Stress, replay and report requests per IP per minute |
| `REFRESH_COOLDOWN_MIN` | 15 | Minimum minutes between data refreshes, site-wide |
| `FRAME_ANCESTORS` | `'self'` | Who may embed the app in an iframe, e.g. `'self' https://your-portfolio.example` |
| `TRUST_PROXY` | on when on Render | Use `X-Forwarded-For` for the client IP; set `0` to disable, `1` to force on |

Tests: `npm test` (uses Node's built-in test runner, no installs).

