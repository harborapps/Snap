// Collects one city's weather history for training. Raw data goes to a cache
// folder (kept between runs by GitHub Actions), not the repo.
//
//   node scripts/weather-collect.mjs --series KXHIGHCHI --cli MDW --offset 6 [--aliases HIGHCHI] [--since 2024-06-01] [--dir cache/weather]
//
// Writes  <dir>/obs-<CLI>.json        years of readings + official highs/lows for the station
//         <dir>/markets-<SERIES>.json Kalshi brackets with 5-minute prices
// Times are minutes after the climate day starts: local STANDARD midnight = <offset> hours after 00:00 UTC.

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const SERIES = opt('series', 'KXHIGHNY');
const CLI = opt('cli', 'NYC');
const ASOS = opt('asos', CLI);
const OFFSET = Number(opt('offset', 5));
const ALIASES = (opt('aliases', '') || '').split(',').filter(Boolean);
const SINCE = opt('since', '2024-06-01');
const OBS_FROM = Number(opt('obs-from', 2012));
const DIR = opt('dir', path.join(process.cwd(), 'cache', 'weather'));
const IEM = 'https://mesonet.agron.iastate.edu';
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (...a) => console.log(...a);

export async function get(url, { json = true, tries = 6, wait = 150 } = {}) {
  for (let i = 0; i < tries; i++) {
    let res;
    try { res = await fetch(url, { headers: { 'user-agent': 'Snap weather study (github.com/harborapps/Snap)' } }); } catch { await sleep(5000); continue; }
    if (res.status === 429 || res.status >= 500) { await sleep(Math.max(wait, 1000) * 5 * (i + 1)); continue; }
    const text = await res.text();
    await sleep(wait);
    if (!res.ok) throw new Error(`${res.status} ${url.split('?')[0]}: ${text.slice(0, 100)}`);
    return json ? JSON.parse(text) : text;
  }
  throw new Error(`gave up on ${url.split('?')[0]}`);
}

/** UTC ms → climate day (local standard time). */
export const climateDay = (ms, offset = 5) => new Date(ms - offset * 3600000).toISOString().slice(0, 10);
export const dayBase = (date, offset = 5) => Date.parse(`${date}T00:00:00Z`) + offset * 3600000;

const MON = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
export function eventDate(t) { const m = String(t).match(/-(\d{2})([A-Z]{3})(\d{2})$/); return m ? `20${m[1]}-${MON[m[2]]}-${m[3]}` : null; }

/** Which values win this market: { lo, hi } inclusive (null = open end). Same for highs and lows. */
export function bracket(m) {
  const f = m.floor_strike, c = m.cap_strike;
  if (m.strike_type === 'between') return { lo: f, hi: c };
  if (m.strike_type === 'less') return { lo: null, hi: c - 1 };
  if (m.strike_type === 'greater') return { lo: f + 1, hi: null };
  const s = m.yes_sub_title || '';
  let x;
  if ((x = s.match(/(-?\d+)°?\s*to\s*(-?\d+)/))) return { lo: Number(x[1]), hi: Number(x[2]) };
  if ((x = s.match(/(-?\d+)°?\s*or below/))) return { lo: null, hi: Number(x[1]) };
  if ((x = s.match(/(-?\d+)°?\s*or above/))) return { lo: Number(x[1]), hi: null };
  return null;
}

// ---------- readings + official highs/lows ----------
async function loadObs(file) {
  let prev = null; try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const days = new Map((prev?.days || []).map((d) => [d.date, d]));
  const done = new Set(prev?.completeYears || []);
  const thisYear = new Date().getUTCFullYear();
  for (let y = OBS_FROM; y <= thisYear; y++) {
    if (done.has(y)) continue;
    try {
      const cli = await get(`${IEM}/json/cli.py?station=K${CLI}&year=${y}`, { wait: 1500 });
      const off = new Map();
      for (const r of cli.results || []) off.set(r.valid, { high: Number(r.high), low: Number(r.low) });
      const csv = await get(`${IEM}/cgi-bin/request/asos.py?station=${ASOS}&data=tmpf&year1=${y}&month1=1&day1=1&year2=${y + 1}&month2=1&day2=2&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&trace=T&direct=no&report_type=3&report_type=4`, { json: false, wait: 3000 });
      const byDay = new Map();
      for (const line of csv.split('\n').slice(1)) {
        const [, valid, t] = line.split(',');
        if (!valid || t === undefined || t === 'M' || t === '') continue;
        const ms = Date.parse(`${valid.replace(' ', 'T')}:00Z`);
        if (!Number.isFinite(ms)) continue;
        const day = climateDay(ms, OFFSET);
        if (!day.startsWith(String(y))) continue;
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push([Math.round((ms - dayBase(day, OFFSET)) / 60000), Math.round(Number(t) * 10) / 10]);
      }
      for (const [date, obs] of byDay) {
        const o = off.get(date);
        if (!o || obs.length < 12) continue;
        obs.sort((a, b) => a[0] - b[0]);
        days.set(date, { date, high: Number.isFinite(o.high) ? o.high : null, low: Number.isFinite(o.low) ? o.low : null, obs });
      }
      if (y < thisYear) done.add(y);
      log(`  readings ${y}: ${byDay.size} days`);
    } catch (e) { console.error(`  readings ${y}:`, e.message); }
  }
  return { station: CLI, offset: OFFSET, completeYears: [...done].sort(), days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

// ---------- Kalshi ----------
async function kalshiEvents() {
  const out = [];
  for (const status of ['settled', 'closed']) {
    let cursor = '';
    for (let page = 0; page < 40; page++) {
      const j = await get(`${KALSHI}/events?series_ticker=${SERIES}&status=${status}&limit=200&with_nested_markets=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      out.push(...(j.events || []).map((e) => ({ ...e, series: SERIES, live: true })));
      cursor = j.cursor;
      if (!cursor || !(j.events || []).length) break;
    }
  }
  for (const series of [SERIES, ...ALIASES]) {
    let cursor = '';
    const byEvent = new Map();
    for (let page = 0; page < 60; page++) {
      let j;
      try { j = await get(`${KALSHI}/historical/markets?series_ticker=${series}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`); } catch (e) { console.error('  archive', series, e.message); break; }
      for (const m of j.markets || []) {
        if (!byEvent.has(m.event_ticker)) byEvent.set(m.event_ticker, { event_ticker: m.event_ticker, series, markets: [] });
        byEvent.get(m.event_ticker).markets.push(m);
      }
      cursor = j.cursor;
      if (!cursor || !(j.markets || []).length) break;
    }
    out.push(...byEvent.values());
  }
  const best = new Map();
  for (const e of out) { const cur = best.get(e.event_ticker); if (!cur || (e.markets || []).length > (cur.markets || []).length) best.set(e.event_ticker, e); }
  return [...best.values()];
}

async function loadMarkets(file) {
  let prev = null; try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const hasQuotes = (d) => d.markets.some((x) => x.px.some((p) => p[1] !== null || p[2] !== null));
  const have = new Map((prev?.days || []).filter(hasQuotes).map((d) => [d.date, d]));
  const events = await kalshiEvents();
  log(`  ${events.length} events`);
  let added = 0;
  for (const e of events) {
    const date = eventDate(e.event_ticker);
    if (!date || date < SINCE || have.has(date)) continue;
    const base = dayBase(date, OFFSET);
    const start = base - 6 * 3600000, end = base + 86400000;
    const markets = [];
    for (const m of e.markets || []) {
      const b = bracket(m);
      if (!b || !['yes', 'no'].includes(m.result)) continue;
      const q = `?start_ts=${Math.floor(start / 1000)}&end_ts=${Math.floor(end / 1000)}&period_interval=1`;
      let j = e.live ? await get(`${KALSHI}/series/${e.series}/markets/${m.ticker}/candlesticks${q}`).catch(() => ({})) : {};
      if (!(j.candlesticks || []).length) j = await get(`${KALSHI}/historical/markets/${m.ticker}/candlesticks${q}`).catch(() => ({}));
      const c = (x) => (x === undefined || x === null || x === '' ? null : Math.round(Number(x) * 100));
      const px = [];
      let lastSlot = null;
      for (const k of j.candlesticks || []) {
        const slot = Math.floor((k.end_period_ts * 1000 - base) / 300000);
        let yb = c(k.yes_bid?.close_dollars ?? k.yes_bid?.close), ya = c(k.yes_ask?.close_dollars ?? k.yes_ask?.close);
        if (yb !== null && yb <= 0) yb = null;
        if (ya !== null && ya >= 100) ya = null;
        if (slot === lastSlot) px[px.length - 1] = [slot * 5, yb, ya]; else px.push([slot * 5, yb, ya]);
        lastSlot = slot;
      }
      for (let i = px.length - 1; i > 0; i--) if (px[i][1] === px[i - 1][1] && px[i][2] === px[i - 1][2]) px.splice(i, 1);
      markets.push({ ticker: m.ticker, title: m.yes_sub_title, lo: b.lo, hi: b.hi, result: m.result, px });
    }
    if (markets.length) { have.set(date, { date, event: e.event_ticker, markets }); added++; }
  }
  log(`  added ${added} market days`);
  return { series: SERIES, days: [...have.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const obsFile = path.join(DIR, `obs-${CLI}.json`), mkFile = path.join(DIR, `markets-${SERIES}.json`);
  log(`${SERIES} (${CLI}, UTC-${OFFSET})`);
  const mk = await loadMarkets(mkFile);
  fs.writeFileSync(mkFile, JSON.stringify(mk));
  const obs = await loadObs(obsFile);
  fs.writeFileSync(obsFile, JSON.stringify(obs));
  log(`  ${mk.days.length} market days, ${obs.days.length} reading days`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
