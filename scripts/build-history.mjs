// Builds docs/data/history-<season>.json: every NFL game of the season with
// Kalshi's minute-by-minute prices lined up against the play-by-play, so the
// app can calibrate and tune the model on hundreds of real games.
//
//   node scripts/build-history.mjs [--season 2026] [--fake-kalshi] [--pbp file.csv.gz]
//
// Sources:
//   play-by-play  nflverse (free, open): github.com/nflverse/nflverse-data
//   prices        Kalshi public API: settled KXNFLGAME events + 1-minute candlesticks
// Runs weekly in GitHub Actions (.github/workflows/history.yml).

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { strengthFromPrice } from '../docs/lib/model.js';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const SEASON = Number(opt('season', new Date().getUTCMonth() >= 7 ? new Date().getUTCFullYear() : new Date().getUTCFullYear() - 1));
const FAKE = args.includes('--fake-kalshi');
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const SERIES = 'KXNFLGAME';
const OUT = opt('out') || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'data', `history-${SEASON}.json`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (...a) => console.log(...a);

// ---------- CSV ----------
function parseCsv(text) {
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const head = rows.shift();
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

async function loadPbp() {
  let buf;
  const file = opt('pbp');
  if (file) buf = fs.readFileSync(file);
  else {
    const url = `https://github.com/nflverse/nflverse-data/releases/download/pbp/play_by_play_${SEASON}.csv.gz`;
    log('downloading', url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`nflverse ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
  }
  const rows = parseCsv(zlib.gunzipSync(buf).toString('utf8'));
  const games = new Map();
  for (const r of rows) {
    if (!r.game_id) continue;
    if (!games.has(r.game_id)) games.set(r.game_id, { id: r.game_id, week: Number(r.week), type: r.season_type, date: r.game_date, home: r.home_team, away: r.away_team, result: Number(r.result), spread: Number(r.spread_line), plays: [] });
    const t = Date.parse(r.time_of_day);
    if (!Number.isFinite(t)) continue;
    const n = (v) => (v === '' || v === 'NA' || v === undefined ? null : Number(v));
    games.get(r.game_id).plays.push({
      t, sl: n(r.game_seconds_remaining), hp: n(r.total_home_score) ?? 0, ap: n(r.total_away_score) ?? 0,
      pos: r.posteam === r.home_team ? 1 : r.posteam === r.away_team ? -1 : 0,
      ytg: n(r.yardline_100), down: n(r.down), wp: n(r.vegas_home_wp),
    });
  }
  for (const g of games.values()) g.plays.sort((a, b) => a.t - b.t);
  return [...games.values()].filter((g) => g.plays.length > 50);
}

// ---------- Kalshi ----------
async function kalshi(p, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${KALSHI}${p}`, { headers: { accept: 'application/json' } });
    if (res.status === 429) { await sleep(1500 * (i + 1)); continue; }
    const text = await res.text();
    if (!res.ok) { if (i === tries - 1) throw new Error(`Kalshi ${res.status} ${p.split('?')[0]}: ${text.slice(0, 120)}`); await sleep(500); continue; }
    await sleep(80);
    return JSON.parse(text);
  }
  return {};
}

async function kalshiEvents() {
  const out = [];
  for (const base of ['/events', '/historical/events']) {
    for (const status of base === '/events' ? ['settled', 'closed', 'open'] : ['']) {
      let cursor = '';
      for (let page = 0; page < 30; page++) {
        const q = `?series_ticker=${SERIES}&limit=200&with_nested_markets=true${status ? `&status=${status}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        let j;
        try { j = await kalshi(`${base}${q}`); } catch (e) { log('  ', e.message); break; }
        out.push(...(j.events || []));
        cursor = j.cursor;
        if (!cursor || !(j.events || []).length) break;
      }
    }
  }
  const seen = new Set();
  return out.filter((e) => !seen.has(e.event_ticker) && seen.add(e.event_ticker));
}

const MON = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
// Kalshi codes that differ from nflverse's
const ALIAS = { LAR: 'LA', JAC: 'JAX', WSH: 'WAS', LVR: 'LV', GNB: 'GB', KAN: 'KC', NWE: 'NE', NOR: 'NO', SFO: 'SF', TAM: 'TB', ARZ: 'ARI' };
const norm = (c) => ALIAS[String(c).toUpperCase()] || String(c).toUpperCase();

/** KXNFLGAME-26SEP13ARILAC → { date: '2026-09-13', teams: 'ARILAC' } */
export function parseEventTicker(t) {
  const m = String(t).match(/-(\d{2})([A-Z]{3})(\d{2})([A-Z]+)$/);
  return m ? { date: `20${m[1]}-${MON[m[2]]}-${m[3]}`, teams: m[4] } : null;
}

export function matchEvents(games, events) {
  const byDate = new Map();
  for (const g of games) { if (!byDate.has(g.date)) byDate.set(g.date, []); byDate.get(g.date).push(g); }
  const pairs = [];
  for (const e of events) {
    const p = parseEventTicker(e.event_ticker);
    if (!p) continue;
    const markets = (e.markets || []).map((m) => ({ ticker: m.ticker, code: norm(m.ticker.split('-').pop()), title: m.yes_sub_title || '' }));
    // allow a day either side (late games and time zones)
    const d0 = new Date(`${p.date}T12:00:00Z`).getTime();
    const cands = [-1, 0, 1].flatMap((k) => byDate.get(new Date(d0 + k * 864e5).toISOString().slice(0, 10)) || []);
    const g = cands.find((x) => markets.some((m) => m.code === x.home) && markets.some((m) => m.code === x.away))
      || cands.find((x) => p.teams.includes(x.home) || p.teams.includes(x.away));
    const home = g && markets.find((m) => m.code === g.home);
    if (g && home) pairs.push({ game: g, event: e.event_ticker, ticker: home.ticker });
  }
  return pairs;
}

async function candles(ticker, startMs, endMs) {
  const q = `?start_ts=${Math.floor(startMs / 1000)}&end_ts=${Math.ceil(endMs / 1000)}&period_interval=1`;
  let j = await kalshi(`/series/${SERIES}/markets/${ticker}/candlesticks${q}`).catch(() => ({}));
  if (!(j.candlesticks || []).length) j = await kalshi(`/historical/markets/${ticker}/candlesticks${q}`).catch(() => ({}));
  const d = (x) => (x === null || x === undefined || x === '' ? null : Math.round(Number(x) * 100));
  return (j.candlesticks || []).map((c) => ({ ts: c.end_period_ts * 1000, yb: d(c.yes_bid?.close_dollars ?? c.yes_bid?.close), ya: d(c.yes_ask?.close_dollars ?? c.yes_ask?.close) }))
    .map((c) => ({ ...c, yb: c.yb > 0 ? c.yb : null, ya: c.ya < 100 ? c.ya : null }));
}

/** Test mode: a market that tracks nflverse's win chance with a lag and noise. */
function fakeCandles(g, startMs, endMs) {
  let seed = [...g.id].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 2147483647 || 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const out = []; let px = null; let k = 0;
  for (let t = startMs; t <= endMs; t += 60000) {
    while (k < g.plays.length - 1 && g.plays[k + 1].t <= t) k++;
    const p = g.plays[k];
    const target = t < g.plays[0].t ? (g.plays[0].wp ?? 0.5) * 100 : (p.wp ?? 0.5) * 100;
    px = px === null ? target : px + (target - px) * Number(process.env.FAKE_LAG || 0.55) + (rnd() - 0.5) * 3;
    const mid = Math.max(2, Math.min(98, px));
    out.push({ ts: t, yb: Math.round(mid - 1), ya: Math.round(mid + 1) });
  }
  return out;
}

// ---------- line up prices and plays ----------
export function buildGame(g, cs) {
  const kickoff = g.plays[0].t, end = g.plays[g.plays.length - 1].t;
  const pre = cs.filter((c) => c.ts <= kickoff && c.yb != null && c.ya != null).slice(-5);
  if (!pre.length) return null;
  const mid = pre.reduce((a, c) => a + (c.yb + c.ya) / 2, 0) / pre.length / 100;
  const S = strengthFromPrice(mid, { sigma: 13.45 });
  const ticks = [];
  let k = -1;
  for (const c of cs) {
    if (c.ts < kickoff || c.ts > end + 60000 || c.yb == null || c.ya == null) continue;
    while (k < g.plays.length - 1 && g.plays[k + 1].t <= c.ts) k++;
    if (k < 0) continue;
    const p = g.plays[k];
    // clock runs between plays: take the time since the play off, but not past the next play's clock
    const next = g.plays[k + 1];
    let sl = p.sl;
    if (sl !== null && next && next.sl !== null) sl = Math.max(next.sl, sl - Math.round((c.ts - p.t) / 1000 / 2.5));
    ticks.push([c.ts, c.yb, c.ya, p.hp, p.ap, sl, p.pos, p.ytg, p.down]);
  }
  if (ticks.length < 30) return null;
  const last = g.plays[g.plays.length - 1];
  const homeWon = g.result > 0 ? 1 : g.result < 0 ? 0 : (last.hp > last.ap ? 1 : last.hp < last.ap ? 0 : null);
  return { id: g.id, week: g.week, type: g.type, home: g.home, away: g.away, kickoff, S: Math.round(S * 100) / 100, homeWon, ticks };
}

async function main() {
  const games = (await loadPbp()).filter((g) => g.plays[g.plays.length - 1].t < Date.now() - 3600000);
  log(`${games.length} finished games in nflverse ${SEASON}`);
  let pairs;
  if (FAKE) pairs = games.map((g) => ({ game: g, ticker: 'FAKE', event: 'FAKE' }));
  else {
    const events = await kalshiEvents();
    log(`${events.length} Kalshi ${SERIES} events`);
    pairs = matchEvents(games, events);
    log(`${pairs.length} matched`);
  }
  // keep games already built (Kalshi data doesn't change after settlement)
  let prev = { games: [] };
  try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch {}
  const have = new Map(prev.games.filter((x) => !FAKE && !prev.fake).map((x) => [x.id, x]));
  const out = [];
  for (const { game: g, ticker } of pairs) {
    if (have.has(g.id)) { out.push(have.get(g.id)); continue; }
    const start = g.plays[0].t - 45 * 60000, end = g.plays[g.plays.length - 1].t + 10 * 60000;
    const cs = FAKE ? fakeCandles(g, start, end) : await candles(ticker, start, end);
    const built = buildGame(g, cs);
    if (built) { built.ticker = ticker; out.push(built); }
    log(`  ${g.id}: ${built ? `${built.ticks.length} min` : 'no prices'}`);
  }
  out.sort((a, b) => a.kickoff - b.kickoff);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const doc = { season: SEASON, built: Date.now(), fake: FAKE || undefined, source: 'nflverse play-by-play + Kalshi 1-minute candles', tickFields: ['ts', 'yesBid', 'yesAsk', 'homePts', 'awayPts', 'secondsLeft', 'possession(1 home,-1 away)', 'yardsToGoal', 'down'], games: out };
  fs.writeFileSync(OUT, JSON.stringify(doc));
  fs.writeFileSync(path.join(path.dirname(OUT), 'index.json'), JSON.stringify({ seasons: fs.readdirSync(path.dirname(OUT)).filter((f) => /^history-\d+\.json$/.test(f)).map((f) => Number(f.match(/\d+/)[0])).sort() }));
  log(`wrote ${OUT}: ${out.length} games, ${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB`);
  if (!FAKE && pairs.length && !out.length) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
