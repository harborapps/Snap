// Builds the NYC weather data for Snap's weather mode:
//   docs/data/weather-nyc-obs.json      years of Central Park readings + official daily highs (for the model)
//   docs/data/weather-nyc-markets.json  Kalshi "Highest temperature in NYC" markets with 5-minute prices (for testing)
//
//   node scripts/build-weather.mjs [--from 2012]
//
// Sources (all free, public):
//   Official daily high   NWS Daily Climate Report for Central Park, via Iowa Environmental Mesonet (IEM) /json/cli.py
//   Readings through day  Central Park ASOS (NYC) observations, via IEM /cgi-bin/request/asos.py
//   Prices                Kalshi public API, series KXHIGHNY: settled events + 1-minute candlesticks
// The NWS climate day is midnight to midnight local STANDARD time, i.e. 05:00 to 05:00 UTC all year.

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const FROM = Number(opt('from', 2012));
const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'data');
const IEM = 'https://mesonet.agron.iastate.edu';
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const SERIES = 'KXHIGHNY';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (...a) => console.log(...a);

async function get(url, { json = true, tries = 6, wait = 1200 } = {}) {
  for (let i = 0; i < tries; i++) {
    let res;
    try { res = await fetch(url, { headers: { 'user-agent': 'Snap weather study (github.com/harborapps/Snap)' } }); } catch (e) { await sleep(5000); continue; }
    if (res.status === 429 || res.status >= 500) { await sleep(wait * 10 * (i + 1)); continue; }
    const text = await res.text();
    await sleep(wait);
    if (!res.ok) throw new Error(`${res.status} ${url.split('?')[0]}: ${text.slice(0, 100)}`);
    return json ? JSON.parse(text) : text;
  }
  throw new Error(`gave up on ${url.split('?')[0]}`);
}

/** UTC ms → NWS climate day (YYYY-MM-DD, local standard time). */
export const climateDay = (ms) => new Date(ms - 5 * 3600000).toISOString().slice(0, 10);

// ---------- readings + official highs ----------
async function loadObs(prev) {
  const thisYear = new Date().getUTCFullYear();
  const days = new Map((prev?.days || []).map((d) => [d.date, d]));
  const doneYears = new Set(prev?.completeYears || []);
  for (let y = FROM; y <= thisYear; y++) {
    if (doneYears.has(y)) continue;
    log('year', y);
    try {
    const cli = await get(`${IEM}/json/cli.py?station=KNYC&year=${y}`);
    const highs = new Map();
    for (const r of cli.results || []) if (Number.isFinite(Number(r.high))) highs.set(r.valid, Number(r.high));
    const csv = await get(`${IEM}/cgi-bin/request/asos.py?station=NYC&data=tmpf&year1=${y}&month1=1&day1=1&year2=${y + 1}&month2=1&day2=2&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&trace=T&direct=no&report_type=3&report_type=4`, { json: false, wait: 4000 });
    const byDay = new Map();
    for (const line of csv.split('\n').slice(1)) {
      const [, valid, t] = line.split(',');
      if (!valid || t === undefined || t === 'M' || t === '') continue;
      const ms = Date.parse(`${valid.replace(' ', 'T')}:00Z`);
      if (!Number.isFinite(ms)) continue;
      const day = climateDay(ms);
      if (!day.startsWith(String(y))) continue;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push([Math.round((ms - Date.parse(`${day}T05:00:00Z`)) / 60000), Math.round(Number(t) * 10) / 10]);
    }
    for (const [date, obs] of byDay) {
      if (!highs.has(date) || obs.length < 12) continue;
      obs.sort((a, b) => a[0] - b[0]);
      days.set(date, { date, high: highs.get(date), obs }); // obs: [minutes after 05:00Z, °F]
    }
    if (y < thisYear) doneYears.add(y);
    } catch (e) { console.error(`  year ${y}:`, e.message); }
  }
  return { station: 'Central Park (NYC/KNYC)', note: 'obs = [minutes after the climate day starts (05:00 UTC), temperature °F]; high = NWS Daily Climate Report maximum', completeYears: [...doneYears].sort(), days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

// ---------- Kalshi markets ----------
async function kalshiEvents() {
  const out = [];
  for (const status of ['settled', 'closed']) {
    let cursor = '';
    for (let page = 0; page < 40; page++) {
      log(`  /events ${status} page ${page}`);
      const j = await get(`${KALSHI}/events?series_ticker=${SERIES}&status=${status}&limit=200&with_nested_markets=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { wait: 150 });
      out.push(...(j.events || []));
      cursor = j.cursor;
      if (!cursor || !(j.events || []).length) break;
    }
  }
  // older markets live in Kalshi's historical archive (also the older HIGHNY series)
  for (const series of [SERIES, 'HIGHNY']) {
    let cursor = '';
    const byEvent = new Map();
    for (let page = 0; page < 60; page++) {
      let j;
      try { j = await get(`${KALSHI}/historical/markets?series_ticker=${series}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { wait: 150 }); } catch (e) { console.error('  historical', series, e.message); break; }
      for (const m of j.markets || []) {
        if (!byEvent.has(m.event_ticker)) byEvent.set(m.event_ticker, { event_ticker: m.event_ticker, series, markets: [] });
        byEvent.get(m.event_ticker).markets.push(m);
      }
      cursor = j.cursor;
      if (!cursor || !(j.markets || []).length) break;
    }
    log(`  historical ${series}: ${byEvent.size} events`);
    out.push(...byEvent.values());
  }
  // keep the copy that actually lists its markets (archived days come back empty from /events)
  const best = new Map();
  for (const e of out) { const cur = best.get(e.event_ticker); if (!cur || (e.markets || []).length > (cur.markets || []).length) best.set(e.event_ticker, e); }
  return [...best.values()];
}

const MON = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
export function eventDate(t) { const m = String(t).match(/-(\d{2})([A-Z]{3})(\d{2})$/); return m ? `20${m[1]}-${MON[m[2]]}-${m[3]}` : null; }

/** Which highs win this market: { lo, hi } inclusive (null = open-ended). */
export function bracket(m) {
  const f = m.floor_strike, c = m.cap_strike;
  if (m.strike_type === 'between') return { lo: f, hi: c };
  if (m.strike_type === 'less') return { lo: null, hi: c - 1 };
  if (m.strike_type === 'greater') return { lo: f + 1, hi: null };
  // fall back to the title, e.g. "45° or below", "54° or above", "46° to 47°"
  const s = m.yes_sub_title || '';
  let x;
  if ((x = s.match(/(-?\d+)°?\s*to\s*(-?\d+)/))) return { lo: Number(x[1]), hi: Number(x[2]) };
  if ((x = s.match(/(-?\d+)°?\s*or below/))) return { lo: null, hi: Number(x[1]) };
  if ((x = s.match(/(-?\d+)°?\s*or above/))) return { lo: Number(x[1]), hi: null };
  return null;
}

async function loadMarkets(prev, saveProgress) {
  let added = 0;
  // a day only counts as done if it has real quotes (an earlier version missed the archive's field names)
  const hasQuotes = (d) => d.markets.some((x) => x.px.some((p) => p[1] !== null || p[2] !== null));
  const have = new Map((prev?.days || []).filter(hasQuotes).map((d) => [d.date, d]));
  const events = await kalshiEvents();
  log(`${events.length} ${SERIES} events; dates ${events.map((e) => eventDate(e.event_ticker)).filter(Boolean).sort()[0]} → ${events.map((e) => eventDate(e.event_ticker)).filter(Boolean).sort().at(-1)}`);
  const skipped = { noDate: 0, have: 0, noMarkets: 0 };
  for (const e of events) {
    const date = eventDate(e.event_ticker);
    if (!date) { skipped.noDate++; continue; }
    if (have.has(date)) { skipped.have++; continue; }
    const start = Date.parse(`${date}T10:00:00Z`); // 5am EST / 6am EDT on the day
    const end = Date.parse(`${date}T05:00:00Z`) + 86400000;
    const markets = [];
    for (const m of e.markets || []) {
      const b = bracket(m);
      if (!b || !['yes', 'no'].includes(m.result)) continue;
      const q = `?start_ts=${Math.floor(start / 1000)}&end_ts=${Math.floor(end / 1000)}&period_interval=1`;
      const series = e.series || String(e.event_ticker).split('-')[0] || SERIES;
      let j = e.series ? {} : await get(`${KALSHI}/series/${series}/markets/${m.ticker}/candlesticks${q}`, { wait: 120 }).catch(() => ({}));
      if (!(j.candlesticks || []).length) j = await get(`${KALSHI}/historical/markets/${m.ticker}/candlesticks${q}`, { wait: 120 }).catch(() => ({}));
      const c = (x) => (x === undefined || x === null || x === '' ? null : Math.round(Number(x) * 100));
      // 5-minute snapshots: [minutes after 05:00Z, yes bid, yes ask]
      const base = Date.parse(`${date}T05:00:00Z`);
      const px = [];
      let lastSlot = -1;
      for (const k of j.candlesticks || []) {
        const ms = k.end_period_ts * 1000;
        const slot = Math.floor((ms - base) / 300000);
        let yb = c(k.yes_bid?.close_dollars ?? k.yes_bid?.close), ya = c(k.yes_ask?.close_dollars ?? k.yes_ask?.close); // archive uses `close`
        if (yb !== null && yb <= 0) yb = null;
        if (ya !== null && ya >= 100) ya = null;
        if (slot === lastSlot) px[px.length - 1] = [slot * 5, yb, ya]; else px.push([slot * 5, yb, ya]);
        lastSlot = slot;
      }
      // keep only changes (the price holds until the next row)
      for (let i = px.length - 1; i > 0; i--) if (px[i][1] === px[i - 1][1] && px[i][2] === px[i - 1][2]) px.splice(i, 1);
      markets.push({ ticker: m.ticker, title: m.yes_sub_title, lo: b.lo, hi: b.hi, result: m.result, px });
    }
    if (markets.length) have.set(date, { date, event: e.event_ticker, markets }); else { skipped.noMarkets++; if (skipped.noMarkets < 4) log('  no usable markets', e.event_ticker, (e.markets || []).length, JSON.stringify((e.markets || [])[0] || {}).slice(0, 400)); }
    log(`  ${date}: ${markets.length} markets`);
    if (++added % 150 === 0 && saveProgress) saveProgress({ series: SERIES, days: [...have.values()].sort((a, b) => a.date.localeCompare(b.date)) });
  }
  log('skipped', JSON.stringify(skipped));
  return { series: SERIES, note: 'px = [minutes after 05:00 UTC, yes bid ¢, yes ask ¢] every 5 min; lo/hi = winning highs, inclusive', days: [...have.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { return null; } };
  const write = (f, d) => { fs.writeFileSync(path.join(DIR, f), JSON.stringify(d)); log(`wrote ${f}: ${(fs.statSync(path.join(DIR, f)).size / 1e6).toFixed(1)} MB`); };
  let failed = false;
  // in GitHub Actions, commit progress as it goes so a long first run can't lose everything
  const saveProgress = process.env.GITHUB_ACTIONS ? (doc) => {
    write('weather-nyc-markets.json', { ...doc, note: 'partial' });
    try { execSync('git add docs/data && git commit -qm "Weather history: progress" && git pull -q --rebase origin main && git push -q', { stdio: 'inherit' }); } catch (e) { console.error('progress push failed'); }
  } : null;
  try { const mk = await loadMarkets(read('weather-nyc-markets.json'), saveProgress); write('weather-nyc-markets.json', mk); } catch (e) { console.error('markets:', e.message); failed = true; }
  try { const obs = await loadObs(read('weather-nyc-obs.json')); write('weather-nyc-obs.json', obs); } catch (e) { console.error('obs:', e.message); failed = true; }
  if (failed) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
