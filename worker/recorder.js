// The recorder: one Durable Object that wakes every ~2 seconds while a game
// is live, reads Kalshi's prices and live game data, runs the model and the
// paper trader, and stores everything in its own SQLite database.
//
// RecorderCore holds all the logic and takes its database, clock and fetch
// from outside, so the Node tests can drive it without Cloudflare.

import { SPORTS, parseFootball, strengthFromPrice, possessionEdge } from '../docs/lib/model.js';
import { DEFAULT_CONFIG, mergeConfig, step, summarize, REAL_TRADING_AVAILABLE, mathHorizon } from '../docs/lib/engine.js';
import { checkUnlock } from './unlock.js';
import { WeatherLive } from './weather-live.js';

export const KALSHI_API = 'https://api.elections.kalshi.com/trade-api/v2';
export const VERSION = 1;

const LIVE_MS = 2000;      // poll every 2 s while a game is on
const IDLE_MS = 60000;     // check once a minute otherwise
const REFRESH_MS = 60000;  // re-read the game list once a minute
const KEEP_TICK_MS = 15000;// store a tick at least this often even if nothing moved
const PRE_START_MS = 20 * 60000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS games (id TEXT PRIMARY KEY, sport TEXT, title TEXT, start_ts INTEGER, event TEXT,
     tickers TEXT, home_ticker TEXT, S REAL, S_src TEXT, S_n INTEGER DEFAULT 0, status TEXT, home_won INTEGER, state TEXT, market TEXT, ev TEXT, updated INTEGER)`,
  `CREATE TABLE IF NOT EXISTS ticks (game TEXT, ts INTEGER, yb INTEGER, ya INTEGER, hp INTEGER, ap INTEGER, sl INTEGER,
     poss TEXT, ytg INTEGER, down INTEGER, status TEXT, fair REAL, py REAL, pn REAL, PRIMARY KEY (game, ts)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS plays (game TEXT, ts INTEGER, text TEXT, hp INTEGER, ap INTEGER, yb INTEGER, ya INTEGER, PRIMARY KEY (game, ts)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS trades (id TEXT PRIMARY KEY, game TEXT, status TEXT, opened_at INTEGER, closed_at INTEGER, pnl INTEGER, json TEXT)`,
  `CREATE TABLE IF NOT EXISTS raw (game TEXT, ts INTEGER, json TEXT, PRIMARY KEY (game, ts)) WITHOUT ROWID`,
];

const cents = (m, key) => {
  if (!m) return null;
  const d = m[`${key}_dollars`];
  if (d !== undefined && d !== null && d !== '') { const v = Math.round(Number(d) * 100); return Number.isFinite(v) ? v : null; }
  const c = m[key];
  return c === undefined || c === null ? null : Number(c);
};
/** Kalshi shows 0 bid / 100 ask for an empty side: treat as no price. */
export function marketPrices(m) {
  let yesBid = cents(m, 'yes_bid'), yesAsk = cents(m, 'yes_ask');
  if (yesBid !== null && yesBid <= 0) yesBid = null;
  if (yesAsk !== null && yesAsk >= 100) yesAsk = null;
  return { yesBid, yesAsk, last: cents(m, 'last_price'), status: m?.status || null };
}

const dayStart = (now) => { const d = new Date(now - 5 * 3600000); d.setUTCHours(0, 0, 0, 0); return d.getTime() + 5 * 3600000; }; // US Eastern-ish

export class RecorderCore {
  constructor({ sql, now = () => Date.now(), fetchImpl = fetch, api = KALSHI_API }) {
    this.sql = sql; this.now = now; this.fetch = fetchImpl; this.api = api;
    for (const s of SCHEMA) this.sql(s);
    this.last = new Map(); // game → last stored tick / play text, in memory
    this.weather = new WeatherLive(this);
  }

  // ---------- small helpers ----------
  rows(q, ...p) { return this.sql(q, ...p); }
  one(q, ...p) { return this.sql(q, ...p)[0] || null; }
  get(k, dflt = null) { const r = this.one('SELECT v FROM kv WHERE k = ?', k); return r ? JSON.parse(r.v) : dflt; }
  put(k, v) { this.sql('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v)); }
  config() { return mergeConfig(this.get('config', DEFAULT_CONFIG)); }
  note(err) {
    const list = this.get('errors', []);
    list.unshift({ at: this.now(), msg: String(err?.message || err).slice(0, 300) });
    this.put('errors', list.slice(0, 20));
  }

  async kalshi(path) {
    const res = await this.fetch(`${this.api}${path}`, { headers: { accept: 'application/json' } });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    if (!res.ok) throw new Error(`Kalshi ${res.status} on ${path.split('?')[0]}: ${(json?.error?.message || json?.message || text).slice(0, 120)}`);
    return json || {};
  }

  liveBatch(ids) {
    if (!ids.length) return Promise.resolve([]);
    const q = ids.slice(0, 100).map((id) => `milestone_ids=${encodeURIComponent(id)}`).join('&');
    return this.kalshi(`/live_data/batch?${q}`).then((j) => j.live_datas || j.live_data || []);
  }

  // ---------- game list ----------
  async refreshGames() {
    const cfg = this.config();
    const now = this.now();
    const since = new Date(now - 8 * 3600000).toISOString();
    for (const [sport, def] of Object.entries(SPORTS)) {
      if (!cfg.sports[sport]) continue;
      const j = await this.kalshi(`/milestones?limit=200&category=Sports&competition=${encodeURIComponent(def.competition)}&minimum_start_date=${encodeURIComponent(since)}`);
      for (const m of j.milestones || []) {
        if (m.type && !/football/i.test(m.type)) continue;
        const start = Date.parse(m.start_date);
        if (!Number.isFinite(start) || start > now + 36 * 3600000) continue;
        const events = [...(m.primary_event_tickers || []), ...(m.related_event_tickers || [])];
        const event = events.find((e) => String(e).toUpperCase().startsWith(def.series)) || null;
        if (!event) continue;
        const prev = this.one('SELECT id, tickers FROM games WHERE id = ?', m.id);
        if (!prev) {
          this.sql('INSERT INTO games (id, sport, title, start_ts, event, status, updated) VALUES (?, ?, ?, ?, ?, ?, ?)',
            m.id, sport, m.title || event, start, event, 'scheduled', now);
        } else {
          this.sql('UPDATE games SET title = ?, start_ts = ?, event = ? WHERE id = ?', m.title || event, start, event, m.id);
        }
        // read the two team markets once the game is close
        if ((!prev || !prev.tickers) && start < now + 3 * 3600000) {
          const mk = await this.kalshi(`/markets?event_ticker=${encodeURIComponent(event)}&limit=10`);
          const list = (mk.markets || []).map((x) => ({ ticker: x.ticker, team: x.yes_sub_title || x.subtitle || '' }));
          if (list.length) this.sql('UPDATE games SET tickers = ? WHERE id = ?', JSON.stringify(list), m.id);
        }
      }
    }
    this.put('lastRefresh', now);
  }

  /** Which of the game's markets is "home team wins". */
  resolveHome(game, state) {
    if (game.home_ticker) return game.home_ticker;
    const list = game.tickers ? JSON.parse(game.tickers) : [];
    if (!list.length || !state.home) return null;
    const ab = state.home.abbr, names = [state.home.name, state.home.short].filter(Boolean).map((s) => s.toLowerCase());
    const hit = list.find((x) => ab && x.ticker.toUpperCase().endsWith(`-${ab}`))
      || list.find((x) => names.some((n) => x.team.toLowerCase().includes(n) || n.includes(x.team.toLowerCase())));
    if (hit) this.sql('UPDATE games SET home_ticker = ? WHERE id = ?', hit.ticker, game.id);
    return hit ? hit.ticker : null;
  }

  activeGames(now) {
    const cfg = this.config();
    return this.rows('SELECT * FROM games WHERE start_ts <= ? AND start_ts >= ? AND status != ? ORDER BY start_ts', now + PRE_START_MS, now - 7 * 3600000, 'finished')
      .filter((g) => cfg.sports[g.sport]);
  }

  // ---------- the loop ----------
  /** One pass. Returns ms until the next pass. */
  async tick() {
    const now = this.now();
    try {
      if (now - (this.get('lastRefresh', 0) || 0) >= REFRESH_MS) await this.refreshGames();
    } catch (e) { this.note(e); }

    if (now - (this.get('wxTick', 0) || 0) >= 60000) {
      this.put('wxTick', now);
      try { await this.weather.tick(now); } catch (e) { this.note(new Error(`weather: ${e.message}`)); }
    }

    const games = this.activeGames(now);
    if (!games.length) {
      const next = this.one('SELECT MIN(start_ts) AS t FROM games WHERE start_ts > ? AND status != ?', now, 'finished');
      const until = next?.t ? next.t - PRE_START_MS - now : IDLE_MS;
      return Math.max(LIVE_MS, Math.min(IDLE_MS, until));
    }

    let lives = [], markets = [];
    try {
      const tickers = games.flatMap((g) => (g.tickers ? JSON.parse(g.tickers).map((x) => x.ticker) : []));
      [lives, markets] = await Promise.all([
        this.liveBatch(games.map((g) => g.id)),
        tickers.length ? this.kalshi(`/markets?tickers=${tickers.map(encodeURIComponent).join(',')}&limit=200`).then((j) => j.markets || []) : [],
      ]);
    } catch (e) { this.note(e); return LIVE_MS * 2; }

    const liveById = new Map(lives.map((l) => [l.milestone_id, l]));
    const mktByTicker = new Map(markets.map((m) => [m.ticker, m]));
    const cfg = this.config();
    const dayPnl = this.one('SELECT COALESCE(SUM(pnl), 0) AS p FROM trades WHERE status = ? AND closed_at >= ?', 'closed', dayStart(now))?.p || 0;

    for (const g of games) {
      try { this.stepGame(g, liveById.get(g.id), mktByTicker, cfg, now, dayPnl); } catch (e) { this.note(e); }
    }
    this.put('lastTick', now);
    return LIVE_MS;
  }

  stepGame(g, live, mktByTicker, cfg, now, dayPnl) {
    if (!live) return;
    const state = parseFootball(live);
    this.keepRaw(g.id, now, live, state);
    const homeTicker = this.resolveHome(g, state);
    const market = homeTicker ? marketPrices(mktByTicker.get(homeTicker)) : { yesBid: null, yesAsk: null };
    const sigma = cfg.sigma?.[g.sport] || SPORTS[g.sport]?.sigma || 13.45;
    const mid = market.yesBid != null && market.yesAsk != null ? (market.yesBid + market.yesAsk) / 200 : null;

    // the home team's strength: keep reading it from the price until kickoff,
    // or once from the first live price if Snap joined mid-game
    // (joining mid-game: average the first 30 live readings so one odd price can't set it)
    let S = g.S, Ssrc = g.S_src, Sn = g.S_n || 0;
    if (mid !== null && state.status !== 'finished') {
      if (state.status !== 'live' && (state.secondsLeft === null || state.secondsLeft >= 3600)) { S = strengthFromPrice(mid, { sigma }); Ssrc = 'pregame price'; Sn = 0; }
      else if (Ssrc !== 'pregame price' && Sn < 30 && state.secondsLeft != null) {
        const s1 = strengthFromPrice(mid, { lead: state.lead, secondsLeft: state.secondsLeft, edge: possessionEdge(state), sigma });
        S = Sn === 0 || S === null || S === undefined ? s1 : (S * Sn + s1) / (Sn + 1);
        Sn += 1; Ssrc = 'live prices';
      }
    }
    let homeWon = null;
    if (state.status === 'finished') {
      if (state.winner) homeWon = [state.home.name, state.home.abbr, 'home'].map((s) => String(s).toLowerCase()).includes(String(state.winner).toLowerCase()) ? 1 : 0;
      if (homeWon === null && state.lead !== 0) homeWon = state.lead > 0 ? 1 : 0;
    }

    const open = this.rows('SELECT json FROM trades WHERE game = ? AND status = ?', g.id, 'open').map((r) => JSON.parse(r.json));
    const lastOpenAt = this.one('SELECT MAX(opened_at) AS t FROM trades WHERE game = ?', g.id)?.t || 0;
    const r = (S === null || S === undefined)
      ? { ev: null, closed: [], opened: null, signal: null }
      : step({ game: g.id, state: { ...state, homeWon: homeWon === null ? null : !!homeWon }, market, S, sigma, cfg, positions: open, lastOpenAt, dayPnlCents: dayPnl, now });

    for (const c of r.closed) this.sql('UPDATE trades SET status = ?, closed_at = ?, pnl = ?, json = ? WHERE id = ?', 'closed', c.closedAt, c.pnlCents, JSON.stringify(c), c.id);
    if (r.opened) {
      const o = { ...r.opened, title: g.title, team: r.opened.side === 'yes' ? (state.home.short || state.home.name) : (state.away.short || state.away.name) };
      this.sql('INSERT INTO trades (id, game, status, opened_at, json) VALUES (?, ?, ?, ?, ?)', o.id, g.id, 'open', o.openedAt, JSON.stringify(o));
    }

    const ev = r.ev;
    const evSlim = ev && { fair: ev.fair, yes: ev.yes && { p: ev.yes.p, edge: ev.yes.edgeCents, ask: ev.yes.ask }, no: ev.no && { p: ev.no.p, edge: ev.no.edgeCents, ask: ev.no.ask }, signal: r.signal ? r.signal.side : null, horizon: mathHorizon(cfg, state) };
    this.sql('UPDATE games SET S = ?, S_src = ?, S_n = ?, status = ?, home_won = ?, state = ?, market = ?, ev = ?, updated = ? WHERE id = ?',
      S ?? null, Ssrc ?? null, Sn, state.status === 'finished' ? 'finished' : state.status === 'live' ? 'live' : 'scheduled', homeWon,
      JSON.stringify(state), JSON.stringify(market), JSON.stringify(evSlim), now, g.id);

    this.storeTick(g.id, now, state, market, ev);
  }

  storeTick(game, now, state, market, ev) {
    const prev = this.last.get(game) || {};
    const key = [market.yesBid, market.yesAsk, state.home.pts, state.away.pts, state.possession, state.yardsToGoal, state.down, state.status].join('|');
    if (key !== prev.key || now - (prev.ts || 0) >= KEEP_TICK_MS) {
      this.sql('INSERT OR REPLACE INTO ticks (game, ts, yb, ya, hp, ap, sl, poss, ytg, down, status, fair, py, pn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        game, now, market.yesBid, market.yesAsk, state.home.pts, state.away.pts, state.secondsLeft, state.possession, state.yardsToGoal, state.down,
        state.status, ev ? round3(ev.fair) : null, ev?.yes ? round3(ev.yes.p) : null, ev?.no ? round3(ev.no.p) : null);
      prev.key = key; prev.ts = now;
    }
    const playKey = `${state.lastPlay}|${state.home.pts}-${state.away.pts}`;
    if (state.lastPlay && playKey !== prev.play) {
      this.sql('INSERT OR REPLACE INTO plays (game, ts, text, hp, ap, yb, ya) VALUES (?, ?, ?, ?, ?, ?, ?)', game, now, state.lastPlay.slice(0, 300), state.home.pts, state.away.pts, market.yesBid, market.yesAsk);
      prev.play = playKey;
    }
    this.last.set(game, prev);
  }

  /** Keep a sample of raw feed data per game so the parser can be checked against the real thing. */
  keepRaw(game, now, live, state) {
    const prev = this.last.get(game) || {};
    const n = this.one('SELECT COUNT(*) AS n FROM raw WHERE game = ?', game)?.n || 0;
    const changed = state.lastPlay && state.lastPlay !== prev.rawPlay;
    if (n < 12 || (changed && n < 150)) {
      this.sql('INSERT OR REPLACE INTO raw (game, ts, json) VALUES (?, ?, ?)', game, now, JSON.stringify(live).slice(0, 8000));
      prev.rawPlay = state.lastPlay;
      this.last.set(game, prev);
    }
  }

  // ---------- the app's API ----------
  gameRow(g) {
    return {
      id: g.id, sport: g.sport, title: g.title, start: g.start_ts, status: g.status,
      S: g.S, Ssrc: g.S_src, homeWon: g.home_won,
      state: g.state ? JSON.parse(g.state) : null, market: g.market ? JSON.parse(g.market) : null, ev: g.ev ? JSON.parse(g.ev) : null,
      hasMarkets: !!g.tickers, updated: g.updated,
      ticks: this.one('SELECT COUNT(*) AS n FROM ticks WHERE game = ?', g.id)?.n || 0,
      open: this.rows('SELECT json FROM trades WHERE game = ? AND status = ?', g.id, 'open').map((r) => JSON.parse(r.json)),
    };
  }

  async handle(method, path, query, body) {
    const now = this.now();
    if (method === 'GET' && path === '/status') {
      return { version: VERSION, now, lastTick: this.get('lastTick'), lastRefresh: this.get('lastRefresh'), errors: this.get('errors', []).slice(0, 5), config: this.publicConfig(), realTradingAvailable: REAL_TRADING_AVAILABLE };
    }
    if (method === 'GET' && path === '/games') {
      const rows = this.rows('SELECT * FROM games WHERE start_ts >= ? AND start_ts <= ? ORDER BY CASE status WHEN ? THEN 0 WHEN ? THEN 1 ELSE 2 END, start_ts',
        now - 3 * 86400000, now + 36 * 3600000, 'live', 'scheduled');
      return { now, games: rows.map((g) => this.gameRow(g)) };
    }
    let m = path.match(/^\/game\/([^/]+)$/);
    if (method === 'GET' && m) {
      const g = this.one('SELECT * FROM games WHERE id = ?', decodeURIComponent(m[1]));
      if (!g) return { status: 404, json: { error: 'No such game' } };
      const since = Number(query.get('since') || 0);
      const ticks = this.rows('SELECT ts, yb, ya, hp, ap, sl, poss, ytg, down, status, fair, py, pn FROM ticks WHERE game = ? AND ts > ? ORDER BY ts', g.id, since);
      const plays = this.rows('SELECT ts, text, hp, ap, yb, ya FROM plays WHERE game = ? AND ts > ? ORDER BY ts DESC LIMIT 300', g.id, since);
      const trades = this.rows('SELECT json FROM trades WHERE game = ? ORDER BY opened_at DESC LIMIT 200', g.id).map((r) => JSON.parse(r.json));
      return { now, game: this.gameRow(g), sigma: this.config().sigma?.[g.sport] || SPORTS[g.sport]?.sigma, ticks, plays, trades };
    }
    m = path.match(/^\/raw\/([^/]+)$/);
    if (method === 'GET' && m) {
      return { raw: this.rows('SELECT ts, json FROM raw WHERE game = ? ORDER BY ts DESC LIMIT 40', decodeURIComponent(m[1])).map((r) => ({ ts: r.ts, live: JSON.parse(r.json) })) };
    }
    if (method === 'GET' && path === '/trades') {
      const all = this.rows('SELECT json FROM trades ORDER BY opened_at DESC LIMIT 500').map((r) => JSON.parse(r.json));
      const ds = dayStart(now);
      return {
        trades: all.slice(0, 200),
        today: summarize(all.filter((t) => t.status === 'closed' && t.closedAt >= ds)),
        allTime: summarize(all),
        open: all.filter((t) => t.status === 'open').length,
      };
    }
    if (method === 'GET' && path === '/weather') return this.weather.view(query);
    if (method === 'GET' && path === '/config') return this.publicConfig();
    if (method === 'POST' && path === '/config') {
      const cur = this.config();
      let unlocked = !!cur.unlocked;
      if (body && body.unlockPassword !== undefined) {
        if (!(await checkUnlock(body.unlockPassword))) return { status: 403, json: { error: 'Wrong password' } };
        unlocked = true;
      }
      if (body && body.lock === true) unlocked = false;
      const next = mergeConfig({ ...cur, unlocked }, body || {});
      next.unlocked = unlocked;
      if (!unlocked) next.realMoney = false;
      this.put('config', next);
      return this.publicConfig();
    }
    if (method === 'POST' && path === '/refresh') { this.put('lastRefresh', 0); return { ok: true }; }
    if (method === 'POST' && path === '/reset-paper') { this.sql('DELETE FROM trades'); return { ok: true }; }
    return { status: 404, json: { error: 'Not found' } };
  }

  publicConfig() { const c = this.config(); return { ...c, unlocked: !!c.unlocked, realTradingAvailable: REAL_TRADING_AVAILABLE }; }
}

const round3 = (x) => Math.round(x * 1000) / 1000;
