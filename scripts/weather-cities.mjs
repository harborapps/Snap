// Finds every Kalshi daily high/low temperature series and the NWS station it settles on.
//   node scripts/weather-cities.mjs  → docs/data/weather/cities.json
import fs from 'node:fs';
import path from 'node:path';

const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'data', 'weather', 'cities.json');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function get(u) { for (let i = 0; i < 5; i++) { const r = await fetch(u); if (r.status === 429) { await sleep(2000 * (i + 1)); continue; } if (!r.ok) throw new Error(`${r.status} ${u}`); await sleep(150); return r.json(); } throw new Error(`gave up ${u}`); }

// NWS climate day = local STANDARD time; hours behind UTC for each settlement station
export const STD_OFFSET = {
  NYC: 5, LGA: 5, JFK: 5, BOS: 5, PHL: 5, DCA: 5, IAD: 5, BWI: 5, MIA: 5, ATL: 5, CLT: 5, DTW: 5, CLE: 5, PIT: 5, TPA: 5, MCO: 5, JAX: 5, RDU: 5, IND: 5, CVG: 5, BNA: 6,
  MDW: 6, ORD: 6, AUS: 6, DFW: 6, DAL: 6, HOU: 6, IAH: 6, MSP: 6, MSY: 6, SAT: 6, OKC: 6, STL: 6, MCI: 6, MEM: 6, MKE: 6,
  DEN: 7, PHX: 7, SLC: 7, ABQ: 7, ELP: 7,
  LAX: 8, SFO: 8, SEA: 8, LAS: 8, SAN: 8, PDX: 8, SMF: 8, SJC: 8,
};

const series = [];
let cursor = '';
for (let page = 0; page < 20; page++) {
  const j = await get(`${KALSHI}/series?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  series.push(...(j.series || []));
  cursor = j.cursor;
  if (!cursor || !(j.series || []).length) break;
}
const cities = [];
for (const s of series) {
  const t = String(s.ticker || '');
  const kind = /^KXHIGH|^HIGH/.test(t) ? 'high' : /^KXLOWT|^KXLOW|^LOW/.test(t) ? 'low' : null;
  if (!kind) continue;
  const srcs = (s.settlement_sources || []).map((x) => x.url || '').join(' ');
  const m = srcs.match(/issuedby=([A-Z]{3})/i);
  const cli = m ? m[1].toUpperCase() : null;
  cities.push({ series: t, kind, title: s.title, cli, asos: cli, offset: cli ? STD_OFFSET[cli] ?? null : null, sources: (s.settlement_sources || []).map((x) => x.url).slice(0, 2), frequency: s.frequency });
}
// fill in the station from each series' details and a recent market's rules
for (const c of cities) {
  if (c.frequency !== 'daily' || /°C|one_off|margin|inflation|United States|KPI/i.test(`${c.title} ${c.frequency}`)) { c.skip = true; continue; }
  try {
    const d = (await get(`${KALSHI}/series/${c.series}`)).series || {};
    const urls = (d.settlement_sources || []).map((x) => x.url || '');
    c.sources = urls;
    const m = urls.join(' ').match(/issuedby=([A-Z]{3})/i) || urls.join(' ').match(/station(?:id)?=K?([A-Z]{3})/i);
    if (m) { c.cli = m[1].toUpperCase(); c.asos = c.cli; c.offset = STD_OFFSET[c.cli] ?? null; }
    const mk = (await get(`${KALSHI}/markets?series_ticker=${c.series}&limit=1`)).markets?.[0];
    c.rules = mk ? String(mk.rules_primary || '').slice(0, 400) : null;
    c.lastMarket = mk ? { ticker: mk.ticker, close: mk.close_time } : null;
    // station from the rules, e.g. "recorded at Chicago (CLIMDW)"; time zone from the closing time (local standard midnight)
    const st = (c.rules || '').match(/\(CLI([A-Z]{3})\)/);
    if (st) { c.cli = st[1]; c.asos = st[1]; }
    if (mk?.close_time) { const h = new Date(mk.close_time).getUTCHours(); if (new Date(mk.close_time).getUTCMinutes() === 59 && h >= 3 && h <= 10) c.offset = h + 1; }
    c.fahrenheit = /fahrenheit/i.test(c.rules || '');
    c.active = !!(mk && Date.parse(mk.close_time) > Date.now() - 3 * 86400000);
  } catch (e) { c.error = e.message; }
}
// older names of the same market (e.g. HIGHCHI before KXHIGHCHI) for the archive
const all = new Set(series.map((s) => s.ticker));
for (const c of cities) c.aliases = [c.series.replace(/^KX/, '')].filter((a) => a !== c.series && all.has(a));
const usable = cities.filter((c) => !c.skip && c.active && c.fahrenheit && c.cli && c.offset);
// one series per station and kind (Kalshi sometimes runs two names for the same thing)
const seen = new Set();
const pick = usable.filter((c) => { const k = `${c.cli}|${c.kind}`; if (seen.has(k)) return false; seen.add(k); return true; });
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ built: Date.now(), cities: pick.map(({ series, kind, title, cli, asos, offset, aliases }) => ({ series, kind, title, cli, asos, offset, aliases })), all: cities.filter((c) => !c.skip).map(({ series, kind, title, cli, offset, active, fahrenheit }) => ({ series, kind, title, cli, offset, active, fahrenheit })) }, null, 1));
console.log(`usable: ${pick.length}`, pick.map((c) => `${c.series}:${c.cli}:${c.offset}`).join(' '));
for (const c of cities.filter((x) => !x.skip)) console.log([c.series, c.kind, c.cli, c.offset, c.title, c.lastMarket?.close, (c.sources || []).join(' '), c.rules].join(' | '));
