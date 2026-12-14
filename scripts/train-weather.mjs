// Trains Snap's NYC weather mode on the collected history and writes:
//   docs/data/weather-nyc-model.json   the model the live recorder uses (all years) + calibration + rules
//   docs/data/weather-nyc-report.json  how it did on the later days it never saw
//   node scripts/train-weather.mjs [--target 0.75]
import fs from 'node:fs';
import path from 'node:path';
import { trainWeather, buildTable } from '../docs/lib/weather.js';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'data');
const read = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
const target = Number(opt('target', 0.75));

const obs = read('weather-nyc-obs.json');
const markets = read('weather-nyc-markets.json');
let last = 0;
const r = trainWeather(obs, markets, { target, progress: (f, text) => { if (f - last >= 0.1 || f === 1) { console.log(`${Math.round(f * 100)}% ${text}`); last = f; } } });
if (r.error) { console.error(r.error); process.exit(0); }

// the live model learns from every day we have
const full = buildTable(obs.days);
const rules = r.best ? r.best.rules : null;
// paper trading always runs, so live evidence builds up: the proven rules if any, otherwise the best on the earlier days
const top = r.top?.[0];
const paperRules = rules || (top ? { w: top.w, minProb: top.minProb, minEdge: top.minEdge, fromHour: top.fromHour, maxAsk: top.maxAsk, minAsk: top.minAsk, side: top.side, maxPerDay: top.maxPerDay } : { minProb: 0.85, minEdge: 3, fromHour: 13, maxAsk: 97, maxPerDay: 3 });
const model = { built: Date.now(), target, passed: r.passed, rules, paperRules, cal: r.cal, lag: full.lag, from: full.from, to: full.to, table: full.table };
fs.writeFileSync(path.join(DIR, 'weather-nyc-model.json'), JSON.stringify(model));
fs.writeFileSync(path.join(DIR, 'weather-nyc-report.json'), JSON.stringify({ built: Date.now(), ...r }, null, 1));
console.log(r.passed ? 'PASSED' : 'not passed', JSON.stringify({ train: r.best?.train, test: r.best?.test, rules }));
