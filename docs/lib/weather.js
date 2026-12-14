// Snap weather mode: Kalshi "Highest temperature in NYC" markets.
//
// The model is learned straight from history, no formula. For every past day
// and every half hour, it looks at what was known then (the highest reading so
// far, the current reading, which way it's moving, the hour, the season) and
// records how far the official NWS high ended up above the highest reading so
// far. That gives, for any moment today, a spread of where today's official
// high will land, and from that the chance each Kalshi bracket wins.
//
// Times are minutes after the NWS climate day starts: 05:00 UTC
// (midnight Eastern standard time, 1 am during daylight time).

import { takerFeeCents, calibrated, fitCalibration } from './model.js';

const logit = (p) => Math.log(Math.min(0.999, Math.max(0.001, p)) / (1 - Math.min(0.999, Math.max(0.001, p))));
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
/** Blend the model with the market's own price (w = trust in the model, 1 = model only). */
export const blend = (pModel, pMarket, w) => (pMarket === null || w >= 1 ? pModel : sigmoid(w * logit(pModel) + (1 - w) * logit(pMarket)));

// Lows are highs upside down: flip every temperature and bracket, and the same model works.
export const flipObs = (days) => days.filter((d) => Number.isFinite(d.low)).map((d) => ({ date: d.date, high: -d.low, obs: d.obs.map(([m, f]) => [m, -f]) }));
export const flipMarket = (m) => ({ ...m, lo: m.hi === null || m.hi === undefined ? null : -m.hi, hi: m.lo === null || m.lo === undefined ? null : -m.lo });
export const flipMarkets = (days) => days.map((d) => ({ ...d, markets: d.markets.map(flipMarket) }));

export const OBS_LAG_MIN = 15;      // readings reach the public a few minutes late; assume 15
const D_MIN = -6, D_MAX = 30;       // range of "official high minus highest reading so far"
const MIN_COUNT = 40;               // back off to a coarser group below this many past cases

const gapBucket = (g) => (g < 0.5 ? 0 : g < 1.5 ? 1 : g < 3 ? 2 : g < 5 ? 3 : g < 8 ? 4 : 5);
const trendBucket = (tr) => (tr > 0.9 ? 2 : tr < -0.9 ? 0 : 1);
const season = (date) => { const m = Number(date.slice(5, 7)); return m >= 5 && m <= 9 ? 'w' : m === 4 || m === 10 ? 's' : 'c'; };

/** What was known at minute `t` of a day, from readings at least `lag` minutes old. */
export function featuresAt(obs, t, date, lag = OBS_LAG_MIN) {
  const cutoff = t - lag;
  let M = -Infinity, T = null, Tt = null, T1 = null;
  for (const [m, temp] of obs) {
    if (m > cutoff) break;
    if (temp > M) M = temp;
    T = temp; Tt = m;
    if (m <= cutoff - 60) T1 = temp;
  }
  if (T === null) return null;
  const hour = Math.min(23, Math.max(0, Math.floor(t / 60)));
  return {
    M, T, base: Math.round(M), hour,
    gap: gapBucket(M - T), trend: trendBucket(T1 === null ? 0 : T - T1), season: season(date),
    stale: cutoff - Tt > 120,
  };
}

const keys = (f) => [`${f.hour}|${f.gap}|${f.trend}|${f.season}`, `${f.hour}|${f.gap}|${f.season}`, `${f.hour}|${f.gap}`, `${f.hour}`];

/** Learn the table from past days (obs + official high). */
export function buildTable(days, { lag = OBS_LAG_MIN, step = 30 } = {}) {
  const table = {};
  for (const d of days) {
    if (!d.obs?.length || !Number.isFinite(d.high)) continue;
    for (let t = 30; t < 1440; t += step) {
      const f = featuresAt(d.obs, t, d.date, lag);
      if (!f) continue;
      const delta = Math.max(D_MIN, Math.min(D_MAX, d.high - f.base));
      for (const k of keys(f)) {
        const h = (table[k] ||= { n: 0, c: new Array(D_MAX - D_MIN + 1).fill(0) });
        h.n++; h.c[delta - D_MIN]++;
      }
    }
  }
  return { lag, built: days.length, from: days[0]?.date, to: days[days.length - 1]?.date, table };
}

/** Chance (0..1) the official high lands in [lo, hi] (null = open end). */
export function bracketProb(model, f, lo, hi) {
  let h = null;
  for (const k of keys(f)) { const x = model.table[k]; if (x && x.n >= MIN_COUNT) { h = x; break; } }
  if (!h) return null;
  let hit = 0;
  for (let i = 0; i < h.c.length; i++) {
    const high = f.base + i + D_MIN;
    if ((lo === null || high >= lo) && (hi === null || high <= hi)) hit += h.c[i];
  }
  // a little smoothing so nothing is ever called certain
  const p = (hit + 0.25) / (h.n + 0.5);
  return Math.min(0.998, Math.max(0.002, p));
}

/** Price showing at minute t: the last change at or before t. */
export function priceAt(px, t) {
  let last = null;
  for (const row of px) { if (row[0] > t) break; last = row; }
  return last ? { yb: last[1], ya: last[2] } : null;
}

/** Every candidate trade at one moment: both sides of every bracket with its chance and cost. */
export function candidates(model, day, obsDay, t, { calA = 1, calB = 0, count = 10, lag = OBS_LAG_MIN, w = 1 } = {}) {
  const f = featuresAt(obsDay.obs, t, day.date, lag);
  if (!f || f.stale) return [];
  const out = [];
  for (const m of day.markets) {
    const pr = priceAt(m.px, t);
    if (!pr) continue;
    const raw = bracketProb(model, f, m.lo, m.hi);
    if (raw === null) continue;
    const mid = pr.yb != null && pr.ya != null ? (pr.yb + pr.ya) / 200 : null;
    const pYes = blend(calibrated(raw, calA, calB), mid, w);
    if (pr.ya != null) { const fee = takerFeeCents(pr.ya, count) / count; out.push({ m, side: 'yes', ask: pr.ya, p: pYes, raw, fee, edge: pYes * 100 - pr.ya - fee }); }
    if (pr.yb != null) { const ask = 100 - pr.yb; const fee = takerFeeCents(ask, count) / count; out.push({ m, side: 'no', ask, p: 1 - pYes, raw: 1 - raw, fee, edge: (1 - pYes) * 100 - ask - fee }); }
  }
  return out;
}

const won = (c) => (c.side === 'yes') === (c.m.result === 'yes');

/** Work out every candidate trade for every 5 minutes of every day once, so many rule sets can be tried fast. */
export function prepare(model, marketDays, obsByDate, { calA = 1, calB = 0, fromHour = 9, w = 1 } = {}) {
  const out = [];
  for (const day of marketDays) {
    const obsDay = obsByDate.get(day.date);
    if (!obsDay) continue;
    const slots = [];
    for (let t = fromHour * 60; t < 1435; t += 5) {
      const cs = candidates(model, day, obsDay, t, { calA, calB, w }).filter((c) => c.edge > 0);
      if (cs.length) slots.push({ t, cs: cs.sort((a, b) => b.edge - a.edge) });
    }
    out.push({ date: day.date, slots });
  }
  return out;
}

/**
 * Simulated trading with given rules on prepared days. One trade per bracket
 * per day, held to settlement (settlement is free).
 */
export function simulate(prepared, rules) {
  const { minProb = 0.85, minEdge = 2, fromHour = 13, maxPerDay = 3, stakeDollars = 10, maxAsk = 97, minAsk = 3, side = 'both' } = rules;
  const trades = [];
  for (const day of prepared) {
    const taken = new Set();
    let n = 0;
    for (const { t, cs } of day.slots) {
      if (t < fromHour * 60) continue;
      if (n >= maxPerDay) break;
      for (const c of cs) {
        if (n >= maxPerDay) break;
        if (taken.has(c.m.ticker) || c.p < minProb || c.edge < minEdge || c.ask > maxAsk || c.ask < minAsk || (side !== 'both' && c.side !== side)) continue;
        const count = Math.max(1, Math.floor((stakeDollars * 100) / c.ask));
        const fee = takerFeeCents(c.ask, count);
        const w = won(c);
        trades.push({ date: day.date, t, ticker: c.m.ticker, title: c.m.title, side: c.side, ask: c.ask, p: Math.round(c.p * 1000) / 1000, count, fee, won: w, pnlCents: (w ? 100 - c.ask : -c.ask) * count - fee });
        taken.add(c.m.ticker); n++;
      }
    }
  }
  return { trades, ...summary(trades) };
}

export function summary(trades) {
  const n = trades.length, wins = trades.filter((x) => x.won).length;
  const total = trades.reduce((a, x) => a + x.pnlCents, 0);
  const worst = trades.reduce((a, x) => Math.min(a, x.pnlCents), 0);
  return { n, wins, winRate: n ? wins / n : null, dollars: Math.round(total) / 100, worstDollars: Math.round(worst) / 100, days: new Set(trades.map((x) => x.date)).size };
}

/** Calibration samples: every half hour, every bracket, the YES chance vs. what happened. */
export function calSamples(model, marketDays, obsByDate, fromHour = 6) {
  const s = [];
  for (const day of marketDays) {
    const obsDay = obsByDate.get(day.date);
    if (!obsDay) continue;
    for (let t = fromHour * 60; t < 1440; t += 30) {
      const f = featuresAt(obsDay.obs, t, day.date);
      if (!f || f.stale) continue;
      for (const m of day.markets) {
        const p = bracketProb(model, f, m.lo, m.hi);
        if (p !== null) s.push({ p, win: m.result === 'yes' });
      }
    }
  }
  return s;
}

export function calTable(s) {
  const B = [0, 0.05, 0.25, 0.5, 0.75, 0.9, 0.95, 1.0001];
  return B.slice(0, -1).map((lo, i) => {
    const b = s.filter((x) => x.p >= lo && x.p < B[i + 1]);
    return { lo, hi: Math.min(1, B[i + 1]), n: b.length, predicted: b.length ? b.reduce((a, x) => a + x.p, 0) / b.length : null, actual: b.length ? b.filter((x) => x.win).length / b.length : null };
  });
}

/**
 * The whole training run. Model table from readings before the test period;
 * rules picked on the earlier market days; judged on the later market days.
 */
export function trainWeather(obsDoc, marketsDoc, { target = 0.75, testShare = 0.4, progress = () => {} } = {}) {
  const obsByDate = new Map(obsDoc.days.map((d) => [d.date, d]));
  const mdays = marketsDoc.days.filter((d) => obsByDate.has(d.date) && d.markets.length);
  if (mdays.length < 20) return { error: `Only ${mdays.length} market days with readings so far.` };
  const cut = Math.floor(mdays.length * (1 - testShare));
  const train = mdays.slice(0, cut), test = mdays.slice(cut);
  const testStart = test[0].date;
  progress(0.05, 'Learning from past readings');
  const model = buildTable(obsDoc.days.filter((d) => d.date < testStart));
  progress(0.2, 'Calibrating');
  const cal = fitCalibration(calSamples(model, train, obsByDate), 200);
  const W = [0.25, 0.5, 0.75, 1];
  let best = null; const tried = [];
  const prepTest = {};
  W.forEach((w, wi) => {
    progress(0.3 + 0.6 * (wi / W.length), `Trust in model ${Math.round(w * 100)}%: lining up prices and readings`);
    const prepTrain = prepare(model, train, obsByDate, { calA: cal.a, calB: cal.b, w });
    prepTest[w] = () => prepare(model, test, obsByDate, { calA: cal.a, calB: cal.b, w });
    for (const minProb of [0.75, 0.8, 0.85, 0.9, 0.95, 0.98]) for (const minEdge of [1, 3, 6]) for (const fromHour of [10, 13, 15, 17]) for (const maxAsk of [80, 90, 97]) for (const minAsk of [3, 40]) for (const side of ['both', 'no', 'yes']) {
      const r = { w, minProb, minEdge, fromHour, maxAsk, minAsk, side, maxPerDay: 3, calA: cal.a, calB: cal.b };
      const s = simulate(prepTrain, r);
      tried.push({ ...r, n: s.n, winRate: s.winRate, dollars: s.dollars });
      // a little margin over the target on the days it's tuned on, and enough trades to mean something
      if (s.n >= 60 && s.winRate >= target + 0.02 && s.dollars > 0 && (!best || s.dollars > best.train.dollars)) best = { rules: r, train: { n: s.n, winRate: s.winRate, dollars: s.dollars, worstDollars: s.worstDollars } };
    }
  });
  progress(0.9, `Checking on ${test.length} later days`);
  const result = {
    target, marketDays: mdays.length, trainDays: train.length, testDays: test.length,
    trainRange: [train[0].date, train[train.length - 1].date], testRange: [test[0].date, test[test.length - 1].date],
    modelYears: [model.from, model.to], cal,
    calibrationTest: calTable(calSamples(model, test, obsByDate).map((x) => ({ ...x, p: calibrated(x.p, cal.a, cal.b) }))),
    best: null, passed: false,
  };
  if (best) {
    const t = simulate(prepTest[best.rules.w](), best.rules);
    result.best = { ...best, test: { n: t.n, winRate: t.winRate, dollars: t.dollars, worstDollars: t.worstDollars, days: t.days }, sampleTrades: t.trades.slice(-12), allTestTrades: t.trades };
    result.passed = t.n >= 15 && t.winRate >= target && t.dollars > 0;
  }
  result.top = tried.filter((x) => x.n >= 25 && x.dollars > 0).sort((a, b) => b.dollars - a.dollars).slice(0, 5);
  progress(1, 'Done');
  return result;
}
