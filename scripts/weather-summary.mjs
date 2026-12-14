// Ranks every city by how it did on days it never saw, and replays the
// passing cities together with the growing stake.
//   node scripts/weather-summary.mjs → docs/data/weather/summary.json
import fs from 'node:fs';
import path from 'node:path';
import { replayWithStake, STAKE_DEFAULTS } from '../docs/lib/stake.js';

const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'data', 'weather');
const reports = fs.readdirSync(DIR).filter((f) => f.endsWith('-report.json')).map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')));
// Stricter than one test window: a market only counts if BOTH halves of its
// unseen days won 75%+ and made money on their own. Picking markets on one
// stretch and trading them on the next lost money when checked, so a single
// good stretch isn't enough.
const half = (r) => {
  const tt = (r.testTrades || []).slice().sort((a, b) => a.date.localeCompare(b.date));
  const dates = [...new Set(tt.map((t) => t.date))].sort();
  const cut = dates[Math.floor(dates.length / 2)];
  const s = (x) => ({ n: x.length, winRate: x.length ? x.filter((t) => t.won).length / x.length : null, dollars: Math.round(x.reduce((a, t) => a + t.pnlCents, 0)) / 100 });
  return [s(tt.filter((t) => t.date < cut)), s(tt.filter((t) => t.date >= cut))];
};
const ok = (h, target) => h.n >= 10 && h.winRate >= target && h.dollars > 0;
const cities = reports.map((r) => ({
  series: r.series, title: r.title, kind: r.kind, cli: r.cli, offset: r.offset, error: r.error || null,
  halves: r.testTrades?.length ? half(r) : null,
  passed: !!r.passed && !!r.testTrades?.length && half(r).every((h) => ok(h, r.target ?? 0.75)),
  passedOneWindow: !!r.passed,
  marketDays: r.marketDays || 0, testRange: r.testRange || null,
  train: r.best?.train || null, test: r.best?.test || null, rules: r.best?.rules || null,
  perTradeCents: r.best?.test?.n ? Math.round((r.best.test.dollars / r.best.test.n) * 1000) / 10 : null,
})).sort((a, b) => (b.passed - a.passed) || ((b.perTradeCents ?? -999) - (a.perTradeCents ?? -999)));

const passedSet = new Set(cities.filter((c) => c.passed).map((c) => c.series));
const passedTrades = reports.filter((r) => passedSet.has(r.series)).flatMap((r) => (r.testTrades || []).map((t) => ({ ...t, series: r.series })));
const flat = passedTrades.reduce((a, t) => a + t.pnlCents, 0) / 100;
const grown = replayWithStake(passedTrades, STAKE_DEFAULTS);
const portfolio = passedTrades.length ? {
  cities: cities.filter((c) => c.passed).length, trades: passedTrades.length,
  winRate: passedTrades.filter((t) => t.won).length / passedTrades.length,
  flatDollars: Math.round(flat * 100) / 100, grownDollars: grown.totalDollars, finalStake: grown.finalStake, maxDropDollars: grown.maxDropDollars,
  from: passedTrades.map((t) => t.date).sort()[0], to: passedTrades.map((t) => t.date).sort().at(-1),
} : null;
fs.writeFileSync(path.join(DIR, 'summary.json'), JSON.stringify({ built: Date.now(), stake: STAKE_DEFAULTS, portfolio, cities }, null, 1));
console.log(JSON.stringify(portfolio));
for (const c of cities) console.log(`${c.passed ? 'PASS' : '    '} ${c.series.padEnd(14)} ${String(c.test?.n ?? '-').padStart(4)} trades  win ${c.test ? Math.round(c.test.winRate * 100) + '%' : '-'}  $${c.test?.dollars ?? '-'}  ${c.perTradeCents ?? '-'}¢/trade  ${c.error || ''}`);
