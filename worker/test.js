// node worker/test.js — checks the model, the paper trader and the recorder
// against a fake Kalshi (no network).
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { phi, phiInv, takerFeeCents, winProb, strengthFromPrice, parseDownDistance, parseFootball, evaluate, profitChance } from '../docs/lib/model.js';
import { DEFAULT_CONFIG, backtestGame, mergeConfig } from '../docs/lib/engine.js';
import { RecorderCore, marketPrices } from './recorder.js';

let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '\n   ', e.message); }
}

await t('normal distribution', () => {
  assert.ok(Math.abs(phi(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(phi(1.96) - 0.975) < 1e-3);
  for (const p of [0.01, 0.2, 0.5, 0.9, 0.999]) assert.ok(Math.abs(phi(phiInv(p)) - p) < 1e-5);
});

await t('Kalshi taker fee', () => {
  assert.equal(takerFeeCents(50, 1), 2);    // 1.75¢ rounds up
  assert.equal(takerFeeCents(50, 100), 175);
  assert.equal(takerFeeCents(90, 10), 7);   // 0.07*10*0.9*0.1 = 0.063 → 7¢
  assert.equal(takerFeeCents(0, 10), 0);
});

await t('win chance behaves', () => {
  assert.ok(Math.abs(winProb({ lead: 0, secondsLeft: 3600, S: 0 }) - 0.5) < 1e-6);
  assert.ok(winProb({ lead: 7, secondsLeft: 120, S: 0 }) > 0.95);
  assert.ok(winProb({ lead: 7, secondsLeft: 3000, S: 0 }) < 0.8);
  assert.equal(winProb({ lead: 3, secondsLeft: 0 }), 1);
  const S = strengthFromPrice(0.7);
  assert.ok(Math.abs(winProb({ lead: 0, secondsLeft: 3600, S }) - 0.7) < 0.005, `S=${S}`);
  assert.ok(S > 5 && S < 9, `S=${S}`);
});

await t('reads down & distance text', () => {
  assert.deepEqual(parseDownDistance('3rd & 4 at NYG 22'), { down: 3, toGo: 4, goal: false, side: 'NYG', yard: 22 });
  assert.equal(parseDownDistance('1st and Goal on the KC 3').goal, true);
  assert.equal(parseDownDistance('Kickoff'), null);
});

await t('parses a live football entry', () => {
  const s = parseFootball({ details: { status: 'live', round: 3, sub_title: 'Q3 5:12', home_points: 17, away_points: 10, possession: 'away', last_play: '2nd & 7 at KC 40', home_abbreviation: 'KC', away_abbreviation: 'BUF', home_name: 'Kansas City', away_name: 'Buffalo' } });
  assert.equal(s.period, 3); assert.equal(s.clock, 312); assert.equal(s.secondsLeft, 900 + 312);
  assert.equal(s.lead, 7); assert.equal(s.possession, 'away'); assert.equal(s.down, 2);
  assert.equal(s.yardsToGoal, 40); // Buffalo has it at the KC 40 → 40 to go
});

await t('5-second trades almost never clear costs', () => {
  const state = { status: 'live', lead: 0, secondsLeft: 1800, possession: null, home: { pts: 0 }, away: { pts: 0 } };
  const r = profitChance({ side: 'yes', bid: 49, ask: 51, state, S: 0, sigma: 13.45, horizon: 5 });
  assert.ok(r.p < 0.05, `p=${r.p}`);
  const long = profitChance({ side: 'yes', bid: 49, ask: 51, state, S: 0, sigma: 13.45, horizon: 300 });
  assert.ok(long.p > r.p);
});

await t('mispriced market gives a signal', () => {
  const state = { status: 'live', lead: 10, secondsLeft: 200, possession: 'home', yardsToGoal: 60, down: 1, home: { pts: 20 }, away: { pts: 10 } };
  const ev = evaluate({ state, market: { yesBid: 80, yesAsk: 82 }, S: 0, sigma: 13.45, horizon: 3600 });
  assert.ok(ev.fair > 0.97);
  assert.ok(ev.yes.edgeCents > 10 && ev.yes.p > 0.8, JSON.stringify(ev.yes));
});

await t('config limits', () => {
  const c = mergeConfig(DEFAULT_CONFIG, { minProb: 5, horizon: -3, realMoney: true });
  assert.equal(c.minProb, 0.99); assert.equal(c.horizon, 0); assert.equal(c.realMoney, false);
});

await t('market prices from dollars or cents', () => {
  assert.deepEqual(marketPrices({ yes_bid_dollars: '0.5600', yes_ask_dollars: '0.5800', last_price_dollars: '0.57' }).yesBid, 56);
  assert.equal(marketPrices({ yes_bid: 0, yes_ask: 100 }).yesBid, null);
});

// ---------- recorder against a fake Kalshi ----------
function fakeKalshi(clock) {
  const start = Date.UTC(2026, 11, 15, 1, 15);
  let script = { status: 'none', hp: 0, ap: 0, round: null, clock: null, play: '', poss: null, yb: 60, ya: 62 };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const p = u.pathname.replace('/trade-api/v2', '');
    let body;
    if (p === '/milestones') body = { milestones: u.searchParams.get('competition') === 'Pro Football' ? [{ id: 'm1', type: 'football_game', title: 'Bills at Chiefs', start_date: new Date(start).toISOString(), primary_event_tickers: ['KXNFLGAME-26DEC14BUFKC'], related_event_tickers: [] }] : [] };
    else if (p === '/markets' && u.searchParams.get('event_ticker')) body = { markets: [{ ticker: 'KXNFLGAME-26DEC14BUFKC-BUF', yes_sub_title: 'Buffalo' }, { ticker: 'KXNFLGAME-26DEC14BUFKC-KC', yes_sub_title: 'Kansas City' }] };
    else if (p === '/markets') body = { markets: [{ ticker: 'KXNFLGAME-26DEC14BUFKC-KC', yes_bid_dollars: (script.yb / 100).toFixed(4), yes_ask_dollars: (script.ya / 100).toFixed(4), status: 'active' }, { ticker: 'KXNFLGAME-26DEC14BUFKC-BUF', yes_bid_dollars: ((100 - script.ya) / 100).toFixed(4), yes_ask_dollars: ((100 - script.yb) / 100).toFixed(4) }] };
    else if (p === '/live_data/batch') body = { live_datas: [{ type: 'football_game', milestone_id: 'm1', details: { status: script.status, round: script.round, sub_title: script.clock ? `Q${script.round} ${script.clock}` : '', home_points: script.hp, away_points: script.ap, possession: script.poss, last_play: script.play, home_abbreviation: 'KC', away_abbreviation: 'BUF', home_name: 'Kansas City', away_name: 'Buffalo', winner: script.winner } }] };
    else return new Response('nope', { status: 404 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetchImpl, calls, start, set: (s) => { script = { ...script, ...s }; } };
}

await t('recorder: finds the game, records, paper trades, settles', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = (q, ...p) => { const st = db.prepare(q); return /^\s*(SELECT|PRAGMA)/i.test(q) ? st.all(...p) : (st.run(...p), []); };
  let now = Date.UTC(2026, 11, 15, 1, 0);
  const k = fakeKalshi();
  const core = new RecorderCore({ sql, now: () => now, fetchImpl: k.fetchImpl, api: 'https://x.test/trade-api/v2' });
  await core.handle('POST', '/config', new URLSearchParams(), { horizon: 0, minProb: 0.6, minEdgeCents: 1 });

  // pregame
  let wait = await core.tick();
  assert.equal(wait, 2000);
  let g = (await core.handle('GET', '/games', new URLSearchParams())).games[0];
  assert.equal(g.title, 'Bills at Chiefs');
  assert.ok(g.S > 0, 'home favourite from a 61¢ price');

  // kickoff, then KC goes up 21-0 late while the market lags at 60/62
  now += 20 * 60000;
  k.set({ status: 'live', round: 4, clock: '2:00', hp: 21, ap: 0, play: '1st & 10 at KC 30', poss: 'home', yb: 60, ya: 62 });
  await core.tick();
  let trades = await core.handle('GET', '/trades', new URLSearchParams());
  assert.equal(trades.open, 1, 'opened a paper trade on the mispriced side');
  assert.equal(trades.trades[0].side, 'yes');

  // game ends, KC wins → settles at 100
  now += 10 * 60000;
  k.set({ status: 'finished', round: 4, clock: '0:00', winner: 'Kansas City', yb: 99, ya: 100 });
  await core.tick();
  trades = await core.handle('GET', '/trades', new URLSearchParams());
  assert.equal(trades.open, 0);
  assert.equal(trades.trades[0].exit, 100);
  assert.ok(trades.trades[0].pnlCents > 0);

  const game = await core.handle('GET', '/game/m1', new URLSearchParams());
  assert.ok(game.ticks.length >= 3);
  assert.ok(game.plays.length >= 1);
  const raw = await core.handle('GET', '/raw/m1', new URLSearchParams());
  assert.ok(raw.raw.length >= 1);

  // backtest on what was recorded
  const ticks = game.ticks.map((x) => ({ ts: x.ts, yb: x.yb, ya: x.ya, st: { status: x.status, lead: x.hp - x.ap, secondsLeft: x.sl, possession: x.poss, yardsToGoal: x.ytg, down: x.down, home: { pts: x.hp }, away: { pts: x.ap } } }));
  const bt = backtestGame(ticks, { S: game.game.S, sigma: game.sigma, homeWon: true }, { ...DEFAULT_CONFIG, minProb: 0.6 });
  assert.ok(bt[0].trades >= 1);

  // the password
  const bad = await core.handle('POST', '/config', new URLSearchParams(), { unlockPassword: 'guess' });
  assert.equal(bad.status, 403);
  const cfg = await core.handle('GET', '/config', new URLSearchParams());
  assert.equal(cfg.unlocked, false); assert.equal(cfg.realMoney, false);
});

await t('recorder sleeps when no games are on', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = (q, ...p) => { const st = db.prepare(q); return /^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), []); };
  const k = fakeKalshi();
  const core = new RecorderCore({ sql, now: () => Date.UTC(2026, 11, 14, 12), fetchImpl: k.fetchImpl, api: 'https://x.test/trade-api/v2' });
  const wait = await core.tick();
  assert.ok(wait >= 2000 && wait <= 60000, String(wait));
});

await t('history: Kalshi events match nflverse games', async () => {
  const { parseEventTicker, matchEvents, buildGame } = await import('../scripts/build-history.mjs');
  assert.deepEqual(parseEventTicker('KXNFLGAME-26SEP13ARILAC'), { date: '2026-09-13', teams: 'ARILAC' });
  const t0 = Date.UTC(2026, 8, 13, 20, 25);
  const plays = Array.from({ length: 120 }, (_, i) => ({ t: t0 + i * 90000, sl: 3600 - i * 30, hp: i > 60 ? 7 : 0, ap: 0, pos: i % 2 ? 1 : -1, ytg: 50, down: 1 }));
  const games = [{ id: '2026_01_LA_SF', week: 1, date: '2026-09-13', home: 'SF', away: 'LA', result: 7, plays }];
  const pairs = matchEvents(games, [{ event_ticker: 'KXNFLGAME-26SEP13LARSF', markets: [{ ticker: 'KXNFLGAME-26SEP13LARSF-LAR' }, { ticker: 'KXNFLGAME-26SEP13LARSF-SF' }] }]);
  assert.equal(pairs.length, 1); assert.equal(pairs[0].ticker, 'KXNFLGAME-26SEP13LARSF-SF');
  const cs = Array.from({ length: 220 }, (_, i) => ({ ts: t0 - 20 * 60000 + i * 60000, yb: 55, ya: 57 }));
  const g = buildGame(games[0], cs);
  assert.ok(g.S > 0 && g.ticks.length > 100 && g.homeWon === 1);
});

await t('calibration fixes an overconfident model', async () => {
  const { fitCalibration, calibrated } = await import('../docs/lib/model.js');
  const s = []; for (let i = 0; i < 2000; i++) { const p = 0.5 + (i % 50) / 100; s.push({ p, win: (i * 7919) % 1000 < (0.5 + (p - 0.5) / 2) * 1000 }); }
  const f = fitCalibration(s);
  assert.ok(calibrated(0.95, f.a, f.b) < 0.85, JSON.stringify(f));
});

await t('weather: brackets, features, model and training run end to end', async () => {
  const { bracket, eventDate, climateDay } = await import('../scripts/weather-collect.mjs');
  assert.deepEqual(bracket({ strike_type: 'between', floor_strike: 46, cap_strike: 47 }), { lo: 46, hi: 47 });
  assert.deepEqual(bracket({ strike_type: 'less', cap_strike: 46 }), { lo: null, hi: 45 });
  assert.deepEqual(bracket({ strike_type: 'greater', floor_strike: 53 }), { lo: 54, hi: null });
  assert.equal(eventDate('KXHIGHNY-26DEC12'), '2026-12-12');
  assert.equal(climateDay(Date.UTC(2026, 6, 4, 4, 30)), '2026-07-03');
  const W = await import('../docs/lib/weather.js');
  // fake climate: temps rise to a peak around 3pm, official high = max reading + 0 or 1
  let seed = 3; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const days = [];
  for (let i = 0; i < 400; i++) {
    const date = new Date(Date.UTC(2025, 0, 1) + i * 864e5).toISOString().slice(0, 10);
    const peak = 40 + 30 * Math.sin((i / 365) * Math.PI) + rnd() * 10;
    const obs = [];
    for (let m = 51; m < 1440; m += 60) obs.push([m, Math.round((peak - 12 + 12 * Math.max(0, Math.sin(((m - 360) / 900) * Math.PI))) * 10) / 10]);
    const M = Math.max(...obs.map((o) => o[1]));
    days.push({ date, high: Math.round(M) + (rnd() < 0.3 ? 1 : 0), obs });
  }
  const f = W.featuresAt(days[0].obs, 900, days[0].date);
  assert.ok(f && f.hour === 15);
  const model = W.buildTable(days.slice(0, 300));
  const late = W.featuresAt(days[350].obs, 1380, days[350].date);
  const pIn = W.bracketProb(model, late, days[350].high - 1, days[350].high);
  assert.ok(pIn > 0.9, `late-day bracket chance ${pIn}`);
  // markets priced naively at 50/50 all day → the model should find winners late
  const mk = { days: days.slice(200).map((d) => {
    const lo = d.high - (d.high % 2), markets = [];
    for (let b = lo - 6; b <= lo + 6; b += 2) markets.push({ ticker: `${d.date}-${b}`, title: `${b}-${b + 1}`, lo: b, hi: b + 1, result: d.high >= b && d.high <= b + 1 ? 'yes' : 'no', px: Array.from({ length: 200 }, (_, k) => [300 + k * 5, 15, 20]) });
    return { date: d.date, markets };
  }) };
  const r = W.trainWeather({ days }, mk, { target: 0.75 });
  assert.ok(r.best && r.passed, JSON.stringify({ best: r.best?.test, top: r.top }));
});

await t('stake grows $2 per $10 profit, capped, never below $10', async () => {
  const { stakeFor, replayWithStake } = await import('../docs/lib/stake.js');
  assert.equal(stakeFor(0), 10); assert.equal(stakeFor(9.99), 10); assert.equal(stakeFor(10), 12); assert.equal(stakeFor(25), 14);
  assert.equal(stakeFor(-40), 10); assert.equal(stakeFor(10000), 50);
  const r = replayWithStake([{ date: '2026-01-01', pnlCents: 1000, won: true }, { date: '2026-01-02', pnlCents: 500, won: true }]);
  assert.equal(r.trades[1].stake, 12); assert.equal(r.totalDollars, 16);
});

await t('weather live: every passed city, lows flipped, stake grows, settles next day', async () => {
  const W = await import('../docs/lib/weather.js');
  const { eventTicker, climateDay } = await import('./weather-live.js');
  assert.equal(eventTicker('KXHIGHCHI', '2026-12-14'), 'KXHIGHCHI-26DEC14');
  const days = [];
  for (let i = 0; i < 300; i++) {
    const date = new Date(Date.UTC(2025, 0, 1) + i * 864e5).toISOString().slice(0, 10);
    const obs = []; for (let m = 51; m < 1440; m += 60) obs.push([m, 40 + 10 * Math.max(0, Math.sin(((m - 360) / 900) * Math.PI))]);
    days.push({ date, high: 50, low: 40, obs });
  }
  const rules = { minProb: 0.8, minEdge: 2, fromHour: 13, maxAsk: 97, maxPerDay: 3 };
  const hiModel = { ...W.buildTable(days), passed: true, rules, cal: { a: 1, b: 0 } };
  const loModel = { ...W.buildTable(W.flipObs(days)), passed: true, rules, cal: { a: 1, b: 0 } };
  const summary = { cities: [{ series: 'KXHIGHCHI', title: 'Chicago high', kind: 'high', cli: 'MDW', offset: 6, passed: true }, { series: 'KXLOWTCHI', title: 'Chicago low', kind: 'low', cli: 'MDW', offset: 6, passed: true }] };
  let now = Date.UTC(2026, 11, 14, 23, 0); // 5pm Chicago standard time
  const date = climateDay(now, 6);
  let settled = false;
  const mk = (p, list) => ({ event: { markets: list.map(([lo, hi, bid, ask]) => ({ ticker: `${p}${lo}`, yes_sub_title: `${lo}° to ${hi}°`, strike_type: 'between', floor_strike: lo, cap_strike: hi, yes_bid_dollars: bid, yes_ask_dollars: ask })) } });
  const fetchImpl = async (url) => {
    const u = String(url);
    const J = (x) => new Response(JSON.stringify(x), { status: 200 });
    if (u.endsWith('summary.json')) return J(summary);
    if (u.endsWith('KXHIGHCHI-model.json')) return J(hiModel);
    if (u.endsWith('KXLOWTCHI-model.json')) return J(loModel);
    if (u.includes('api.weather.gov')) return J({ features: [[360, 4.4], [700, 8.9], [900, 10.0], [1080, 9.4]].map(([m, c]) => ({ properties: { timestamp: new Date(Date.parse(`${date}T06:00:00Z`) + m * 60000).toISOString(), temperature: { value: c } } })) });
    if (u.includes('/events/KXHIGHCHI-')) return J(mk('H', [[48, 49, '0.30', '0.33'], [50, 51, '0.40', '0.45']]));
    if (u.includes('/events/KXLOWTCHI-')) return J(mk('L', [[38, 39, '0.30', '0.33'], [40, 41, '0.40', '0.45']]));
    if (u.includes('/markets/H50') || u.includes('/markets/L40')) return J({ market: { result: settled ? 'yes' : '' } });
    if (u.includes('/markets/')) return J({ market: { result: settled ? 'no' : '' } });
    if (u.includes('/milestones')) return J({ milestones: [] });
    return new Response('{}', { status: 404 });
  };
  const db = new DatabaseSync(':memory:');
  const sql = (q, ...p) => { const st = db.prepare(q); return /^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), []); };
  const core = new RecorderCore({ sql, now: () => now, fetchImpl, api: 'https://x.test/trade-api/v2' });
  await core.tick();
  let v = await core.handle('GET', '/weather', new URLSearchParams());
  assert.equal(v.snaps.KXHIGHCHI.extreme, 50, JSON.stringify(v.snaps.KXHIGHCHI || v.errors));
  assert.ok(Math.abs(v.snaps.KXLOWTCHI.extreme - 40) < 0.2);
  assert.ok(v.trades.some((x) => x.ticker === 'H50' && x.side === 'yes'), JSON.stringify(v.trades.map((x) => x.ticker + x.side)));
  assert.equal(v.stake, 10);
  now += 86400000; settled = true; core.put('wxTick', 0);
  await core.tick();
  v = await core.handle('GET', '/weather', new URLSearchParams());
  const tr = v.trades.find((x) => x.ticker === 'H50' && x.side === 'yes' && x.date === date);
  assert.equal(tr.status, 'closed'); assert.ok(tr.pnlCents > 0);
  assert.ok(v.profitDollars > 0);
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
