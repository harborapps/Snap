// Live NYC weather paper trading for the recorder. Once a minute: read today's
// Kalshi "Highest temperature in NYC" brackets and Central Park's latest
// readings, run the trained model, paper trade any bracket that clears the
// rules, and settle yesterday's trades from Kalshi's results.

import { candidates } from '../docs/lib/weather.js';
import { takerFeeCents } from '../docs/lib/model.js';

export const MODEL_URL = 'https://raw.githubusercontent.com/harborapps/Snap/main/docs/data/weather-nyc-model.json';
const NWS = 'https://api.weather.gov/stations/KNYC/observations';
const SERIES = 'KXHIGHNY';
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export const climateDay = (ms) => new Date(ms - 5 * 3600000).toISOString().slice(0, 10);
export const dayStartMs = (date) => Date.parse(`${date}T05:00:00Z`);
/** 2026-12-14 → KXHIGHNY-26DEC14 */
export const eventTicker = (date) => `${SERIES}-${date.slice(2, 4)}${MON[Number(date.slice(5, 7)) - 1]}${date.slice(8, 10)}`;

function bracketOf(m) {
  if (m.strike_type === 'between') return { lo: m.floor_strike, hi: m.cap_strike };
  if (m.strike_type === 'less') return { lo: null, hi: m.cap_strike - 1 };
  if (m.strike_type === 'greater') return { lo: m.floor_strike + 1, hi: null };
  return null;
}
const cents = (m, k) => { const d = m[`${k}_dollars`]; const v = d !== undefined && d !== null && d !== '' ? Math.round(Number(d) * 100) : m[k]; return v === undefined || v === null ? null : Number(v); };

export const WEATHER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS wx (date TEXT, t INTEGER, ticker TEXT, yb INTEGER, ya INTEGER, p REAL, PRIMARY KEY (date, ticker, t)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS wx_obs (date TEXT, t INTEGER, f REAL, PRIMARY KEY (date, t)) WITHOUT ROWID`,
];

export class WeatherLive {
  constructor(core) { this.core = core; for (const s of WEATHER_SCHEMA) core.sql(s); this.model = null; this.modelAt = 0; }

  async loadModel(now) {
    if (this.model && now - this.modelAt < 6 * 3600000) return this.model;
    const res = await this.core.fetch(MODEL_URL, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`weather model ${res.status}`);
    this.model = await res.json(); this.modelAt = now;
    return this.model;
  }

  async readings(date) {
    const res = await this.core.fetch(`${NWS}?start=${new Date(dayStartMs(date)).toISOString()}&limit=500`, { headers: { accept: 'application/geo+json', 'user-agent': 'Snap weather study (github.com/harborapps/Snap)' } });
    if (!res.ok) throw new Error(`NWS ${res.status}`);
    const j = await res.json();
    const base = dayStartMs(date);
    const obs = [];
    for (const f of j.features || []) {
      const p = f.properties || {};
      const c = p.temperature?.value;
      if (c === null || c === undefined) continue;
      const ms = Date.parse(p.timestamp);
      obs.push([Math.round((ms - base) / 60000), Math.round((c * 9 / 5 + 32) * 10) / 10]);
    }
    return obs.filter((o) => o[0] >= 0 && o[0] < 1440).sort((a, b) => a[0] - b[0]);
  }

  async todaysMarkets(date) {
    const j = await this.core.kalshi(`/events/${eventTicker(date)}?with_nested_markets=true`);
    const ms = j.event?.markets || j.markets || [];
    return ms.map((m) => ({ m, b: bracketOf(m) })).filter((x) => x.b).map(({ m, b }) => {
      let yb = cents(m, 'yes_bid'), ya = cents(m, 'yes_ask');
      if (yb !== null && yb <= 0) yb = null;
      if (ya !== null && ya >= 100) ya = null;
      return { ticker: m.ticker, title: m.yes_sub_title || m.ticker, lo: b.lo, hi: b.hi, status: m.status, yb, ya };
    }).sort((a, b) => (a.lo ?? -999) - (b.lo ?? -999));
  }

  config() { const c = this.core.config(); return c.weather || { enabled: true, paper: true, stakeDollars: 10 }; }

  /** One pass. */
  async tick(now) {
    const wcfg = this.config();
    if (wcfg.enabled === false) return;
    await this.settle(now);
    const date = climateDay(now);
    const t = Math.floor((now - dayStartMs(date)) / 60000);
    const [model, obs, mkts] = await Promise.all([this.loadModel(now), this.readings(date), this.todaysMarkets(date)]);
    for (const o of obs) this.core.sql('INSERT OR IGNORE INTO wx_obs (date, t, f) VALUES (?, ?, ?)', date, o[0], o[1]);
    const rules = model.passed ? model.rules : model.paperRules;
    const day = { date, markets: mkts.map((m) => ({ ...m, px: [[t, m.yb, m.ya]] })) };
    const cs = candidates(model, day, { obs }, t, { calA: model.cal?.a ?? 1, calB: model.cal?.b ?? 0, lag: 0, w: rules.w ?? 1 });
    const pYes = new Map(cs.filter((c) => c.side === 'yes').map((c) => [c.m.ticker, c.p]));
    // store a snapshot every 5 minutes for the chart and later checks
    if (t % 5 === 0 || !this.core.get('wxLast')) {
      for (const m of mkts) this.core.sql('INSERT OR REPLACE INTO wx (date, t, ticker, yb, ya, p) VALUES (?, ?, ?, ?, ?, ?)', date, t, m.ticker, m.yb, m.ya, pYes.has(m.ticker) ? Math.round(pYes.get(m.ticker) * 1000) / 1000 : null);
    }
    const hiSoFar = obs.length ? Math.max(...obs.map((o) => o[1])) : null;
    const signals = cs.filter((c) => c.p >= rules.minProb && c.edge >= rules.minEdge && c.ask <= rules.maxAsk && c.ask >= (rules.minAsk ?? 3) && (!rules.side || rules.side === 'both' || c.side === rules.side) && t >= rules.fromHour * 60)
      .sort((a, b) => b.edge - a.edge);
    // paper trades: one per bracket per day, at most maxPerDay
    const todays = this.core.rows('SELECT json FROM trades WHERE game = ?', `wx-${date}`).map((r) => JSON.parse(r.json));
    const taken = new Set(todays.map((x) => x.ticker));
    let n = todays.length;
    if (wcfg.paper !== false) {
      for (const c of signals) {
        if (n >= rules.maxPerDay || taken.has(c.m.ticker)) continue;
        const count = Math.max(1, Math.floor(((wcfg.stakeDollars || 10) * 100) / c.ask));
        const tr = { id: `wx-${date}-${c.m.ticker}-${c.side}`, kind: 'weather', game: `wx-${date}`, date, ticker: c.m.ticker, title: `NYC high ${c.m.title}`, team: `${c.side === 'yes' ? 'Yes' : 'No'} · ${c.m.title}`, side: c.side, count, entry: c.ask, feeIn: takerFeeCents(c.ask, count), pAtEntry: Math.round(c.p * 1000) / 1000, openedAt: now, closeAt: null, status: 'open', proven: !!model.passed };
        this.core.sql('INSERT OR IGNORE INTO trades (id, game, status, opened_at, json) VALUES (?, ?, ?, ?, ?)', tr.id, tr.game, 'open', now, JSON.stringify(tr));
        taken.add(c.m.ticker); n++;
      }
    }
    this.core.put('wxLast', {
      at: now, date, t, hiSoFar, latest: obs.length ? obs[obs.length - 1] : null, readings: obs.length,
      model: { passed: !!model.passed, built: model.built, rules },
      brackets: mkts.map((m) => ({ ticker: m.ticker, title: m.title, lo: m.lo, hi: m.hi, yb: m.yb, ya: m.ya, p: pYes.get(m.ticker) ?? null })),
      signals: signals.slice(0, 5).map((c) => ({ ticker: c.m.ticker, title: c.m.title, side: c.side, ask: c.ask, p: Math.round(c.p * 1000) / 1000, edge: Math.round(c.edge * 10) / 10 })),
    });
  }

  /** Close open weather trades whose markets have settled. */
  async settle(now) {
    const open = this.core.rows("SELECT json FROM trades WHERE status = 'open' AND game LIKE 'wx-%'").map((r) => JSON.parse(r.json));
    for (const tr of open) {
      if (tr.date >= climateDay(now)) continue;
      let m;
      try { m = (await this.core.kalshi(`/markets/${tr.ticker}`)).market; } catch { continue; }
      if (!m || !['yes', 'no'].includes(m.result)) continue;
      const won = (tr.side === 'yes') === (m.result === 'yes');
      const c = { ...tr, status: 'closed', exit: won ? 100 : 0, feeOut: 0, pnlCents: (won ? 100 - tr.entry : -tr.entry) * tr.count - tr.feeIn, closedAt: now, reason: 'settled' };
      this.core.sql('UPDATE trades SET status = ?, closed_at = ?, pnl = ?, json = ? WHERE id = ?', 'closed', now, c.pnlCents, JSON.stringify(c), c.id);
    }
  }

  view(query) {
    const last = this.core.get('wxLast');
    const date = query?.get?.('date') || last?.date;
    const series = date ? this.core.rows('SELECT t, ticker, yb, ya, p FROM wx WHERE date = ? ORDER BY t', date) : [];
    const obs = date ? this.core.rows('SELECT t, f FROM wx_obs WHERE date = ? ORDER BY t', date) : [];
    const trades = this.core.rows("SELECT json FROM trades WHERE game LIKE 'wx-%' ORDER BY opened_at DESC LIMIT 200").map((r) => JSON.parse(r.json));
    return { now: Date.now(), last, series, obs, trades, errors: (this.core.get('errors', []) || []).filter((e) => /weather|NWS|KXHIGH/i.test(e.msg)).slice(0, 3) };
  }
}
