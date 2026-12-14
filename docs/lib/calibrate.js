// Training on past games: does Snap's "chance of profit" come true, which
// model settings make it most honest, and which threshold really wins 85%?
//
// Data: docs/data/history-<season>.json (built by scripts/build-history.mjs):
// Kalshi 1-minute prices lined up with nflverse play-by-play. Minute prices
// mean only holds of 2 minutes or longer can be tested this way.

import { evaluate, takerFeeCents, winProb, strengthFromPrice, fitCalibration, calibrated } from './model.js';
import { backtestGame, summarize, addSummaries, DEFAULT_CONFIG } from './engine.js';

export const TRAIN_HORIZONS = [120, 300, 0]; // 2 min, 5 min, to the end
export const GRID = {
  modelWeight: [0.25, 0.5, 0.75, 1],
  catchUpSec: [60, 180, 600],
  sigma: [13.45, 15],
};
export const BUCKETS = [0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95, 1.0001];
const COUNT = 10;

/** Compact history game → ticks the engine understands, with S re-read for this sigma. */
export function gameTicks(g, sigma) {
  // history stores S read at sigma 13.45; turn it back into the pregame price, then re-read
  const p0 = winProb({ lead: 0, secondsLeft: 3600, S: g.S, sigma: 13.45 });
  const S = sigma === 13.45 ? g.S : strengthFromPrice(p0, { sigma });
  const ticks = g.ticks.map(([ts, yb, ya, hp, ap, sl, pos, ytg, down]) => ({
    ts, yb, ya,
    st: { status: 'live', lead: hp - ap, secondsLeft: sl, possession: pos === 1 ? 'home' : pos === -1 ? 'away' : null, yardsToGoal: ytg, down, home: { pts: hp }, away: { pts: ap } },
  }));
  return { S, ticks, homeWon: g.homeWon === null ? null : !!g.homeWon };
}

/** Price showing at time t (last tick at or before t). */
function priceAt(ticks, i, t) {
  let j = i;
  while (j + 1 < ticks.length && ticks[j + 1].ts <= t) j++;
  return ticks[j];
}

/**
 * Every minute of every game: Snap's best side, its predicted chance of
 * profit, and whether that trade actually made money after fees.
 */
export function samples(games, { sigma, catchUpSec, horizon, modelWeight = 1, maxSpreadCents = DEFAULT_CONFIG.maxSpreadCents }) {
  const out = [];
  for (const raw of games) {
    const { S, ticks, homeWon } = gameTicks(raw, sigma);
    for (let i = 0; i < ticks.length; i++) {
      const t = ticks[i];
      if (t.yb == null || t.ya == null || t.ya - t.yb > maxSpreadCents || !(t.st.secondsLeft > 0)) continue;
      const h = horizon > 0 ? horizon : t.st.secondsLeft;
      if (horizon > 0 && t.st.secondsLeft < horizon) continue;
      const ev = evaluate({ state: t.st, market: { yesBid: t.yb, yesAsk: t.ya }, S, sigma, horizon: h, count: COUNT, catchUpSec, modelWeight });
      const best = [ev.yes && { side: 'yes', ...ev.yes }, ev.no && { side: 'no', ...ev.no }].filter((x) => x && x.p !== null).sort((a, b) => b.p - a.p)[0];
      if (!best || best.p < 0.02) continue;
      let exit, feeOut;
      if (horizon > 0) {
        const later = priceAt(ticks, i, t.ts + horizon * 1000);
        if (later === t) continue;
        exit = best.side === 'yes' ? later.yb : (later.ya != null ? 100 - later.ya : null);
        if (exit == null) continue;
        feeOut = takerFeeCents(exit, COUNT) / COUNT;
      } else {
        if (homeWon === null) continue;
        exit = (best.side === 'yes') === homeWon ? 100 : 0;
        feeOut = 0;
      }
      const pnl = exit - best.ask - takerFeeCents(best.ask, COUNT) / COUNT - feeOut;
      out.push({ p: best.p, win: pnl > 0, pnl, edge: best.edgeCents, late: t.st.secondsLeft < 900 });
    }
  }
  return out;
}

/** Swap each sample's raw chance for its calibrated one. */
export const applyCal = (s, { a, b }) => s.map((x) => ({ ...x, p: calibrated(x.p, a, b) }));

/** Brier score: average (predicted − what happened)². Lower is more honest. */
export const brier = (s) => (s.length ? s.reduce((a, x) => a + (x.p - (x.win ? 1 : 0)) ** 2, 0) / s.length : null);

export function calibrationTable(s) {
  const rows = [];
  for (let i = 0; i < BUCKETS.length - 1; i++) {
    const lo = BUCKETS[i], hi = BUCKETS[i + 1];
    const b = s.filter((x) => x.p >= lo && x.p < hi);
    rows.push({
      lo, hi: Math.min(hi, 1), n: b.length,
      predicted: b.length ? b.reduce((a, x) => a + x.p, 0) / b.length : null,
      actual: b.length ? b.filter((x) => x.win).length / b.length : null,
      avgCents: b.length ? b.reduce((a, x) => a + x.pnl, 0) / b.length : null,
    });
  }
  return rows;
}

/** Lowest threshold whose trades really win at least `target` of the time and make money. */
export function findThreshold(s, target = 0.85, minN = 25) {
  for (let t = 0.5; t <= 0.99; t = Math.round((t + 0.01) * 100) / 100) {
    const b = s.filter((x) => x.p >= t);
    if (b.length < minN) return null;
    const win = b.filter((x) => x.win).length / b.length;
    const avg = b.reduce((a, x) => a + x.pnl, 0) / b.length;
    if (win >= target && avg > 0) return { threshold: t, n: b.length, winRate: win, avgCents: avg };
  }
  return null;
}

/** Simulated trading (one position at a time per game) with given settings. */
export function simulate(games, { sigma, catchUpSec, horizon, minProb, modelWeight = 1, calA = 1, calB = 0, minEdgeCents = 0, cfg = DEFAULT_CONFIG }) {
  let total = null;
  for (const raw of games) {
    const { S, ticks, homeWon } = gameTicks(raw, sigma);
    const r = backtestGame(ticks, { S, sigma, homeWon }, { ...cfg, catchUpSec, minProb, minEdgeCents, modelWeight, calA, calB, cooldownSec: 60 }, [horizon]);
    total = total ? addSummaries(total, r[horizon]) : r[horizon];
  }
  return total || summarize([]);
}

/** Split by week: earlier weeks to tune on, later weeks to check on. */
export function splitByWeek(games, testShare = 0.3) {
  const weeks = [...new Set(games.map((g) => g.week))].sort((a, b) => a - b);
  const cut = weeks[Math.max(0, Math.floor(weeks.length * (1 - testShare)) - 1)];
  return { train: games.filter((g) => g.week <= cut), test: games.filter((g) => g.week > cut), cutWeek: cut, lastWeek: weeks[weeks.length - 1] };
}

/**
 * The whole job. Tunes catch-up time and sigma on the train weeks, then
 * reports honestly on the test weeks the tuning never saw.
 * `progress(fraction, text)` is called along the way.
 */
export function train(games, { target = 0.85, progress = () => {}, sampleEvery = 1 } = {}) {
  const { train: tr, test: te, cutWeek, lastWeek } = splitByWeek(games);
  const thin = (list) => (sampleEvery > 1 ? list.map((g) => ({ ...g, ticks: g.ticks.filter((_, i) => i % sampleEvery === 0) })) : list);
  const trainSet = thin(tr);
  const combos = [];
  for (const horizon of TRAIN_HORIZONS) for (const modelWeight of GRID.modelWeight) for (const catchUpSec of GRID.catchUpSec) for (const sigma of GRID.sigma) combos.push({ horizon, modelWeight, catchUpSec, sigma });
  const perHorizon = {};
  combos.forEach((c, i) => {
    progress(i / (combos.length + TRAIN_HORIZONS.length * 6), `Tuning on weeks 1–${cutWeek}: ${i + 1}/${combos.length}`);
    const s = samples(trainSet, c);
    const fit = fitCalibration(s, 150);
    const score = brier(applyCal(s, fit));
    const cur = perHorizon[c.horizon];
    if (score !== null && (!cur || score < cur.score)) perHorizon[c.horizon] = { ...c, calA: fit.a, calB: fit.b, score, trainN: s.length };
  });
  const results = [];
  TRAIN_HORIZONS.forEach((h, k) => {
    const best = perHorizon[h];
    if (!best) return;
    progress((combos.length + k * 6) / (combos.length + TRAIN_HORIZONS.length * 6), `Checking on weeks ${cutWeek + 1}–${lastWeek}`);
    const trainS = applyCal(samples(trainSet, best), { a: best.calA, b: best.calB });
    const testRaw = samples(te, best);
    const testS = applyCal(testRaw, { a: best.calA, b: best.calB });
    // pick the threshold by actually trading the earlier weeks one position at a time
    const params = { sigma: best.sigma, catchUpSec: best.catchUpSec, horizon: h, modelWeight: best.modelWeight, calA: best.calA, calB: best.calB };
    let pick = null;
    for (const t of [0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95]) {
      const tr = simulate(trainSet, { ...params, minProb: t });
      if (tr.trades >= 15 && tr.winRate >= target && tr.totalDollars > 0) { pick = { threshold: t, n: tr.trades, winRate: tr.winRate, dollars: tr.totalDollars }; break; }
    }
    const sim = pick ? simulate(te, { ...params, minProb: pick.threshold }) : null;
    const testAtPick = pick ? testS.filter((x) => x.p >= pick.threshold) : [];
    const testCheck = pick ? {
      n: testAtPick.length,
      winRate: testAtPick.length ? testAtPick.filter((x) => x.win).length / testAtPick.length : null,
      avgCents: testAtPick.length ? testAtPick.reduce((a, x) => a + x.pnl, 0) / testAtPick.length : null,
    } : null;
    results.push({ horizon: h, sigma: best.sigma, catchUpSec: best.catchUpSec, modelWeight: best.modelWeight, calA: best.calA, calB: best.calB,
      brierTrain: best.score, brierTest: brier(testS), brierTestRaw: brier(testRaw), calibration: calibrationTable(testS), rawCalibration: calibrationTable(testRaw), pick, testCheck, sim });
  });
  progress(1, 'Done');
  const ok = results.filter((r) => r.pick && r.sim?.trades >= 10 && r.sim.winRate >= target - 0.05 && r.sim.totalDollars > 0);
  const best = ok.sort((a, b) => b.sim.totalDollars - a.sim.totalDollars)[0] || null;
  return { games: games.length, trainGames: tr.length, testGames: te.length, cutWeek, lastWeek, target, results, best };
}
