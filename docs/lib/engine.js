// Snap's paper trader and backtester. Pure logic on plain objects; the
// recorder (recorder.js) feeds it live ticks and stores what it returns.

import { evaluate, takerFeeCents } from './model.js';

export const HORIZONS = [
  { sec: 5, label: '5 sec' },
  { sec: 30, label: '30 sec' },
  { sec: 40, label: '1 play' },
  { sec: 120, label: '2 min' },
  { sec: 300, label: '5 min' },
  { sec: 0, label: 'To the end' }, // hold to settlement
];

export const DEFAULT_CONFIG = {
  paper: true,            // paper trading on
  horizon: 40,            // seconds to hold; 0 = hold to the end of the game
  minProb: 0.65,          // only trade when the profit chance is at least this
  minEdgeCents: 1,        // and the model beats the price by this many cents after costs
  maxSpreadCents: 4,      // skip markets with a wide gap between buy and sell prices
  stakeDollars: 10,       // paper dollars per trade
  maxOpenPerGame: 1,
  cooldownSec: 45,        // wait this long after a trade before another in the same game
  dailyLossCapDollars: 50,// stop paper trading for the day after losing this much
  catchUpSec: 180,        // how fast the market is assumed to close a gap with the model
  sports: { nfl: true, ncaaf: false },
  realMoney: false,       // stays false until real trading ships (see README)
};

export const REAL_TRADING_AVAILABLE = false;

export function mergeConfig(base, input = {}) {
  const c = { ...DEFAULT_CONFIG, ...base, sports: { ...DEFAULT_CONFIG.sports, ...(base?.sports || {}) } };
  const n = (v, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : undefined);
  const set = (k, v) => { if (v !== undefined) c[k] = v; };
  if (typeof input.paper === 'boolean') c.paper = input.paper;
  set('horizon', n(input.horizon, 0, 3600));
  set('minProb', n(input.minProb, 0.5, 0.99));
  set('minEdgeCents', n(input.minEdgeCents, 0, 50));
  set('maxSpreadCents', n(input.maxSpreadCents, 1, 50));
  set('stakeDollars', n(input.stakeDollars, 1, 10000));
  set('maxOpenPerGame', n(input.maxOpenPerGame, 1, 10));
  set('cooldownSec', n(input.cooldownSec, 0, 3600));
  set('catchUpSec', n(input.catchUpSec, 5, 3600));
  set('dailyLossCapDollars', n(input.dailyLossCapDollars, 1, 100000));
  if (input.sports && typeof input.sports === 'object') {
    for (const k of Object.keys(DEFAULT_CONFIG.sports)) if (typeof input.sports[k] === 'boolean') c.sports[k] = input.sports[k];
  }
  // real money can only be switched on once it exists and the password unlocked it
  if (input.realMoney === false) c.realMoney = false;
  if (input.realMoney === true && REAL_TRADING_AVAILABLE && c.unlocked) c.realMoney = true;
  return c;
}

/** Horizon used for the profit-chance math (hold-to-end uses the time left). */
export const mathHorizon = (cfg, state) => (cfg.horizon > 0 ? cfg.horizon : Math.max(state.secondsLeft ?? 3600, 1));

/** Is this moment tradeable at all? */
export function tradeable(state, market, cfg) {
  if (state.status !== 'live' || state.halftime || state.delayed) return false;
  if (state.secondsLeft === null || state.secondsLeft <= 0) return false;
  if (market.yesBid == null || market.yesAsk == null) return false;
  if (market.yesAsk - market.yesBid > cfg.maxSpreadCents) return false;
  return true;
}

/** Best signal right now, or null. */
export function pickSignal(ev, cfg) {
  let best = null;
  for (const side of ['yes', 'no']) {
    const r = ev[side];
    if (!r || r.p === null) continue;
    if (r.p >= cfg.minProb && r.edgeCents >= cfg.minEdgeCents && r.ask > 0 && r.ask < 100) {
      if (!best || r.p > best.p) best = { side, ...r };
    }
  }
  return best;
}

export function openPosition({ game, sig, cfg, now, state, ev }) {
  const count = Math.max(1, Math.floor((cfg.stakeDollars * 100) / sig.ask));
  return {
    id: `${game}-${now}-${sig.side}`,
    game, side: sig.side, count,
    entry: sig.ask, feeIn: takerFeeCents(sig.ask, count),
    openedAt: now, horizon: cfg.horizon,
    closeAt: cfg.horizon > 0 ? now + cfg.horizon * 1000 : null,
    pAtEntry: Math.round(sig.p * 1000) / 1000,
    fairAtEntry: Math.round(ev.fair * 1000) / 1000,
    scoreAtEntry: `${state.away.pts}-${state.home.pts}`,
    status: 'open',
  };
}

/** Exit price for a position given the market now (sell at the bid). */
export const exitBid = (side, market) => (side === 'yes' ? market.yesBid : market.yesAsk != null ? 100 - market.yesAsk : null);

export function closePosition(pos, { now, market, state, reason }) {
  let exit, feeOut;
  if (state && state.status === 'finished' && state.homeWon !== undefined && state.homeWon !== null) {
    const yesWon = state.homeWon;
    exit = (pos.side === 'yes') === yesWon ? 100 : 0;
    feeOut = 0; // settlement is free
    reason = reason || 'settled';
  } else {
    exit = exitBid(pos.side, market);
    if (exit == null) return null;
    feeOut = takerFeeCents(exit, pos.count);
  }
  const pnlCents = (exit - pos.entry) * pos.count - pos.feeIn - feeOut;
  return { ...pos, status: 'closed', exit, feeOut, pnlCents, closedAt: now, reason: reason || 'time' };
}

/** Positions due to close now. */
export const dueToClose = (positions, now, state) => positions.filter((p) => p.status === 'open' && ((p.closeAt && now >= p.closeAt) || state?.status === 'finished'));

/**
 * One live step for one game. Returns { ev, signal, opened, closed }.
 * `positions` are this game's open positions; `lastOpenAt` the last entry time.
 */
export function step({ game, state, market, S, sigma, cfg, positions, lastOpenAt, dayPnlCents, now }) {
  const closed = [];
  for (const p of dueToClose(positions, now, state)) {
    const c = closePosition(p, { now, market, state });
    if (c) closed.push(c);
  }
  const ev = state.secondsLeft != null && market.yesBid != null && market.yesAsk != null
    ? evaluate({ state, market, S, sigma, horizon: mathHorizon(cfg, state), catchUpSec: cfg.catchUpSec })
    : null;
  let signal = null, opened = null;
  if (ev && tradeable(state, market, cfg)) {
    signal = pickSignal(ev, cfg);
    const stillOpen = positions.length - closed.length;
    const cooled = !lastOpenAt || now - lastOpenAt >= cfg.cooldownSec * 1000;
    const underCap = dayPnlCents > -cfg.dailyLossCapDollars * 100;
    if (signal && cfg.paper && cooled && underCap && stillOpen < cfg.maxOpenPerGame) {
      opened = openPosition({ game, sig: signal, cfg, now, state, ev });
    }
  }
  return { ev, signal, opened, closed };
}

/**
 * Replay recorded ticks of one game with given settings and see what each
 * holding time would have made. A tick: { ts, yb, ya, st } where st is the
 * parsed game state at that moment. Prices between ticks are the last tick's.
 */
export function backtestGame(ticks, { S, sigma, homeWon }, cfg, horizons = HORIZONS.map((h) => h.sec)) {
  const out = {};
  for (const h of horizons) {
    const c = { ...cfg, horizon: h, paper: true, maxOpenPerGame: 1 };
    let open = null, lastOpenAt = 0;
    const trades = [];
    for (let i = 0; i < ticks.length; i++) {
      const t = ticks[i];
      const market = { yesBid: t.yb, yesAsk: t.ya };
      const state = { ...t.st, homeWon };
      // close using the price that was showing at the close time
      if (open && open.closeAt && t.ts >= open.closeAt) {
        const prev = ticks[i - 1] && ticks[i - 1].ts <= open.closeAt ? ticks[i - 1] : t;
        const cl = closePosition(open, { now: open.closeAt, market: { yesBid: prev.yb, yesAsk: prev.ya }, state: { ...prev.st, status: 'live' } });
        if (cl) trades.push(cl);
        open = null;
      }
      if (!open) {
        const r = step({ game: 'bt', state, market, S, sigma, cfg: c, positions: [], lastOpenAt, dayPnlCents: 0, now: t.ts });
        if (r.opened) { open = r.opened; lastOpenAt = t.ts; }
      }
    }
    if (open) {
      const last = ticks[ticks.length - 1];
      const fin = homeWon !== null && homeWon !== undefined;
      const cl = closePosition(open, { now: last.ts, market: { yesBid: last.yb, yesAsk: last.ya }, state: fin ? { status: 'finished', homeWon } : { status: 'live' }, reason: fin ? 'settled' : 'end of data' });
      if (cl) trades.push(cl);
    }
    out[h] = summarize(trades);
  }
  return out;
}

export function summarize(trades) {
  const closed = trades.filter((t) => t.status === 'closed');
  const wins = closed.filter((t) => t.pnlCents > 0).length;
  const total = closed.reduce((a, t) => a + t.pnlCents, 0);
  const fees = closed.reduce((a, t) => a + (t.feeIn || 0) + (t.feeOut || 0), 0);
  return {
    trades: closed.length,
    wins,
    winRate: closed.length ? wins / closed.length : null,
    totalDollars: Math.round(total) / 100,
    feesDollars: Math.round(fees) / 100,
    avgCentsPerContract: closed.length ? Math.round((closed.reduce((a, t) => a + t.pnlCents / t.count, 0) / closed.length) * 10) / 10 : null,
  };
}

export function addSummaries(a, b) {
  const trades = a.trades + b.trades, wins = a.wins + b.wins;
  const avg = trades ? (((a.avgCentsPerContract || 0) * a.trades) + ((b.avgCentsPerContract || 0) * b.trades)) / trades : null;
  return {
    trades, wins, winRate: trades ? wins / trades : null,
    totalDollars: Math.round((a.totalDollars + b.totalDollars) * 100) / 100,
    feesDollars: Math.round((a.feesDollars + b.feesDollars) * 100) / 100,
    avgCentsPerContract: avg === null ? null : Math.round(avg * 10) / 10,
  };
}
