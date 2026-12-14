// Trains one city (high or low) and writes small files the app and recorder use:
//   docs/data/weather/<SERIES>-model.json   model + calibration + rules (if passed)
//   docs/data/weather/<SERIES>-report.json  results on later days it never saw
//   node scripts/weather-train.mjs --series KXHIGHCHI --cli MDW --offset 6 --kind high [--dir cache/weather]
import fs from 'node:fs';
import path from 'node:path';
import { trainWeather, buildTable, flipObs, flipMarkets } from '../docs/lib/weather.js';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const SERIES = opt('series'), CLI = opt('cli'), KIND = opt('kind', 'high'), OFFSET = Number(opt('offset', 5));
const TITLE = opt('title', SERIES);
const DIR = opt('dir', path.join(process.cwd(), 'cache', 'weather'));
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'data', 'weather');
const target = Number(opt('target', 0.75));

const obs = JSON.parse(fs.readFileSync(path.join(DIR, `obs-${CLI}.json`), 'utf8'));
const markets = JSON.parse(fs.readFileSync(path.join(DIR, `markets-${SERIES}.json`), 'utf8'));

const obsDays = KIND === 'low' ? flipObs(obs.days) : obs.days.filter((d) => Number.isFinite(d.high));
const mkDays = KIND === 'low' ? flipMarkets(markets.days) : markets.days;

let last = 0;
const r = trainWeather({ days: obsDays }, { days: mkDays }, { target, progress: (f, text) => { if (f - last >= 0.25 || f === 1) { console.log(`${SERIES} ${Math.round(f * 100)}% ${text}`); last = f; } } });
fs.mkdirSync(OUT, { recursive: true });
const meta = { series: SERIES, cli: CLI, kind: KIND, offset: OFFSET, title: TITLE, built: Date.now() };
if (r.error) {
  fs.writeFileSync(path.join(OUT, `${SERIES}-report.json`), JSON.stringify({ ...meta, error: r.error }));
  console.log(SERIES, r.error);
} else {
  const full = buildTable(obsDays);
  const top = r.top?.[0];
  const paperRules = r.best?.rules || (top ? { w: top.w, minProb: top.minProb, minEdge: top.minEdge, fromHour: top.fromHour, maxAsk: top.maxAsk, minAsk: top.minAsk, side: top.side, maxPerDay: top.maxPerDay } : null);
  fs.writeFileSync(path.join(OUT, `${SERIES}-model.json`), JSON.stringify({ ...meta, passed: r.passed, rules: r.best?.rules || null, paperRules, cal: r.cal, lag: full.lag, from: full.from, to: full.to, table: full.table }));
  const testTrades = (r.best?.allTestTrades || []).map((t) => ({ date: t.date, pnlCents: t.pnlCents, won: t.won }));
  delete r.best?.allTestTrades;
  fs.writeFileSync(path.join(OUT, `${SERIES}-report.json`), JSON.stringify({ ...meta, ...r, testTrades }));
  console.log(SERIES, r.passed ? 'PASSED' : 'not passed', JSON.stringify(r.best ? { train: r.best.train, test: r.best.test } : null));
}
