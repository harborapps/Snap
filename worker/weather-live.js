// Live weather paper trading for the recorder, every city that passed training.
// Each minute it checks a few cities in turn: today's Kalshi brackets, the
// station's latest readings, the trained model, then paper trades whatever
// clears that city's rules. Yesterday's trades settle from Kalshi's results.
// The stake grows with profit (docs/lib/stake.js).

import { candidates, flipMarket } from '../docs/lib/weather.js';
import { takerFeeCents } from '../docs/lib/model.js';
import { stakeFor, STAKE_DEFAULTS } from '../docs/lib/stake.js';

export const DATA_URL = 'https://raw.githubusercontent.com/harborapps/Snap/main/docs/data/weather/';
const NWS = 'https://api.weather.gov/stations';
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const CITIES_PER_TICK = 5;

export const climateDay = (ms, offset = 5) => new Date(ms - offset * 3600000).toISOString().slice(0, 10);
export const dayStartMs = (date, offset = 5) => Date.parse(`${date}T00:00:00Z`) + offset * 3600000;
/** ('KXHIGHCHI', '2026-12-14') → KXHIGHCHI-26DEC14 */
export const eventTicker = (series, date) => `${series}-${date.slice(2, 4)}${MON[Number(date.slice(5, 7)) - 1]}${date.slice(8, 10)}`;

function bracketOf(m) {
  if (m.strike_type === 'between') return { lo: m.floor_strike, hi: m.cap_strike };
  if (m.strike_type === 'less') return { lo: null, hi: m.cap_strike - 1 };
  if (m.strike_type === 'greater') return { lo: m.floor_strike + 1, hi: null };
  return null;
}
const cents = (m, k) => { const d = m[`${k}_dollars`]; const v = d !== undefined && d !== null && d !== '' ? Math.round(Number(d) * 100) : m[k]; return v === undefined || v === null ? null : Number(v); };

export const WEATHER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS wx2 (series TEXT, date TEXT, t INTEGER, ticker TEXT, yb INTEGER, ya INTEGER, p REAL, PRIMARY KEY (series, date, ticker, t)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS wx_obs2 (station TEXT, date TEXT, t INTEGER, f REAL, PRIMARY KEY (station, date, t)) WITHOUT ROWID`,
];

export class WeatherLive {
  constructor(core) { this.core = core; for (const s of WEATHER_SCHEMA) core.sql(s); this.cache = new Map(); }

  async json(url, maxAgeMs, now) {
    const hit = this.cache.get(url);
    if (hit && now - hit.at < maxAgeMs) return hit.data;
    const res = await this.core.fetch(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`weather data ${res.status} ${url.split('/').pop()}`);
    const data = await res.json();
    this.cache.set(url, { at: now, data });
    return data;
  }

  config() { const c = this.core.config(); return { enabled: true, paper: true, ...(c.weather || {}), stake: { ...STAKE_DEFAULTS, ...(c.weather?.stake || {}) } }; }

  /** Weather profit so far (closed paper trades), in dollars. */
  profit() { return (this.core.one("SELECT COALESCE(SUM(pnl), 0) AS p FROM trades WHERE status = 'closed' AND game LIKE 'wx-%'")?.p || 0) / 100; }

  async readings(cli, date, offset) {
    const res = await this.core.fetch(`${NWS}/K${cli}/observations?start=${new Date(dayStartMs(date, offset)).toISOString()}&limit=500`, { headers: { accept: 'application/geo+json', 'user-agent': 'Snap weather study (github.com/harborapps/Snap)' } });
    if (!res.ok) throw new Error(`NWS ${cli} ${res.status}`);
    const j = await res.json();
    const base = dayStartMs(date, offset);
    const obs = [];
    for (const f of j.features || []) {
      const p = f.properties || {};
      const c = p.temperature?.value;
      if (c === null || c === undefined) continue;
      obs.push([Math.round((Date.parse(p.timestamp) - base) / 60000), Math.round((c * 9 / 5 + 32) * 10) / 10]);
    }
    return obs.filter((o) => o[0] >= 0 && o[0] < 1440).sort((a, b) => a[0] - b[0]);
  }

  async brackets(series, date) {
    const j = await this.core.kalshi(`/events/${eventTicker(series, date)}?with_nested_markets=true`);
    const ms = j.event?.markets || j.markets || [];
    return ms.map((m) => ({ m, b: bracketOf(m) })).filter((x) => x.b).map(({ m, b }) => {
      let yb = cents(m, 'yes_bid'), ya = cents(m, 'yes_ask');
      if (yb !== null && yb <= 0) yb = null;
      if (ya !== null && ya >= 100) ya = null;
      return { ticker: m.ticker, title: m.yes_sub_title || m.ticker, lo: b.lo, hi: b.hi, yb, ya };
    }).sort((a, b) => (a.lo ?? -999) - (b.lo ?? -999));
  }

  /** One pass: settle, then check the next few cities. */
  async tick(now) {
    const wcfg = this.config();
    if (wcfg.enabled === false) return;
    await this.settle(now);
    const summary = await this.json(`${DATA_URL}summary.json`, 3 * 3600000, now);
    const cities = (summary.cities || []).filter((c) => c.passed);
    this.core.put('wxCities', cities.map((c) => c.series));
    if (!cities.length) return;
    const i = this.core.get('wxNext', 0) || 0;
    const errs = [];
    for (let k = 0; k < Math.min(CITIES_PER_TICK, cities.length); k++) {
      const c = cities[(i + k) % cities.length];
      try { await this.city(c, now, wcfg); } catch (e) { errs.push(`${c.series}: ${e.message}`); }
    }
    this.core.put('wxNext', (i + CITIES_PER_TICK) % cities.length);
    if (errs.length) throw new Error(errs.join('; ').slice(0, 280));
  }

  async city(c, now, wcfg) {
    const offset = c.offset ?? 5;
    const date = climateDay(now, offset);
    const t = Math.floor((now - dayStartMs(date, offset)) / 60000);
    const [model, obsRaw, mkts] = await Promise.all([this.json(`${DATA_URL}${c.series}-model.json`, 6 * 3600000, now), this.readings(c.cli, date, offset), this.brackets(c.series, date)]);
    for (const o of obsRaw) this.core.sql('INSERT OR IGNORE INTO wx_obs2 (station, date, t, f) VALUES (?, ?, ?, ?)', c.cli, date, o[0], o[1]);
    const low = c.kind === 'low';
    const rules = model.rules || model.paperRules;
    if (!rules) return;
    // lows: flip temperatures and brackets so the same model works
    const obs = low ? obsRaw.map(([m, f]) => [m, -f]) : obsRaw;
    const day = { date, markets: mkts.map((m) => ({ ...(low ? flipMarket(m) : m), ticker: m.ticker, title: m.title, px: [[t, m.yb, m.ya]] })) };
    const cs = candidates(model, day, { obs }, t, { calA: model.cal?.a ?? 1, calB: model.cal?.b ?? 0, lag: 0, w: rules.w ?? 1 });
    const pYes = new Map(cs.filter((x) => x.side === 'yes').map((x) => [x.m.ticker, x.p]));
    if (t % 5 === 0) for (const m of mkts) this.core.sql('INSERT OR REPLACE INTO wx2 (series, date, t, ticker, yb, ya, p) VALUES (?, ?, ?, ?, ?, ?, ?)', c.series, date, t, m.ticker, m.yb, m.ya, pYes.has(m.ticker) ? Math.round(pYes.get(m.ticker) * 1000) / 1000 : null);
    const signals = cs.filter((x) => x.p >= rules.minProb && x.edge >= rules.minEdge && x.ask <= rules.maxAsk && x.ask >= (rules.minAsk ?? 3) && (!rules.side || rules.side === 'both' || x.side === rules.side) && t >= rules.fromHour * 60).sort((a, b) => b.edge - a.edge);
    const game = `wx-${c.series}-${date}`;
    const todays = this.core.rows('SELECT json FROM trades WHERE game = ?', game).map((r) => JSON.parse(r.json));
    const taken = new Set(todays.map((x) => x.ticker));
    let n = todays.length;
    const stake = stakeFor(this.profit(), wcfg.stake);
    if (wcfg.paper !== false) {
      for (const s of signals) {
        if (n >= rules.maxPerDay || taken.has(s.m.ticker)) continue;
        const count = Math.max(1, Math.floor((stake * 100) / s.ask));
        const tr = { id: `${game}-${s.m.ticker}-${s.side}`, kind: 'weather', series: c.series, game, date, ticker: s.m.ticker, title: `${c.title}: ${s.m.title}`, team: `${s.side === 'yes' ? 'Yes' : 'No'} · ${s.m.title}`, side: s.side, count, stake, entry: s.ask, feeIn: takerFeeCents(s.ask, count), pAtEntry: Math.round(s.p * 1000) / 1000, openedAt: now, closeAt: null, status: 'open' };
        this.core.sql('INSERT OR IGNORE INTO trades (id, game, status, opened_at, json) VALUES (?, ?, ?, ?, ?)', tr.id, tr.game, 'open', now, JSON.stringify(tr));
        taken.add(s.m.ticker); n++;
      }
    }
    const temps = obsRaw.map((o) => o[1]);
    const snaps = this.core.get('wxSnaps', {}) || {};
    snaps[c.series] = {
      at: now, series: c.series, title: c.title, kind: c.kind, cli: c.cli, date, t,
      extreme: temps.length ? (low ? Math.min(...temps) : Math.max(...temps)) : null, latest: obsRaw.at(-1) || null, readings: obsRaw.length, rules,
      brackets: mkts.map((m) => ({ ticker: m.ticker, title: m.title, yb: m.yb, ya: m.ya, p: pYes.get(m.ticker) ?? null })),
      signals: signals.slice(0, 4).map((s) => ({ ticker: s.m.ticker, title: s.m.title, side: s.side, ask: s.ask, p: Math.round(s.p * 1000) / 1000 })),
    };
    this.core.put('wxSnaps', snaps);
  }

  /** Close open weather trades whose markets have settled. */
  async settle(now) {
    const open = this.core.rows("SELECT json FROM trades WHERE status = 'open' AND game LIKE 'wx-%'").map((r) => JSON.parse(r.json));
    let checked = 0;
    for (const tr of open) {
      if (now - tr.openedAt < 6 * 3600000 || checked >= 8) continue;
      checked++;
      let m;
      try { m = (await this.core.kalshi(`/markets/${tr.ticker}`)).market; } catch { continue; }
      if (!m || !['yes', 'no'].includes(m.result)) continue;
      const won = (tr.side === 'yes') === (m.result === 'yes');
      const c = { ...tr, status: 'closed', exit: won ? 100 : 0, feeOut: 0, pnlCents: (won ? 100 - tr.entry : -tr.entry) * tr.count - tr.feeIn, closedAt: now, reason: 'settled' };
      this.core.sql('UPDATE trades SET status = ?, closed_at = ?, pnl = ?, json = ? WHERE id = ?', 'closed', now, c.pnlCents, JSON.stringify(c), c.id);
    }
  }

  view() {
    const trades = this.core.rows("SELECT json FROM trades WHERE game LIKE 'wx-%' ORDER BY opened_at DESC LIMIT 300").map((r) => JSON.parse(r.json));
    const profit = this.profit();
    return {
      now: Date.now(), snaps: this.core.get('wxSnaps', {}), cities: this.core.get('wxCities', []), trades,
      profitDollars: Math.round(profit * 100) / 100, stake: stakeFor(profit, this.config().stake), stakeRules: this.config().stake,
      errors: (this.core.get('errors', []) || []).filter((e) => /weather/i.test(e.msg)).slice(0, 3),
    };
  }
}
